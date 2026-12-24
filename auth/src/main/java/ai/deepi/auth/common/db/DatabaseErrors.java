package ai.deepi.auth.common.db;

import java.sql.SQLException;
import java.util.Set;
import org.jspecify.annotations.Nullable;
import org.postgresql.util.PSQLException;

/** 예외의 원인에서 PostgreSQL 오류 정보를 찾음 */
public final class DatabaseErrors {

    private static final String UNIQUE_VIOLATION = "23505";
    // deadlock_detected, serialization_failure
    private static final Set<String> CONFLICTS = Set.of("40P01", "40001");

    private DatabaseErrors() {}

    /** 다른 트랜잭션과의 경쟁에서 져서 취소되었으므로 다시 실행하면 성공할 수 있음 */
    public static boolean isTransactionConflict(Throwable error) {
        String sqlState = sqlState(error);
        return sqlState != null && CONFLICTS.contains(sqlState);
    }

    public static boolean isUniqueViolation(Throwable error) {
        return UNIQUE_VIOLATION.equals(sqlState(error));
    }

    public static @Nullable String sqlState(@Nullable Throwable error) {
        for (Throwable cause = error; cause != null; cause = cause.getCause()) {
            if (cause instanceof SQLException sql) {
                return sql.getSQLState();
            }
        }
        return null;
    }

    public static @Nullable String constraint(@Nullable Throwable error) {
        for (Throwable cause = error; cause != null; cause = cause.getCause()) {
            if (cause instanceof PSQLException sql && sql.getServerErrorMessage() != null) {
                return sql.getServerErrorMessage().getConstraint();
            }
        }
        return null;
    }
}
