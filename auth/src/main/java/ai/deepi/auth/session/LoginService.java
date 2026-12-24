package ai.deepi.auth.session;

import ai.deepi.auth.account.UserRepository;
import ai.deepi.auth.common.db.TransactionRunner;
import ai.deepi.auth.local.PasswordHasher;
import ai.deepi.auth.jwt.AccessTokenService;
import ai.deepi.auth.verification.EmailVerificationService;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.util.Optional;
import org.jspecify.annotations.Nullable;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.util.StringUtils;

/** 이메일이나 아이디와 비밀번호로 로그인 */
@Service
class LoginService {

    sealed interface Result {

        record Success(String accessToken, String refreshToken) implements Result {}

        /** userId는 입력한 이메일이나 아이디의 계정. 없으면 null */
        record WrongCredentials(@Nullable Integer userId) implements Result {}

        record UnusableVerificationToken() implements Result {}

        record EmailNotVerified() implements Result {}
    }

    record Credentials(Integer id, @Nullable String passwordHash) {}

    private record LockedUser(
            int id, @Nullable String email, @Nullable OffsetDateTime emailVerifiedAt, boolean emailVerificationRequired) {}

    private final UserRepository users;
    private final PasswordHasher passwordHasher;
    private final String dummyPasswordHash;
    private final EmailVerificationService verifications;
    private final AccessTokenService accessTokens;
    private final RefreshTokenService refreshTokens;
    private final TransactionRunner transactions;
    private final JdbcClient db;

    LoginService(
            UserRepository users,
            PasswordHasher passwordHasher,
            EmailVerificationService verifications,
            AccessTokenService accessTokens,
            RefreshTokenService refreshTokens,
            TransactionRunner transactions,
            JdbcClient db) {
        this.users = users;
        this.passwordHasher = passwordHasher;
        // 계정이 없거나 SNS 전용이어도 같은 비용으로 검증하도록 시작할 때 한 번만 생성
        this.dummyPasswordHash = passwordHasher.hash("dummy-password");
        this.verifications = verifications;
        this.accessTokens = accessTokens;
        this.refreshTokens = refreshTokens;
        this.transactions = transactions;
        this.db = db;
    }

    /** verificationToken은 인증 메일의 링크로 로그인할 때만 전달됨 */
    Result login(String identifier, String password, @Nullable String verificationToken) {
        // 비밀번호를 계산하는 동안 DB 연결과 락을 점유하지 않도록 해시만 먼저 조회
        Credentials account = users.findByIdentifier(identifier, Credentials.class).orElse(null);
        String storedHash = account == null ? null : account.passwordHash();
        boolean matches = passwordHasher.matches(password, storedHash == null ? dummyPasswordHash : storedHash);
        if (storedHash == null || !matches) {
            return new Result.WrongCredentials(account == null ? null : account.id());
        }
        boolean verifying = StringUtils.hasLength(verificationToken);
        if (verifying) {
            verifications.consume(verificationToken, account.id());
        }
        return transactions.run(() -> lock(account)
                .map(user -> startSession(user, verifying))
                .orElseGet(() -> new Result.WrongCredentials(account.id())));
    }

    /**
     * 비밀번호 재설정과의 순서를 정하는 락. 재설정이 먼저면 해시가 달라 거부되고, 로그인이 먼저면 재설정이 이 세션까지 폐기함.
     * 락이 없으면 이전 비밀번호로 만든 세션이 재설정 뒤에도 남을 수 있음
     */
    private Optional<LockedUser> lock(Credentials account) {
        return db.sql("""
                        SELECT id, email, email_verified_at, email_verification_required
                        FROM users WHERE id = ? AND password_hash = ? FOR SHARE
                        """)
                .params(account.id(), account.passwordHash()).query(LockedUser.class).optional();
    }

    private Result startSession(LockedUser user, boolean verifying) {
        Instant verifiedAt = user.emailVerifiedAt() == null ? null : user.emailVerifiedAt().toInstant();
        if (verifiedAt == null && verifying) {
            // 로그인만 성공시키면 화면이 인증된 것으로 표시함
            return new Result.UnusableVerificationToken();
        }
        if (verifiedAt == null && user.emailVerificationRequired()) {
            return new Result.EmailNotVerified();
        }
        return new Result.Success(
                accessTokens.issue(user.id(), user.email(), verifiedAt), refreshTokens.issue(user.id()));
    }
}
