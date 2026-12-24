package ai.deepi.auth.verification;

import java.util.Optional;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
class EmailVerificationStore {

    private final JdbcClient db;

    EmailVerificationStore(JdbcClient db) {
        this.db = db;
    }

    /**
     * 미인증 계정을 찾고 트랜잭션이 끝날 때까지 락을 유지.
     * 진행 중인 인증이 있으면 끝난 뒤에 다시 확인하므로 방금 인증된 계정은 제외됨
     */
    Optional<Integer> lockUnverified(String email) {
        return db.sql("SELECT id FROM users WHERE email = ? AND email_verified_at IS NULL FOR UPDATE")
                .param(email).query(Integer.class).optional();
    }

    /**
     * 토큰을 소비하고 소유자의 이메일을 인증 처리. 조건에 맞는 토큰이 없으면 false.
     * 한 문장이므로 토큰만 소비된 상태가 생기지 않고, 동시에 실행해도 한 요청만 성공
     */
    boolean consume(String tokenHash, int userId) {
        // COALESCE로 처음 인증한 시각을 유지
        return db.sql("""
                        WITH consumed AS (
                            UPDATE email_verifications SET used = true
                            WHERE token_hash = ? AND NOT used AND expires_at > now() AND user_id = ?
                            RETURNING user_id
                        )
                        UPDATE users SET email_verified_at = COALESCE(email_verified_at, now())
                        FROM consumed WHERE users.id = consumed.user_id
                        """)
                .params(tokenHash, userId).update() > 0;
    }
}
