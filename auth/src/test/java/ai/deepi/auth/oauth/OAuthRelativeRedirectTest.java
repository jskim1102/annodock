package ai.deepi.auth.oauth;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.support.ApiClient.Response;
import ai.deepi.auth.support.TestServices;
import java.net.InetAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.OffsetDateTime;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.test.context.TestPropertySource;

/** OAUTH_REDIRECT_BASE가 없는 배포. 제공자의 콜백은 요청 주소로, 로그인 완료 후 이동은 상대 경로로 처리 */
@TestPropertySource(properties = {
    "env.OAUTH_REDIRECT_BASE=",
    "env.ALLOWED_REDIRECT_URIS=/auth/callback",
    "env.FORWARDED_ALLOW_IPS=127.0.0.1",
    "env.KAKAO_SCOPE=account_email ~*'()",
    "env.GOOGLE_SCOPE=",
    "env.OAUTH_STATE_TTL=123",
    "env.OAUTH_CODE_TTL=75",
    "env.COOKIE_SECURE=False",
})
class OAuthRelativeRedirectTest extends OAuthApiTest {

    @ParameterizedTest
    @CsvSource({"http, http", "https, https", "ftp, http"})
    void 콜백_주소는_요청의_scheme과_Host로_구성(String forwarded, String scheme) {
        String location = api.get("/auth/oauth/google/authorize", "X-Forwarded-Proto", forwarded, "X-Forwarded-Host", "evil.example")
                .header("Location");

        assertThat(location).contains("&redirect_uri=" + scheme + "%3A%2F%2F127.0.0.1%3A" + api.port()
                + "%2Fauth%2Foauth%2Fgoogle%2Fcallback&");
    }

    @Test
    void 로그인하면_상대_경로로_이동하고_제공자에는_시작할_때와_같은_콜백_주소_전달() {
        googleProfile("c", "g-1", null, false);

        Response response = login("google", "c");

        assertThat(response.status()).isEqualTo(302);
        assertThat(response.cookies().getFirst().split("; ")).contains("Max-Age=75").doesNotContain("Secure");
        assertThat(response.header("Location")).matches("/auth/callback\\?code=[A-Za-z0-9_-]{43}");
        assertThat(TestServices.PROVIDERS.requests().getFirst().body())
                .contains("redirect_uri=http%3A%2F%2F127.0.0.1%3A" + api.port() + "%2Fauth%2Foauth%2Fgoogle%2Fcallback");
    }

    @Test
    void scope는_환경변수로_바꾸고_비우면_생략() {
        assertThat(api.get("/auth/oauth/kakao/authorize").header("Location"))
                .endsWith("&code_challenge_method=S256&scope=account_email+~%2A%27%28%29&prompt=login");
        assertThat(api.get("/auth/oauth/google/authorize").header("Location"))
                .endsWith("&code_challenge_method=S256&prompt=select_account");
    }

    @Test
    void state의_수명과_쿠키의_Secure는_설정을_따름() {
        Instant before = Instant.now().minusMillis(1);
        assertThat(api.get("/auth/oauth/google/authorize").cookies().getFirst().split("; "))
                .contains("Max-Age=123").doesNotContain("Secure");
        assertThat(db.sql("SELECT expires_at FROM oauth_states").query(OffsetDateTime.class).single().toInstant())
                .isBetween(before.plusSeconds(123), Instant.now().plusSeconds(123));
    }

    @Test
    void Host가_없는_요청의_콜백_주소는_서버의_주소로_구성() throws Exception {
        try (Socket socket = new Socket(InetAddress.getLoopbackAddress(), api.port())) {
            socket.getOutputStream().write("GET /auth/oauth/google/authorize HTTP/1.0\r\n\r\n".getBytes(StandardCharsets.US_ASCII));

            assertThat(new String(socket.getInputStream().readAllBytes(), StandardCharsets.UTF_8))
                    .contains("&redirect_uri=http%3A%2F%2F127.0.0.1%3A" + api.port() + "%2Fauth%2Foauth%2Fgoogle%2Fcallback&");
        }
    }
}
