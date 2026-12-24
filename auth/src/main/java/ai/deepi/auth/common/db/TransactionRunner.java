package ai.deepi.auth.common.db;

import java.util.function.Supplier;
import org.springframework.dao.OptimisticLockingFailureException;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;

/** 트랜잭션 경계와 재시도. 재시도마다 새 트랜잭션을 시작하므로 다른 트랜잭션 안에서 호출하지 않음 */
@Component
public class TransactionRunner {

    private final TransactionTemplate transaction;

    TransactionRunner(TransactionTemplate transaction) {
        this.transaction = transaction;
    }

    public <T> T run(Supplier<T> work) {
        return transaction.execute(status -> work.get());
    }

    /** 락 경쟁에서 져서 취소된 작업을 한 번 재시도 */
    public <T> T runRetryingDeadlock(Supplier<T> work) {
        try {
            return run(work);
        } catch (RuntimeException e) {
            if (DatabaseErrors.isTransactionConflict(e)) {
                return run(work);
            }
            throw e;
        }
    }

    /** 다른 요청이 같은 값을 먼저 저장했거나 락 경쟁에서 지면 전체를 다시 실행. 다시 조회하면 먼저 저장된 행을 찾음 */
    public <T> T runRetryingConflict(int maxAttempts, Supplier<T> work) {
        for (int attempt = 1; ; attempt++) {
            try {
                return run(work);
            } catch (RuntimeException e) {
                if (attempt == maxAttempts || !isConflict(e)) {
                    throw e;
                }
            }
        }
    }

    private static boolean isConflict(RuntimeException error) {
        return error instanceof OptimisticLockingFailureException
                || DatabaseErrors.isUniqueViolation(error)
                || DatabaseErrors.isTransactionConflict(error);
    }
}
