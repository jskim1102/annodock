package ai.deepi.auth.support;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.SettingsInitializer;
import ai.deepi.auth.common.config.AuthSettings;
import ai.deepi.auth.common.security.SecureTokens;
import ai.deepi.auth.mail.AuthMailer;
import ai.deepi.auth.local.PasswordHasher;
import com.zaxxer.hikari.HikariDataSource;
import jakarta.mail.MessagingException;
import jakarta.mail.internet.MimeMessage;
import java.io.IOException;
import java.time.Instant;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.locks.LockSupport;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.mockito.Mockito;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.support.BeanDefinitionRegistry;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.util.TestPropertyValues;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.context.ApplicationContextInitializer;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.core.env.EnumerablePropertySource;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ContextConfiguration;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import org.springframework.transaction.support.TransactionTemplate;

/** 실제 포트와 PostgreSQL을 사용하는 통합 테스트. 환경변수는 @TestPropertySource의 env.이름으로 변경 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@ContextConfiguration(initializers = IntegrationTest.TestSettings.class)
public abstract class IntegrationTest {

    protected static final String PASSWORD = "S3cret-pass!";

    // v1.4.0 서버의 passlib이 만든 PASSWORD의 해시
    private static final String PASSWORD_HASH =
            "$argon2id$v=19$m=65536,t=3,p=4$JKQ0JgRAyDmH0BpjTCklZA$jArvHPxmLznDhlsI2meABfefUrfdkIxZ5nTCDdu8IQ4";

    // 실제로 발송하면서, 발송하지 않은 것도 확인하기 위한 spy
    @MockitoSpyBean
    protected AuthMailer mailer;

    // 비밀번호를 계산하는 동안의 상태를 확인하기 위한 spy
    @MockitoSpyBean
    protected PasswordHasher passwordHasher;

    @Autowired
    protected HikariDataSource dataSource;

    @Autowired
    protected JdbcClient db;

    @Autowired
    protected TransactionTemplate transaction;

    protected ApiClient api;

    @BeforeEach
    void connect(@LocalServerPort int port) {
        api = new ApiClient(port);
    }

    @BeforeEach
    void cleanTables() {
        db.sql("""
                TRUNCATE users, auth_identities, refresh_tokens, password_resets,
                         email_verifications, oauth_states, oauth_codes
                """).update();
    }

    protected int createUser(String email) {
        return db.sql("INSERT INTO users (email) VALUES (?) RETURNING id").param(email).query(Integer.class).single();
    }

    /** 이메일 인증 정책이 도입되기 전에 가입한 미인증 계정. 비밀번호는 PASSWORD */
    protected int createAccount(String username, String email) {
        return db.sql("INSERT INTO users (username, email, password_hash) VALUES (?, ?, ?) RETURNING id")
                .params(username, email, PASSWORD_HASH).query(Integer.class).single();
    }

    /** 가입할 때 받은 인증 메일의 토큰 */
    protected String createVerification(int userId) {
        String token = SecureTokens.random(32);
        db.sql("""
                INSERT INTO email_verifications (user_id, token_hash, expires_at, used)
                VALUES (?, ?, now() + interval '1 hour', false)
                """).params(userId, SecureTokens.sha256Hex(token)).update();
        return token;
    }

    protected int count(String table) {
        return db.sql("SELECT count(*) FROM " + table).query(Integer.class).single();
    }

    protected int activeConnections() {
        return dataSource.getHikariPoolMXBean().getActiveConnections();
    }

    /** 메일이 count통 도착할 때까지 대기하고 마지막 메일을 반환 */
    protected MimeMessage awaitMail(int count) {
        assertThat(TestServices.MAIL.waitForIncomingEmail(5000, count)).as("도착한 메일").isTrue();
        MimeMessage[] mails = TestServices.MAIL.getReceivedMessages();
        assertThat(mails).hasSize(count);
        return mails[count - 1];
    }

    /** 메일 본문의 링크에서 토큰을 꺼냄 */
    protected static String tokenIn(MimeMessage mail, String path) {
        try {
            Matcher link = Pattern.compile("http://localhost:5176" + path + "\\?token=([A-Za-z0-9_-]{43})(?!\\S)")
                    .matcher((String) mail.getContent());
            assertThat(link.find()).as("링크 " + path).isTrue();
            return link.group(1);
        } catch (IOException | MessagingException e) {
            throw new IllegalStateException(e);
        }
    }

    @BeforeEach
    void resetServices() throws Exception {
        TestServices.BREACHED_PASSWORDS.reply(request -> StubServer.Reply.of(200, ""));
        TestServices.MAIL.purgeEmailFromAllMailboxes();
    }

    // 응답 후에 발송하므로, 기다리지 않으면 다음 테스트에 이 테스트의 메일이 도착함
    @AfterEach
    protected void awaitSentMails() {
        int sent = Mockito.mockingDetails(mailer).getInvocations().size();
        assertThat(TestServices.MAIL.waitForIncomingEmail(5000, sent)).as("발송한 메일 " + sent + "통 도착").isTrue();
    }

    /** 현재 트랜잭션의 락을 다른 연결이 기다릴 때까지 대기 */
    protected void awaitBlockedConnection() {
        awaitTrue("락을 기다리는 연결", """
                SELECT EXISTS (SELECT 1 FROM pg_locks
                               WHERE NOT granted AND pg_backend_pid() = ANY (pg_blocking_pids(pid)))
                """);
    }

    protected void awaitTrue(String description, String sql) {
        Instant deadline = Instant.now().plusSeconds(5);
        while (!db.sql(sql).query(Boolean.class).single()) {
            assertThat(Instant.now()).as(description).isBefore(deadline);
            LockSupport.parkNanos(10_000_000);
        }
    }

    static class TestSettings implements ApplicationContextInitializer<ConfigurableApplicationContext> {

        @Override
        public void initialize(ConfigurableApplicationContext context) {
            Map<String, String> env = TestEnvironment.variables(TestPostgres.databaseUrl(TestPostgres.createDatabase()));
            env.putAll(overrides(context));
            new SettingsInitializer(AuthSettings.from(env)).initialize(context);
            // 정리 작업이 테스트의 데이터와 DB 연결 수에 영향을 주지 않도록 제외
            context.addBeanFactoryPostProcessor(
                    factory -> ((BeanDefinitionRegistry) factory).removeBeanDefinition("cleanupScheduler"));
            TestPropertyValues.of("auth.breached-password-url=" + TestServices.BREACHED_PASSWORDS.url() + "/range/")
                    .and(Stream.of("naver", "kakao", "google", "github").flatMap(name -> Stream.of("token", "user")
                            .map(api -> "auth.providers.%s.%s-url=%s/%s/%s".formatted(
                                    name, api, TestServices.PROVIDERS.url(), name, api))))
                    .applyTo(context);
        }

        private static Map<String, String> overrides(ConfigurableApplicationContext context) {
            Map<String, String> overrides = new HashMap<>();
            context.getEnvironment().getPropertySources().forEach(source -> {
                if (source instanceof EnumerablePropertySource<?> properties) {
                    for (String name : properties.getPropertyNames()) {
                        if (name.startsWith("env.")) {
                            overrides.put(name.substring("env.".length()), String.valueOf(properties.getProperty(name)));
                        }
                    }
                }
            });
            return overrides;
        }
    }
}
