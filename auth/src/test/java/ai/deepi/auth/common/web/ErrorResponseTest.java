package ai.deepi.auth.common.web;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.support.ApiClient.Response;
import ai.deepi.auth.support.IntegrationTest;
import jakarta.persistence.EntityManager;
import java.time.Instant;
import java.util.Map;
import java.util.concurrent.locks.LockSupport;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.context.annotation.Import;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@Import(ErrorResponseTest.ProbeController.class)
@ExtendWith(OutputCaptureExtension.class)
class ErrorResponseTest extends IntegrationTest {

    @RestController
    static class ProbeController {

        private final JdbcClient db;
        private final EntityManager entityManager;

        ProbeController(JdbcClient db, EntityManager entityManager) {
            this.db = db;
            this.entityManager = entityManager;
        }

        @GetMapping("/probe/text")
        void text() {
            throw new ApiException(HttpStatus.UNAUTHORIZED, "invalid credentials");
        }

        @GetMapping("/probe/object")
        void object() {
            throw new ApiException(HttpStatus.FORBIDDEN, "email_not_verified", "email verification required");
        }

        @GetMapping("/probe/duplicate")
        void duplicate() {
            for (int i = 0; i < 2; i++) {
                db.sql("INSERT INTO users (email) VALUES ('victim@example.com')").update();
            }
        }

        @GetMapping("/probe/jpa")
        void jpa() {
            entityManager.createNativeQuery("SELECT CAST(CAST(:value AS text) AS integer)")
                    .setParameter("value", "victim@example.com")
                    .getSingleResult();
        }

        @GetMapping("/probe/nested")
        void nested() {
            throw new IllegalStateException("outer victim@example.com", new RuntimeException("inner victim@example.com"));
        }
    }

    @Test
    void 업무_오류의_문자열과_객체_형식() {
        Response text = api.get("/probe/text", "Accept", "text/html");
        assertThat(text.status()).isEqualTo(401);
        assertThat(text.header("Content-Type")).isEqualTo("application/json");
        assertThat(text.body()).isEqualTo("{\"detail\":\"invalid credentials\"}");

        Response object = api.get("/probe/object");
        assertThat(object.status()).isEqualTo(403);
        assertThat(object.json().get("detail").properties()).extracting(Map.Entry::getKey).containsExactly("code", "message");
        assertThat(object.json().at("/detail/code").stringValue()).isEqualTo("email_not_verified");
        assertThat(object.json().at("/detail/message").stringValue()).isEqualTo("email verification required");
    }

    @Test
    void 처리하지_않은_DB_예외는_제약_이름만_기록(CapturedOutput output) {
        Response response = api.get("/probe/duplicate");

        assertThat(response.status()).isEqualTo(500);
        assertThat(response.header("Content-Type")).startsWith("text/plain");
        assertThat(response.body()).isEqualTo("Internal Server Error");
        assertThat(output).contains("23505", "users_email_key", "ProbeController.duplicate").doesNotContain("victim@example.com");
    }

    @Test
    void JPA_오류_문장의_입력값은_기록하지_않음(CapturedOutput output) {
        assertThat(api.get("/probe/jpa").status()).isEqualTo(500);

        assertThat(output).contains("22P02", "ProbeController.jpa").doesNotContain("victim@example.com");
    }

    @Test
    void 처리하지_않은_예외는_종류와_위치만_기록(CapturedOutput output) {
        assertThat(api.get("/probe/nested").status()).isEqualTo(500);

        assertThat(output)
                .contains("java.lang.IllegalStateException", "Caused by: java.lang.RuntimeException", "ProbeController.nested")
                .doesNotContain("victim@example.com");
    }

    @Test
    void 접속_로그는_query를_제외하고_한_줄_기록(CapturedOutput output) {
        api.get("/auth/health?code=secret-code");

        awaitAccessLog(output, "127.0.0.1 \"GET /auth/health HTTP/1.1\" 200");
        assertThat(output.getOut()).doesNotContain("secret-code");
    }

    @Test
    void 없는_경로는_접속_로그만_기록(CapturedOutput output) {
        api.get("/scan-target");

        awaitAccessLog(output, "\"GET /scan-target HTTP/1.1\" 404");
        assertThat(output.getOut().lines().filter(line -> line.contains("scan-target"))).hasSize(1);
    }

    @Test
    void 해석할_수_없는_요청의_주소는_기록하지_않음(CapturedOutput output) throws Exception {
        assertThat(RawHttp.send(api.port(), "GET /auth/health?code=secret-code\u0001 HTTP/1.1")).startsWith("HTTP/1.1 400");
        assertThat(RawHttp.send(api.port(), "GET /auth/health HTTP/1.1", "Cookie: a=secret-code\u00e9\u0001;=")).startsWith("HTTP/1.1");

        assertThat(output).doesNotContain("secret-code");
    }

    // Tomcat은 응답을 보낸 뒤에 접속 로그를 기록함
    private static void awaitAccessLog(CapturedOutput output, String text) {
        Instant deadline = Instant.now().plusSeconds(5);
        while (!output.getOut().contains(text)) {
            assertThat(Instant.now()).as("접속 로그에 없음: " + text).isBefore(deadline);
            LockSupport.parkNanos(10_000_000);
        }
    }
}
