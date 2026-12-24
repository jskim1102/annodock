package ai.deepi.auth.signup;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.within;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;

import ai.deepi.auth.common.security.SecureTokens;
import ai.deepi.auth.support.ApiClient.Response;
import ai.deepi.auth.support.DatabaseFault;
import ai.deepi.auth.support.IntegrationTest;
import ai.deepi.auth.support.StubServer.Reply;
import ai.deepi.auth.support.TestServices;
import jakarta.mail.Message.RecipientType;
import jakarta.mail.internet.MimeMessage;
import java.time.Duration;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

class SignupApiTest extends IntegrationTest {

    private static final String ALREADY_REGISTERED = "{\"detail\":\"email or username already registered\"}";

    private record Verification(int userId, String tokenHash, OffsetDateTime expiresAt, boolean used) {}

    @Test
    void 가입하면_정규화한_이메일로_인증이_필요한_계정을_저장() {
        Response response = signup("alice", "Alice@Example.COM", PASSWORD);

        assertThat(response.status()).isEqualTo(201);
        int id = db.sql("SELECT id FROM users").query(Integer.class).single();
        assertThat(response.body())
                .isEqualTo("{\"id\":" + id + ",\"email\":\"Alice@example.com\",\"username\":\"alice\"}");
        assertThat(response.cookies()).isEmpty();
        assertThat(db.sql("SELECT email, username, email_verified_at, email_verification_required FROM users").query().singleRow())
                .containsEntry("email", "Alice@example.com").containsEntry("username", "alice")
                .containsEntry("email_verified_at", null).containsEntry("email_verification_required", true);
        assertThat(db.sql("SELECT user_id, provider, provider_uid, email FROM auth_identities").query().singleRow())
                .containsEntry("user_id", id).containsEntry("provider", "local")
                .containsEntry("provider_uid", "Alice@example.com").containsEntry("email", null);
    }

    @Test
    void 비밀번호는_v1_4_0과_같은_형식의_해시로_저장() {
        signup("alice", "alice@example.com", PASSWORD);

        String hash = db.sql("SELECT password_hash FROM users").query(String.class).single();
        assertThat(hash).startsWith("$argon2id$v=19$m=65536,t=3,p=4$");
        assertThat(passwordHasher.matches(PASSWORD, hash)).isTrue();
    }

    @Test
    void 인증_메일의_토큰은_24시간_동안_유효하고_해시만_저장() throws Exception {
        signup("alice", "alice@example.com", PASSWORD);

        MimeMessage mail = awaitMail(1);
        assertThat(mail.getRecipients(RecipientType.TO)[0]).hasToString("alice@example.com");
        Verification saved = db.sql("SELECT * FROM email_verifications").query(Verification.class).single();
        assertThat(saved.userId()).isEqualTo(db.sql("SELECT id FROM users").query(Integer.class).single());
        assertThat(saved.tokenHash()).isEqualTo(SecureTokens.sha256Hex(tokenIn(mail, "/verify-email")));
        assertThat(saved.used()).isFalse();
        assertThat(saved.expiresAt().toInstant())
                .isCloseTo(Instant.now().plus(Duration.ofHours(24)), within(1, ChronoUnit.MINUTES));
    }

    // 마지막은 이메일과 아이디가 서로 다른 계정과 겹치는 경우
    @ParameterizedTest
    @CsvSource({"new-user, first@example.com", "first, new@example.com", "second, first@example.com"})
    void 이미_사용_중인_이메일이나_아이디는_비밀번호를_확인하기_전에_409(String username, String email) {
        createAccount("first", "first@example.com");
        createAccount("second", "second@example.com");

        Response response = signup(username, email, PASSWORD);

        assertThat(response.status()).isEqualTo(409);
        assertThat(response.body()).isEqualTo(ALREADY_REGISTERED);
        assertThat(TestServices.BREACHED_PASSWORDS.requests()).isEmpty();
        verify(passwordHasher, never()).hash(any());
        verify(mailer, never()).sendVerification(any(), any());
    }

    @Test
    void 이메일의_로컬_파트는_대소문자를_구분() {
        createAccount("first", "first@example.com");

        assertThat(signup("other", "First@example.com", PASSWORD).status()).isEqualTo(201);
    }

    @Test
    void 확인과_저장_사이에_같은_이메일이_먼저_가입되면_409() {
        CompletableFuture<Response> signup = transaction.execute(status -> {
            createAccount("winner", "alice@example.com");
            CompletableFuture<Response> request =
                    CompletableFuture.supplyAsync(() -> signup("alice", "alice@example.com", PASSWORD));
            awaitBlockedConnection();
            return request;
        });

        assertThat(signup.join().status()).isEqualTo(409);
        assertThat(signup.join().body()).isEqualTo(ALREADY_REGISTERED);
        assertThat(count("users")).isEqualTo(1);
        assertThat(count("auth_identities") + count("email_verifications")).isZero();
        verify(mailer, never()).sendVerification(any(), any());
    }

    @Test
    void 저장에_실패하면_계정을_남기지_않음() {
        try (DatabaseFault _ = DatabaseFault.on(db, "INSERT", "email_verifications", "XX000", 1)) {
            assertThat(signup("alice", "alice@example.com", PASSWORD).status()).isEqualTo(500);
        }

        assertThat(count("users") + count("auth_identities")).isZero();
        verify(mailer, never()).sendVerification(any(), any());
        assertThat(signup("alice", "alice@example.com", PASSWORD).status()).isEqualTo(201);
    }

    @Test
    void 유출된_비밀번호는_거부하고_다른_비밀번호로_다시_가입_가능() {
        // SHA-1("leaked-pass-1")의 6번째 글자부터
        String suffix = "8F257A32E3CB8063782C65C49C37584CF7B";
        TestServices.BREACHED_PASSWORDS.reply(request -> Reply.of(200, suffix + ":3"));

        Response rejected = signup("alice", "alice@example.com", "leaked-pass-1");

        assertThat(rejected.status()).isEqualTo(422);
        assertThat(rejected.body()).isEqualTo(
                "{\"detail\":{\"code\":\"password_breached\",\"message\":\"password found in a known data breach\"}}");
        assertThat(signup("alice", "alice@example.com", PASSWORD).status()).isEqualTo(201);
    }

    @ParameterizedTest
    @CsvSource({"xx-sample-user-1", "my.Mailbox.Name.9"})
    void 아이디나_이메일을_포함한_비밀번호_거부(String password) {
        Response response = signup("sample-user", "mailbox.name@example.com", password);

        assertThat(response.status()).isEqualTo(422);
        assertThat(response.body()).isEqualTo("{\"detail\":{\"code\":\"password_contains_identity\","
                + "\"message\":\"password must not contain username or email\"}}");
    }

    @Test
    void 외부_조회와_비밀번호_계산_중에는_DB_연결을_사용하지_않음() {
        List<Integer> connections = new CopyOnWriteArrayList<>();
        TestServices.BREACHED_PASSWORDS.reply(request -> {
            connections.add(activeConnections());
            return Reply.of(200, "");
        });
        doAnswer(call -> {
            connections.add(activeConnections());
            return call.callRealMethod();
        }).when(passwordHasher).hash(any());

        assertThat(signup("alice", "alice@example.com", PASSWORD).status()).isEqualTo(201);

        assertThat(connections).containsExactly(0, 0);
    }

    @Test
    void 필드_오류를_모두_반환() {
        assertThat(errors(api.post("/auth/signup", "{}"))).containsExactly(
                "missing|username|Field required", "missing|email|Field required", "missing|password|Field required");
        assertThat(errors(signup("ab", "not-an-email", "short"))).containsExactly(
                "string_too_short|username|String should have at least 3 characters",
                "value_error|email|value is not a valid email address: The email address is not valid.",
                "string_too_short|password|String should have at least 8 characters");
        assertThat(errors(signup("a".repeat(65), "a@b@example.com", "p".repeat(129)))).containsExactly(
                "string_too_long|username|String should have at most 64 characters",
                "value_error|email|value is not a valid email address: The email address is not valid.",
                "string_too_long|password|String should have at most 128 characters");
    }

    @Test
    void 아이디에_사용할_수_없는_문자() {
        assertThat(errors(signup("sample@example.com", "alice@example.com", PASSWORD)))
                .containsExactly("string_pattern_mismatch|username|String should match pattern '^[^@]+$'");
        assertThat(errors(signup("ali\0ce", "alice@example.com", PASSWORD)))
                .containsExactly("value_error|username|Value error, username must not contain NUL characters");
    }

    @Test
    void 길이의_경계값_허용() {
        assertThat(signup("abc", "a@example.com", "p".repeat(8)).status()).isEqualTo(201);
        assertThat(signup("😀".repeat(64), "b@example.com", "비".repeat(128)).status()).isEqualTo(201);
    }

    private Response signup(String username, String email, String password) {
        return api.post("/auth/signup", Map.of("username", username, "email", email, "password", password));
    }

    private static List<String> errors(Response response) {
        assertThat(response.status()).isEqualTo(422);
        List<String> errors = new ArrayList<>();
        response.json().get("detail").forEach(error -> errors.add(error.get("type").stringValue()
                + "|" + error.at("/loc/1").stringValue() + "|" + error.get("msg").stringValue()));
        return errors;
    }
}
