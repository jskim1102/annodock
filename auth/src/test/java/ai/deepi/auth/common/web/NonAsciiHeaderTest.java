package ai.deepi.auth.common.web;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.session.RefreshTokenService;
import ai.deepi.auth.support.IntegrationTest;
import java.io.IOException;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.test.context.TestPropertySource;

/** 같은 호스트의 다른 서비스가 저장한 한글 쿠키도 함께 전송되므로 요청을 거부하지 않아야 함 */
@TestPropertySource(properties = "env.OAUTH_REDIRECT_BASE=http://localhost:5176")
class NonAsciiHeaderTest extends IntegrationTest {

    @Autowired
    private RefreshTokenService refreshTokens;

    @Test
    void 한글_쿠키가_함께_있어도_토큰_갱신() throws IOException {
        String token = refreshTokens.issue(createAccount("sample", "sample@example.com"));

        assertThat(send("POST /auth/token/refresh", "Cookie: name=홍길동; refresh_token=" + token))
                .startsWith("HTTP/1.1 200").contains("\"access_token\"");
    }

    @Test
    void 한글_쿠키가_함께_있어도_로그아웃() throws IOException {
        String token = refreshTokens.issue(createAccount("sample", "sample@example.com"));

        assertThat(send("POST /auth/logout", "Cookie: name=홍길동; refresh_token=" + token)).startsWith("HTTP/1.1 204");
        assertThat(db.sql("SELECT revoked FROM refresh_tokens").query(Boolean.class).single()).isTrue();
    }

    @Test
    void 한글_쿠키가_함께_있어도_SNS_로그인의_state_확인() throws IOException {
        assertThat(send("GET /auth/oauth/google/callback?code=a&state=b", "Cookie: name=홍길동"))
                .startsWith("HTTP/1.1 400").contains("{\"detail\":\"invalid or expired state\"}");
    }

    @Test
    void 한글이_있는_access_token은_401() throws IOException {
        assertThat(send("GET /auth/me", "Authorization: Bearer 한글"))
                .startsWith("HTTP/1.1 401").contains("{\"detail\":\"invalid token\"}");
    }

    private String send(String request, String header) throws IOException {
        return RawHttp.send(api.port(), request + " HTTP/1.1", header);
    }
}
