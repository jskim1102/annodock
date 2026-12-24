package ai.deepi.auth.oauth;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.support.ApiClient.Response;
import org.junit.jupiter.api.Test;
import org.springframework.test.context.TestPropertySource;

/** 한글이 있는 접속 주소와 음수 수명 */
@TestPropertySource(properties = {
    "env.OAUTH_REDIRECT_BASE=https://example.org/한글",
    "env.ALLOWED_REDIRECT_URIS=https://example.org/한글/auth/callback",
    "env.OAUTH_STATE_TTL=-1",
})
class OAuthUnusualSettingsTest extends OAuthApiTest {

    @Test
    void 이동_주소의_한글은_인코딩() {
        googleProfile("c", "g-1", null, false);
        Attempt attempt = start("google");
        db.sql("UPDATE oauth_states SET expires_at = now() + interval '1 minute'").update();

        Response response = callback(attempt, "c");

        assertThat(response.status()).isEqualTo(302);
        assertThat(response.header("Location"))
                .matches("https://example\\.org/%ED%95%9C%EA%B8%80/auth/callback\\?code=[A-Za-z0-9_-]{43}");
    }

    // 음수를 그대로 전달하면 Spring이 Max-Age를 생략하여 브라우저를 닫을 때까지 남음
    @Test
    void 수명이_음수이면_state와_nonce_쿠키_모두_즉시_만료() {
        assertThat(api.get("/auth/oauth/google/authorize").cookies().getFirst()).contains("; Max-Age=0;");
        assertThat(db.sql("SELECT expires_at < now() FROM oauth_states").query(Boolean.class).single()).isTrue();
    }
}
