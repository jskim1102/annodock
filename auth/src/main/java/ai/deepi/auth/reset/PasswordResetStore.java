package ai.deepi.auth.reset;

import java.util.Optional;
import org.jspecify.annotations.Nullable;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
class PasswordResetStore {

    record Owner(@Nullable String username, @Nullable String email) {}

    private final JdbcClient db;

    PasswordResetStore(JdbcClient db) {
        this.db = db;
    }

    /** 사용할 수 있는 토큰의 소유자 */
    Optional<Owner> findOwner(String tokenHash) {
        return db.sql("""
                        SELECT username, email FROM password_resets JOIN users ON users.id = user_id
                        WHERE token_hash = ? AND NOT used AND expires_at > now()
                        """)
                .param(tokenHash).query(Owner.class).optional();
    }

    /** 토큰을 소비하고 소유자를 반환. 동시에 실행하면 한 요청만 결과를 받음 */
    Optional<Integer> consume(String tokenHash) {
        return db.sql("""
                        UPDATE password_resets SET used = true
                        WHERE token_hash = ? AND NOT used AND expires_at > now() RETURNING user_id
                        """)
                .param(tokenHash).query(Integer.class).optional();
    }

    /** 메일의 링크를 열었으므로 이메일도 인증 처리. COALESCE로 처음 인증한 시각을 유지 */
    void changePassword(int userId, String passwordHash) {
        db.sql("""
                        UPDATE users SET password_hash = ?, email_verified_at =
                            COALESCE(email_verified_at, CASE WHEN email IS NOT NULL THEN now() END)
                        WHERE id = ?
                        """)
                .params(passwordHash, userId).update();
    }
}
