package ai.deepi.auth.support;

import java.sql.Connection;
import java.sql.SQLException;
import java.util.concurrent.atomic.AtomicInteger;
import javax.sql.DataSource;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.testcontainers.postgresql.PostgreSQLContainer;

/** 모든 테스트가 공유하는 PostgreSQL. 컨테이너는 하나만 띄우고 DB를 나누어 사용 */
public final class TestPostgres {

    private static final PostgreSQLContainer CONTAINER = new PostgreSQLContainer("postgres:16-alpine");
    private static final AtomicInteger SEQUENCE = new AtomicInteger();

    static {
        CONTAINER.start();
    }

    private TestPostgres() {}

    /** 빈 DB를 만들고 이름 반환 */
    public static String createDatabase() {
        String name = "test_" + SEQUENCE.incrementAndGet();
        try (Connection connection = CONTAINER.createConnection("");
                var statement = connection.createStatement()) {
            statement.execute("CREATE DATABASE " + name);
        } catch (SQLException e) {
            throw new IllegalStateException(e);
        }
        return name;
    }

    public static DataSource dataSource(String database) {
        return new DriverManagerDataSource(
                "jdbc:postgresql://" + CONTAINER.getHost() + ":" + CONTAINER.getMappedPort(5432) + "/" + database,
                CONTAINER.getUsername(), CONTAINER.getPassword());
    }

    /** 운영 환경변수와 같은 형식의 주소 */
    public static String databaseUrl(String database) {
        return "postgresql+asyncpg://" + CONTAINER.getUsername() + ":" + CONTAINER.getPassword()
                + "@" + CONTAINER.getHost() + ":" + CONTAINER.getMappedPort(5432) + "/" + database;
    }
}
