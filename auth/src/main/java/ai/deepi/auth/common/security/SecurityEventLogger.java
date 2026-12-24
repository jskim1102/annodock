package ai.deepi.auth.common.security;

import jakarta.servlet.http.HttpServletRequest;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import org.jspecify.annotations.Nullable;
import org.springframework.stereotype.Component;
import tools.jackson.databind.json.JsonMapper;

/** 사고 조사에 쓰는 보안 이벤트를 표준 출력에 JSON 한 줄로 기록. 비밀번호, 토큰, 이메일은 넣지 않음 */
@Component
public class SecurityEventLogger {

    // Instant.toString()은 밀리초가 0이면 생략함
    private static final DateTimeFormatter TIME =
            DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC);

    private final JsonMapper json;

    SecurityEventLogger(JsonMapper json) {
        this.json = json;
    }

    public void log(String event, HttpServletRequest request, @Nullable Integer userId) {
        // 공백과 필드 순서까지 v1.4.0과 같은 형식
        System.out.println("{\"event\": \"%s\", \"ts\": \"%s\", \"ip\": %s, \"user_id\": %s}".formatted(
                event, TIME.format(Instant.now()), json.writeValueAsString(request.getRemoteAddr()), userId));
    }
}
