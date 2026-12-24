package ai.deepi.auth.session;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.support.ApiClient.Response;
import ai.deepi.auth.support.IntegrationTest;
import ai.deepi.auth.support.SecurityEvents;
import ai.deepi.auth.support.TestKeys;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;

@ExtendWith(OutputCaptureExtension.class)
class TokenRefreshApiTest extends IntegrationTest {

    private static final String INVALID = "{\"detail\":\"invalid refresh token\"}";

    @Autowired
    private RefreshTokenService refreshTokens;

    private int userId;
    private String token;

    @BeforeEach
    void createSession() {
        userId = createAccount("sample", "sample@example.com");
        token = refreshTokens.issue(userId);
    }

    @Test
    void 본문의_토큰을_교체하고_쿠키로_전달() {
        Response response = api.post("/auth/token/refresh", Map.of("refresh_token", token));

        assertThat(response.status()).isEqualTo(200);
        assertThat(response.json().propertyNames()).containsExactly("access_token");
        assertThat(response.cookies()).hasSize(2);
        assertThat(response.cookies().get(0).split("; ")).contains("refresh_token=", "Path=/", "Max-Age=0");
        String next = cookieValue(response);
        assertThat(next).isNotEqualTo(token);
        assertThat(api.post("/auth/token/refresh", Map.of("refresh_token", next)).status()).isEqualTo(200);
    }

    @ParameterizedTest
    @CsvSource(quoteCharacter = '`', value = {"\"changed@example.com\", true", "\"changed@example.com\", false", "null, false"})
    void access_token에는_현재_계정_정보가_들어감(String email, boolean verified) {
        db.sql("UPDATE users SET email = ?, email_verified_at = CASE WHEN ? THEN now() END")
                .params(email.equals("null") ? null : email.replace("\"", ""), verified).update();

        Response response = api.post("/auth/token/refresh", Map.of("refresh_token", token));

        assertThat(TestKeys.decode(response.json().get("access_token").stringValue(), 1)).contains(
                "\"sub\":\"" + userId + "\"", "\"email\":" + email, "\"email_verified\":" + verified);
    }

    @ParameterizedTest
    @ValueSource(strings = {"", "{}", "null", "{\"refresh_token\":null}", "{\"refresh_token\":\"\"}"})
    void 본문에_토큰이_없으면_쿠키_사용(String body) {
        Response response = api.post("/auth/token/refresh", body, "Cookie", "refresh_token=" + token);

        assertThat(response.status()).isEqualTo(200);
        assertThat(cookieValue(response)).isNotEqualTo(token);
    }

    @Test
    void 본문의_토큰이_무효여도_쿠키로_다시_시도하지_않음() {
        Response response = api.post(
                "/auth/token/refresh", Map.of("refresh_token", "unknown"), "Cookie", "refresh_token=" + token);

        assertThat(response.status()).isEqualTo(401);
        assertThat(response.body()).isEqualTo(INVALID);
        assertThat(api.post("/auth/token/refresh", Map.of("refresh_token", token)).status()).isEqualTo(200);
    }

    @Test
    void 토큰이_없으면_401() {
        for (Response response : List.of(
                api.post("/auth/token/refresh", "{}"),
                api.post("/auth/token/refresh", "", "Cookie", "refresh_token=\"\""))) {
            assertThat(response.status()).isEqualTo(401);
            assertThat(response.body()).isEqualTo("{\"detail\":\"no refresh token\"}");
            assertThat(response.cookies()).isEmpty();
        }
    }

    @Test
    void 재사용하면_세션_전체를_폐기하고_한_번만_기록(CapturedOutput output) {
        String next = cookieValue(api.post("/auth/token/refresh", Map.of("refresh_token", token)));

        for (String presented : List.of(token, token, next)) {
            Response response = api.post("/auth/token/refresh", Map.of("refresh_token", presented));

            assertThat(response.status()).isEqualTo(401);
            assertThat(response.body()).isEqualTo(INVALID);
            assertThat(response.cookies()).isEmpty();
        }
        assertThat(SecurityEvents.in(output)).containsExactly("refresh_reuse " + userId);
    }

    @Test
    void 등록되지_않았거나_만료된_토큰은_401이며_기록하지_않음(CapturedOutput output) {
        db.sql("UPDATE refresh_tokens SET expires_at = now()").update();

        for (String presented : List.of("unknown", token)) {
            assertThat(api.post("/auth/token/refresh", Map.of("refresh_token", presented)).body()).isEqualTo(INVALID);
        }
        assertThat(SecurityEvents.in(output)).isEmpty();
    }

    private static String cookieValue(Response response) {
        return response.cookies().get(1).replaceFirst("refresh_token=([^;]+);.*", "$1");
    }
}
