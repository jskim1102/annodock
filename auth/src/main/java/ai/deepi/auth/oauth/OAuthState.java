package ai.deepi.auth.oauth;

import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import java.time.Instant;

/** SNS 로그인 시작 시 만드는 state와 PKCE verifier */
@Entity
@Table(name = "oauth_states")
class OAuthState {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Integer id;

    private String stateHash;

    // 로그인을 시작한 브라우저의 nonce 쿠키와 대조
    private String browserHash;

    private String codeVerifier;

    private String provider;

    private Instant expiresAt;

    // DB 기본값과 관계없이 항상 저장
    private boolean used;

    protected OAuthState() {}

    OAuthState(String stateHash, String browserHash, String codeVerifier, String provider, Instant expiresAt) {
        this.stateHash = stateHash;
        this.browserHash = browserHash;
        this.codeVerifier = codeVerifier;
        this.provider = provider;
        this.expiresAt = expiresAt;
    }
}
