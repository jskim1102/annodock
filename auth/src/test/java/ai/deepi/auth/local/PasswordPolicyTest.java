package ai.deepi.auth.local;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import ai.deepi.auth.common.web.ApiException;
import ai.deepi.auth.support.StubServer;
import ai.deepi.auth.support.StubServer.Reply;
import java.net.URI;
import java.security.MessageDigest;
import java.time.Duration;
import java.time.Instant;
import java.util.HexFormat;
import java.util.Map;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;

@ExtendWith(OutputCaptureExtension.class)
class PasswordPolicyTest {

    private static final StubServer API = new StubServer();
    private static final String PASSWORD = "password123";

    private final BreachedPasswordClient client = new BreachedPasswordClient(URI.create(API.url() + "/range/"));
    private final PasswordPolicy policy = new PasswordPolicy(client);

    @AfterAll
    static void closeServer() {
        API.close();
    }

    @Test
    void 비밀번호_대신_해시_앞_5자리로_유출_조회() throws Exception {
        String digest = sha1(PASSWORD);
        API.reply(request -> Reply.of(200, "0".repeat(35) + ":3\r\n" + digest.substring(5) + ":42\r\n"));

        assertThat(client.isBreached(PASSWORD)).isTrue();

        assertThat(API.requests()).hasSize(1);
        assertThat(API.requests().getFirst().uri()).hasToString("/range/" + digest.substring(0, 5));
        assertThat(API.requests().getFirst().header("Add-Padding")).isEqualTo("true");
        assertThat(API.requests().getFirst().header("User-Agent")).isEqualTo("auth-service");
        assertThat(API.requests().getFirst().body()).isEmpty();
    }

    @Test
    void 목록에_없거나_횟수가_0이면_유출이_아님(CapturedOutput output) throws Exception {
        String suffix = sha1(PASSWORD).substring(5);
        for (String body : new String[] {"", "0".repeat(35) + ":3", suffix + ":0"}) {
            API.reply(request -> Reply.of(200, body));
            assertThat(client.isBreached(PASSWORD)).isFalse();
        }
        assertThat(output).doesNotContain("lookup failed");
    }

    @ParameterizedTest
    @CsvSource({"503, ''", "302, ''", "200, not a list", "200, 'a:b:c'"})
    void 조회에_실패하면_통과시키고_종류만_기록(int status, String body, CapturedOutput output) throws Exception {
        API.reply(request -> new Reply(status, Map.of("Location", API.url() + "/other"), body, Duration.ZERO));

        assertThat(client.isBreached(PASSWORD)).isFalse();

        assertThat(API.requests()).hasSize(1);
        assertThat(output).contains("Breached password lookup failed (")
                .doesNotContain(PASSWORD, sha1(PASSWORD).substring(0, 5));
    }

    @Test
    void 연결할_수_없으면_통과(CapturedOutput output) {
        assertThat(new BreachedPasswordClient(URI.create("http://127.0.0.1:1/range/")).isBreached(PASSWORD)).isFalse();

        assertThat(output).contains("Breached password lookup failed (ConnectException)");
    }

    @Test
    void 응답이_시작된_뒤_멈춰도_전체_2초에서_중단(CapturedOutput output) {
        API.reply(request -> new Reply(200, Map.of(), "x", Duration.ofSeconds(10)));

        Instant start = Instant.now();
        assertThat(client.isBreached(PASSWORD)).isFalse();

        assertThat(Duration.between(start, Instant.now())).isBetween(Duration.ofMillis(1900), Duration.ofSeconds(4));
        assertThat(output).contains("Breached password lookup failed (TimeoutException)");
    }

    @ParameterizedTest
    @ValueSource(strings = {"xx-sample-user-1", "SAMPLE-USER!!", "my.Mailbox.Name.9"})
    void 아이디나_이메일_앞부분을_포함하면_조회하지_않고_거부(String password) {
        API.reply(request -> Reply.of(200, ""));

        assertThatThrownBy(() -> policy.check(password, "Sample-User", "mailbox.name@example.com"))
                .isInstanceOf(ApiException.class).hasMessageContaining("422");
        assertThat(API.requests()).isEmpty();
    }

    @Test
    void 대소문자_비교는_v1_4_0과_같은_변환_사용() {
        // Java의 toLowerCase()로 바꾸면 포함하지 않는 것으로 판정됨
        assertThatThrownBy(() -> policy.check("password-123ʰΣ", "23ʰσ", null)).isInstanceOf(ApiException.class);
    }

    @ParameterizedTest
    @CsvSource(nullValues = "null", textBlock = """
            abc-xyz-12345, abc, xyz@example.com
            None-pass-123, null, a@example.com
            example.com-1, user, a@example.com
            password-1234, null, null
            🔑🔑🔑-pass-1, 🔑🔑🔑, null
            """)
    void 네_글자보다_짧은_아이디와_없는_값은_검사하지_않음(String password, String username, String email) {
        API.reply(request -> Reply.of(200, ""));

        assertThatCode(() -> policy.check(password, username, email)).doesNotThrowAnyException();
        assertThat(API.requests()).hasSize(1);
    }

    @Test
    void 유출된_비밀번호_거부() throws Exception {
        String suffix = sha1(PASSWORD).substring(5);
        API.reply(request -> Reply.of(200, suffix + ":1"));

        assertThatThrownBy(() -> policy.check(PASSWORD, "someone", "a@example.com"))
                .isInstanceOf(ApiException.class).hasMessageContaining("422");
    }

    private static String sha1(String text) throws Exception {
        return HexFormat.of().withUpperCase().formatHex(MessageDigest.getInstance("SHA-1").digest(text.getBytes("UTF-8")));
    }
}
