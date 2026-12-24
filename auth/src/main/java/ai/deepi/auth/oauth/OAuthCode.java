package ai.deepi.auth.oauth;

import ai.deepi.auth.common.security.SecureTokens;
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

    // URL의 code와 HttpOnly 쿠키가 함께 있어야 같은 행을 찾는다. 두 난수 모두 Base64url이다.
    static String hash(String code, String nonce) {
        return SecureTokens.sha256Hex(code + "." + nonce);
    }

    OAuthCode(String codeHash, int userId, Instant expiresAt) {
        this.codeHash = codeHash;
        this.userId = userId;
        this.expiresAt = expiresAt;
    }
}
