package ai.deepi.auth.session;

import java.time.Instant;
import java.time.OffsetDateTime;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

/** refresh token의 폐기와 조회. 동시 요청의 승패가 SQL 한 문장의 결과로 정해지므로 JPA를 사용하지 않음 */
@Repository
class RefreshTokenStore {

    record Consumed(UUID chainId, int userId, OffsetDateTime expiresAt) {}

    record Found(UUID chainId, int userId, boolean revoked) {}

    private final JdbcClient db;

    RefreshTokenStore(JdbcClient db) {
        this.db = db;
    }

    /** 활성 토큰을 폐기. 동시에 실행하면 한 요청만 결과를 받음 */
    Optional<Consumed> consume(String tokenHash) {
        return db.sql("""
                        UPDATE refresh_tokens SET revoked = true
                        WHERE token_hash = ? AND NOT revoked
                        RETURNING chain_id, user_id, expires_at
                        """)
                .param(tokenHash).query(Consumed.class).optional();
    }

    Optional<Found> find(String tokenHash) {
        return db.sql("SELECT chain_id, user_id, revoked FROM refresh_tokens WHERE token_hash = ?")
                .param(tokenHash).query(Found.class).optional();
    }

    /** 로그인 시각. chain의 첫 토큰을 발급한 시각과 같음 */
    Instant loginAt(UUID chainId) {
        return db.sql("SELECT min(created_at) FROM refresh_tokens WHERE chain_id = ?")
                .param(chainId).query(OffsetDateTime.class).single().toInstant();
    }

    /** chain의 활성 토큰을 폐기하고 폐기한 토큰의 만료 시각을 반환 */
    List<Instant> revokeActive(UUID chainId) {
        return db.sql("UPDATE refresh_tokens SET revoked = true WHERE chain_id = ? AND NOT revoked RETURNING expires_at")
                .param(chainId).query(OffsetDateTime.class).list().stream().map(OffsetDateTime::toInstant).toList();
    }

    boolean hasActive(UUID chainId) {
        return db.sql("SELECT EXISTS (SELECT 1 FROM refresh_tokens WHERE chain_id = ? AND NOT revoked)")
                .param(chainId).query(Boolean.class).single();
    }

    void revokeActiveOf(int userId) {
        db.sql("UPDATE refresh_tokens SET revoked = true WHERE user_id = ? AND NOT revoked").param(userId).update();
    }

    boolean hasActiveOf(int userId) {
        return db.sql("SELECT EXISTS (SELECT 1 FROM refresh_tokens WHERE user_id = ? AND NOT revoked)")
                .param(userId).query(Boolean.class).single();
    }
}
