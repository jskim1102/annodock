package ai.deepi.auth.common.web;

import java.util.Map;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
class HealthController {

    // DB는 확인하지 않음. DB가 중단되어도 200(v1.4.0과 같음)
    @GetMapping("/auth/health")
    Map<String, String> health() {
        return Map.of("status", "ok");
    }
}
