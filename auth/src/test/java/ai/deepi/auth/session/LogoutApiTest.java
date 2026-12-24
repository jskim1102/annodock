package ai.deepi.auth.session;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.common.security.SecureTokens;
import ai.deepi.auth.session.RefreshTokenService.Rotation;
import ai.deepi.auth.support.ApiClient.Response;
import ai.deepi.auth.support.DatabaseFault;
import ai.deepi.auth.support.IntegrationTest;
import ai.deepi.auth.support.SecurityEvents;
import java.util.Map;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;

@ExtendWith(OutputCaptureExtension.class)
class LogoutApiTest extends IntegrationTest {

    @Autowired
    private RefreshTokenService refreshTokens;

    private int userId;
    private String token;

    @BeforeEach
    void createSession() {
        userId = createAccount("sample", "sample@example.com");
        token = refreshTokens.issue(userId);
    }

    @ParameterizedTest
    @ValueSource(strings = {"", "{}", "null"})
    void 쿠키의_세션을_폐기하고_두_경로의_쿠키를_삭제(String body) {
        Response response = api.post("/auth/logout", body, "Cookie", "refresh_token=" + token);

        assertThat(response.status()).isEqualTo(204);
        assertThat(response.body()).isEmpty();
        assertThat(isRevoked(token)).isTrue();
        assertThat(response.cookies()).hasSize(2);
        assertThat(response.cookies().get(0).split("; ")).contains("refresh_token=", "Path=/auth", "Max-Age=0", "SameSite=lax")
                .doesNotContain("HttpOnly", "Secure");
        assertThat(response.cookies().get(1).split("; ")).contains("refresh_token=", "Path=/", "Max-Age=0", "SameSite=lax")
                .doesNotContain("HttpOnly", "Secure");
    }

    @Test
    void 쿠키가_없거나_비어_있으면_본문의_토큰_사용() {
        String other = refreshTokens.issue(userId);

        assertThat(api.post("/auth/logout", Map.of("refresh_token", token)).status()).isEqualTo(204);
        assertThat(api.post("/auth/logout", Map.of("refresh_token", other), "Cookie", "refresh_token=").status()).isEqualTo(204);

        assertThat(isRevoked(token)).isTrue();
        assertThat(isRevoked(other)).isTrue();
    }

    @Test
    void 쿠키가_본문보다_우선하고_다른_로그인은_유지() {
        String other = refreshTokens.issue(userId);

        api.post("/auth/logout", Map.of("refresh_token", other), "Cookie", "refresh_token=" + token);

        assertThat(isRevoked(token)).isTrue();
        assertThat(isRevoked(other)).isFalse();
    }

    @Test
    void 토큰이_없거나_무효여도_204이며_기록하지_않음(CapturedOutput output) {
        assertThat(api.post("/auth/logout", "").status()).isEqualTo(204);
        assertThat(api.post("/auth/logout", Map.of("refresh_token", "unknown")).status()).isEqualTo(204);
        // 두 번째는 이미 끝난 세션
        assertThat(api.post("/auth/logout", Map.of("refresh_token", token)).status()).isEqualTo(204);
        assertThat(api.post("/auth/logout", Map.of("refresh_token", token)).status()).isEqualTo(204);

        assertThat(SecurityEvents.in(output)).isEmpty();
    }

    @Test
    void 교체된_토큰으로_로그아웃하면_세션_전체를_폐기하고_재사용으로_기록(CapturedOutput output) {
        String next = ((Rotation.Success) refreshTokens.rotate(token)).token();

        assertThat(api.post("/auth/logout", Map.of("refresh_token", token)).status()).isEqualTo(204);

        assertThat(isRevoked(next)).isTrue();
        assertThat(SecurityEvents.in(output)).containsExactly("refresh_reuse " + userId);
    }

    @Test
    void 폐기에_실패하면_성공으로_응답하지_않음() {
        try (DatabaseFault _ = DatabaseFault.on(db, "UPDATE", "refresh_tokens", "XX000", 1)) {
            Response response = api.post("/auth/logout", Map.of("refresh_token", token));

            assertThat(response.status()).isEqualTo(500);
            assertThat(response.cookies()).isEmpty();
        }
    }

    private boolean isRevoked(String token) {
        return db.sql("SELECT revoked FROM refresh_tokens WHERE token_hash = ?")
                .param(SecureTokens.sha256Hex(token)).query(Boolean.class).single();
    }
}
