package ai.deepi.auth.verification;

import ai.deepi.auth.common.security.EmailNormalizer;
import ai.deepi.auth.common.web.EmailAddress;
import ai.deepi.auth.common.web.MessageResponse;
import ai.deepi.auth.ratelimit.RateLimits;
import ai.deepi.auth.jwt.AccessTokenService;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import java.util.Map;
import org.jspecify.annotations.Nullable;
import org.springframework.http.HttpStatus;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

@RestController
class EmailVerificationController {

    record VerifyRequest(@NotNull String token) {}

    record ResendRequest(@NotNull @EmailAddress String email) {}

    private final EmailVerificationService verifications;
    private final RateLimits rateLimits;

    EmailVerificationController(EmailVerificationService verifications, RateLimits rateLimits) {
        this.verifications = verifications;
        this.rateLimits = rateLimits;
    }

    /** 이미 로그인한 미인증 계정용. 로그인할 수 없는 신규 계정은 로그인 요청에 토큰을 함께 보냄 */
    @PostMapping("/auth/email/verify")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void verify(
            @AuthenticationPrincipal Map<String, @Nullable Object> claims, @Valid @RequestBody VerifyRequest body) {
        if (!verifications.consume(body.token(), AccessTokenService.userId(claims))) {
            throw EmailVerificationService.invalidToken();
        }
    }

    @PostMapping("/auth/email/verify/resend")
    @ResponseStatus(HttpStatus.ACCEPTED)
    MessageResponse resend(@Valid @RequestBody ResendRequest body, HttpServletRequest request) {
        rateLimits.checkFeature("resend", request);
        String email = EmailNormalizer.normalize(body.email()).orElseThrow();
        rateLimits.checkMailInput("resend", email);
        verifications.resend(email);
        return new MessageResponse("If this address needs verification, a verification email will be sent.");
    }
}
