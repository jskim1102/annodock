package ai.deepi.auth.ratelimit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;

import ai.deepi.auth.support.ApiClient.Response;
import ai.deepi.auth.support.IntegrationTest;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.test.context.TestPropertySource;

/** 집계를 초기화하지 않으므로 테스트마다 새로운 IP와 주소를 사용 */
@TestPropertySource(properties = {
    "env.FORWARDED_ALLOW_IPS=127.0.0.1",
    "env.RATE_LIMIT_LOGIN=3/minute",
    "env.RATE_LIMIT_RESET=4/minute",
    "env.RATE_LIMIT_OAUTH=3/minute",
    "env.RATE_LIMIT_MAIL_IP=6/hour",
    "env.RATE_LIMIT_MAIL_ADDRESS=2/30minute",
})
class RateLimitApiTest extends IntegrationTest {

    private static final AtomicInteger NEXT_IP = new AtomicInteger(1);

    private static final String REJECTED = "{\"detail\":\"rate limit exceeded\"}";
    private static final String RESEND = "/auth/email/verify/resend";
    private static final String FIND = "/auth/username/find";
    private static final String RESET = "/auth/password/reset-request";

    private final String ip = newIp();

    @Test
    void 로그인은_IP마다_집계하고_계정과_비밀번호를_확인하지_않고_거부() {
        createAccount("sample", "sample@example.com");
        Map<String, String> body = Map.of("identifier", "sample", "password", PASSWORD);

        List<Integer> statuses = IntStream.range(0, 4).mapToObj(i -> post(ip, "/auth/login", body).status()).toList();

        assertThat(statuses).containsExactly(200, 200, 200, 429);
        assertThat(post(ip, "/auth/login", body).body()).isEqualTo(REJECTED);
        verify(passwordHasher, times(3)).matches(any(), any());
        assertThat(post(newIp(), "/auth/login", body).status()).isEqualTo(200);
    }

    @Test
    void 필드_오류는_로그인_한도에_집계하지_않음() {
        for (int i = 0; i < 5; i++) {
            assertThat(post(ip, "/auth/login", "{}").status()).isEqualTo(422);
        }

        assertThat(post(ip, "/auth/login", Map.of("identifier", "a", "password", "b")).status()).isEqualTo(401);
    }

    @ParameterizedTest
    @ValueSource(strings = {RESEND, FIND, RESET})
    void 같은_주소는_대소문자와_계정_유무에_관계없이_같은_횟수에서_거부(String path) {
        createAccount("owner", "owner@" + id(path) + ".com");

        for (String name : List.of("owner", "missing")) {
            String address = name + "@" + id(path) + ".com";
            assertThat(List.of(address, address.toUpperCase(), address).stream()
                    .map(email -> requestMail(newIp(), path, email).status()))
                    .containsExactly(202, 202, 429);
        }
        assertThat(requestMail(newIp(), path, "other@" + id(path) + ".com").status()).isEqualTo(202);
    }

    // 429로 응답하면 입력한 아이디와 이메일이 같은 계정임이 드러남
    @Test
    void 재설정_메일의_수신_주소_한도를_넘으면_응답은_그대로이고_발송만_생략() {
        createAccount("reset-user", "reset-user@e.com");
        Response usual = requestMail(newIp(), RESET, "reset-user@e.com");
        requestMail(newIp(), RESET, "reset-user@e.com");

        Response limited = requestMail(newIp(), RESET, "reset-user");

        assertThat(limited.status()).isEqualTo(202);
        assertThat(limited.body()).isEqualTo(usual.body());
        verify(mailer, times(2)).sendPasswordReset(any(), any());
    }

    @ParameterizedTest
    @CsvSource({RESEND + "," + FIND, FIND + "," + RESET, RESET + "," + RESEND})
    void 기능별_IP_한도는_주소가_달라도_적용하고_기능마다_따로_집계(String path, String other) {
        assertThat(IntStream.range(0, 5).mapToObj(i -> requestMail(ip, path, "ip-" + i + id(path) + "@a.com").status()))
                .containsExactly(202, 202, 202, 202, 429);

        assertThat(requestMail(ip, other, "ip-" + id(path) + "@a.com").status()).isEqualTo(202);
    }

    @Test
    void 가입은_비밀번호가_거부되면_주소_한도에_집계하지_않음() {
        for (int i = 0; i < 3; i++) {
            assertThat(signup(newIp(), "new-user", "new@b.com", "new-user-pass").status()).isEqualTo(422);
        }

        assertThat(signup(newIp(), "new-user", "new@b.com", PASSWORD).status()).isEqualTo(201);
    }

    @Test
    void 가입은_대소문자만_다른_주소를_합하여_집계하고_재발송과는_따로_집계() {
        for (int i = 0; i < 3; i++) {
            post(newIp(), RESEND, Map.of("email", "mailbox@c.com"));
        }

        assertThat(signup(newIp(), "box-1", "mailbox@c.com", PASSWORD).status()).isEqualTo(201);
        assertThat(signup(newIp(), "box-2", "Mailbox@c.com", PASSWORD).status()).isEqualTo(201);
        assertThat(signup(newIp(), "box-3", "mAilbox@c.com", PASSWORD).status()).isEqualTo(429);
    }

    @Test
    void 메일_IP_한도는_메일을_보내는_API를_합하여_집계() {
        signup(ip, "mail-ip", "mail-ip@d.com", PASSWORD);
        post(ip, RESEND, Map.of("email", "a@d.com"));
        // 필드가 잘못된 요청과 본문이 없는 요청, JSON이 아닌 요청도 집계
        assertThat(post(ip, FIND, "{}").status()).isEqualTo(422);
        assertThat(post(ip, RESET, "").status()).isEqualTo(422);
        assertThat(post(ip, FIND, "null").status()).isEqualTo(422);
        assertThat(api.post(FIND, "x", "X-Forwarded-For", ip, "Content-Type", "text/plain").status()).isEqualTo(422);

        // 한도를 넘으면 필드 오류보다 먼저 거부
        for (String path : List.of("/auth/signup", RESEND, FIND, RESET)) {
            Response response = post(ip, path, "{}");
            assertThat(response.status()).as(path).isEqualTo(429);
            assertThat(response.body()).isEqualTo(REJECTED);
        }
        assertThat(post(newIp(), FIND, "{}").status()).isEqualTo(422);
    }

    @Test
    void JSON_문법_오류는_메일_IP_한도와_관계없이_422이며_집계하지_않음() {
        for (String body : List.of("{", " ", "{\"email\":NaN}", "{", "{", "{", "{")) {
            assertThat(post(ip, FIND, body).status()).isEqualTo(422);
        }
        for (int i = 0; i < 6; i++) {
            assertThat(post(ip, FIND, "{}").status()).isEqualTo(422);
        }

        assertThat(post(ip, FIND, "{}").status()).isEqualTo(429);
        assertThat(post(ip, FIND, "{").status()).isEqualTo(422);
    }

    @Test
    void SNS_시작_한도는_제공자를_합하여_집계하고_미지원_제공자보다_먼저_거부() {
        assertThat(authorize(ip, "google?reprompt=maybe").status()).isEqualTo(422);
        assertThat(authorize(ip, "google").status()).isEqualTo(302);
        assertThat(authorize(ip, "kakao").status()).isEqualTo(302);
        assertThat(authorize(ip, "facebook").status()).isEqualTo(404);

        for (String provider : List.of("naver", "github", "facebook")) {
            Response response = authorize(ip, provider);
            assertThat(response.status()).as(provider).isEqualTo(429);
            assertThat(response.body()).isEqualTo(REJECTED);
        }
        assertThat(authorize(ip, "google?reprompt=maybe").status()).isEqualTo(422);
        assertThat(authorize(newIp(), "naver").status()).isEqualTo(302);
    }

    private Response authorize(String ip, String provider) {
        String[] parts = provider.split("\\?", 2);
        return api.get("/auth/oauth/" + parts[0] + "/authorize" + (parts.length > 1 ? "?" + parts[1] : ""),
                "X-Forwarded-For", ip);
    }

    private Response signup(String ip, String username, String email, String password) {
        return post(ip, "/auth/signup", Map.of("username", username, "email", email, "password", password));
    }

    private Response requestMail(String ip, String path, String address) {
        return post(ip, path, Map.of(path.equals(RESET) ? "identifier" : "email", address));
    }

    private Response post(String ip, String path, Object body) {
        return api.post(path, body, "X-Forwarded-For", ip);
    }

    private static String id(String path) {
        return path.replaceAll("\\W", "");
    }

    private static String newIp() {
        return "198.51.100." + NEXT_IP.getAndIncrement();
    }
}
