package ai.deepi.auth.jwt;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.support.ApiClient.Response;
import ai.deepi.auth.support.IntegrationTest;
import ai.deepi.auth.support.TestKeys;
import java.sql.Connection;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import tools.jackson.databind.JsonNode;

@ExtendWith(OutputCaptureExtension.class)
class TokenApiTest extends IntegrationTest {

    @Autowired
    private AccessTokenService tokens;

    @Test
    void 공개키_목록은_공개_성분만_포함() {
        Response response = api.get("/.well-known/jwks.json");

        assertThat(response.status()).isEqualTo(200);
        assertThat(response.header("Content-Type")).isEqualTo("application/json");
        JsonNode keys = response.json().get("keys");
        assertThat(keys).hasSize(1);
        assertThat(keys.get(0).propertyNames()).containsExactlyInAnyOrder("kty", "n", "e", "use", "alg", "kid");
        assertThat(keys.get(0).get("kty").stringValue()).isEqualTo("RSA");
        assertThat(keys.get(0).get("e").stringValue()).isEqualTo("AQAB");
        assertThat(keys.get(0).get("use").stringValue()).isEqualTo("sig");
        assertThat(keys.get(0).get("alg").stringValue()).isEqualTo("RS256");
    }

    @Test
    void 발급한_토큰의_kid는_공개키_목록의_kid와_일치() {
        String header = TestKeys.decode(tokens.issue(1, null, null), 0);

        String kid = api.get("/.well-known/jwks.json").json().get("keys").get(0).get("kid").stringValue();

        assertThat(header).contains("\"kid\":\"" + kid + "\"");
    }

    @Test
    void 검증_API는_토큰의_claim을_그대로_반환하고_DB를_조회하지_않음() throws Exception {
        String token = tokens.issue(99, "gone@example.com", Instant.now());

        // DB 연결을 모두 점유하여, 조회하면 응답하지 못하게 함
        List<Connection> connections = new ArrayList<>();
        Response response;
        try {
            while (connections.size() < dataSource.getMaximumPoolSize()) {
                connections.add(dataSource.getConnection());
            }
            response = CompletableFuture.supplyAsync(() -> verify("Bearer " + token)).orTimeout(5, TimeUnit.SECONDS).join();
        } finally {
            for (Connection connection : connections) {
                connection.close();
            }
        }

        assertThat(response.status()).isEqualTo(200);
        assertThat(response.body()).isEqualTo(TestKeys.decode(token, 1));
        assertThat(response.headers().map()).doesNotContainKeys("set-cookie", "x-frame-options", "cache-control", "pragma");
    }

    @Test
    void 이름을_바꾸거나_형식을_바꾸지_않고_claim_반환() {
        String payload = "{\"sub\":\"1\",\"camelCase\":1.50,\"big\":12345678901234567890,\"exp\":\"9999999999\",\"none\":null}";

        Response response = verify("Bearer " + TestKeys.sign("{\"alg\":\"RS256\"}", payload));

        assertThat(response.status()).isEqualTo(200);
        assertThat(response.json()).isEqualTo(new tools.jackson.databind.json.JsonMapper().readTree(payload));
    }

    @ParameterizedTest
    @CsvSource(textBlock = """
            GET, /auth/verify
            GET, /auth/me
            POST, /auth/email/verify
            """)
    void 토큰이_필요한_API의_401_응답(String method, String path) {
        String cors = "http://localhost:5176";

        Response missing = api.send(method, path, null, "Origin", cors);
        Response invalid = api.send(method, path, null, "Origin", cors, "Authorization", "Bearer not-a-jwt");

        assertThat(missing.status()).isEqualTo(401);
        assertThat(missing.body()).isEqualTo("{\"detail\":\"missing bearer token\"}");
        assertThat(invalid.status()).isEqualTo(401);
        assertThat(invalid.body()).isEqualTo("{\"detail\":\"invalid token\"}");
        assertThat(invalid.header("Content-Type")).isEqualTo("application/json");
        assertThat(invalid.header("Access-Control-Allow-Origin")).isEqualTo(cors);
        assertThat(invalid.headers().map()).doesNotContainKeys("www-authenticate", "set-cookie", "x-frame-options", "cache-control");
    }

    @ParameterizedTest
    @ValueSource(strings = {"bearer TOKEN", "BEARER TOKEN", "Basic TOKEN", "TOKEN", "Bearer", "Bearer ", ""})
    void Bearer_형식이_아니면_토큰_없음으로_처리(String header) {
        Response response = verify(header.replace("TOKEN", tokens.issue(1, null, null)));

        assertThat(response.status()).isEqualTo(401);
        assertThat(response.body()).isEqualTo("{\"detail\":\"missing bearer token\"}");
    }

    @Test
    void Bearer_뒤에_공백이_두_개면_무효() {
        assertThat(verify("Bearer  " + tokens.issue(1, null, null)).body()).isEqualTo("{\"detail\":\"invalid token\"}");
    }

    @Test
    void 만료된_토큰은_유예_없이_거부() {
        long now = Instant.now().getEpochSecond();

        Response response = verify("Bearer " + TestKeys.sign("{\"alg\":\"RS256\"}", "{\"sub\":\"1\",\"exp\":" + (now - 1) + "}"));

        assertThat(response.status()).isEqualTo(401);
    }

    @Test
    void query로_보낸_토큰은_받지_않음() {
        assertThat(api.get("/auth/verify?token=" + tokens.issue(1, null, null) + "&access_token=x").status()).isEqualTo(401);
    }

    @Test
    void HEAD와_다른_메서드는_토큰_확인_없이_405() {
        Response head = api.send("HEAD", "/auth/verify", null);
        Response post = api.post("/auth/verify", "{}");

        assertThat(head.status()).isEqualTo(405);
        assertThat(head.header("Allow")).isEqualTo("GET");
        assertThat(post.status()).isEqualTo(405);
        assertThat(post.body()).isEqualTo("{\"detail\":\"Method Not Allowed\"}");
    }

    @Test
    void 무효_토큰은_로그에_남기지_않음(CapturedOutput output) {
        verify("Bearer leaked-token-value");
        verify("Bearer " + TestKeys.sign("{\"alg\":\"RS256\"}", "{\"sub\":7,\"email\":\"victim@example.com\"}"));

        assertThat(output).doesNotContain("leaked-token-value", "victim@example.com");
    }

    private Response verify(String authorization) {
        return api.get("/auth/verify", "Authorization", authorization);
    }
}
