package ai.deepi.auth.support;

import java.util.List;
import org.springframework.boot.test.system.CapturedOutput;

/** 표준 출력에 기록된 보안 이벤트 */
public final class SecurityEvents {

    private SecurityEvents() {}

    /** "이벤트 이름 사용자 번호" 목록. 형식이 다른 줄이 있으면 원문 그대로 반환 */
    public static List<String> in(CapturedOutput output) {
        return output.getOut().lines().filter(line -> line.contains("\"event\"")).map(line -> line.replaceFirst(
                "^\\{\"event\": \"(\\w+)\", \"ts\": \"[^\"]+\", \"ip\": \"127\\.0\\.0\\.1\", \"user_id\": (\\w+)}$", "$1 $2"))
                .toList();
    }
}
