package ai.deepi.auth.cleanup;

import ai.deepi.auth.common.db.TransactionRunner;
import java.time.Duration;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

/** 만료된 토큰과 가입 후 7일 동안 인증하지 않은 계정의 삭제. 여러 서버가 동시에 실행해도 결과가 같음 */
@Service
class CleanupService {

    private static final Logger log = LoggerFactory.getLogger(CleanupService.class);

    // 만료 직전에 시작된 토큰 갱신과 겹치지 않도록 유예
    private static final Duration GRACE = Duration.ofHours(1);
    private static final Duration UNVERIFIED_ACCOUNT_LIFETIME = Duration.ofDays(7);

    private final CleanupStore store;
    private final TransactionRunner transactions;

    CleanupService(CleanupStore store, TransactionRunner transactions) {
        this.store = store;
        this.transactions = transactions;
    }

    /** 하나가 실패해도 나머지를 계속하고, 모두 성공했는지 반환 */
    boolean run() {
        // 기준 시각을 한 번만 정하여 앞의 삭제가 오래 걸려도 대상이 늘지 않게 함
        OffsetDateTime expiredBefore = OffsetDateTime.now(ZoneOffset.UTC).minus(GRACE);
        boolean succeeded = attempt(
                "Expired row cleanup failed: refresh_tokens", () -> store.deleteExpiredSessions(expiredBefore));
        for (String table : CleanupStore.ONE_TIME_TOKENS) {
            succeeded &= attempt("Expired row cleanup failed: " + table, () -> store.deleteExpired(table, expiredBefore));
        }
        OffsetDateTime createdBefore = OffsetDateTime.now(ZoneOffset.UTC).minus(UNVERIFIED_ACCOUNT_LIFETIME);
        List<Integer> accounts = new ArrayList<>();
        succeeded &= attempt("Unverified account cleanup failed: lookup",
                () -> accounts.addAll(store.findAbandonedAccounts(createdBefore)));
        for (int userId : accounts) {
            succeeded &= attempt("Unverified account cleanup failed: user " + userId, () -> deleteAccount(userId, createdBefore));
        }
        return succeeded;
    }

    void deleteAccount(int userId, OffsetDateTime createdBefore) {
        transactions.run(() -> store.deleteAbandonedAccount(userId, createdBefore));
    }

    private static boolean attempt(String failure, Runnable work) {
        try {
            work.run();
            return true;
        } catch (RuntimeException e) {
            // 예외 메시지에 이메일이 들어 있을 수 있으므로 종류만 기록
            log.warn("{} ({})", failure, e.getClass().getSimpleName());
            return false;
        }
    }
}
