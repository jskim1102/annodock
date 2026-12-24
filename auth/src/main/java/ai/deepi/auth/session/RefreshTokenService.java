package ai.deepi.auth.session;

import ai.deepi.auth.common.db.TransactionRunner;
import ai.deepi.auth.common.security.SecureTokens;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.jspecify.annotations.Nullable;
import org.springframework.dao.DataAccessException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.TransactionException;

/** refresh token의 발급, 교체, 재사용 감지, 폐기. chain은 로그인 한 번에서 이어진 토큰 묶음 */
@Service
public class RefreshTokenService {

    private static final Duration TTL = Duration.ofDays(14);

    // 계속 갱신해도 로그인 후 이 시간이 지나면 다시 로그인해야 함
    private static final Duration SESSION_MAX_AGE = Duration.ofDays(30);

    public sealed interface Rotation {

        record Success(String token, int userId) implements Rotation {}

        /** reusedBy는 살아 있는 로그인의 교체된 토큰이 다시 제시된 경우(탈취 의심)의 소유자 */
        record Rejected(@Nullable Integer reusedBy) implements Rotation {}
    }

    private final RefreshTokenRepository repository;
    private final RefreshTokenStore store;
    private final TransactionRunner transactions;

    RefreshTokenService(RefreshTokenRepository repository, RefreshTokenStore store, TransactionRunner transactions) {
        this.repository = repository;
        this.store = store;
        this.transactions = transactions;
    }

    /** 새 로그인의 첫 토큰 발급. 호출자의 트랜잭션이 있으면 함께 커밋 */
    public String issue(int userId) {
        return save(userId, UUID.randomUUID(), Instant.now().plus(TTL));
    }

    public Rotation rotate(String rawToken) {
        String hash = SecureTokens.sha256Hex(rawToken);
        // 폐기와 발급을 함께 커밋. 같은 토큰을 쓴 다른 요청은 그때까지 대기한 뒤 재사용으로 판정됨
        Rotation rotation = transactions.run(() -> store.consume(hash).map(this::replace).orElse(null));
        if (rotation != null) {
            return rotation;
        }
        return store.find(hash)
                .map(token -> new Rotation.Rejected(revokeReused(token.chainId()) ? token.userId() : null))
                .orElseGet(() -> new Rotation.Rejected(null));
    }

    /** 로그아웃. 살아 있는 로그인의 교체된 토큰이면(탈취 의심) 소유자를 반환 */
    public @Nullable Integer revokeSession(String rawToken) {
        // 폐기 여부는 이 시점의 값으로 판정. 로그아웃하는 동안 정상적으로 교체된 토큰은 재사용이 아님
        RefreshTokenStore.Found token = store.find(SecureTokens.sha256Hex(rawToken)).orElse(null);
        if (token == null) {
            return null;
        }
        boolean wasAlive = revokeChain(token.chainId());
        return token.revoked() && wasAlive ? token.userId() : null;
    }

    /** 계정의 모든 세션 폐기. 호출자의 트랜잭션과 함께 커밋 */
    public void revokeAll(int userId) {
        // revokeChain과 같은 이유로 반복
        do {
            store.revokeActiveOf(userId);
        } while (store.hasActiveOf(userId));
    }

    private Rotation replace(RefreshTokenStore.Consumed token) {
        Instant sessionEndsAt = store.loginAt(token.chainId()).plus(SESSION_MAX_AGE);
        // DB now()는 트랜잭션 시작 시각이라 락을 기다리는 동안 만료된 토큰을 유효하다고 판정함
        Instant now = Instant.now();
        if (!now.isBefore(token.expiresAt().toInstant()) || !now.isBefore(sessionEndsAt)) {
            return new Rotation.Rejected(null);
        }
        Instant expiresAt = now.plus(TTL);
        return new Rotation.Success(
                save(token.userId(), token.chainId(), expiresAt.isBefore(sessionEndsAt) ? expiresAt : sessionEndsAt),
                token.userId());
    }

    private String save(int userId, UUID chainId, Instant expiresAt) {
        String token = SecureTokens.random(32);
        repository.save(new RefreshToken(SecureTokens.sha256Hex(token), userId, chainId, expiresAt));
        return token;
    }

    private boolean revokeReused(UUID chainId) {
        try {
            return revokeChain(chainId);
        } catch (DataAccessException | TransactionException e) {
            // 이미 거부할 요청이므로 500 대신 거부로 처리(v1.4.0과 같음)
            return false;
        }
    }

    /** chain 전체를 폐기하고, 만료 전 토큰이 있었는지 반환 */
    private boolean revokeChain(UUID chainId) {
        return transactions.runRetryingDeadlock(() -> {
            boolean wasAlive = false;
            // UPDATE가 락을 기다리는 동안 커밋된 새 토큰은 그 UPDATE의 대상이 아니므로 없어질 때까지 반복
            do {
                List<Instant> expiries = store.revokeActive(chainId);
                Instant now = Instant.now();
                wasAlive |= expiries.stream().anyMatch(expiresAt -> expiresAt.isAfter(now));
            } while (store.hasActive(chainId));
            return wasAlive;
        });
    }
}
