package ai.deepi.auth.cleanup;

import java.time.OffsetDateTime;
import java.util.List;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
class CleanupStore {

    static final List<String> ONE_TIME_TOKENS =
            List.of("password_resets", "email_verifications", "oauth_states", "oauth_codes");

    // 인증 정책 도입 전 계정과 SNS 계정은 email_verification_required가 false이므로 제외됨
    private static final String ABANDONED =
            "email_verification_required AND email_verified_at IS NULL AND created_at < ?";

    private final JdbcClient db;

    CleanupStore(JdbcClient db) {
        this.db = db;
    }

    void deleteExpired(String table, OffsetDateTime expiredBefore) {
        db.sql("DELETE FROM " + table + " WHERE expires_at < ?").param(expiredBefore).update();
    }

    /** 이어지는 로그인의 만료된 토큰은 로그인 시각 계산과 재사용 감지에 필요하므로, 모두 만료되었을 때만 삭제 */
    void deleteExpiredSessions(OffsetDateTime expiredBefore) {
        db.sql("""
                DELETE FROM refresh_tokens WHERE chain_id IN (
                    SELECT chain_id FROM refresh_tokens GROUP BY chain_id HAVING bool_and(expires_at < ?))
                """).param(expiredBefore).update();
    }

    List<Integer> findAbandonedAccounts(OffsetDateTime createdBefore) {
        return db.sql("SELECT id FROM users WHERE " + ABANDONED).param(createdBefore).query(Integer.class).list();
    }

    /** 조회한 뒤에 인증한 계정과 지금 인증을 처리하고 있는 계정은 삭제하지 않고 false */
    boolean deleteAbandonedAccount(int userId, OffsetDateTime createdBefore) {
        if (db.sql("SELECT id FROM users WHERE id = ? AND " + ABANDONED + " FOR UPDATE SKIP LOCKED")
                .params(userId, createdBefore).query(Integer.class).optional().isEmpty()) {
            return false;
        }
        // 로그인한 적이 없어 세션이 없어야 함. 있으면 외래 키 오류로 계정이 그대로 남음
        for (String table : List.of("email_verifications", "password_resets", "auth_identities")) {
            db.sql("DELETE FROM " + table + " WHERE user_id = ?").param(userId).update();
        }
        return db.sql("DELETE FROM users WHERE id = ?").param(userId).update() > 0;
    }
}
