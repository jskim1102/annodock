package ai.deepi.auth.signup;

import ai.deepi.auth.account.AuthIdentity;
import ai.deepi.auth.account.AuthIdentityRepository;
import ai.deepi.auth.account.User;
import ai.deepi.auth.account.UserRepository;
import ai.deepi.auth.common.db.DatabaseErrors;
import ai.deepi.auth.common.db.TransactionRunner;
import ai.deepi.auth.common.security.EmailNormalizer;
import ai.deepi.auth.common.web.ApiException;
import ai.deepi.auth.mail.AuthMailer;
import ai.deepi.auth.local.PasswordHasher;
import ai.deepi.auth.local.PasswordPolicy;
import ai.deepi.auth.ratelimit.RateLimits;
import ai.deepi.auth.signup.SignupController.SignupResponse;
import ai.deepi.auth.verification.EmailVerificationService;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;

/** 이메일과 비밀번호 가입 */
@Service
class SignupService {

    private record NewAccount(int userId, String verificationToken) {}

    private final UserRepository users;
    private final AuthIdentityRepository identities;
    private final EmailVerificationService verifications;
    private final PasswordPolicy passwordPolicy;
    private final PasswordHasher passwordHasher;
    private final RateLimits rateLimits;
    private final TransactionRunner transactions;
    private final AuthMailer mailer;

    SignupService(
            UserRepository users,
            AuthIdentityRepository identities,
            EmailVerificationService verifications,
            PasswordPolicy passwordPolicy,
            PasswordHasher passwordHasher,
            RateLimits rateLimits,
            TransactionRunner transactions,
            AuthMailer mailer) {
        this.users = users;
        this.identities = identities;
        this.verifications = verifications;
        this.passwordPolicy = passwordPolicy;
        this.passwordHasher = passwordHasher;
        this.rateLimits = rateLimits;
        this.transactions = transactions;
        this.mailer = mailer;
    }

    // 외부 조회와 비밀번호 계산은 트랜잭션 밖에서 실행하여 DB 연결을 점유하지 않음
    SignupResponse signup(SignupRequest request) {
        String email = EmailNormalizer.normalize(request.email()).orElseThrow();
        if (users.existsByEmailOrUsername(email, request.username())) {
            throw alreadyRegistered();
        }
        passwordPolicy.check(request.password(), request.username(), email);
        // 거부된 비밀번호를 바꿔 다시 시도하는 것은 집계하지 않음
        rateLimits.checkMailInput("signup", email);
        NewAccount account = save(email, request.username(), passwordHasher.hash(request.password()));
        mailer.sendVerification(email, account.verificationToken());
        return new SignupResponse(account.userId(), email, request.username());
    }

    private NewAccount save(String email, String username, String passwordHash) {
        try {
            return transactions.run(() -> {
                int userId = users.save(new User(email, username, passwordHash)).getId();
                identities.save(AuthIdentity.local(userId, email));
                return new NewAccount(userId, verifications.issue(userId));
            });
        } catch (DataIntegrityViolationException e) {
            // 앞의 중복 확인 뒤에 다른 요청이 같은 이메일이나 아이디로 먼저 가입함
            if (DatabaseErrors.isUniqueViolation(e)) {
                throw alreadyRegistered();
            }
            throw e;
        }
    }

    private static ApiException alreadyRegistered() {
        return new ApiException(HttpStatus.CONFLICT, "email or username already registered");
    }
}
