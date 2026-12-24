package ai.deepi.auth.account;

import ai.deepi.auth.common.web.ApiException;
import ai.deepi.auth.jwt.AccessTokenService;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;
import org.springframework.http.HttpStatus;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
class MeController {

    record MeResponse(int id, @Nullable String email, @Nullable String username, List<String> identities) {}

    private final UserRepository users;
    private final AuthIdentityRepository identities;

    MeController(UserRepository users, AuthIdentityRepository identities) {
        this.users = users;
        this.identities = identities;
    }

    @GetMapping("/auth/me")
    MeResponse me(@AuthenticationPrincipal Map<String, @Nullable Object> claims) {
        User user = users.findById(AccessTokenService.userId(claims))
                .orElseThrow(() -> new ApiException(HttpStatus.UNAUTHORIZED, "user not found"));
        List<String> providers =
                identities.findByUserIdOrderById(user.getId()).stream().map(AuthIdentity::getProvider).toList();
        return new MeResponse(user.getId(), user.getEmail(), user.getUsername(), providers);
    }
}
