package ai.deepi.auth.jwt;

import com.nimbusds.jose.JWSAlgorithm;
import com.nimbusds.jose.jwk.KeyUse;
import com.nimbusds.jose.jwk.RSAKey;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

/** 다른 서비스가 access token을 확인하는 API */
@RestController
class TokenController {

    private final Map<String, Object> jwks;

    TokenController(SigningKeys keys) {
        RSAKey key = new RSAKey.Builder(keys.publicKey())
                .keyUse(KeyUse.SIGNATURE)
                .algorithm(JWSAlgorithm.RS256)
                .keyID(keys.keyId())
                .build();
        this.jwks = Map.of("keys", List.of(key.toJSONObject()));
    }

    @GetMapping("/.well-known/jwks.json")
    Map<String, Object> jwks() {
        return jwks;
    }

    @GetMapping("/auth/verify")
    Map<String, @Nullable Object> verify(@AuthenticationPrincipal Map<String, @Nullable Object> claims) {
        return claims;
    }
}
