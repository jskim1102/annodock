package ai.deepi.auth.oauth;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import ai.deepi.auth.common.config.AuthSettings;
import ai.deepi.auth.support.StubServer;
import ai.deepi.auth.support.StubServer.Reply;
import ai.deepi.auth.support.StubServer.Request;
import ai.deepi.auth.support.TestEnvironment;
import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

class ProviderClientTest {

    private static final String REDIRECT_URI = "http://localhost:5176/auth/oauth/google/callback";
    private static final String TOKEN = "{\"access_token\":\"provider-token\",\"token_type\":\"Bearer\"}";
    private static final String USER = "{\"id\":1,\"sub\":\"g-1\"}";

    private final StubServer server = new StubServer();
    private Reply token = Reply.of(200, TOKEN);
    private Reply user = Reply.of(200, USER);
    private Reply emails = Reply.of(200, "[{\"email\":\"octo@e.com\",\"primary\":true,\"verified\":true}]");

    @AfterEach
    void stop() {
        server.close();
    }

    @Test
    void 토큰_교환과_프로필_조회_요청() {
        SnsProfile profile = fetch(Provider.GOOGLE);

        assertThat(profile.providerUid()).isEqualTo("g-1");
        List<Request> requests = server.requests();
        assertThat(requests).hasSize(2);
        Request exchange = requests.getFirst();
        assertThat(exchange.method()).isEqualTo("POST");
        assertThat(exchange.uri()).hasToString("/token");
        // 깃허브는 JSON을 요청하지 않으면 다른 형식으로 응답
        assertThat(exchange.header("Accept")).isEqualTo("application/json");
        assertThat(exchange.header("Content-Type")).isEqualTo("application/x-www-form-urlencoded");
        assertThat(form(exchange.body())).isEqualTo(Map.of(
                "grant_type", "authorization_code", "code", "code+/=&한글", "code_verifier", "verifier",
                "client_id", "google-id", "client_secret", "google secret&", "redirect_uri", REDIRECT_URI));
        Request query = requests.getLast();
        assertThat(query.method() + " " + query.uri()).isEqualTo("GET /user");
        assertThat(query.header("Authorization")).isEqualTo("Bearer provider-token");
    }

    @Test
    void 깃허브는_이메일_목록을_따로_조회() {
        assertThat(fetch(Provider.GITHUB).verifiedEmail()).isEqualTo("octo@e.com");

        Request query = server.requests().getLast();
        assertThat(query.method() + " " + query.uri()).isEqualTo("GET /user/emails");
        assertThat(query.header("Authorization")).isEqualTo("Bearer provider-token");
    }

    @ParameterizedTest
    @CsvSource(quoteCharacter = '`', value = {"404, []", "302, []", "200, not json", "200, ``", "200, {\"message\":\"x\"}", "200, null",
        "200, `{\"data\":{\"email\":\"a@example.com\",\"primary\":true,\"verified\":true}}`"})
    void 깃허브의_이메일_목록을_읽지_못해도_이메일_없이_계속(int status, String body) {
        emails = Reply.of(status, body);

        SnsProfile profile = fetch(Provider.GITHUB);

        assertThat(profile.providerUid()).isEqualTo("1");
        assertThat(profile.email()).isNull();
    }

    @ParameterizedTest
    @CsvSource(delimiter = '|', quoteCharacter = '`', textBlock = """
            500 | {}                                  | token exchange failed: HTTP 500
            302 | {"access_token":"x"}                | token exchange failed: HTTP 302
            200 | not json                            | token response not JSON: invalid syntax
            200 | ``                                  | token response not JSON: invalid syntax
            200 | {"access_token":"x"} trailing       | token response not JSON: invalid syntax
            200 | {"error":"bad_verification_code"}   | provider token response missing access_token
            200 | {"access_token":""}                 | provider token response missing access_token
            200 | []                                  | provider token response missing access_token
            200 | null                                | provider token response missing access_token
            """)
    void 토큰_교환_실패(int status, String body, String message) {
        token = new Reply(status, Map.of("Location", server.url() + "/user"), body, Duration.ZERO);

        assertFailure(message);
        assertThat(server.requests()).hasSize(1);
    }

    @ParameterizedTest
    @CsvSource({"401, {}, userinfo fetch failed: HTTP 401", "302, {}, userinfo fetch failed: HTTP 302",
        "200, not json, userinfo not JSON: invalid syntax", "200, {}, google userinfo missing sub"})
    void 프로필_조회_실패(int status, String body, String message) {
        user = Reply.of(status, body);

        assertFailure(message);
    }

    @Test
    void 헤더에_넣을_수_없는_토큰도_조회_실패로_처리() {
        token = Reply.of(200, "{\"access_token\":\"bad\\ntoken\"}");

        assertFailure("userinfo fetch failed: IllegalArgumentException");
    }

    @Test
    void 연결할_수_없으면_종류만_알림() {
        server.close();

        assertFailure("token exchange failed: ConnectException");
    }

    @Test
    void 응답이_시작된_뒤_멈춰도_제한_시간에_중단() {
        token = new Reply(200, Map.of(), TOKEN, Duration.ofSeconds(3));
        Instant start = Instant.now();

        assertFailure("token exchange failed: TimeoutException");
        assertThat(Duration.between(start, Instant.now())).isLessThan(Duration.ofSeconds(2));
    }

    private SnsProfile fetch(Provider provider) {
        server.reply(request -> switch (request.uri().getPath()) {
            case "/token" -> token;
            case "/user" -> user;
            default -> emails;
        });
        Map<String, String> env = TestEnvironment.variables();
        env.put("GOOGLE_CLIENT_ID", "google-id");
        env.put("GOOGLE_CLIENT_SECRET", "google secret&");
        ProviderEndpoints.Endpoint endpoint = new ProviderEndpoints.Endpoint(
                URI.create("https://unused.example"), URI.create(server.url() + "/token"), URI.create(server.url() + "/user"));
        ProviderClient client = new ProviderClient(
                AuthSettings.from(env), new ProviderEndpoints(Map.of(provider, endpoint)), Duration.ofMillis(500));
        return client.fetchProfile(provider, "code+/=&한글", "verifier", REDIRECT_URI);
    }

    private void assertFailure(String message) {
        assertThatThrownBy(() -> fetch(Provider.GOOGLE)).isInstanceOf(ProviderException.class).hasMessage(message);
    }

    private static Map<String, String> form(String body) {
        return Stream.of(body.split("&")).map(pair -> pair.split("=", 2)).collect(Collectors.toMap(
                pair -> pair[0], pair -> URLDecoder.decode(pair[1], StandardCharsets.UTF_8)));
    }
}
