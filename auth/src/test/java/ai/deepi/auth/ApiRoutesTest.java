package ai.deepi.auth;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.support.ApiClient.Response;
import ai.deepi.auth.support.IntegrationTest;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

class ApiRoutesTest extends IntegrationTest {

    @ParameterizedTest
    @CsvSource({
        "GET, /.well-known/jwks.json", "GET, /auth/health", "GET, /auth/me", "GET, /auth/verify",
        "GET, /auth/oauth/google/authorize", "GET, /auth/oauth/google/callback",
        "POST, /auth/signup", "POST, /auth/login", "POST, /auth/logout", "POST, /auth/token/refresh",
        "POST, /auth/email/verify", "POST, /auth/email/verify/resend", "POST, /auth/username/find",
        "POST, /auth/password/reset-request", "POST, /auth/password/reset", "POST, /auth/oauth/exchange",
    })
    void API_16개는_정해진_메서드만_허용(String allowed, String path) {
        for (String method : new String[] {"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"}) {
            Response response = api.send(method, path, null);

            if (method.equals(allowed)) {
                assertThat(response.status()).as(method).isNotIn(404, 405, 500);
            } else {
                assertThat(response.status()).as(method).isEqualTo(405);
                assertThat(response.header("Allow")).as(method).isEqualTo(allowed);
            }
        }
        assertThat(api.send("OPTIONS", path, null).status()).isEqualTo(200);
        // GET 한 번만 실행됨
        assertThat(count("oauth_states")).isEqualTo(path.endsWith("/authorize") ? 1 : 0);
    }
}
