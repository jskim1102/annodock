package ai.deepi.auth.oauth;

import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import java.time.Instant;

/** SNS 로그인 완료 후 토큰과 교환하는 일회용 code */
@Entity
@Table(name = "oauth_codes")
class OAuthCode {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Integer id;

    private String codeHash;

    private Integer userId;

    private Instant expiresAt;

    // DB 기본값과 관계없이 항상 저장
    private boolean used;

    protected OAuthCode() {}

    OAuthCode(String codeHash, int userId, Instant expiresAt) {
        this.codeHash = codeHash;
        this.userId = userId;
        this.expiresAt = expiresAt;
    }
}
