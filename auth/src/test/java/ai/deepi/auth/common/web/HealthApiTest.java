package ai.deepi.auth.common.web;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.support.ApiClient.Response;
import ai.deepi.auth.support.IntegrationTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;

class HealthApiTest extends IntegrationTest {

    @ParameterizedTest
    @ValueSource(strings = {"*/*", "text/html", "garbage"})
    void 상태_확인은_Accept와_관계없이_JSON_응답(String accept) {
        Response response = api.get("/auth/health", "Accept", accept);

        assertThat(response.status()).isEqualTo(200);
        assertThat(response.header("Content-Type")).isEqualTo("application/json");
        assertThat(response.body()).isEqualTo("{\"status\":\"ok\"}");
    }

    @ParameterizedTest
    @CsvSource({"HEAD, GET", "POST, GET", "PUT, GET", "DELETE, GET"})
    void 허용하지_않은_메서드는_405(String method, String allow) {
        Response response = api.send(method, "/auth/health", null);

        assertThat(response.status()).isEqualTo(405);
        assertThat(response.header("Allow")).isEqualTo(allow);
        if (!method.equals("HEAD")) {
            assertThat(response.body()).isEqualTo("{\"detail\":\"Method Not Allowed\"}");
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"/", "/nope", "/auth/health/", "/docs", "/redoc", "/openapi.json", "/error"})
    void 없는_경로는_404(String path) {
        Response response = api.get(path);

        assertThat(response.status()).isEqualTo(404);
        assertThat(response.header("Content-Type")).isEqualTo("application/json");
        assertThat(response.body()).isEqualTo("{\"detail\":\"Not Found\"}");
    }

    @Test
    void 없는_경로의_HEAD는_404() {
        assertThat(api.send("HEAD", "/nope", null).status()).isEqualTo(404);
    }

    @Test
    void 응답에_v1_4_0에_없는_보안_헤더와_세션_쿠키_미포함() {
        Response response = api.get("/auth/health");

        assertThat(response.headers().map().keySet())
                .doesNotContain("set-cookie", "x-frame-options", "x-content-type-options", "cache-control");
    }

    @Test
    void query에_특수_문자가_있어도_정상_처리() throws Exception {
        // HttpClient는 이 문자들을 거부하므로 소켓으로 직접 전송
        assertThat(RawHttp.send(api.port(), "GET /auth/health?a=|{}\"^`<>[]\\ HTTP/1.1")).startsWith("HTTP/1.1 200");
    }

    @ParameterizedTest
    @ValueSource(strings = {"/auth//health", "/auth/./health", "/auth/x/../health", "/auth/health;a=1"})
    void 비정규_경로는_Spring_Security가_400으로_거부(String path) {
        Response response = api.get(path);

        assertThat(response.status()).isEqualTo(400);
        assertThat(response.body()).isEqualTo("{\"detail\":\"Bad Request\"}");
    }

    @Test
    void 인코딩한_슬래시는_Tomcat이_400으로_거부() {
        assertThat(api.get("/auth%2Fhealth").status()).isEqualTo(400);
    }
}
