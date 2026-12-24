package ai.deepi.auth.common.db;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import ai.deepi.auth.common.config.InvalidSettingsException;
import ai.deepi.auth.support.TestPostgres;
import java.sql.Connection;
import java.util.List;
import java.util.concurrent.Callable;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import javax.sql.DataSource;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;

class SchemaAdoptionTest {

    private DataSource dataSource;
    private JdbcClient db;

    @BeforeEach
    void createDatabase() {
        dataSource = TestPostgres.dataSource(TestPostgres.createDatabase());
        db = JdbcClient.create(dataSource);
    }

    @Test
    void 빈_DB에_v1_4_0과_같은_구조_생성() {
        start();

        assertThat(SchemaAdoption.describe(db).stream().filter(line -> !line.contains("flyway_schema_history")))
                .containsExactlyInAnyOrderElementsOf(SchemaAdoption.expectedSchema());
        assertThat(history()).containsExactly("SQL");
        // Python v1.4.0으로 복귀할 때 필요
        assertThat(db.sql("SELECT version_num FROM alembic_version").query(String.class).list())
                .containsExactly("d5a83f6c17e4");
    }

    @Test
    void Python이_만든_DB는_데이터를_보존하며_승계() {
        createPythonSchema();
        db.sql("INSERT INTO users (id, email, username) VALUES (41, 'owner@example.com', 'owner')").update();
        db.sql("SELECT setval('users_id_seq', 41)").query(Long.class).single();

        start();

        assertThat(history()).containsExactly("BASELINE");
        assertThat(db.sql("SELECT id FROM users WHERE username = 'owner'").query(Integer.class).single()).isEqualTo(41);
        assertThat(db.sql("INSERT INTO users (username) VALUES ('next') RETURNING id").query(Integer.class).single())
                .isEqualTo(42);
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void 한_번_승계하거나_생성한_DB는_그대로_재시작(boolean adopted) {
        if (adopted) {
            createPythonSchema();
        }
        start();
        // 승계한 뒤 관리자가 인덱스를 지워도 시작을 막지 않음
        db.sql("DROP INDEX ix_refresh_tokens_user_id").update();

        start();

        assertThat(history()).hasSize(1);
    }

    @Test
    void 이전_버전의_DB는_변경하지_않고_중단() {
        createPythonSchema();
        db.sql("UPDATE alembic_version SET version_num = 'a7bd24c390e1'").update();

        assertRejected("a7bd24c390e1");
    }

    @Test
    void 버전이_둘_이상인_DB는_중단() {
        createPythonSchema();
        db.sql("INSERT INTO alembic_version VALUES ('a7bd24c390e1')").update();

        assertRejected("a7bd24c390e1");
    }

    @Test
    void 버전_기록이_없는_DB는_중단() {
        db.sql("CREATE TABLE users (id integer PRIMARY KEY)").update();

        assertRejected("alembic_version");
    }

    @Test
    void 버전_테이블이_비어_있으면_중단() {
        createPythonSchema();
        db.sql("DELETE FROM alembic_version").update();

        assertRejected("alembic_version");
    }

    @ParameterizedTest
    @CsvSource(delimiter = '|', value = {
        "ALTER TABLE auth_identities DROP CONSTRAINT uq_provider_uid | uq_provider_uid",
        "ALTER TABLE users ALTER COLUMN email SET NOT NULL | users.email",
        "ALTER TABLE users ALTER COLUMN email_verification_required DROP DEFAULT | users.email_verification_required",
        "ALTER TABLE oauth_states DROP COLUMN browser_hash | oauth_states.browser_hash",
        "ALTER TABLE users ALTER COLUMN id TYPE bigint | users.id",
        "ALTER TABLE refresh_tokens DROP CONSTRAINT refresh_tokens_user_id_fkey | refresh_tokens_user_id_fkey",
        "DROP INDEX ix_refresh_tokens_chain_id | ix_refresh_tokens_chain_id",
        "DROP TABLE oauth_codes | oauth_codes",
        "ALTER TABLE users ADD COLUMN phone varchar NOT NULL | users.phone",
        "ALTER TABLE users ADD CONSTRAINT short CHECK (length(username) < 10) | short",
        "CREATE UNIQUE INDEX one_hash ON users (password_hash) | one_hash",
        "ALTER TABLE refresh_tokens ADD CONSTRAINT one_session EXCLUDE USING btree (user_id WITH =) | one_session",
    })
    void 구조가_다르면_해당_항목을_알리고_중단(String change, String item) {
        createPythonSchema();
        db.sql(change).update();

        assertRejected(item);
    }

    @ParameterizedTest
    @ValueSource(strings = {
        "CREATE INDEX extra ON users (created_at)",
        "CREATE TABLE audit (id integer PRIMARY KEY, note varchar UNIQUE)",
    })
    void 일반_인덱스와_다른_테이블의_추가는_허용(String change) {
        createPythonSchema();
        db.sql(change).update();

        start();

        assertThat(history()).containsExactly("BASELINE");
    }

    @Test
    void 첫_기록이_없는_이력_테이블이_있으면_중단() {
        start();
        db.sql("DELETE FROM flyway_schema_history").update();

        assertThatThrownBy(this::start).isInstanceOf(InvalidSettingsException.class);
        assertThat(history()).isEmpty();
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void 동시에_시작한_두_인스턴스_모두_성공(boolean adopted) throws Exception {
        if (adopted) {
            createPythonSchema();
        }
        try (var executor = Executors.newFixedThreadPool(4)) {
            List<Callable<Object>> starts = List.of(
                    Executors.callable(this::start), Executors.callable(this::start),
                    Executors.callable(this::start), Executors.callable(this::start));
            for (Future<Object> result : executor.invokeAll(starts)) {
                result.get();
            }
        }

        assertThat(history()).hasSize(1);
    }

    @Test
    void 다른_인스턴스가_구조를_만드는_동안에는_대기() throws Exception {
        try (var executor = Executors.newSingleThreadExecutor(); Connection other = dataSource.getConnection()) {
            other.setAutoCommit(false);
            other.createStatement().execute("SELECT pg_advisory_xact_lock(" + SchemaAdoption.LOCK_KEY + ")");
            // Flyway는 첫 migration보다 먼저 이력 테이블을 만들어 커밋함
            db.sql("CREATE TABLE flyway_schema_history (version varchar, success boolean)").update();

            Future<?> start = executor.submit(this::start);
            awaitLockWait();
            db.sql("DROP TABLE flyway_schema_history").update();
            other.commit();

            start.get(10, TimeUnit.SECONDS);
        }
        assertThat(history()).containsExactly("SQL");
    }

    private void awaitLockWait() throws InterruptedException {
        String waiting = """
                SELECT count(*) FROM pg_stat_activity
                 WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory'
                """;
        for (int i = 0; i < 200 && db.sql(waiting).query(Integer.class).single() == 0; i++) {
            Thread.sleep(20);
        }
        assertThat(db.sql(waiting).query(Integer.class).single()).isOne();
    }

    private void start() {
        new SchemaAdoption().migrate(Flyway.configure().dataSource(dataSource).load());
    }

    private void createPythonSchema() {
        new ResourceDatabasePopulator(new ClassPathResource("v1_4_0_alembic.sql")).execute(dataSource);
    }

    private void assertRejected(String item) {
        assertThatThrownBy(this::start)
                .isInstanceOf(InvalidSettingsException.class)
                .hasMessageContaining(item);
        assertThat(db.sql("SELECT to_regclass('flyway_schema_history') IS NULL").query(Boolean.class).single()).isTrue();
    }

    private List<String> history() {
        return db.sql("SELECT type FROM flyway_schema_history ORDER BY installed_rank").query(String.class).list();
    }
}
