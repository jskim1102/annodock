package ai.deepi.auth.oauth;

import ai.deepi.auth.common.config.AuthSettings;
import ai.deepi.auth.common.security.SecurityEventLogger;
import ai.deepi.auth.common.web.ApiException;
import ai.deepi.auth.common.web.CookieReader;
import ai.deepi.auth.common.web.QueryReader;
import ai.deepi.auth.ratelimit.RateLimits;
import ai.deepi.auth.session.AccessTokenResponse;
import ai.deepi.auth.session.RefreshCookie;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import java.time.Duration;
import java.util.Objects;
import java.util.stream.Stream;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseCookie;
import org.springframework.http.ResponseEntity;
import org.springframework.util.StringUtils;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

/** SNS 로그인. 제공자의 동의 화면으로 이동(authorize) → 로그인 처리(callback) → 토큰 발급(exchange) */
@RestController
class OAuthController {

    /** 이동 주소에 토큰을 넣으면 브라우저 기록과 접속 로그에 남으므로 일회용 code를 전달받아 교환 */
    record ExchangeRequest(@NotNull String code) {}

    private static final String PATH = "/auth/oauth";
    private static final String NONCE_COOKIE = "oauth_browser_nonce";

    private final OAuthService service;
    private final AuthSettings settings;
    private final RefreshCookie refreshCookie;
    private final RateLimits rateLimits;
    private final SecurityEventLogger events;
    private final String successUrl;

    OAuthController(
            OAuthService service,
            AuthSettings settings,
            RefreshCookie refreshCookie,
            RateLimits rateLimits,
            SecurityEventLogger events) {
        this.service = service;
        this.settings = settings;
        this.refreshCookie = refreshCookie;
        this.rateLimits = rateLimits;
        this.events = events;
        this.successUrl = Objects.requireNonNullElse(settings.oauthRedirectBase(), "") + "/auth/callback";
    }

    @GetMapping(PATH + "/{provider}/authorize")
    ResponseEntity<Void> authorize(@PathVariable("provider") String name, HttpServletRequest request) {
        boolean reprompt = QueryReader.readFlag(request, "reprompt");
        rateLimits.checkOAuthStart(request);
        Provider provider = findProvider(name);
        OAuthService.Start start = service.start(provider, reprompt, callbackUrl(request, provider));
        return redirect(start.consentUrl(), start.browserNonce(), settings.oauthStateTtl());
    }

    @GetMapping(PATH + "/{provider}/callback")
    ResponseEntity<Void> callback(@PathVariable("provider") String name, HttpServletRequest request) {
        Provider provider = findProvider(name);
        String code = QueryReader.read(request, "code");
        String state = QueryReader.read(request, "state");
        String error = QueryReader.read(request, "error");
        // 사용자가 동의를 취소하면 제공자가 code 없이 오류만 전달
        if (StringUtils.hasLength(error) || !StringUtils.hasLength(code) || !StringUtils.hasLength(state)) {
            throw providerError(Stream.of(QueryReader.read(request, "error_description"), error)
                    .filter(StringUtils::hasLength).findFirst().orElse("missing code/state in provider callback"));
        }
        // 설정 실수로 거부할 때 state를 소비하지 않도록 먼저 확인
        if (!settings.allowsRedirect(successUrl)) {
            throw badRequest("success redirect not allowed");
        }
        String browserNonce = Objects.requireNonNullElse(CookieReader.read(request, NONCE_COOKIE), "");
        SnsLogin login;
        try {
            login = service.complete(provider, code, state, browserNonce, callbackUrl(request, provider))
                    .orElseThrow(() -> badRequest("invalid or expired state"));
        } catch (ProviderException e) {
            throw providerError(e.getMessage());
        }
        return switch (login) {
            case SnsLogin.Success(String oneTimeCode, String exchangeNonce, Integer linkedUserId) -> {
                if (linkedUserId != null) {
                    events.log("sns_auto_link", request, linkedUserId);
                }
                yield redirect(withParameter(successUrl, "code", oneTimeCode), exchangeNonce, settings.oauthCodeTtl());
            }
            case SnsLogin.UnverifiedAccount() ->
                redirect(withParameter(successUrl, "error", "account_exists_unverified"), "", Duration.ZERO);
        };
    }

    @PostMapping(PATH + "/exchange")
    AccessTokenResponse exchange(
            @Valid @RequestBody ExchangeRequest body, HttpServletRequest request, HttpServletResponse response) {
        OAuthService.Tokens tokens = service.exchange(body.code(), CookieReader.read(request, NONCE_COOKIE))
                .orElseThrow(() -> badRequest("invalid or expired code"));
        refreshCookie.issue(response, tokens.refreshToken());
        response.addHeader(HttpHeaders.SET_COOKIE, nonceCookie("", Duration.ZERO).toString());
        return new AccessTokenResponse(tokens.accessToken());
    }

    static String withParameter(String url, String name, String value) {
        return url + (url.contains("?") ? "&" : "?") + name + "=" + value;
    }

    // 제공자에 등록한 주소와 같아야 함
    private String callbackUrl(HttpServletRequest request, Provider provider) {
        String base = settings.oauthRedirectBase();
        if (base == null) {
            String host = Objects.requireNonNullElseGet(request.getHeader(HttpHeaders.HOST),
                    () -> request.getLocalAddr() + ":" + request.getLocalPort());
            base = request.getScheme() + "://" + host;
        }
        return base + PATH + "/" + provider.key() + "/callback";
    }

    private ResponseEntity<Void> redirect(String url, String nonce, Duration nonceMaxAge) {
        return ResponseEntity.status(HttpStatus.FOUND)
                .header(HttpHeaders.LOCATION, UrlParameters.encodeUrl(url))
                .header(HttpHeaders.SET_COOKIE, nonceCookie(nonce, nonceMaxAge).toString())
                .build();
    }

    private ResponseCookie nonceCookie(String nonce, Duration maxAge) {
        // 제공자에서 돌아오는 GET에는 SameSite=Lax가 필요하다. 음수 수명은 즉시 만료시킨다.
        return ResponseCookie.from(NONCE_COOKIE, nonce).path(PATH).maxAge(maxAge.isNegative() ? Duration.ZERO : maxAge)
                .httpOnly(true).secure(settings.cookieSecure()).sameSite("lax").build();
    }

    private static Provider findProvider(String name) {
        return Provider.find(name)
                .orElseThrow(() -> new ApiException(HttpStatus.NOT_FOUND, "unsupported provider"));
    }

    private static ApiException providerError(String detail) {
        return badRequest("provider error: " + detail);
    }

    private static ApiException badRequest(String detail) {
        return new ApiException(HttpStatus.BAD_REQUEST, detail);
    }
}
