package ai.deepi.auth.cleanup;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.support.DatabaseFault;
import ai.deepi.auth.support.IntegrationTest;
import java.time.Duration;
import java.time.OffsetDateTime;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;

@ExtendWith(OutputCaptureExtension.class)
class CleanupServiceTest extends IntegrationTest {

    @Autowired
    private CleanupService cleanup;

    // ---- 만료된 토큰 ----

    @ParameterizedTest
    @ValueSource(strings = {"password_resets", "email_verifications", "oauth_states", "oauth_codes"})
    void 만료되고_1시간이_지난_일회용_토큰만_삭제(String table) {
        int userId = createUser("owner@example.com");
        createToken(table, userId, Duration.ofMinutes(61));
        int recent = createToken(table, userId, Duration.ofMinutes(59));
        int valid = createToken(table, userId, Duration.ofMinutes(-10));

        assertThat(cleanup.run()).isTrue();

        assertThat(ids(table)).containsExactly(recent, valid);
    }

    @Test
    void 모든_토큰이_만료된_로그인은_한꺼번에_삭제() {
        int userId = createUser("owner@example.com");
        UUID chain = UUID.randomUUID();
        createRefreshToken(userId, chain, Duration.ofDays(3), true);
        createRefreshToken(userId, chain, Duration.ofDays(2), true);
        createRefreshToken(userId, chain, Duration.ofMinutes(61), false);

        assertThat(cleanup.run()).isTrue();

        assertThat(count("refresh_tokens")).isZero();
    }

    // 만료된 행까지 남아야 로그인 시각(30일 제한)과 이미 교체된 토큰을 알 수 있음
    @Test
    void 삭제_기준을_넘지_않은_토큰이_있는_로그인은_모두_유지() {
        int userId = createUser("owner@example.com");
        UUID ongoing = UUID.randomUUID();
        createRefreshToken(userId, ongoing, Duration.ofDays(10), true);
        createRefreshToken(userId, ongoing, Duration.ofMinutes(59), false);
        createRefreshToken(userId, UUID.randomUUID(), Duration.ofDays(-4), true);

        assertThat(cleanup.run()).isTrue();

        assertThat(count("refresh_tokens")).isEqualTo(3);
    }

    // 앞의 삭제가 오래 걸려도 시작할 때 유예 시간이 남아 있던 토큰은 유지
    @Test
    void 삭제_기준_시각은_두_정리를_시작할_때_각각_결정() {
        createAccount("abandoned", true, "7 days -2 seconds");
        int userId = createUser("owner@example.com");
        createRefreshToken(userId, UUID.randomUUID(), Duration.ofDays(1), false);
        int recent = createToken("oauth_codes", userId, Duration.ofSeconds(3598));
        db.sql("CREATE FUNCTION slow() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM pg_sleep(2.5); RETURN OLD; END'").update();
        db.sql("CREATE TRIGGER slow BEFORE DELETE ON refresh_tokens FOR EACH ROW EXECUTE FUNCTION slow()").update();
        try {
            assertThat(cleanup.run()).isTrue();
        } finally {
            db.sql("DROP FUNCTION slow() CASCADE").update();
        }

        assertThat(count("refresh_tokens")).isZero();
        assertThat(ids("oauth_codes")).containsExactly(recent);
        assertThat(db.sql("SELECT id FROM users").query(Integer.class).list()).containsExactly(userId);
    }

    @Test
    void 한_테이블에서_실패해도_나머지는_삭제하고_실패를_알림(CapturedOutput output) {
        int userId = createUser("owner@example.com");
        for (String table : List.of("password_resets", "email_verifications", "oauth_states", "oauth_codes")) {
            createToken(table, userId, Duration.ofDays(1));
        }
        createRefreshToken(userId, UUID.randomUUID(), Duration.ofDays(1), false);
        createAccount("abandoned", true, "8 days");

        try (DatabaseFault _ = DatabaseFault.on(db, "DELETE", "password_resets", "XX000", 1)) {
            assertThat(cleanup.run()).isFalse();
        }

        assertThat(count("password_resets")).isEqualTo(1);
        assertThat(count("email_verifications") + count("oauth_states") + count("oauth_codes") + count("refresh_tokens")).isZero();
        assertThat(ids("users")).containsExactly(userId);
        assertThat(output).contains("Expired row cleanup failed: password_resets (").doesNotContain("ERROR: fault");
    }

    // ---- 인증하지 않은 계정 ----

    @Test
    void 가입하고_7일_동안_인증하지_않은_계정만_삭제() {
        signUp("abandoned", true, "7 days 1 minute");
        int recent = signUp("recent", true, "6 days 23 hours");
        int verified = signUp("verified", true, "8 days");
        db.sql("UPDATE users SET email_verified_at = now() WHERE id = ?").param(verified).update();
        // 로그인 차단 도입 전에 가입한 계정과 SNS 계정
        int existing = signUp("existing", false, "400 days");

        assertThat(cleanup.run()).isTrue();

        assertThat(ids("users")).containsExactly(recent, verified, existing);
        for (String table : List.of("auth_identities", "email_verifications", "password_resets")) {
            assertThat(db.sql("SELECT DISTINCT user_id FROM " + table + " ORDER BY user_id").query(Integer.class).list())
                    .as(table).containsExactly(recent, verified, existing);
        }
        // 같은 이메일과 아이디로 다시 가입 가능
        assertThat(api.post("/auth/signup", Map.of(
                "username", "abandoned", "email", "abandoned@example.com", "password", PASSWORD)).status()).isEqualTo(201);
    }

    // 미인증 계정에는 세션이 없어야 하므로, 있으면 예상하지 못한 상태로 보고 삭제하지 않음
    @Test
    void 세션이_있는_계정은_일부도_삭제하지_않고_다음_계정을_계속_삭제(CapturedOutput output) {
        int unexpected = signUp("unexpected", true, "8 days");
        createRefreshToken(unexpected, UUID.randomUUID(), Duration.ofDays(-1), false);
        signUp("abandoned", true, "8 days");

        assertThat(cleanup.run()).isFalse();

        assertThat(ids("users")).containsExactly(unexpected);
        assertThat(count("auth_identities")).isEqualTo(1);
        assertThat(count("email_verifications")).isEqualTo(1);
        assertThat(count("password_resets")).isEqualTo(1);
        assertThat(output)
                .contains("Unverified account cleanup failed: user " + unexpected + " (DataIntegrityViolationException)")
                .doesNotContain("@example.com");
    }

    @Test
    void 대상을_조회하지_못하면_실패를_알림(CapturedOutput output) {
        signUp("abandoned", true, "8 days");
        db.sql("ALTER TABLE users RENAME COLUMN created_at TO renamed").update();
        try {
            assertThat(cleanup.run()).isFalse();
        } finally {
            db.sql("ALTER TABLE users RENAME COLUMN renamed TO created_at").update();
        }

        assertThat(count("users")).isEqualTo(1);
        assertThat(output).contains("Unverified account cleanup failed: lookup (");
    }

    @Test
    void 인증을_처리하고_있는_계정은_기다리지_않고_건너뜀() {
        int userId = signUp("late", true, "8 days");

        Boolean succeeded = transaction.execute(status -> {
            db.sql("UPDATE users SET email_verified_at = now() WHERE id = ?").param(userId).update();
            return CompletableFuture.supplyAsync(() -> cleanup.run()).orTimeout(5, TimeUnit.SECONDS).join();
        });

        assertThat(succeeded).isTrue();
        assertThat(cleanup.run()).isTrue();
        assertThat(ids("users")).containsExactly(userId);
        assertThat(count("auth_identities")).isEqualTo(1);
    }

    @Test
    void 대상으로_조회한_뒤에_인증한_계정은_유지() {
        int userId = signUp("late", true, "8 days");
        db.sql("UPDATE users SET email_verified_at = now()").update();

        cleanup.deleteAccount(userId, OffsetDateTime.now().minusDays(7));

        assertThat(ids("users")).containsExactly(userId);
        assertThat(count("email_verifications")).isEqualTo(1);
    }

    private int signUp(String username, boolean verificationRequired, String age) {
        int userId = createAccount(username, verificationRequired, age);
        db.sql("INSERT INTO auth_identities (user_id, provider, provider_uid) VALUES (?, 'local', ?)")
                .params(userId, username + "@example.com").update();
        createToken("email_verifications", userId, Duration.ofHours(-1));
        createToken("password_resets", userId, Duration.ofHours(-1));
        return userId;
    }

    private int createAccount(String username, boolean verificationRequired, String age) {
        return db.sql("""
                INSERT INTO users (username, email, password_hash, email_verification_required, created_at)
                VALUES (?, ?, 'hash', ?, now() - CAST(? AS interval)) RETURNING id
                """).params(username, username + "@example.com", verificationRequired, age).query(Integer.class).single();
    }

    private int createToken(String table, int userId, Duration expiredFor) {
        String hash = UUID.randomUUID().toString();
        String expiresAt = "now() - make_interval(secs => " + expiredFor.toSeconds() + ")";
        String sql = switch (table) {
            case "oauth_states" -> "INSERT INTO oauth_states (provider, state_hash, code_verifier, used, expires_at) VALUES ('google', ?, 'v', false, ";
            case "oauth_codes" -> "INSERT INTO oauth_codes (user_id, code_hash, used, expires_at) VALUES (" + userId + ", ?, false, ";
            default -> "INSERT INTO " + table + " (user_id, token_hash, used, expires_at) VALUES (" + userId + ", ?, false, ";
        };
        return db.sql(sql + expiresAt + ") RETURNING id").param(hash).query(Integer.class).single();
    }

    private void createRefreshToken(int userId, UUID chain, Duration expiredFor, boolean revoked) {
        db.sql("""
                INSERT INTO refresh_tokens (user_id, token_hash, chain_id, revoked, expires_at)
                VALUES (?, ?, ?, ?, now() - make_interval(secs => ?))
                """).params(userId, UUID.randomUUID().toString(), chain, revoked, expiredFor.toSeconds()).update();
    }

    private List<Integer> ids(String table) {
        return db.sql("SELECT id FROM " + table + " ORDER BY id").query(Integer.class).list();
    }
}
