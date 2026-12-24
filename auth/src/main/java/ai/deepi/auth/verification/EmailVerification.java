package ai.deepi.auth.verification;

import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import java.time.Instant;

/** 이메일 인증 토큰. 원문은 메일로만 전달 */
@Entity
@Table(name = "email_verifications")
class EmailVerification {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Integer id;

    private String tokenHash;

    private Integer userId;

    private Instant expiresAt;

    // DB 기본값과 관계없이 항상 저장
    private boolean used;

    protected EmailVerification() {}

    EmailVerification(String tokenHash, int userId, Instant expiresAt) {
        this.tokenHash = tokenHash;
        this.userId = userId;
        this.expiresAt = expiresAt;
    }
}
