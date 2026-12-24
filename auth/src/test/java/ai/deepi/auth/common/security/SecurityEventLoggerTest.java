package ai.deepi.auth.common.security;

import static org.assertj.core.api.Assertions.assertThat;

import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockHttpServletRequest;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

class SecurityEventLoggerTest {

    // 버퍼를 비우지 않고 종료하는 별도 프로세스
    static class Probe {
        public static void main(String[] args) {
            SecurityEventLogger events = new SecurityEventLogger(new JsonMapper());
            MockHttpServletRequest request = new MockHttpServletRequest();
            request.setRemoteAddr("203.0.113.7");
            events.log("login_failed", request, 7);
            request.setRemoteAddr("a\"b");
            events.log("login_failed", request, null);
            Runtime.getRuntime().halt(0);
        }
    }

    @Test
    void 강제로_종료되어도_표준_출력에_한_줄씩_기록() throws Exception {
        Process process = new ProcessBuilder(
                Path.of(System.getProperty("java.home"), "bin", "java").toString(),
                "-cp", System.getProperty("java.class.path"), Probe.class.getName())
                .redirectError(ProcessBuilder.Redirect.DISCARD).start();
        String[] lines = new String(process.getInputStream().readAllBytes(), StandardCharsets.UTF_8).split("\n");

        assertThat(lines).hasSize(2);
        // 로그를 문자열로 검색하는 곳이 있을 수 있으므로 공백과 순서까지 v1.4.0과 같게 유지
        assertThat(lines[0]).matches("\\{\"event\": \"login_failed\", \"ts\": \"\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z\", "
                + "\"ip\": \"203\\.0\\.113\\.7\", \"user_id\": 7}");
        JsonNode second = new JsonMapper().readTree(lines[1]);
        assertThat(second.get("ip").stringValue()).isEqualTo("a\"b");
        assertThat(second.get("user_id").isNull()).isTrue();
        assertThat(Duration.between(Instant.parse(second.get("ts").stringValue()), Instant.now()).abs())
                .isLessThan(Duration.ofMinutes(1));
    }
}
