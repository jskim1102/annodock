package ai.deepi.auth.verification;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;

import ai.deepi.auth.support.ApiClient.Response;
import ai.deepi.auth.support.DatabaseFault;
import ai.deepi.auth.support.IntegrationTest;
import ai.deepi.auth.support.TestKeys;
import ai.deepi.auth.jwt.AccessTokenService;
import jakarta.mail.Message.RecipientType;
import jakarta.mail.internet.MimeMessage;
import java.time.OffsetDateTime;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.stream.IntStream;
import java.util.stream.Stream;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.beans.factory.annotation.Autowired;

class EmailVerificationApiTest extends IntegrationTest {

    private static final String INVALID = "{\"detail\":\"invalid or expired verification token\"}";
    private static final String ACCEPTED =
            "{\"message\":\"If this address needs verification, a verification email will be sent.\"}";

    @Autowired
    private AccessTokenService accessTokens;

    private int userId;
    private String token;

    @BeforeEach
    void createOwner() {
        userId = createAccount("sample", "sample@example.com");
        token = createVerification(userId);
    }

    @Test
    void 로그인한_본인의_토큰으로_한_번만_인증() {
        Response response = verifyEmail(userId, token);

        assertThat(response.status()).isEqualTo(204);
        assertThat(response.body()).isEmpty();
        assertThat(verifiedAt()).isNotNull();
        assertInvalid(verifyEmail(userId, token));
    }

    @Test
    void 이미_인증한_계정은_처음_인증한_시각을_유지() {
        String second = createVerification(userId);
        verifyEmail(userId, token);
        OffsetDateTime first = verifiedAt();

        assertThat(verifyEmail(userId, second).status()).isEqualTo(204);

        assertThat(verifiedAt()).isEqualTo(first);
    }

    @Test
    void 다른_계정의_토큰이나_삭제된_계정은_400() {
        int other = createUser("other@example.com");

        assertInvalid(verifyEmail(other, token));
        assertInvalid(verifyEmail(2_000_000_000, token));

        assertUnverified();
    }

    @Test
    void 만료되었거나_등록되지_않은_토큰은_400() {
        db.sql("UPDATE email_verifications SET expires_at = now()").update();

        assertInvalid(verifyEmail(userId, token));
        assertInvalid(verifyEmail(userId, "unknown"));
        assertInvalid(verifyEmail(userId, ""));

        assertUnverified();
    }

    @Test
    void 필드_오류보다_로그인_토큰을_먼저_확인() {
        assertThat(api.post("/auth/email/verify", "{").status()).isEqualTo(401);
        assertThat(api.post("/auth/email/verify", "{}", "Authorization", bearer(userId)).status()).isEqualTo(422);
        assertUnverified();
    }

    @Test
    void 사용자_번호를_해석할_수_없는_로그인_토큰() {
        Response response = api.post("/auth/email/verify", Map.of("token", token),
                "Authorization", "Bearer " + TestKeys.sign("{\"alg\":\"RS256\"}", "{\"sub\":\"abc\"}"));

        assertThat(response.status()).isEqualTo(401);
        assertThat(response.body()).isEqualTo("{\"detail\":\"invalid token\"}");
    }

    @Test
    void 동시에_사용해도_한_번만_성공() {
        List<CompletableFuture<Response>> requests = IntStream.range(0, 12)
                .mapToObj(i -> CompletableFuture.supplyAsync(() -> verifyEmail(userId, token))).toList();

        assertThat(requests.stream().map(request -> request.join().status()).sorted())
                .containsExactlyElementsOf(Stream.concat(Stream.of(204), Stream.generate(() -> 400).limit(11)).toList());
    }

    @ParameterizedTest
    @CsvSource({"40P01, 1, 204", "40001, 2, 400", "XX000, 1, 500"})
    void 락_경쟁에서_지면_한_번_재시도(String sqlState, int times, int status) {
        try (DatabaseFault _ = DatabaseFault.on(db, "UPDATE", "users", sqlState, times)) {
            assertThat(verifyEmail(userId, token).status()).isEqualTo(status);
        }

        // 실패한 요청은 토큰을 소비하지 않음
        assertThat(verifyEmail(userId, token).status()).isEqualTo(status == 204 ? 400 : 204);
    }

    @Test
    void 재발송한_토큰과_이전_토큰_모두_유효() throws Exception {
        Response response = resend("Sample <sample@EXAMPLE.com>");

        assertThat(response.status()).isEqualTo(202);
        assertThat(response.body()).isEqualTo(ACCEPTED);
        MimeMessage mail = awaitMail(1);
        assertThat(mail.getRecipients(RecipientType.TO)[0]).hasToString("sample@example.com");
        assertThat(verifyEmail(userId, tokenIn(mail, "/verify-email")).status()).isEqualTo(204);
        assertThat(verifyEmail(userId, token).status()).isEqualTo(204);
    }

    @Test
    void 계정이_없거나_이미_인증했으면_같은_응답만_하고_발송하지_않음() {
        db.sql("UPDATE users SET email_verified_at = now()").update();

        for (String email : List.of("sample@example.com", "missing@example.com")) {
            Response response = resend(email);

            assertThat(response.status()).isEqualTo(202);
            assertThat(response.body()).isEqualTo(ACCEPTED);
        }
        verify(mailer, never()).sendVerification(any(), any());
        assertThat(count("email_verifications")).isEqualTo(1);
    }

    @Test
    void 재발송_요청_중에_인증이_완료되면_발송하지_않음() {
        CompletableFuture<Response> resend = transaction.execute(status -> {
            db.sql("UPDATE users SET email_verified_at = now()").update();
            CompletableFuture<Response> request = CompletableFuture.supplyAsync(() -> resend("sample@example.com"));
            awaitBlockedConnection();
            return request;
        });

        assertThat(resend.join().status()).isEqualTo(202);
        verify(mailer, never()).sendVerification(any(), any());
        assertThat(count("email_verifications")).isEqualTo(1);
    }

    @Test
    void 재발송의_이메일_형식_오류() {
        Response response = resend("sample");

        assertThat(response.status()).isEqualTo(422);
        assertThat(response.json().at("/detail/0/type").stringValue()).isEqualTo("value_error");
    }

    private Response verifyEmail(int userId, String token) {
        return api.post("/auth/email/verify", Map.of("token", token), "Authorization", bearer(userId));
    }

    private Response resend(String email) {
        return api.post("/auth/email/verify/resend", Map.of("email", email));
    }

    private String bearer(int userId) {
        return "Bearer " + accessTokens.issue(userId, null, null);
    }

    private OffsetDateTime verifiedAt() {
        return db.sql("SELECT email_verified_at FROM users").query(OffsetDateTime.class).single();
    }

    private void assertUnverified() {
        assertThat(db.sql("SELECT used FROM email_verifications").query(Boolean.class).single()).isFalse();
        assertThat(db.sql("SELECT count(email_verified_at) FROM users").query(Integer.class).single()).isZero();
    }

    private static void assertInvalid(Response response) {
        assertThat(response.status()).isEqualTo(400);
        assertThat(response.body()).isEqualTo(INVALID);
    }
}
