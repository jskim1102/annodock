package ai.deepi.auth.session;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.startsWith;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.only;
import static org.mockito.Mockito.verify;

import ai.deepi.auth.support.ApiClient.Response;
import ai.deepi.auth.support.DatabaseFault;
import ai.deepi.auth.support.IntegrationTest;
import ai.deepi.auth.support.SecurityEvents;
import ai.deepi.auth.support.TestKeys;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.function.IntConsumer;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

@ExtendWith(OutputCaptureExtension.class)
class LoginApiTest extends IntegrationTest {

    private static final String INVALID_CREDENTIALS = "{\"detail\":\"invalid credentials\"}";
    private static final String INVALID_VERIFICATION = "{\"detail\":\"invalid or expired verification token\"}";
    private static final String NOT_VERIFIED =
            "{\"detail\":{\"code\":\"email_not_verified\",\"message\":\"email verification required\"}}";

    private int userId;

    @BeforeEach
    void createOwner() {
        userId = createAccount("sample", "Sample@example.com");
    }

    @ParameterizedTest
    @ValueSource(strings = {"sample", "Sample@example.com"})
    void 아이디나_이메일로_로그인(String identifier, CapturedOutput output) {
        Response response = login(identifier, PASSWORD);

        assertThat(response.status()).isEqualTo(200);
        assertThat(response.json().propertyNames()).containsExactly("access_token");
        JsonNode claims = claims(response);
        assertThat(claims.get("sub").stringValue()).isEqualTo(String.valueOf(userId));
        assertThat(claims.get("email").stringValue()).isEqualTo("Sample@example.com");
        assertThat(claims.get("email_verified").booleanValue()).isFalse();
        assertThat(SecurityEvents.in(output)).isEmpty();
    }

    @Test
    void 이메일이_없는_계정은_아이디로_로그인() {
        db.sql("UPDATE users SET email = NULL").update();

        JsonNode claims = claims(login("sample", PASSWORD));

        assertThat(claims.get("email").isNull()).isTrue();
        assertThat(claims.get("email_verified").booleanValue()).isFalse();
    }

    @Test
    void refresh_token은_쿠키로만_전달하고_이전_버전의_쿠키를_삭제() {
        Response response = login("sample", PASSWORD);

        assertThat(response.cookies()).hasSize(2);
        assertThat(response.cookies().get(0).split("; "))
                .contains("refresh_token=", "Path=/", "Max-Age=0", "SameSite=lax").doesNotContain("HttpOnly", "Secure");
        assertThat(response.cookies().get(1).replaceFirst("=[A-Za-z0-9_-]{43};", "=TOKEN;").split("; "))
                .containsExactlyInAnyOrder("refresh_token=TOKEN", "Path=/auth", "HttpOnly", "SameSite=lax", "Secure");
        assertThat(count("refresh_tokens")).isEqualTo(1);
    }

    @Test
    void 로그인마다_별개의_세션() {
        login("sample", PASSWORD);
        login("sample", PASSWORD);

        assertThat(db.sql("SELECT count(DISTINCT chain_id) FROM refresh_tokens WHERE NOT revoked").query(Integer.class).single())
                .isEqualTo(2);
    }

    @Test
    void 골뱅이가_있으면_이메일로만_조회() {
        db.sql("UPDATE users SET password_hash = NULL").update();
        // 아이디에 '@'를 허용하던 시기의 계정
        createAccount("Sample@example.com", "legacy@example.com");

        assertThat(login("Sample@example.com", PASSWORD).status()).isEqualTo(401);
    }

    @Test
    void 이메일은_정규화하지_않고_그대로_비교() {
        assertThat(login("sample@example.com", PASSWORD).status()).isEqualTo(401);
        assertThat(login("Sample@EXAMPLE.com", PASSWORD).status()).isEqualTo(401);
    }

    @Test
    void 계정이_없거나_비밀번호가_틀려도_같은_401이며_번호만_다르게_기록(CapturedOutput output) {
        int snsOnly = createUser("sns@example.com");

        List<Response> responses = List.of(
                login("sample", "wrong-pass-123"),
                login("nobody@example.com", PASSWORD),
                login("nobody", PASSWORD),
                login("sns@example.com", PASSWORD),
                login("sam\0ple", PASSWORD),
                login("sam\0ple@example.com", PASSWORD),
                login("sample", "p".repeat(4097)));

        assertThat(responses).allSatisfy(response -> {
            assertThat(response.status()).isEqualTo(401);
            assertThat(response.body()).isEqualTo(INVALID_CREDENTIALS);
            assertThat(response.cookies()).isEmpty();
        });
        assertThat(SecurityEvents.in(output)).containsExactly(
                "login_failed " + userId, "login_failed null", "login_failed null", "login_failed " + snsOnly,
                "login_failed null", "login_failed null", "login_failed " + userId);
        assertThat(output).doesNotContain("nobody", "Sample@example.com", "wrong-pass-123");
        assertThat(count("refresh_tokens")).isZero();
    }

    @ParameterizedTest
    @ValueSource(strings = {"nobody", "sns@example.com", "sample"})
    void 로그인_실패는_계정과_비밀번호_유무에_관계없이_같은_강도로_한_번만_검증(String identifier) {
        createUser("sns@example.com");
        clearInvocations(passwordHasher);

        // 대체 해시와 일치해도 비밀번호가 없는 계정에는 로그인할 수 없음
        assertThat(login(identifier, "dummy-password").status()).isEqualTo(401);
        verify(passwordHasher, only()).matches(eq("dummy-password"), startsWith("$argon2id$v=19$m=65536,t=3,p=4$"));
    }

    @Test
    void 필드_오류() {
        assertThat(errors(api.post("/auth/login", "{}")))
                .containsExactly("missing|identifier", "missing|password");
        assertThat(errors(api.post("/auth/login", Map.of("identifier", "", "password", "", "verification_token", 1))))
                .containsExactly("string_too_short|identifier", "string_too_short|password", "string_type|verification_token");
    }

    @ParameterizedTest
    @ValueSource(strings = {"sample", "Sample@example.com"})
    void 신규_계정은_이메일을_인증하기_전에_로그인_불가(String identifier, CapturedOutput output) {
        requireVerification();

        for (String token : new String[] {null, ""}) {
            Response response = login(identifier, PASSWORD, token);

            assertThat(response.status()).isEqualTo(403);
            assertThat(response.body()).isEqualTo(NOT_VERIFIED);
            assertThat(response.cookies()).isEmpty();
        }
        // 비밀번호는 맞았으므로 로그인 실패로 기록하지 않음
        assertThat(SecurityEvents.in(output)).isEmpty();
        assertThat(count("refresh_tokens")).isZero();
    }

    @Test
    void 비밀번호가_틀리면_인증_여부를_알리지_않고_토큰도_소비하지_않음() {
        requireVerification();
        String token = createVerification(userId);

        assertThat(login("sample", "wrong-password").body()).isEqualTo(INVALID_CREDENTIALS);
        assertThat(login("sample", "wrong-password", token).body()).isEqualTo(INVALID_CREDENTIALS);

        assertUnverified();
    }

    @Test
    void 인증_메일의_토큰을_함께_보내면_인증하고_로그인() {
        requireVerification();
        String token = createVerification(userId);

        Response response = login("sample", PASSWORD, token);

        assertThat(response.status()).isEqualTo(200);
        assertThat(claims(response).get("email_verified").booleanValue()).isTrue();
        assertThat(db.sql("SELECT used FROM email_verifications").query(Boolean.class).single()).isTrue();
        // 인증한 뒤에는 토큰이 없거나 이미 사용했어도 로그인 가능
        assertThat(login("sample", PASSWORD).status()).isEqualTo(200);
        assertThat(login("sample", PASSWORD, token).status()).isEqualTo(200);
    }

    @Test
    void 정책_도입_전의_미인증_계정은_토큰_없이_로그인하고_토큰으로_인증() {
        String token = createVerification(userId);

        assertThat(login("sample", PASSWORD).status()).isEqualTo(200);
        assertThat(claims(login("sample", PASSWORD, token)).get("email_verified").booleanValue()).isTrue();
    }

    @ParameterizedTest
    @CsvSource({"true, unknown", "true, expired", "true, other", "false, unknown", "false, expired", "false, other"})
    void 사용할_수_없는_인증_토큰이면_미인증_계정은_400(boolean required, String problem) {
        db.sql("UPDATE users SET email_verification_required = ?").param(required).update();
        String token = createVerification(problem.equals("other") ? createUser("other@example.com") : userId);
        if (problem.equals("expired")) {
            db.sql("UPDATE email_verifications SET expires_at = now()").update();
        }

        Response response = login("sample", PASSWORD, problem.equals("unknown") ? "unknown" : token);

        assertThat(response.status()).isEqualTo(400);
        assertThat(response.body()).isEqualTo(INVALID_VERIFICATION);
        assertThat(response.cookies()).isEmpty();
        assertUnverified();
    }

    @ParameterizedTest
    @CsvSource({"40P01, 1, 200", "40P01, 2, 400", "40001, 1, 200", "40001, 2, 400", "XX000, 1, 500"})
    void 인증_토큰_소비가_락_경쟁에서_지면_한_번_재시도(String sqlState, int times, int status) {
        requireVerification();
        String token = createVerification(userId);

        try (DatabaseFault _ = DatabaseFault.on(db, "UPDATE", "email_verifications", sqlState, times)) {
            assertThat(login("sample", PASSWORD, token).status()).isEqualTo(status);
        }

        assertThat(login("sample", PASSWORD, token).status()).isEqualTo(200);
    }

    @Test
    void 비밀번호를_확인하는_동안_비밀번호가_바뀌면_거부(CapturedOutput output) {
        assertRefusedAfter(id -> db.sql("UPDATE users SET password_hash = 'changed' WHERE id = ?").param(id).update());

        assertThat(SecurityEvents.in(output)).containsExactly("login_failed " + userId);
    }

    @Test
    void 비밀번호를_확인하는_동안_계정이_삭제되면_거부(CapturedOutput output) {
        assertRefusedAfter(id -> db.sql("DELETE FROM users WHERE id = ?").param(id).update());

        assertThat(SecurityEvents.in(output)).containsExactly("login_failed " + userId);
    }

    @Test
    void 비밀번호_계산_중에는_DB_연결을_사용하지_않음() {
        List<Integer> connections = new ArrayList<>();
        doAnswer(call -> {
            connections.add(activeConnections());
            return call.callRealMethod();
        }).when(passwordHasher).matches(any(), any());

        login("sample", PASSWORD);

        assertThat(connections).containsExactly(0);
    }

    @Test
    void 세션_저장에_실패하면_쿠키_없이_500() {
        try (DatabaseFault _ = DatabaseFault.on(db, "INSERT", "refresh_tokens", "XX000", 1)) {
            Response response = login("sample", PASSWORD);

            assertThat(response.status()).isEqualTo(500);
            assertThat(response.cookies()).isEmpty();
        }
    }

    /** 로그인이 users 행을 다시 조회할 때 커밋되지 않은 변경을 기다리게 함 */
    private void assertRefusedAfter(IntConsumer change) {
        CompletableFuture<Response> login = transaction.execute(status -> {
            change.accept(userId);
            CompletableFuture<Response> request = CompletableFuture.supplyAsync(() -> login("sample", PASSWORD));
            awaitBlockedConnection();
            return request;
        });

        assertThat(login.join().status()).isEqualTo(401);
        assertThat(login.join().body()).isEqualTo(INVALID_CREDENTIALS);
        assertThat(count("refresh_tokens")).isZero();
    }

    private void requireVerification() {
        db.sql("UPDATE users SET email_verification_required = true").update();
    }

    private void assertUnverified() {
        assertThat(db.sql("SELECT bool_or(used) FROM email_verifications").query(Boolean.class).single()).isFalse();
        assertThat(db.sql("SELECT count(email_verified_at) FROM users").query(Integer.class).single()).isZero();
        assertThat(count("refresh_tokens")).isZero();
    }

    private Response login(String identifier, String password) {
        return api.post("/auth/login", Map.of("identifier", identifier, "password", password));
    }

    private Response login(String identifier, String password, String verificationToken) {
        Map<String, String> body = new HashMap<>(Map.of("identifier", identifier, "password", password));
        body.put("verification_token", verificationToken);
        return api.post("/auth/login", body);
    }

    private static JsonNode claims(Response response) {
        return new JsonMapper().readTree(TestKeys.decode(response.json().get("access_token").stringValue(), 1));
    }

    private static List<String> errors(Response response) {
        assertThat(response.status()).isEqualTo(422);
        return response.json().get("detail").valueStream()
                .map(error -> error.get("type").stringValue() + "|" + error.at("/loc/1").stringValue()).toList();
    }
}
