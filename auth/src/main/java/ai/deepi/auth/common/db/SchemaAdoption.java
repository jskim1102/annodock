package ai.deepi.auth.common.db;

import ai.deepi.auth.common.config.InvalidSettingsException;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Set;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import javax.sql.DataSource;
import org.flywaydb.core.Flyway;
import org.springframework.boot.flyway.autoconfigure.FlywayMigrationStrategy;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.support.JdbcTransactionManager;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;

/** Python v1.4.0이 만든 DB를 데이터 변경 없이 이어받고, 빈 DB에는 같은 구조를 생성 */
@Component
public class SchemaAdoption implements FlywayMigrationStrategy {

    private static final String ALEMBIC_REVISION = "d5a83f6c17e4";
    static final long LOCK_KEY = 0x61757468L;

    // PostgreSQL 18부터 NOT NULL도 제약(n)으로 조회됨. NOT NULL은 컬럼에서 비교
    private static final String DESCRIBE_SQL = """
            SELECT 'column ' || c.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
                   || CASE WHEN a.attnotnull THEN ' not null' ELSE '' END
                   || coalesce(' default ' || pg_get_expr(d.adbin, d.adrelid), '')
              FROM pg_class c
              JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
              LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
             WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
            UNION ALL
            SELECT 'constraint ' || conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid)
              FROM pg_constraint
             WHERE connamespace = 'public'::regnamespace AND contype <> 'n'
            UNION ALL
            SELECT 'index ' || indexname || ' ' || indexdef FROM pg_indexes WHERE schemaname = 'public'
            UNION ALL
            SELECT 'sequence ' || s.relname || ' owned by ' || t.relname || '.' || a.attname
              FROM pg_class s
              JOIN pg_depend p ON p.objid = s.oid AND p.classid = 'pg_class'::regclass AND p.deptype = 'a'
              JOIN pg_class t ON t.oid = p.refobjid
              JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = p.refobjsubid
             WHERE s.relkind = 'S' AND s.relnamespace = 'public'::regnamespace
            """;

    @Override
    public void migrate(Flyway flyway) {
        DataSource dataSource = flyway.getConfiguration().getDataSource();
        JdbcClient db = JdbcClient.create(dataSource);
        // 동시에 시작한 인스턴스가 상대의 생성 도중 상태를 보고 중단하지 않도록 판별부터 락 안에서 수행
        new TransactionTemplate(new JdbcTransactionManager(dataSource)).executeWithoutResult(status -> {
            db.sql("SELECT pg_advisory_xact_lock(?)").param(LOCK_KEY).query().singleRow();
            if (!isManaged(db) && !isEmpty(db)) {
                requireV140(db);
                flyway.baseline();
            }
            flyway.migrate();
        });
    }

    private static boolean isManaged(JdbcClient db) {
        return exists(db, "flyway_schema_history") && db.sql(
                        "SELECT EXISTS (SELECT 1 FROM flyway_schema_history WHERE version = '1' AND success)")
                .query(Boolean.class).single();
    }

    private static boolean isEmpty(JdbcClient db) {
        return db.sql("""
                        SELECT NOT EXISTS (SELECT 1 FROM pg_class
                                            WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p'))
                        """)
                .query(Boolean.class).single();
    }

    private static void requireV140(JdbcClient db) {
        if (exists(db, "flyway_schema_history")) {
            throw unsupported("flyway_schema_history has no record of version 1");
        }
        if (!exists(db, "alembic_version")) {
            throw unsupported("tables exist but alembic_version does not");
        }
        List<String> revisions = db.sql("SELECT version_num FROM alembic_version").query(String.class).list();
        if (!revisions.equals(List.of(ALEMBIC_REVISION))) {
            throw unsupported("alembic_version is " + revisions + ", expected " + ALEMBIC_REVISION);
        }

        List<String> expected = expectedSchema();
        List<String> actual = describe(db);
        List<String> differences = Stream.concat(
                        expected.stream().filter(line -> !actual.contains(line)).map(line -> "missing: " + line),
                        actual.stream().filter(line -> !expected.contains(line) && isStructural(line, expected))
                                .map(line -> "unexpected: " + line))
                .toList();
        if (!differences.isEmpty()) {
            throw unsupported("structure differs from v1.4.0\n  " + String.join("\n  ", differences));
        }
    }

    // UNIQUE가 아닌 인덱스와 다른 테이블은 동작에 영향이 없으므로 추가를 허용
    private static boolean isStructural(String line, List<String> expected) {
        Set<String> tables = expected.stream()
                .filter(item -> item.startsWith("column "))
                .map(item -> item.substring("column ".length(), item.indexOf('.')))
                .collect(Collectors.toSet());
        return tables.stream().anyMatch(table -> line.startsWith("column " + table + ".")
                || line.startsWith("constraint " + table + " ")
                || line.contains(" CREATE UNIQUE INDEX ") && line.contains(" ON public." + table + " "));
    }

    private static boolean exists(JdbcClient db, String table) {
        return db.sql("SELECT to_regclass(?) IS NOT NULL").param("public." + table).query(Boolean.class).single();
    }

    private static InvalidSettingsException unsupported(String reason) {
        return new InvalidSettingsException("DATABASE_URL: unsupported schema, nothing was changed: " + reason);
    }

    static List<String> describe(JdbcClient db) {
        return db.sql(DESCRIBE_SQL).query(String.class).list();
    }

    static List<String> expectedSchema() {
        try {
            return new ClassPathResource("db/v1_4_0_schema.txt").getContentAsString(StandardCharsets.UTF_8).lines().toList();
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
    }
}
