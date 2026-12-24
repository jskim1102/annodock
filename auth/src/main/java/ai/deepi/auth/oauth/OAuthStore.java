package ai.deepi.auth.oauth;

import java.time.OffsetDateTime;
import java.util.Optional;
import org.jspecify.annotations.Nullable;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

/** state와 code의 소비. 조건 확인과 소비가 한 문장이므로 동시에 실행해도 한 요청만 결과를 받음 */
@Repository
class OAuthStore {

    record CodeOwner(int userId, @Nullable String email, @Nullable OffsetDateTime emailVerifiedAt) {}

    private final JdbcClient db;

    OAuthStore(JdbcClient db) {
        this.db = db;
    }

    /** 같은 제공자와 브라우저에서 시작한 state를 소비하고 PKCE verifier를 반환 */
    Optional<String> consumeState(String stateHash, String browserHash, String provider) {
        return db.sql("""
                        UPDATE oauth_states SET used = true
                        WHERE state_hash = ? AND browser_hash = ? AND provider = ? AND NOT used AND expires_at > now()
                        RETURNING code_verifier
                        """)
                .params(stateHash, browserHash, provider).query(String.class).optional();
    }

    Optional<CodeOwner> consumeCode(String codeHash) {
        return db.sql("""
                        WITH consumed AS (
                            UPDATE oauth_codes SET used = true
                            WHERE code_hash = ? AND NOT used AND expires_at > now()
                            RETURNING user_id
                        )
                        SELECT users.id AS user_id, email, email_verified_at
                        FROM users JOIN consumed ON users.id = consumed.user_id
                        """)
                .param(codeHash).query(CodeOwner.class).optional();
    }
}
