package ai.deepi.auth;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import ai.deepi.auth.support.IntegrationTest;
import ai.deepi.auth.support.TestEnvironment;
import com.zaxxer.hikari.HikariDataSource;
import jakarta.persistence.EntityManagerFactory;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.dao.DuplicateKeyException;

class ApplicationStartupTest extends IntegrationTest {

    @Autowired
    private HikariDataSource dataSource;

    @Test
    void 엔티티_7개가_실제_테이블_구조와_일치(@Autowired EntityManagerFactory entityManagerFactory) {
        // 불일치하면 ddl-auto=validate가 시작을 중단하므로 개수만 확인
        assertThat(entityManagerFactory.getMetamodel().getEntities()).hasSize(7);
    }

    @Test
    void DB_연결_상한은_v1_4_0과_같음() {
        assertThat(dataSource.getMaximumPoolSize()).isEqualTo(15);
        assertThat(dataSource.getConnectionTimeout()).isEqualTo(30_000);
    }

    @Test
    void DB_제약_위반_오류에_이메일_미포함() {
        db.sql("INSERT INTO users (email) VALUES ('victim@example.com')").update();

        Throwable error = catchThrowable(() ->
                db.sql("INSERT INTO users (email) VALUES (?)").param("victim@example.com").update());

        assertThat(error).isInstanceOf(DuplicateKeyException.class);
        for (Throwable cause = error; cause != null; cause = cause.getCause()) {
            assertThat(cause.getMessage()).contains("users_email_key").doesNotContain("victim@example.com");
        }
    }

    @Test
    void 잘못된_환경변수로는_시작하지_않고_이름을_알림() throws Exception {
        Map<String, String> env = TestEnvironment.variables();
        env.put("DATABASE_URL", "postgresql+asyncpg://u:db-secret@localhost:1/auth");
        env.put("FORWARDED_ALLOW_IPS", "*");
        env.put("RATE_LIMIT_MAIL_IP", "abc");

        ProcessBuilder command = new ProcessBuilder(
                Path.of(System.getProperty("java.home"), "bin", "java").toString(),
                "-cp", System.getProperty("java.class.path"), AuthServiceApplication.class.getName());
        command.environment().putAll(env);
        Process process = command.redirectErrorStream(true).start();
        String output = new String(process.getInputStream().readAllBytes(), StandardCharsets.UTF_8);

        assertThat(process.waitFor()).isNotZero();
        assertThat(output).contains("FORWARDED_ALLOW_IPS", "RATE_LIMIT_MAIL_IP").doesNotContain("db-secret");
    }
}
