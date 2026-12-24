package ai.deepi.auth.reset;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.within;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;

import ai.deepi.auth.common.security.SecureTokens;
import ai.deepi.auth.support.ApiClient.Response;
import ai.deepi.auth.support.IntegrationTest;
import jakarta.mail.Message.RecipientType;
import jakarta.mail.internet.MimeMessage;
import java.time.Duration;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.temporal.ChronoUnit;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;

class PasswordResetRequestApiTest extends IntegrationTest {

    private static final String GENERIC = "{\"message\":\"If an account matches, a reset email has been sent.\"}";
    private static final String SENT = "{\"message\":\"A reset email has been sent to S*****@example.com.\"}";

    private record Reset(int userId, String tokenHash, OffsetDateTime expiresAt, boolean used) {}

    @ParameterizedTest
    @ValueSource(strings = {"sample", "Sample@example.com"})
    void 아이디나_이메일로_30분간_유효한_링크를_발송하고_가린_이메일을_알림(String identifier) throws Exception {
        int userId = createAccount("sample", "Sample@example.com");

        Response response = request(identifier);

        assertThat(response.status()).isEqualTo(202);
        assertThat(response.body()).isEqualTo(SENT);
        MimeMessage mail = awaitMail(1);
        assertThat(mail.getRecipients(RecipientType.TO)[0]).hasToString("Sample@example.com");
        Reset reset = db.sql("SELECT user_id, token_hash, expires_at, used FROM password_resets")
                .query(Reset.class).single();
        assertThat(reset.userId()).isEqualTo(userId);
        assertThat(reset.tokenHash()).isEqualTo(SecureTokens.sha256Hex(tokenIn(mail, "/reset")));
        assertThat(reset.used()).isFalse();
        assertThat(reset.expiresAt().toInstant())
                .isCloseTo(Instant.now().plus(Duration.ofMinutes(30)), within(10, ChronoUnit.SECONDS));
    }

    @Test
    void 골뱅이가_있으면_이메일로만_조회() {
        int owner = createAccount("sample", "Sample@example.com");
        createAccount("Sample@example.com", "legacy@example.com");

        assertThat(request("Sample@example.com").body()).isEqualTo(SENT);

        assertThat(db.sql("SELECT user_id FROM password_resets").query(Integer.class).single()).isEqualTo(owner);
        awaitMail(1);
    }

    @ParameterizedTest
    @ValueSource(strings = {"missing", "missing@example.com", "sample@example.com", "", "Sample\0", "Sample\0@example.com",
        "no-email", "empty-email"})
    void 계정이_없거나_이메일이_없으면_일반_문구만_응답(String identifier) {
        createAccount("sample", "Sample@example.com");
        createAccount("no-email", null);
        createAccount("empty-email", "");

        Response response = request(identifier);

        assertThat(response.status()).isEqualTo(202);
        assertThat(response.body()).isEqualTo(GENERIC);
        assertThat(count("password_resets")).isZero();
        verify(mailer, never()).sendPasswordReset(any(), any());
    }

    @Test
    void 필드_오류() {
        assertThat(api.post("/auth/password/reset-request", "{}").json().at("/detail/0/type").stringValue())
                .isEqualTo("missing");
        assertThat(api.post("/auth/password/reset-request", "{\"identifier\":1}").status()).isEqualTo(422);
    }

    // 글자 수는 유니코드 문자 단위
    @ParameterizedTest
    @CsvSource({"sample@email.com, s*****@email.com", "a@e.com, a@e.com", "ab@x.io, a*@x.io", "@x.io, @x.io",
        "a@b@c, a@b@c", "sample, s*****@", "😀b😀@x.io, 😀**@x.io"})
    void 이메일은_첫_글자와_도메인만_표시(String email, String masked) {
        assertThat(PasswordResetController.mask(email)).isEqualTo(masked);
    }

    private Response request(String identifier) {
        return api.post("/auth/password/reset-request", Map.of("identifier", identifier));
    }
}
