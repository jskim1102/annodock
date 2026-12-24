package ai.deepi.auth.reset;

import ai.deepi.auth.account.User;
import ai.deepi.auth.account.UserRepository;
import ai.deepi.auth.common.config.AuthSettings;
import ai.deepi.auth.common.db.TransactionRunner;
import ai.deepi.auth.common.security.SecureTokens;
import ai.deepi.auth.mail.AuthMailer;
import ai.deepi.auth.local.PasswordHasher;
import ai.deepi.auth.local.PasswordPolicy;
import ai.deepi.auth.ratelimit.RateLimits;
import ai.deepi.auth.session.RefreshTokenService;
import java.time.Duration;
import java.time.Instant;
import java.util.Optional;
import org.springframework.stereotype.Service;
import org.springframework.util.StringUtils;

/** 재설정 링크 발송과 비밀번호 변경 */
@Service
class PasswordResetService {

    private record Link(String email, String token) {}

    private final UserRepository users;
    private final PasswordResetRepository repository;
    private final PasswordResetStore store;
    private final PasswordPolicy passwordPolicy;
    private final PasswordHasher passwordHasher;
    private final RefreshTokenService refreshTokens;
    private final RateLimits rateLimits;
    private final TransactionRunner transactions;
    private final AuthMailer mailer;
    private final Duration ttl;

    PasswordResetService(
            UserRepository users,
            PasswordResetRepository repository,
            PasswordResetStore store,
            PasswordPolicy passwordPolicy,
            PasswordHasher passwordHasher,
            RefreshTokenService refreshTokens,
            RateLimits rateLimits,
            TransactionRunner transactions,
            AuthMailer mailer,
            AuthSettings settings) {
        this.users = users;
        this.repository = repository;
        this.store = store;
        this.passwordPolicy = passwordPolicy;
        this.passwordHasher = passwordHasher;
        this.refreshTokens = refreshTokens;
        this.rateLimits = rateLimits;
        this.transactions = transactions;
        this.mailer = mailer;
        this.ttl = settings.resetTtl();
    }

    /** 계정이 있으면 링크를 발송하고 그 이메일을 반환. 이전에 발급한 링크도 만료 전까지 유효 */
    Optional<String> sendLink(String identifier) {
        Optional<Link> issued = transactions.run(() -> users.findByIdentifier(identifier, User.class)
                .filter(user -> StringUtils.hasLength(user.getEmail()))
                .map(user -> new Link(user.getEmail(), issue(user.getId()))));
        issued.filter(link -> rateLimits.allowsResetDelivery(link.email()))
                .ifPresent(link -> mailer.sendPasswordReset(link.email(), link.token()));
        return issued.map(Link::email);
    }

    /** 비밀번호를 바꾸고 모든 세션을 폐기한 뒤 사용자 번호를 반환. 토큰을 사용할 수 없으면 빈 값 */
    Optional<Integer> reset(String token, String newPassword) {
        String tokenHash = SecureTokens.sha256Hex(token);
        // 외부 조회와 비밀번호 계산을 하는 동안 DB 연결을 점유하지 않도록 먼저 확인만 하고, 소비는 마지막에 실행.
        // 비밀번호가 거부되어도 같은 링크로 다시 시도 가능
        PasswordResetStore.Owner owner = store.findOwner(tokenHash).orElse(null);
        if (owner == null) {
            return Optional.empty();
        }
        passwordPolicy.check(newPassword, owner.username(), owner.email());
        String passwordHash = passwordHasher.hash(newPassword);
        return transactions.runRetryingDeadlock(() -> {
            Optional<Integer> userId = store.consume(tokenHash);
            userId.ifPresent(id -> {
                // 계정을 먼저 변경해야 진행 중인 로그인이 끝나기를 기다렸다가 그 세션까지 폐기함
                store.changePassword(id, passwordHash);
                refreshTokens.revokeAll(id);
            });
            return userId;
        });
    }

    private String issue(int userId) {
        String token = SecureTokens.random(32);
        repository.save(new PasswordReset(SecureTokens.sha256Hex(token), userId, Instant.now().plus(ttl)));
        return token;
    }
}
