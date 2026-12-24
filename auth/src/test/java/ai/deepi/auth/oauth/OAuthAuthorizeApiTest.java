package ai.deepi.auth.oauth;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.within;

import ai.deepi.auth.common.security.SecureTokens;
import ai.deepi.auth.support.ApiClient.Response;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Duration;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.temporal.ChronoUnit;
import java.util.Base64;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;

class OAuthAuthorizeApiTest extends OAuthApiTest {

    private static final String COMMON = "?response_type=code&client_id=%1$s-id"
            + "&redirect_uri=http%%3A%%2F%%2Flocalhost%%3A5176%%2Fauth%%2Foauth%%2F%1$s%%2Fcallback"
            + "&state=STATE&code_challenge=CHALLENGE&code_challenge_method=S256";

    private record State(String stateHash, String browserHash, String codeVerifier, String provider,
            OffsetDateTime expiresAt, boolean used) {}

    // 다른 계정으로 로그인할 수 있도록 계정 선택이나 재로그인을 요청
    @ParameterizedTest
    @CsvSource({
        "naver, https://nid.naver.com/oauth2.0/authorize, &scope=name+email&auth_type=reauthenticate",
        "kakao, https://kauth.kakao.com/oauth/authorize, &prompt=login",
        "google, https://accounts.google.com/o/oauth2/v2/auth, &scope=openid+email+profile&prompt=select_account",
        "github, https://github.com/login/oauth/authorize, &scope=read%3Auser+user%3Aemail&prompt=select_account",
    })
    void 제공자의_동의_화면으로_이동(String provider, String url, String parameters) {
        Response response = api.get("/auth/oauth/" + provider + "/authorize");

        assertThat(response.status()).isEqualTo(302);
        assertThat(response.body()).isEmpty();
        assertThat(response.header("Location")
                .replaceFirst("([?&]state=)[A-Za-z0-9_-]{43}&", "$1STATE&")
                .replaceFirst("(&code_challenge=)[A-Za-z0-9_-]{43}&", "$1CHALLENGE&"))
                .isEqualTo(url + COMMON.formatted(provider) + parameters);
    }

    @Test
    void state와_nonce는_해시로_저장하고_verifier는_동의_화면의_challenge와_대응() throws Exception {
        Response response = api.get("/auth/oauth/google/authorize");

        String location = response.header("Location");
        String nonce = match("^oauth_browser_nonce=([A-Za-z0-9_-]{43});", response.cookies().getFirst());
        State state = db.sql("SELECT state_hash, browser_hash, code_verifier, provider, expires_at, used FROM oauth_states")
                .query(State.class).single();
        assertThat(state.stateHash()).isEqualTo(SecureTokens.sha256Hex(match("[?&]state=([^&]+)", location)));
        assertThat(state.browserHash()).isEqualTo(SecureTokens.sha256Hex(nonce));
        assertThat(state.codeVerifier()).matches("[A-Za-z0-9_-]{86}");
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(state.codeVerifier().getBytes(StandardCharsets.US_ASCII));
        assertThat(match("code_challenge=([^&]+)", location))
                .isEqualTo(Base64.getUrlEncoder().withoutPadding().encodeToString(digest));
        assertThat(state.provider()).isEqualTo("google");
        assertThat(state.used()).isFalse();
        assertThat(state.expiresAt().toInstant())
                .isCloseTo(Instant.now().plus(Duration.ofMinutes(10)), within(10, ChronoUnit.SECONDS));
    }

    @Test
    void nonce_쿠키는_SNS_로그인_경로에만_전송() {
        Response response = api.get("/auth/oauth/google/authorize");

        assertThat(response.cookies()).hasSize(1);
        assertThat(response.cookies().getFirst().replaceFirst("=[A-Za-z0-9_-]{43};", "=NONCE;").split("; "))
                .filteredOn(part -> !part.startsWith("Expires="))
                .containsExactlyInAnyOrder(
                        "oauth_browser_nonce=NONCE", "HttpOnly", "Max-Age=600", "Path=/auth/oauth", "SameSite=lax", "Secure");
    }

    // 거부했던 선택 항목의 동의를 다시 받는 네이버 전용 기능
    @ParameterizedTest
    @CsvSource({"naver, true, &auth_type=reprompt", "naver, YES, &auth_type=reprompt", "naver, 0, &auth_type=reauthenticate",
        "google, true, &prompt=select_account"})
    void 네이버의_정보_제공_재동의(String provider, String reprompt, String expected) {
        assertThat(api.get("/auth/oauth/" + provider + "/authorize?reprompt=" + reprompt).header("Location"))
                .endsWith(expected);
    }

    @ParameterizedTest
    @ValueSource(strings = {"google", "facebook"})
    void 재동의_값의_오류는_제공자보다_먼저_확인(String provider) {
        Response response = api.get("/auth/oauth/" + provider + "/authorize?reprompt=maybe");

        assertThat(response.status()).isEqualTo(422);
        assertThat(response.body()).isEqualTo("{\"detail\":[{\"type\":\"bool_parsing\",\"loc\":[\"query\",\"reprompt\"],"
                + "\"msg\":\"Input should be a valid boolean, unable to interpret input\"}]}");
    }

    @ParameterizedTest
    @ValueSource(strings = {"facebook", "Google", "local", "exchange", "google%20"})
    void 지원하지_않는_제공자는_404(String provider) {
        for (String api : new String[] {"authorize", "callback"}) {
            Response response = this.api.get("/auth/oauth/" + provider + "/" + api);

            assertThat(response.status()).isEqualTo(404);
            assertThat(response.body()).isEqualTo("{\"detail\":\"unsupported provider\"}");
        }
        assertThat(count("oauth_states")).isZero();
    }
}
