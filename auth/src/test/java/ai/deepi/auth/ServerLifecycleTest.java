package ai.deepi.auth;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.common.config.AuthSettings;
import ai.deepi.auth.support.ApiClient;
import ai.deepi.auth.support.ApiClient.Response;
import ai.deepi.auth.support.StubServer.Reply;
import ai.deepi.auth.support.TestEnvironment;
import ai.deepi.auth.support.TestPostgres;
import ai.deepi.auth.support.TestServices;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.sql.Connection;
import java.sql.Statement;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.locks.LockSupport;
import java.util.function.BooleanSupplier;
import javax.sql.DataSource;
import org.junit.jupiter.api.Test;
import org.springframework.boot.SpringApplication;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.jdbc.core.simple.JdbcClient;

/** 서버의 시작과 종료 */
class ServerLifecycleTest {

    private final String database = TestPostgres.createDatabase();
    private final Map<String, String> env = TestEnvironment.variables(TestPostgres.databaseUrl(database));

    @Test
    void 시작하면_만료된_토큰을_삭제() {
        start().close();
        JdbcClient db = JdbcClient.create(TestPostgres.dataSource(database));
        insertExpiredState(db);

        try (ConfigurableApplicationContext _ = start()) {
            await("만료된 토큰 삭제", () -> db.sql("SELECT count(*) FROM oauth_states").query(Integer.class).single() == 0);
        }
    }

    @Test
    void 종료하면_진행_중인_요청을_마치고_그_요청의_메일까지_발송() throws Exception {
        TestServices.MAIL.purgeEmailFromAllMailboxes();
        TestServices.BREACHED_PASSWORDS.reply(request -> new Reply(200, Map.of(), "A:0", Duration.ofSeconds(1)));
        ConfigurableApplicationContext context = start();
        ApiClient api = client(context);

        CompletableFuture<Response> signup = CompletableFuture.supplyAsync(() -> signup(api));
        await("가입 요청 처리", () -> !TestServices.BREACHED_PASSWORDS.requests().isEmpty());
        context.close();

        assertThat(signup.join().status()).isEqualTo(201);
        assertThat(TestServices.MAIL.getReceivedMessages()).hasSize(1);
    }

    @Test
    void 끝나지_않는_요청과_메일이_있어도_10초_안에_종료() throws Exception {
        TestServices.BREACHED_PASSWORDS.reply(request -> Reply.of(200, ""));
        TestServices.PROVIDERS.reply(request -> new Reply(200, Map.of(), "{}", Duration.ofSeconds(30)));
        // 연결만 받고 응답하지 않는 메일 서버
        try (ServerSocket mailServer = new ServerSocket(0, 10, InetAddress.getLoopbackAddress())) {
            env.put("SMTP_PORT", String.valueOf(mailServer.getLocalPort()));
            env.put("OAUTH_REDIRECT_BASE", "http://localhost:5176");
            ConfigurableApplicationContext context = start();
            ApiClient api = client(context);
            assertThat(signup(api).status()).isEqualTo(201);
            try (Socket _ = mailServer.accept()) {
                Response started = api.get("/auth/oauth/google/authorize");
                String state = started.header("Location").replaceFirst(".*[?&]state=([^&]+).*", "$1");
                CompletableFuture.supplyAsync(() -> api.get("/auth/oauth/google/callback?code=c&state=" + state,
                        "Cookie", started.cookies().getFirst().split(";")[0]));
                await("제공자와 통신", () -> !TestServices.PROVIDERS.requests().isEmpty());

                Instant start = Instant.now();
                context.close();

                assertThat(Duration.between(start, Instant.now())).isLessThan(Duration.ofSeconds(9));
            }
        }
    }

    @Test
    void 정리_작업이_DB에서_대기_중이어도_바로_종료() throws Exception {
        start().close();
        DataSource dataSource = TestPostgres.dataSource(database);
        insertExpiredState(JdbcClient.create(dataSource));
        try (Connection connection = dataSource.getConnection(); Statement statement = connection.createStatement()) {
            connection.setAutoCommit(false);
            statement.execute("SELECT 1 FROM oauth_states FOR UPDATE");
            ConfigurableApplicationContext context = start();
            await("정리 작업의 락 대기", () -> JdbcClient.create(dataSource).sql("""
                    SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
                    """).query(Integer.class).single() == 1);

            Instant start = Instant.now();
            context.close();

            assertThat(Duration.between(start, Instant.now())).isLessThan(Duration.ofSeconds(2));
        }
    }

    private static void insertExpiredState(JdbcClient db) {
        db.sql("""
                INSERT INTO oauth_states (provider, state_hash, code_verifier, used, expires_at)
                VALUES ('google', 'hash', 'v', false, now() - interval '1 day')
                """).update();
    }

    private ConfigurableApplicationContext start() {
        SpringApplication application = new SpringApplication(AuthServiceApplication.class);
        application.addInitializers(new SettingsInitializer(AuthSettings.from(env)));
        return application.run("--server.port=0",
                "--auth.breached-password-url=" + TestServices.BREACHED_PASSWORDS.url() + "/range/",
                "--auth.providers.google.token-url=" + TestServices.PROVIDERS.url() + "/google/token");
    }

    private static ApiClient client(ConfigurableApplicationContext context) {
        return new ApiClient(context.getEnvironment().getRequiredProperty("local.server.port", Integer.class));
    }

    private static Response signup(ApiClient api) {
        return api.post("/auth/signup",
                Map.of("username", "sample", "email", "sample@example.com", "password", "S3cret-pass!"));
    }

    private static void await(String description, BooleanSupplier condition) {
        Instant deadline = Instant.now().plusSeconds(5);
        while (!condition.getAsBoolean()) {
            assertThat(Instant.now()).as(description).isBefore(deadline);
            LockSupport.parkNanos(10_000_000);
        }
    }
}
