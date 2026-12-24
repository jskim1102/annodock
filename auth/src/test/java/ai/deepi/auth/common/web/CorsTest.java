package ai.deepi.auth.common.web;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.support.ApiClient.Response;
import ai.deepi.auth.support.IntegrationTest;
import java.util.Map;
import java.util.TreeMap;
import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.Import;
import org.springframework.test.context.TestPropertySource;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@Import(CorsTest.ProbeController.class)
class CorsTest extends IntegrationTest {

    private static final String ALLOWED = "http://localhost:5176";
    private static final Map<String, String> PREFLIGHT = Map.of(
            "vary", "Origin",
            "access-control-allow-methods", "DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT",
            "access-control-max-age", "600",
            "access-control-allow-credentials", "true");

    @RestController
    static class ProbeController {

        @GetMapping("/probe/fail")
        void fail() {
            throw new IllegalStateException("boom");
        }
    }

    @Test
    void 허용_출처의_요청에_CORS_헤더_추가() {
        assertThat(cors(api.get("/auth/health", "Origin", ALLOWED))).isEqualTo(Map.of(
                "vary", "Origin", "access-control-allow-origin", ALLOWED, "access-control-allow-credentials", "true"));
    }

    @Test
    void 오류_응답에도_CORS_헤더_추가() {
        Response response = api.get("/nope", "Origin", ALLOWED);

        assertThat(response.status()).isEqualTo(404);
        assertThat(response.header("Access-Control-Allow-Origin")).isEqualTo(ALLOWED);
    }

    @Test
    void 처리되지_않은_500에는_CORS_헤더_없음() {
        Response response = api.get("/probe/fail", "Origin", ALLOWED);

        assertThat(response.status()).isEqualTo(500);
        assertThat(cors(response)).isEmpty();
    }

    @Test
    void 비허용_출처의_일반_요청도_API까지_전달() {
        Response response = api.get("/auth/health", "Origin", "https://evil.example.com");

        assertThat(response.status()).isEqualTo(200);
        assertThat(cors(response)).isEqualTo(Map.of("access-control-allow-credentials", "true"));
    }

    @Test
    void 출처가_없으면_CORS_헤더_없음() {
        assertThat(cors(api.get("/auth/health"))).isEmpty();
    }

    @Test
    void 허용_출처의_사전_요청() {
        Response response = preflight(ALLOWED, "POST", "Access-Control-Request-Headers", "content-type,x-a");

        assertThat(response.status()).isEqualTo(200);
        assertThat(response.body()).isEqualTo("OK");
        assertThat(response.header("Content-Type")).startsWith("text/plain");
        assertThat(cors(response)).isEqualTo(with(
                "access-control-allow-origin", ALLOWED, "access-control-allow-headers", "content-type,x-a"));
    }

    @Test
    void 비허용_출처의_사전_요청은_400() {
        Response response = preflight("https://evil.example.com", "POST");

        assertThat(response.status()).isEqualTo(400);
        assertThat(response.body()).isEqualTo("Disallowed CORS origin");
        assertThat(cors(response)).isEqualTo(PREFLIGHT);
    }

    @Test
    void 비허용_메서드의_사전_요청은_400() {
        Response response = preflight(ALLOWED, "PROPFIND");

        assertThat(response.status()).isEqualTo(400);
        assertThat(response.body()).isEqualTo("Disallowed CORS method");
        assertThat(cors(response)).isEqualTo(with("access-control-allow-origin", ALLOWED));
        assertThat(preflight("https://evil.example.com", "PROPFIND").body()).isEqualTo("Disallowed CORS origin, method");
    }

    @Nested
    @TestPropertySource(properties = "env.CORS_ORIGINS=*")
    class 모든_출처_허용 {

        @Test
        void 쿠키가_없으면_별표_있으면_요청_출처() {
            assertThat(cors(api.get("/auth/health", "Origin", "https://a.example.com"))).isEqualTo(Map.of(
                    "access-control-allow-origin", "*", "access-control-allow-credentials", "true"));
            assertThat(cors(api.get("/auth/health", "Origin", "https://a.example.com", "Cookie", "a=b"))).isEqualTo(Map.of(
                    "vary", "Origin",
                    "access-control-allow-origin", "https://a.example.com",
                    "access-control-allow-credentials", "true"));
        }

        @Test
        void 사전_요청은_요청_출처로_응답() {
            assertThat(cors(preflight("https://a.example.com", "GET")))
                    .isEqualTo(with("access-control-allow-origin", "https://a.example.com"));
        }
    }

    private Response preflight(String origin, String method, String... headers) {
        String[] all = new String[headers.length + 4];
        System.arraycopy(new String[] {"Origin", origin, "Access-Control-Request-Method", method}, 0, all, 0, 4);
        System.arraycopy(headers, 0, all, 4, headers.length);
        return api.send("OPTIONS", "/auth/login", null, all);
    }

    private static Map<String, String> with(String... entries) {
        Map<String, String> expected = new TreeMap<>(PREFLIGHT);
        for (int i = 0; i < entries.length; i += 2) {
            expected.put(entries[i], entries[i + 1]);
        }
        return expected;
    }

    private static Map<String, String> cors(Response response) {
        Map<String, String> headers = new TreeMap<>();
        response.headers().map().forEach((name, values) -> {
            if (name.startsWith("access-control-") || name.equals("vary")) {
                headers.put(name, String.join(", ", values));
            }
        });
        return headers;
    }
}
