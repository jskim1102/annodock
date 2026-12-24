package ai.deepi.auth.common.web;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.support.IntegrationTest;
import jakarta.servlet.http.HttpServletRequest;
import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.context.annotation.Import;
import org.springframework.test.context.TestPropertySource;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@Import(ProxyTest.ProbeController.class)
class ProxyTest extends IntegrationTest {

    @RestController
    static class ProbeController {

        @GetMapping("/probe/client")
        Object client(HttpServletRequest request) {
            return java.util.Map.of("client", request.getScheme() + " " + request.getRemoteAddr());
        }
    }

    @Test
    void 신뢰_프록시가_없으면_전달_헤더_무시() {
        assertThat(client("X-Forwarded-For", "203.0.113.7", "X-Forwarded-Proto", "https")).isEqualTo("http 127.0.0.1");
    }

    @Nested
    @TestPropertySource(properties = "env.FORWARDED_ALLOW_IPS=10.0.0.0/8")
    class 접속_상대가_신뢰_대역_밖 {

        @Test
        void 전달_헤더_무시() {
            assertThat(client("X-Forwarded-For", "203.0.113.7", "X-Forwarded-Proto", "https")).isEqualTo("http 127.0.0.1");
        }
    }

    @Nested
    @TestPropertySource(properties = "env.FORWARDED_ALLOW_IPS=127.0.0.1,10.0.0.0/8")
    class 접속_상대가_신뢰_프록시 {

        @ParameterizedTest
        @CsvSource(delimiter = '|', value = {
            "203.0.113.7 | 203.0.113.7",
            "1.1.1.1, 203.0.113.7 | 203.0.113.7",
            "203.0.113.7, 10.0.0.2 | 203.0.113.7",
            "10.0.0.3, 10.0.0.2 | 10.0.0.3",
            "203.0.113.7, unknown | unknown",
            "203.0.113.7, 10.1 | 10.1",
            "203.0.113.7, | 127.0.0.1",
            "'' | 127.0.0.1",
            "2001:db8::1 | 2001:db8::1",
        })
        void 오른쪽부터_신뢰하지_않는_첫_주소_선택(String forwardedFor, String expected) {
            assertThat(client("X-Forwarded-For", forwardedFor)).isEqualTo("http " + expected);
        }

        @Test
        void 헤더가_반복되면_마지막_값_사용() {
            assertThat(client("X-Forwarded-For", "203.0.113.7", "X-Forwarded-For", "203.0.113.8"))
                    .isEqualTo("http 203.0.113.8");
        }

        @ParameterizedTest
        @CsvSource({"https, https", "http, http", "HTTPS, http", "ftp, http"})
        void scheme_지정(String proto, String expected) {
            assertThat(client("X-Forwarded-Proto", proto)).isEqualTo(expected + " 127.0.0.1");
        }

        @Test
        void 같은_연결의_다음_요청에_이전_주소가_남지_않음() {
            // HttpClient는 연결을 재사용함
            assertThat(client("X-Forwarded-For", "203.0.113.7", "X-Forwarded-Proto", "https")).isEqualTo("https 203.0.113.7");
            assertThat(client()).isEqualTo("http 127.0.0.1");
        }
    }

    private String client(String... headers) {
        return api.get("/probe/client", headers).json().get("client").stringValue();
    }
}
