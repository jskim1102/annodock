package ai.deepi.auth.oauth;

import java.util.Optional;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

/** SNS 로그인이 만들거나 채우는 계정 정보 */
@Repository
class SnsAccountStore {

    record Account(int id, boolean verified) {}

    private final JdbcClient db;

    SnsAccountStore(JdbcClient db) {
        this.db = db;
    }

    /** 이메일이 인증된 계정 생성. 이미 사용 중인 이메일이면 빈 값 */
    Optional<Integer> createVerified(String email) {
        return db.sql("""
                        INSERT INTO users (email, email_verified_at, email_verification_required)
                        VALUES (?, now(), false) ON CONFLICT (email) DO NOTHING RETURNING id
                        """)
                .param(email).query(Integer.class).optional();
    }

    Optional<Account> lockByEmail(String email) {
        return db.sql("SELECT id, email_verified_at IS NOT NULL AS verified FROM users WHERE email = ? FOR UPDATE")
                .param(email).query(Account.class).optional();
    }

    /** 연결 정보의 이메일이 비어 있으면 저장 */
    void fillIdentityEmail(String provider, String providerUid, String email) {
        db.sql("""
                        UPDATE auth_identities SET email = ?
                        WHERE provider = ? AND provider_uid = ? AND (email IS NULL OR email = '')
                        """)
                .params(email, provider, providerUid).update();
    }

    /** 계정의 이메일이 비어 있고 다른 계정이 쓰지 않는 이메일이면 저장하고 인증 처리 */
    void fillVerifiedEmail(int userId, String email) {
        db.sql("""
                        UPDATE users SET email = ?, email_verified_at = now()
                        WHERE id = ? AND (email IS NULL OR email = '')
                          AND NOT EXISTS (SELECT 1 FROM users other WHERE other.email = ?)
                        """)
                .params(email, userId, email).update();
    }

    /** 계정의 아이디가 비어 있고 다른 계정이 쓰지 않는 아이디면 저장하고 true */
    boolean fillUsername(int userId, String username) {
        return db.sql("""
                        UPDATE users SET username = ?
                        WHERE id = ? AND (username IS NULL OR username = '')
                          AND NOT EXISTS (SELECT 1 FROM users other WHERE other.username = ?)
                        """)
                .params(username, userId, username).update() > 0;
    }
}
