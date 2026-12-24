package ai.deepi.auth.session;

import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import java.time.Instant;
import java.util.UUID;

/** 발급한 refresh token. 원문은 저장하지 않고, created_at은 DB가 기록하므로 매핑하지 않음 */
@Entity
@Table(name = "refresh_tokens")
class RefreshToken {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Integer id;

    private String tokenHash;

    private Integer userId;

    // 로그인 한 번에서 이어진 토큰은 같은 값
    private UUID chainId;

    private Instant expiresAt;

    // DB 기본값이 없으므로 항상 저장
    private boolean revoked;

    protected RefreshToken() {}

    RefreshToken(String tokenHash, int userId, UUID chainId, Instant expiresAt) {
        this.tokenHash = tokenHash;
        this.userId = userId;
        this.chainId = chainId;
        this.expiresAt = expiresAt;
    }
}
