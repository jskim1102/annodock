package ai.deepi.auth.support;

import org.springframework.jdbc.core.simple.JdbcClient;

/** 테이블의 행을 변경할 때 지정한 횟수만큼 PostgreSQL 오류를 일으킴. 횟수는 롤백 후에도 유지 */
public final class DatabaseFault implements AutoCloseable {

    private final JdbcClient db;

    private DatabaseFault(JdbcClient db) {
        this.db = db;
    }

    public static DatabaseFault on(JdbcClient db, String operation, String table, String sqlState, int times) {
        db.sql("CREATE SEQUENCE fault_count").update();
        db.sql("""
                CREATE FUNCTION fault() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN
                    IF nextval('fault_count') <= %d THEN
                        RAISE EXCEPTION 'fault' USING ERRCODE = '%s';
                    END IF;
                    RETURN NEW;
                END $$
                """.formatted(times, sqlState)).update();
        db.sql("CREATE TRIGGER fault BEFORE %s ON %s FOR EACH ROW EXECUTE FUNCTION fault()".formatted(operation, table))
                .update();
        return new DatabaseFault(db);
    }

    @Override
    public void close() {
        db.sql("DROP FUNCTION fault() CASCADE").update();
        db.sql("DROP SEQUENCE fault_count").update();
    }
}
