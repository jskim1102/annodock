package ai.deepi.auth.common.db;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import ai.deepi.auth.support.IntegrationTest;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.dao.DataAccessException;
import org.springframework.dao.OptimisticLockingFailureException;

class TransactionRunnerTest extends IntegrationTest {

    @Autowired
    private TransactionRunner transactions;

    private final AtomicInteger attempts = new AtomicInteger();

    @ParameterizedTest
    @CsvSource({"40P01, 1, 2, true", "40001, 1, 2, true", "40P01, 2, 2, false", "55P03, 1, 1, false"})
    void 락_경쟁에서_진_작업만_한_번_재시도(String sqlState, int failures, int expectedAttempts, boolean succeeds) {
        if (succeeds) {
            assertThat(transactions.runRetryingDeadlock(() -> insertThenFail(sqlState, failures))).isEqualTo("done");
        } else {
            assertThatThrownBy(() -> transactions.runRetryingDeadlock(() -> insertThenFail(sqlState, failures)))
                    .isInstanceOf(DataAccessException.class);
        }

        assertThat(attempts).hasValue(expectedAttempts);
        // 실패한 시도의 변경은 남지 않음
        assertThat(userCount()).isEqualTo(succeeds ? 1 : 0);
    }

    @ParameterizedTest
    @CsvSource({"23505, 4, 5, true", "40P01, 4, 5, true", "40001, 1, 2, true", "23505, 5, 5, false", "23503, 1, 1, false"})
    void 같은_값을_먼저_저장한_요청이_있거나_락_경쟁에서_지면_지정한_횟수까지_재실행(
            String sqlState, int failures, int expectedAttempts, boolean succeeds) {
        if (succeeds) {
            assertThat(transactions.runRetryingConflict(5, () -> insertThenFail(sqlState, failures))).isEqualTo("done");
        } else {
            assertThatThrownBy(() -> transactions.runRetryingConflict(5, () -> insertThenFail(sqlState, failures)))
                    .isInstanceOf(DataAccessException.class);
        }

        assertThat(attempts).hasValue(expectedAttempts);
        assertThat(userCount()).isEqualTo(succeeds ? 1 : 0);
    }

    @Test
    void 조회한_행이_사라졌다고_알리면_재실행() {
        assertThat(transactions.runRetryingConflict(2, () -> {
            if (attempts.incrementAndGet() == 1) {
                throw new OptimisticLockingFailureException("deleted");
            }
            return "done";
        })).isEqualTo("done");
    }

    @Test
    void 예외가_발생하면_전체_롤백() {
        assertThatThrownBy(() -> transactions.run(() -> {
            createUser("a@example.com");
            throw new IllegalStateException("fail");
        })).isInstanceOf(IllegalStateException.class);

        assertThat(userCount()).isZero();
    }

    private String insertThenFail(String sqlState, int failures) {
        createUser("a@example.com");
        if (attempts.incrementAndGet() <= failures) {
            db.sql("DO $$ BEGIN RAISE EXCEPTION 'fault' USING ERRCODE = '" + sqlState + "'; END $$").update();
        }
        return "done";
    }

    private int userCount() {
        return db.sql("SELECT count(*) FROM users").query(Integer.class).single();
    }
}
