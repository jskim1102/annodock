package ai.deepi.auth.session;

import ai.deepi.auth.account.User;
import ai.deepi.auth.account.UserRepository;
import ai.deepi.auth.common.security.SecurityEventLogger;
import ai.deepi.auth.common.web.ApiException;
import ai.deepi.auth.common.web.CookieReader;
import ai.deepi.auth.ratelimit.RateLimits;
import ai.deepi.auth.session.RefreshTokenService.Rotation;
import ai.deepi.auth.jwt.AccessTokenService;
import ai.deepi.auth.verification.EmailVerificationService;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import org.hibernate.validator.constraints.CodePointLength;
import org.jspecify.annotations.Nullable;
import org.springframework.http.HttpStatus;
import org.springframework.util.StringUtils;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/** 로그인, 로그아웃, 토큰 갱신 */
@RestController
class SessionController {

    record LoginRequest(
            @NotNull @CodePointLength(min = 1) String identifier,
            @NotNull @CodePointLength(min = 1) String password,
            @Nullable String verificationToken) {}

    /** 브라우저는 쿠키를 사용하므로 본문이 없을 수 있음 */
    record RefreshTokenRequest(@Nullable String refreshToken) {}

    private final LoginService loginService;
    private final RefreshTokenService refreshTokens;
    private final AccessTokenService accessTokens;
    private final UserRepository users;
    private final RefreshCookie refreshCookie;
    private final RateLimits rateLimits;
    private final SecurityEventLogger events;

    SessionController(
            LoginService loginService,
            RefreshTokenService refreshTokens,
            AccessTokenService accessTokens,
            UserRepository users,
            RefreshCookie refreshCookie,
            RateLimits rateLimits,
            SecurityEventLogger events) {
        this.loginService = loginService;
        this.refreshTokens = refreshTokens;
        this.accessTokens = accessTokens;
        this.users = users;
        this.refreshCookie = refreshCookie;
        this.rateLimits = rateLimits;
        this.events = events;
    }

    @PostMapping("/auth/login")
    AccessTokenResponse login(
            @Valid @RequestBody LoginRequest body, HttpServletRequest request, HttpServletResponse response) {
        rateLimits.checkLogin(request);
        switch (loginService.login(body.identifier(), body.password(), body.verificationToken())) {
            case LoginService.Result.Success(String accessToken, String refreshToken) -> {
                refreshCookie.issue(response, refreshToken);
                return new AccessTokenResponse(accessToken);
            }
            case LoginService.Result.WrongCredentials(Integer userId) -> {
                events.log("login_failed", request, userId);
                // 계정이 없는 경우와 비밀번호가 틀린 경우를 구분하지 않음
                throw new ApiException(HttpStatus.UNAUTHORIZED, "invalid credentials");
            }
            case LoginService.Result.UnusableVerificationToken() -> throw EmailVerificationService.invalidToken();
            case LoginService.Result.EmailNotVerified() ->
                throw new ApiException(HttpStatus.FORBIDDEN, "email_not_verified", "email verification required");
        }
    }

    @PostMapping("/auth/token/refresh")
    AccessTokenResponse refresh(
            @Valid @RequestBody(required = false) @Nullable RefreshTokenRequest body,
            HttpServletRequest request,
            HttpServletResponse response) {
        String token = firstPresent(tokenIn(body), CookieReader.read(request, RefreshCookie.NAME));
        if (token == null) {
            throw new ApiException(HttpStatus.UNAUTHORIZED, "no refresh token");
        }
        switch (refreshTokens.rotate(token)) {
            case Rotation.Success(String nextToken, int userId) -> {
                User user = users.findById(userId).orElseThrow();
                refreshCookie.issue(response, nextToken);
                return new AccessTokenResponse(accessTokens.issue(userId, user.getEmail(), user.getEmailVerifiedAt()));
            }
            case Rotation.Rejected(Integer reusedBy) -> {
                logReuse(request, reusedBy);
                throw new ApiException(HttpStatus.UNAUTHORIZED, "invalid refresh token");
            }
        }
    }

    /** 토큰이 없거나 무효여도 204. 갱신과 달리 쿠키가 본문보다 우선 */
    @PostMapping("/auth/logout")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void logout(
            @Valid @RequestBody(required = false) @Nullable RefreshTokenRequest body,
            HttpServletRequest request,
            HttpServletResponse response) {
        String token = firstPresent(CookieReader.read(request, RefreshCookie.NAME), tokenIn(body));
        if (token != null) {
            logReuse(request, refreshTokens.revokeSession(token));
        }
        refreshCookie.delete(response);
    }

    private void logReuse(HttpServletRequest request, @Nullable Integer reusedBy) {
        if (reusedBy != null) {
            events.log("refresh_reuse", request, reusedBy);
        }
    }

    private static @Nullable String tokenIn(@Nullable RefreshTokenRequest body) {
        return body == null ? null : body.refreshToken();
    }

    private static @Nullable String firstPresent(@Nullable String first, @Nullable String second) {
        if (StringUtils.hasLength(first)) {
            return first;
        }
        return StringUtils.hasLength(second) ? second : null;
    }
}
