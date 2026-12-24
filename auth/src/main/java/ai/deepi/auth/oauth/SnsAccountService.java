package ai.deepi.auth.oauth;

import ai.deepi.auth.account.AuthIdentity;
import ai.deepi.auth.account.AuthIdentityRepository;
import ai.deepi.auth.account.User;
import ai.deepi.auth.account.UserRepository;
import ai.deepi.auth.common.config.AuthSettings;
import ai.deepi.auth.common.db.TransactionRunner;
import ai.deepi.auth.common.security.SecureTokens;
import java.time.Duration;
import java.time.Instant;
import java.util.stream.Stream;
import org.jspecify.annotations.Nullable;
import org.springframework.dao.OptimisticLockingFailureException;
import org.springframework.stereotype.Service;
import org.springframework.util.StringUtils;

/** SNS 사용자의 계정을 찾거나 만들어 연결 */
@Service
class SnsAccountService {

    private static final int MAX_ATTEMPTS = 5;
    private static final int USERNAME_LENGTH = 40;
    private static final int UID_SUFFIX_LENGTH = 4;

    private final UserRepository users;
    private final AuthIdentityRepository identities;
    private final OAuthCodeRepository codes;
    private final SnsAccountStore store;
    private final TransactionRunner transactions;
    private final Duration codeTtl;

    SnsAccountService(
            UserRepository users,
            AuthIdentityRepository identities,
            OAuthCodeRepository codes,
            SnsAccountStore store,
            TransactionRunner transactions,
            AuthSettings settings) {
        this.users = users;
        this.identities = identities;
        this.codes = codes;
        this.store = store;
        this.transactions = transactions;
        this.codeTtl = settings.oauthCodeTtl();
    }

    SnsLogin resolve(Provider provider, SnsProfile profile) {
        return transactions.runRetryingConflict(MAX_ATTEMPTS, () -> {
            AuthIdentity identity =
                    identities.findByProviderAndProviderUid(provider.key(), profile.providerUid()).orElse(null);
            return identity == null
                    ? signUp(provider, profile)
                    : logIn(provider, profile, identity.getUserId());
        });
    }

    private SnsLogin logIn(Provider provider, SnsProfile profile, int userId) {
        // annodock의 계정 삭제와 같은 순서(연결 정보, 계정)로 변경해야 교착이 발생하지 않음
        if (StringUtils.hasLength(profile.email())) {
            store.fillIdentityEmail(provider.key(), profile.providerUid(), profile.email());
        }
        if (profile.verifiedEmail() != null) {
            store.fillVerifiedEmail(userId, profile.verifiedEmail());
        }
        return complete(profile, userId, null);
    }

    private SnsLogin signUp(Provider provider, SnsProfile profile) {
        String email = profile.verifiedEmail();
        Integer userId = email == null
                ? users.save(User.withoutEmail()).getId()
                : store.createVerified(email).orElse(null);
        Integer linkedUserId = null;
        if (userId == null) {
            SnsAccountStore.Account existing = store.lockByEmail(email)
                    .orElseThrow(() -> new OptimisticLockingFailureException("account deleted"));
            // 다른 사람이 이 이메일로 먼저 가입한 계정일 수 있으므로 인증된 계정에만 연결
            if (!existing.verified()) {
                return new SnsLogin.UnverifiedAccount();
            }
            userId = existing.id();
            linkedUserId = existing.id();
        }
        identities.save(AuthIdentity.sns(userId, provider.key(), profile.providerUid(), profile.email()));
        return complete(profile, userId, linkedUserId);
    }

    private SnsLogin complete(SnsProfile profile, int userId, @Nullable Integer linkedUserId) {
        if (profile.usernameHint() != null) {
            fillUsername(userId, profile.usernameHint(), profile.providerUid());
        }
        String code = SecureTokens.random(32);
        String exchangeNonce = SecureTokens.random(32);
        codes.save(new OAuthCode(OAuthCode.hash(code, exchangeNonce), userId, Instant.now().plus(codeTtl)));
        return new SnsLogin.Success(code, exchangeNonce, linkedUserId);
    }

    /** 이름이 같은 사용자가 있으면 사용자 번호의 끝자리를 붙이고, 그것도 사용 중이면 비워 둠 */
    private void fillUsername(int userId, String hint, String providerUid) {
        int length = Math.min(USERNAME_LENGTH, hint.codePointCount(0, hint.length()));
        String username = hint.substring(0, hint.offsetByCodePoints(0, length));
        int uidLength = providerUid.codePointCount(0, providerUid.length());
        String suffix = providerUid.substring(providerUid.offsetByCodePoints(0, Math.max(0, uidLength - UID_SUFFIX_LENGTH)));
        // '@'가 있는 아이디는 로그인할 때 이메일로 해석됨
        Stream.of(username, username + "-" + suffix)
                .filter(candidate -> !candidate.contains("@"))
                .anyMatch(candidate -> store.fillUsername(userId, candidate));
    }
}
