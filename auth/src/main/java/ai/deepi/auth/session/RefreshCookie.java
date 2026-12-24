package ai.deepi.auth.session;

import ai.deepi.auth.common.config.AuthSettings;
import jakarta.servlet.http.HttpServletResponse;
import java.time.Duration;
import org.springframework.http.HttpHeaders;
import org.springframework.http.ResponseCookie;
import org.springframework.stereotype.Component;

/** refresh token을 담는 쿠키 */
@Component
public class RefreshCookie {

    static final String NAME = "refresh_token";

    // 같은 주소의 다른 API에는 보내지 않음
    private static final String PATH = "/auth";
    // v1.3.0까지 발급한 쿠키의 경로
    private static final String LEGACY_PATH = "/";

    private final boolean secure;

    RefreshCookie(AuthSettings settings) {
        this.secure = settings.cookieSecure();
    }

    public void issue(HttpServletResponse response, String token) {
        // 남겨 두면 두 쿠키가 함께 전송되고 서버가 옛 토큰을 읽어 재사용으로 판정함
        delete(response, LEGACY_PATH);
        // SameSite=lax는 다른 사이트에서 시작된 POST에 쿠키를 보내지 않아 CSRF를 방지
        add(response, ResponseCookie.from(NAME, token).path(PATH).httpOnly(true).secure(secure).sameSite("lax"));
    }

    void delete(HttpServletResponse response) {
        delete(response, PATH);
        delete(response, LEGACY_PATH);
    }

    private static void delete(HttpServletResponse response, String path) {
        add(response, ResponseCookie.from(NAME, "").path(path).maxAge(Duration.ZERO).sameSite("lax"));
    }

    private static void add(HttpServletResponse response, ResponseCookie.ResponseCookieBuilder cookie) {
        response.addHeader(HttpHeaders.SET_COOKIE, cookie.build().toString());
    }
}
