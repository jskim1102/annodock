package ai.deepi.auth.oauth;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.support.ApiClient.Response;
import ai.deepi.auth.support.TestServices;
import org.junit.jupiter.api.Test;
import org.springframework.test.context.TestPropertySource;

/** 이동 주소를 허용 목록에 넣지 않은 설정 실수 */
@TestPropertySource(properties = "env.OAUTH_REDIRECT_BASE=http://evil.example.com")
class OAuthDisallowedRedirectTest extends OAuthApiTest {

    @Test
    void state를_소비하거나_제공자와_통신하지_않고_400() {
        Attempt attempt = start("google");

        Response response = callback(attempt, "c");

        assertThat(response.status()).isEqualTo(400);
        assertThat(response.body()).isEqualTo("{\"detail\":\"success redirect not allowed\"}");
        assertThat(db.sql("SELECT used FROM oauth_states").query(Boolean.class).single()).isFalse();
        assertThat(TestServices.PROVIDERS.requests()).isEmpty();
        // 제공자가 알린 오류를 먼저 확인
        assertThat(api.get("/auth/oauth/google/callback").body())
                .isEqualTo("{\"detail\":\"provider error: missing code/state in provider callback\"}");
    }
}
