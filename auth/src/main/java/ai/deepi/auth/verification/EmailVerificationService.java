package ai.deepi.auth.verification;

import ai.deepi.auth.common.db.DatabaseErrors;
import ai.deepi.auth.common.db.TransactionRunner;
import ai.deepi.auth.common.security.SecureTokens;
import ai.deepi.auth.common.web.ApiException;
import ai.deepi.auth.mail.AuthMailer;
import java.time.Duration;
import java.time.Instant;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;

/** 이메일 소유 확인 토큰의 발급과 소비 */
@Service
public class EmailVerificationService {

    private static final Duration TTL = Duration.ofHours(24);

    private final EmailVerificationRepository repository;
    private final EmailVerificationStore store;
    private final TransactionRunner transactions;
    private final AuthMailer mailer;

    EmailVerificationService(
            EmailVerificationRepository repository,
            EmailVerificationStore store,
            TransactionRunner transactions,
            AuthMailer mailer) {
        this.repository = repository;
        this.store = store;
        this.transactions = transactions;
        this.mailer = mailer;
    }

    /** 이전에 발급한 토큰도 만료 전까지 유효. 호출자의 트랜잭션과 함께 커밋 */
    public String issue(int userId) {
        String token = SecureTokens.random(32);
        repository.save(new EmailVerification(SecureTokens.sha256Hex(token), userId, Instant.now().plus(TTL)));
        return token;
    }

    /** 미인증 계정이 있으면 새 인증 메일 발송 */
    void resend(String email) {
        String token = transactions.run(() -> store.lockUnverified(email).map(this::issue).orElse(null));
        if (token != null) {
            mailer.sendVerification(email, token);
        }
    }

    /**
     * 토큰을 소비하여 userId의 이메일을 인증 처리하고 성공 여부를 반환.
     * 인증된 계정은 SNS 로그인과 연결되므로, 메일을 받은 사람이 아니라 계정의 비밀번호를 아는 본인만 인증할 수 있어야 함
     */
    public boolean consume(String token, int userId) {
        String hash = SecureTokens.sha256Hex(token);
        try {
            return transactions.runRetryingDeadlock(() -> store.consume(hash, userId));
        } catch (RuntimeException e) {
            if (DatabaseErrors.isTransactionConflict(e)) {
                return false;
            }
            throw e;
        }
    }

    public static ApiException invalidToken() {
        return new ApiException(HttpStatus.BAD_REQUEST, "invalid or expired verification token");
    }
}
