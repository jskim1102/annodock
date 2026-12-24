package ai.deepi.auth.support;

import java.util.HashMap;
import java.util.Map;

/** 테스트 서버에 전달하는 환경변수의 기본값 */
public final class TestEnvironment {

    private TestEnvironment() {}

    /** DB에 연결하지 않는 단위 테스트용 */
    public static Map<String, String> variables() {
        return variables("postgresql+asyncpg://postgres:test@localhost:1/unused");
    }

    public static Map<String, String> variables(String databaseUrl) {
        // 한도는 통합 테스트가 서버를 함께 쓰므로 넉넉하게 지정하고, 한도 테스트에서만 줄임
        return new HashMap<>(Map.ofEntries(
                Map.entry("DATABASE_URL", databaseUrl),
                Map.entry("ALLOWED_REDIRECT_URIS", "http://localhost:5176/auth/callback"),
                Map.entry("CORS_ORIGINS", "http://localhost:5176"),
                Map.entry("SMTP_TLS_MODE", "none"),
                Map.entry("SMTP_HOST", "127.0.0.1"),
                Map.entry("SMTP_PORT", String.valueOf(TestServices.MAIL.getSmtp().getPort())),
                Map.entry("SMTP_FROM", "no-reply@auth.example"),
                Map.entry("APP_BASE_URL", "http://localhost:5176"),
                Map.entry("RATE_LIMIT_LOGIN", "100000/minute"),
                Map.entry("RATE_LIMIT_RESET", "100000/minute"),
                Map.entry("RATE_LIMIT_MAIL_ADDRESS", "100000/minute"),
                Map.entry("JWT_PRIVATE_KEY_PATH", TestKeys.PRIVATE_KEY.toString()),
                Map.entry("JWT_PUBLIC_KEY_PATH", TestKeys.PUBLIC_KEY.toString())));
    }
}
