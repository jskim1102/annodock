package ai.deepi.auth.oauth;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.support.ApiClient.Response;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/** 가입, 비밀번호 재설정과 이어지는 SNS 로그인 */
class OAuthFlowTest extends OAuthApiTest {

    @Test
    void 미인증_계정은_비밀번호를_재설정한_뒤에_SNS와_연결() {
        String email = "sample@example.com";
        googleProfile("c", "g-1", email, true);
        api.post("/auth/signup", Map.of("username", "sample", "email", email, "password", PASSWORD));
        awaitMail(1);
        // 로그인 차단 도입 전에 가입해 미인증 상태로 로그인하던 계정
        db.sql("UPDATE users SET email_verification_required = false").update();
        Response previous = login(email, PASSWORD, 200);
        assertThat(login("google", "c").header("Location")).isEqualTo(SUCCESS + "?error=account_exists_unverified");

        assertThat(api.post("/auth/password/reset-request", Map.of("identifier", email)).status()).isEqualTo(202);
        String token = tokenIn(awaitMail(2), "/reset");
        assertThat(api.post("/auth/password/reset", Map.of("token", token, "new_password", "BrandNew1!")).status())
                .isEqualTo(204);

        login(email, PASSWORD, 401);
        String refreshToken = match("^refresh_token=([^;]+);", previous.cookies().get(1));
        assertThat(api.post("/auth/token/refresh", Map.of("refresh_token", refreshToken)).status()).isEqualTo(401);
        Response exchanged = exchange(codeIn(login("google", "c")));
        assertThat(claims(exchanged).get("sub").stringValue())
                .isEqualTo(claims(login(email, "BrandNew1!", 200)).get("sub").stringValue());
        Response me = api.get("/auth/me", "Authorization", "Bearer " + exchanged.json().get("access_token").stringValue());
        assertThat(me.json().get("identities").valueStream().map(identity -> identity.stringValue()).toList())
                .isEqualTo(List.of("local", "google"));
    }

    private Response login(String identifier, String password, int status) {
        Response response = api.post("/auth/login", Map.of("identifier", identifier, "password", password));
        assertThat(response.status()).isEqualTo(status);
        return response;
    }
}
