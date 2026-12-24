package ai.deepi.auth.oauth;

import ai.deepi.auth.common.config.AuthSettings;
import ai.deepi.auth.common.db.DatabaseErrors;
import ai.deepi.auth.common.db.TransactionRunner;
import ai.deepi.auth.common.security.SecureTokens;
import ai.deepi.auth.session.RefreshTokenService;
import ai.deepi.auth.jwt.AccessTokenService;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import org.jspecify.annotations.Nullable;
import org.springframework.stereotype.Service;
import org.springframework.util.StringUtils;

/** SNS 로그인의 시작, 완료, 토큰 교환 */
@Service
class OAuthService {

    /** browserNonce는 로그인을 시작한 브라우저에만 쿠키로 전달하는 값 */
    record Start(String consentUrl, String browserNonce) {}

    record Tokens(String accessToken, String refreshToken) {}

    private final AuthSettings settings;
    private final ProviderEndpoints endpoints;
    private final ProviderClient client;
    private final OAuthStateRepository states;
    private final OAuthStore store;
    private final SnsAccountService accounts;
    private final AccessTokenService accessTokens;
    private final RefreshTokenService refreshTokens;
    private final TransactionRunner transactions;

    OAuthService(
            AuthSettings settings,
            ProviderEndpoints endpoints,
            ProviderClient client,
            OAuthStateRepository states,
            OAuthStore store,
            SnsAccountService accounts,
            AccessTokenService accessTokens,
            RefreshTokenService refreshTokens,
            TransactionRunner transactions) {
        this.settings = settings;
        this.endpoints = endpoints;
        this.client = client;
        this.states = states;
        this.store = store;
        this.accounts = accounts;
        this.accessTokens = accessTokens;
        this.refreshTokens = refreshTokens;
        this.transactions = transactions;
    }

    /** redirectUri는 제공자가 사용자를 돌려보낼 callback 주소 */
    Start start(Provider provider, boolean reprompt, String redirectUri) {
        String state = SecureTokens.random(32);
        String browserNonce = SecureTokens.random(32);
        String codeVerifier = SecureTokens.random(64);
        states.save(new OAuthState(SecureTokens.sha256Hex(state), SecureTokens.sha256Hex(browserNonce), codeVerifier,
                provider.key(), Instant.now().plus(settings.oauthStateTtl())));

        Map<String, String> parameters = new LinkedHashMap<>();
        parameters.put("response_type", "code");
        parameters.put("client_id", settings.oauthClient(provider.key()).id());
        parameters.put("redirect_uri", redirectUri);
        parameters.put("state", state);
        parameters.put("code_challenge", SecureTokens.sha256Base64Url(codeVerifier));
        parameters.put("code_challenge_method", "S256");
        String scope = Objects.requireNonNullElse(settings.oauthClient(provider.key()).scope(), provider.defaultScope);
        // 카카오는 빈 scope를 거부
        if (!scope.isEmpty()) {
            parameters.put("scope", scope);
        }
        // 네이버는 거부했던 정보 제공의 동의를 다시 받으려면 reprompt가 필요하고, 값은 하나만 보낼 수 있음
        parameters.put(provider.accountPromptName,
                provider == Provider.NAVER && reprompt ? "reprompt" : provider.accountPromptValue);
        return new Start(endpoints.of(provider).authorizeUrl() + "?" + UrlParameters.encode(parameters), browserNonce);
    }

    /** state를 사용할 수 없으면 빈 값, 제공자와 통신하지 못하면 ProviderException */
    Optional<SnsLogin> complete(
            Provider provider, String code, String state, String browserNonce, String redirectUri) {
        return consumeState(provider, state, browserNonce).map(codeVerifier ->
                accounts.resolve(provider, client.fetchProfile(provider, code, codeVerifier, redirectUri)));
    }

    /** 일회용 code를 토큰으로 교환. code를 사용할 수 없으면 빈 값 */
    Optional<Tokens> exchange(String code, @Nullable String exchangeNonce) {
        if (!StringUtils.hasLength(exchangeNonce)) {
            return Optional.empty();
        }
        String codeHash = OAuthCode.hash(code, exchangeNonce);
        return transactions.runRetryingDeadlock(() -> store.consumeCode(codeHash)).map(owner -> new Tokens(
                accessTokens.issue(owner.userId(), owner.email(),
                        Optional.ofNullable(owner.emailVerifiedAt()).map(OffsetDateTime::toInstant).orElse(null)),
                refreshTokens.issue(owner.userId())));
    }

    // 공격자가 시작한 로그인의 callback 주소를 피해자가 열면 공격자의 계정으로 로그인되므로 브라우저도 확인
    private Optional<String> consumeState(Provider provider, String state, String browserNonce) {
        String stateHash = SecureTokens.sha256Hex(state);
        String browserHash = SecureTokens.sha256Hex(browserNonce);
        try {
            return transactions.runRetryingDeadlock(() -> store.consumeState(stateHash, browserHash, provider.key()));
        } catch (RuntimeException e) {
            if (DatabaseErrors.isTransactionConflict(e)) {
                return Optional.empty();
            }
            throw e;
        }
    }
}
