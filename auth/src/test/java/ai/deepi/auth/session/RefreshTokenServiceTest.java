package ai.deepi.auth.session;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.assertj.core.api.Assertions.within;

import ai.deepi.auth.common.security.SecureTokens;
import ai.deepi.auth.session.RefreshTokenService.Rotation;
import ai.deepi.auth.support.DatabaseFault;
import ai.deepi.auth.support.IntegrationTest;
import java.time.Duration;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.temporal.ChronoUnit;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.function.Supplier;
import java.util.stream.IntStream;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.dao.DataAccessException;

class RefreshTokenServiceTest extends IntegrationTest {

    private static final Rotation REJECTED = new Rotation.Rejected(null);

    @Autowired
    private RefreshTokenService refreshTokens;

    private int userId;

    private record Row(UUID chainId, boolean revoked, OffsetDateTime expiresAt) {}

    @BeforeEach
    void createOwner() {
        userId = createUser("owner@example.com");
    }

    @Test
    void 원문_대신_해시와_14일_만료를_저장() {
        String token = refreshTokens.issue(userId);

        assertThat(token).matches("[A-Za-z0-9_-]{43}");
        assertThat(db.sql("SELECT token_hash FROM refresh_tokens").query(String.class).list())
                .containsExactly(SecureTokens.sha256Hex(token));
        assertThat(row(token).expiresAt().toInstant())
                .isCloseTo(Instant.now().plus(Duration.ofDays(14)), within(1, ChronoUnit.MINUTES));
        assertThat(row(token).revoked()).isFalse();
    }

    @Test
    void 교체하면_이전_토큰을_폐기하고_같은_chain에_발급() {
        String first = refreshTokens.issue(userId);

        Rotation.Success rotated = (Rotation.Success) refreshTokens.rotate(first);

        assertThat(rotated.userId()).isEqualTo(userId);
        assertThat(rotated.token()).isNotEqualTo(first);
        assertThat(row(first).revoked()).isTrue();
        assertThat(row(rotated.token()).revoked()).isFalse();
        assertThat(row(rotated.token()).chainId()).isEqualTo(row(first).chainId());
        assertThat(row(rotated.token()).expiresAt().toInstant())
                .isCloseTo(Instant.now().plus(Duration.ofDays(14)), within(1, ChronoUnit.MINUTES));
    }

    @Test
    void 새_토큰을_저장하지_못하면_이전_토큰도_폐기하지_않음() {
        String token = refreshTokens.issue(userId);

        try (DatabaseFault _ = DatabaseFault.on(db, "INSERT", "refresh_tokens", "53100", 1)) {
            assertThatThrownBy(() -> refreshTokens.rotate(token)).isInstanceOf(RuntimeException.class);
        }

        assertThat(row(token).revoked()).isFalse();
    }

    @Test
    void 교체된_토큰을_다시_제시하면_같은_로그인만_폐기하고_소유자를_한_번만_알림() {
        String first = refreshTokens.issue(userId);
        String other = refreshTokens.issue(userId);
        String second = rotate(first);

        assertThat(refreshTokens.rotate(first)).isEqualTo(new Rotation.Rejected(userId));
        assertThat(refreshTokens.rotate(first)).isEqualTo(REJECTED);

        assertThat(row(second).revoked()).isTrue();
        assertThat(row(other).revoked()).isFalse();
    }

    @Test
    void 이미_만료된_로그인의_토큰은_재사용으로_알리지_않음() {
        String first = refreshTokens.issue(userId);
        String second = rotate(first);
        expire(second);

        assertThat(refreshTokens.rotate(first)).isEqualTo(REJECTED);
        assertThat(row(second).revoked()).isTrue();
    }

    @Test
    void 만료된_토큰은_거부하고_폐기를_저장() {
        String token = refreshTokens.issue(userId);
        expire(token);

        assertThat(refreshTokens.rotate(token)).isEqualTo(REJECTED);
        assertThat(row(token).revoked()).isTrue();
    }

    @Test
    void 등록되지_않은_토큰_거부() {
        assertThat(refreshTokens.rotate("not-a-real-token")).isEqualTo(REJECTED);
    }

    @Test
    void 로그인_후_30일이_지나면_만료_전_토큰도_거부() {
        String first = refreshTokens.issue(userId);
        String second = rotate(first);
        loggedInAt(first, OffsetDateTime.now().minusDays(30));

        assertThat(refreshTokens.rotate(second)).isEqualTo(REJECTED);
        assertThat(row(second).revoked()).isTrue();
    }

    @Test
    void 새_토큰의_만료는_로그인_후_30일을_넘지_않음() {
        String first = refreshTokens.issue(userId);
        String second = rotate(first);
        OffsetDateTime loginAt = OffsetDateTime.now().minusDays(20).truncatedTo(ChronoUnit.MICROS);
        loggedInAt(first, loginAt);

        String third = rotate(second);

        assertThat(row(third).expiresAt().toInstant()).isEqualTo(loginAt.plusDays(30).toInstant());
    }

    @Test
    void 락을_기다리는_동안_만료된_토큰_거부() {
        String token = refreshTokens.issue(userId);
        Instant expiresAt = Instant.now().plusMillis(500);
        db.sql("UPDATE refresh_tokens SET expires_at = ?").param(expiresAt.atOffset(java.time.ZoneOffset.UTC)).update();

        Rotation rotation = whileLocked(
                () -> db.sql("SELECT 1 FROM refresh_tokens FOR UPDATE").query(Integer.class).single(),
                () -> refreshTokens.rotate(token),
                () -> sleepUntil(expiresAt));

        assertThat(rotation).isEqualTo(REJECTED);
    }

    @Test
    void 같은_토큰을_동시에_교체하면_활성_토큰이_남지_않음() throws Exception {
        String token = refreshTokens.issue(userId);

        List<Rotation> rotations = concurrently(8, () -> refreshTokens.rotate(token));

        assertThat(rotations).filteredOn(Rotation.Success.class::isInstance).hasSize(1);
        assertThat(activeTokens()).isZero();
    }

    @Test
    void 재사용이_동시에_몰려도_오류_없이_거부() throws Exception {
        for (int round = 0; round < 10; round++) {
            String token = refreshTokens.issue(userId);
            // 여러 행을 함께 폐기해야 락 순서가 엇갈릴 수 있음
            db.sql("""
                    INSERT INTO refresh_tokens (token_hash, user_id, chain_id, expires_at, revoked)
                    SELECT gen_random_uuid(), user_id, chain_id, expires_at, false
                    FROM refresh_tokens, generate_series(1, 5) WHERE token_hash = ?
                    """).param(SecureTokens.sha256Hex(token)).update();
            rotate(token);

            assertThat(concurrently(12, () -> refreshTokens.rotate(token))).allMatch(Rotation.Rejected.class::isInstance);
            assertThat(activeTokens()).isZero();
        }
    }

    @Test
    void chain_폐기가_기다리는_동안_발급된_토큰도_폐기() {
        String first = refreshTokens.issue(userId);
        String second = rotate(first);
        String[] successor = new String[1];

        Rotation rotation = whileLocked(
                () -> successor[0] = rotate(second),
                () -> refreshTokens.rotate(first),
                () -> {});

        assertThat(rotation).isEqualTo(new Rotation.Rejected(userId));
        assertThat(row(successor[0]).revoked()).isTrue();
    }

    @ParameterizedTest
    @CsvSource({"40P01, 1, true", "40P01, 2, false", "55P03, 1, false"})
    void 재사용_감지_중의_DB_오류는_거부로_처리(String sqlState, int failures, boolean revoked) {
        String first = refreshTokens.issue(userId);
        String second = rotate(first);

        try (DatabaseFault _ = DatabaseFault.on(db, "UPDATE", "refresh_tokens", sqlState, failures)) {
            assertThat(refreshTokens.rotate(first)).isEqualTo(revoked ? new Rotation.Rejected(userId) : REJECTED);
        }

        assertThat(row(second).revoked()).isEqualTo(revoked);
    }

    @Test
    void 로그아웃하면_같은_로그인의_토큰만_모두_폐기() {
        String first = refreshTokens.issue(userId);
        String other = refreshTokens.issue(userId);
        String second = rotate(first);

        assertThat(refreshTokens.revokeSession(second)).isNull();
        assertThat(refreshTokens.revokeSession(second)).isNull();
        assertThat(refreshTokens.revokeSession("not-a-real-token")).isNull();

        assertThat(row(second).revoked()).isTrue();
        assertThat(row(other).revoked()).isFalse();
    }

    @Test
    void 교체된_토큰으로_로그아웃하면_소유자를_알림() {
        String first = refreshTokens.issue(userId);
        String second = rotate(first);

        assertThat(refreshTokens.revokeSession(first)).isEqualTo(userId);
        assertThat(row(second).revoked()).isTrue();
        assertThat(refreshTokens.revokeSession(first)).isNull();
    }

    @Test
    void 로그아웃하는_동안_정상적으로_교체된_토큰은_재사용이_아님() {
        String first = refreshTokens.issue(userId);
        String[] successor = new String[1];

        Integer reusedBy = whileLocked(
                () -> successor[0] = rotate(first),
                () -> refreshTokens.revokeSession(first),
                () -> {});

        assertThat(reusedBy).isNull();
        assertThat(row(successor[0]).revoked()).isTrue();
    }

    @Test
    void 로그아웃의_DB_오류는_성공으로_처리하지_않음() {
        String token = refreshTokens.issue(userId);

        try (DatabaseFault _ = DatabaseFault.on(db, "UPDATE", "refresh_tokens", "40P01", 1)) {
            assertThat(refreshTokens.revokeSession(token)).isNull();
        }
        assertThat(row(token).revoked()).isTrue();

        String next = refreshTokens.issue(userId);
        try (DatabaseFault _ = DatabaseFault.on(db, "UPDATE", "refresh_tokens", "40P01", 2)) {
            assertThatThrownBy(() -> refreshTokens.revokeSession(next)).isInstanceOf(DataAccessException.class);
        }
        assertThat(row(next).revoked()).isFalse();
    }

    private String rotate(String token) {
        return ((Rotation.Success) refreshTokens.rotate(token)).token();
    }

    /** 락을 잡은 트랜잭션 안에서 다른 작업을 시작하고, 그 작업이 락을 기다리는 것을 확인한 뒤 커밋 */
    private <T> T whileLocked(Supplier<?> lock, Supplier<T> blocked, Runnable beforeCommit) {
        CompletableFuture<T> result = transaction.execute(status -> {
            lock.get();
            CompletableFuture<T> future = CompletableFuture.supplyAsync(blocked);
            awaitBlockedConnection();
            beforeCommit.run();
            return future;
        });
        return result.join();
    }

    private static <T> List<T> concurrently(int count, Supplier<T> work) throws Exception {
        try (ExecutorService executor = Executors.newFixedThreadPool(count)) {
            List<T> results = new java.util.ArrayList<>();
            for (Future<T> future : executor.invokeAll(IntStream.range(0, count)
                    .mapToObj(i -> (java.util.concurrent.Callable<T>) work::get).toList())) {
                results.add(future.get());
            }
            return results;
        }
    }

    private static void sleepUntil(Instant time) {
        while (!Instant.now().isAfter(time)) {
            java.util.concurrent.locks.LockSupport.parkNanos(10_000_000);
        }
    }

    private Row row(String token) {
        return db.sql("SELECT chain_id, revoked, expires_at FROM refresh_tokens WHERE token_hash = ?")
                .param(SecureTokens.sha256Hex(token)).query(Row.class).single();
    }

    private int activeTokens() {
        return db.sql("SELECT count(*) FROM refresh_tokens WHERE NOT revoked").query(Integer.class).single();
    }

    private void expire(String token) {
        db.sql("UPDATE refresh_tokens SET expires_at = now() - interval '1 second' WHERE token_hash = ?")
                .param(SecureTokens.sha256Hex(token)).update();
    }

    private void loggedInAt(String token, OffsetDateTime time) {
        db.sql("UPDATE refresh_tokens SET created_at = ? WHERE token_hash = ?")
                .params(time, SecureTokens.sha256Hex(token)).update();
    }
}
