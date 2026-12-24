package ai.deepi.auth.account;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;

import ai.deepi.auth.support.ApiClient.Response;
import ai.deepi.auth.support.IntegrationTest;
import jakarta.mail.Message.RecipientType;
import jakarta.mail.internet.MimeMessage;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class UsernameApiTest extends IntegrationTest {

    private static final String ACCEPTED =
            "{\"message\":\"If an account with that email exists, its username has been emailed to it.\"}";

    @Test
    void 가입한_이메일로_아이디_발송() throws Exception {
        createAccount("sample", "Sample@example.com");

        Response response = find("Sample@example.com");

        assertThat(response.status()).isEqualTo(202);
        assertThat(response.body()).isEqualTo(ACCEPTED);
        MimeMessage mail = awaitMail(1);
        assertThat(mail.getRecipients(RecipientType.TO)[0]).hasToString("Sample@example.com");
        assertThat((String) mail.getContent()).contains("Your username is: sample");
    }

    // 형식을 검사하거나 정규화하지 않고 그대로 비교. 아이디로는 조회하지 않음
    @ParameterizedTest
    @ValueSource(strings = {"missing@example.com", "sample@example.com", "Sample@EXAMPLE.com", "sample", "", "no-username@example.com",
        "Sample\0@example.com", "sample\0"})
    void 대상이_없으면_같은_응답만_하고_발송하지_않음(String email) {
        createAccount("sample", "Sample@example.com");
        createUser("no-username@example.com");

        Response response = find(email);

        assertThat(response.status()).isEqualTo(202);
        assertThat(response.body()).isEqualTo(ACCEPTED);
        verify(mailer, never()).sendUsername(any(), any());
    }

    @Test
    void 필드_오류() {
        assertThat(api.post("/auth/username/find", "{}").json().at("/detail/0/type").stringValue()).isEqualTo("missing");
    }

    private Response find(String email) {
        return api.post("/auth/username/find", Map.of("email", email));
    }
}
