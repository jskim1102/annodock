package ai.deepi.auth.account;

import ai.deepi.auth.common.web.MessageResponse;
import ai.deepi.auth.mail.AuthMailer;
import ai.deepi.auth.ratelimit.RateLimits;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import org.springframework.http.HttpStatus;
import org.springframework.util.StringUtils;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

@RestController
class UsernameController {

    // v1.4.0과 같이 이메일 형식을 검사하지 않음
    record FindRequest(@NotNull String email) {}

    private final UserRepository users;
    private final RateLimits rateLimits;
    private final AuthMailer mailer;

    UsernameController(UserRepository users, RateLimits rateLimits, AuthMailer mailer) {
        this.users = users;
        this.rateLimits = rateLimits;
        this.mailer = mailer;
    }

    /** 가입한 이메일로 아이디 발송 */
    @PostMapping("/auth/username/find")
    @ResponseStatus(HttpStatus.ACCEPTED)
    MessageResponse find(@Valid @RequestBody FindRequest body, HttpServletRequest request) {
        rateLimits.checkFeature("find", request);
        rateLimits.checkMailInput("find", body.email());
        // '@'가 없으면 아이디로 조회되므로 제외
        if (body.email().contains("@")) {
            users.findByIdentifier(body.email(), User.class)
                    .filter(user -> StringUtils.hasLength(user.getUsername()))
                    .ifPresent(user -> mailer.sendUsername(user.getEmail(), user.getUsername()));
        }
        return new MessageResponse("If an account with that email exists, its username has been emailed to it.");
    }
}
