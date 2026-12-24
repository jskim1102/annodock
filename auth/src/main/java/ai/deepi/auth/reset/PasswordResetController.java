package ai.deepi.auth.reset;

import ai.deepi.auth.common.security.SecurityEventLogger;
import ai.deepi.auth.common.web.ApiException;
import ai.deepi.auth.common.web.MessageResponse;
import ai.deepi.auth.ratelimit.RateLimits;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import org.hibernate.validator.constraints.CodePointLength;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/** 메일로 받은 링크로 비밀번호 재설정 */
@RestController
class PasswordResetController {

    /** identifier는 아이디 또는 이메일. 아이디로 로그인하는 사용자는 가입한 이메일을 잊었을 수 있음 */
    record LinkRequest(@NotNull String identifier) {}

    record ResetRequest(@NotNull String token, @NotNull @CodePointLength(min = 8, max = 128) String newPassword) {}

    private final PasswordResetService resets;
    private final RateLimits rateLimits;
    private final SecurityEventLogger events;

    PasswordResetController(PasswordResetService resets, RateLimits rateLimits, SecurityEventLogger events) {
        this.resets = resets;
        this.rateLimits = rateLimits;
        this.events = events;
    }

    /** 어느 메일함을 확인할지 알 수 있도록, 계정이 있으면 일부를 가린 이메일을 응답에 포함 */
    @PostMapping("/auth/password/reset-request")
    @ResponseStatus(HttpStatus.ACCEPTED)
    MessageResponse requestLink(@Valid @RequestBody LinkRequest body, HttpServletRequest request) {
        rateLimits.checkFeature("reset", request);
        rateLimits.checkMailInput("reset", body.identifier());
        return new MessageResponse(resets.sendLink(body.identifier())
                .map(email -> "A reset email has been sent to " + mask(email) + ".")
                .orElse("If an account matches, a reset email has been sent."));
    }

    @PostMapping("/auth/password/reset")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void reset(@Valid @RequestBody ResetRequest body, HttpServletRequest request) {
        int userId = resets.reset(body.token(), body.newPassword())
                .orElseThrow(() -> new ApiException(HttpStatus.BAD_REQUEST, "invalid or expired reset token"));
        events.log("password_reset", request, userId);
    }

    static String mask(String email) {
        String[] parts = email.split("@", 2);
        String local = parts[0];
        if (local.isEmpty()) {
            return email;
        }
        int first = local.offsetByCodePoints(0, 1);
        return local.substring(0, first) + "*".repeat(local.codePointCount(first, local.length()))
                + "@" + (parts.length > 1 ? parts[1] : "");
    }
}
