package ai.deepi.auth.jwt;

import ai.deepi.auth.common.config.AuthSettings;
import ai.deepi.auth.common.text.PythonInteger;
import ai.deepi.auth.common.web.ApiException;
import com.nimbusds.jose.JOSEException;
import com.nimbusds.jose.JOSEObjectType;
import com.nimbusds.jose.JWSAlgorithm;
import com.nimbusds.jose.JWSHeader;
import com.nimbusds.jose.JWSObject;
import com.nimbusds.jose.Payload;
import com.nimbusds.jose.crypto.RSASSASigner;
import com.nimbusds.jose.crypto.RSASSAVerifier;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.text.ParseException;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.util.StringUtils;
import tools.jackson.core.JacksonException;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.json.JsonMapper;

/**
 * access token(RS256 JWT)의 발급과 검증. 판정 기준은 v1.4.0의 PyJWT 2.10.1.
 * Nimbus와 Spring의 claim 해석기는 숫자 sub와 미래의 iat를 허용하고 null claim을 생략하므로 서명에만 사용
 */
@Service
public class AccessTokenService {

    private static final TypeReference<LinkedHashMap<String, @Nullable Object>> CLAIMS = new TypeReference<>() {};

    private final JWSHeader header;
    private final RSASSASigner signer;
    private final RSASSAVerifier verifier;
    private final Duration ttl;
    private final JsonMapper json;

    AccessTokenService(SigningKeys keys, AuthSettings settings, JsonMapper json) {
        this.header = new JWSHeader.Builder(JWSAlgorithm.RS256).type(JOSEObjectType.JWT).keyID(keys.keyId()).build();
        this.signer = new RSASSASigner(keys.privateKey());
        this.verifier = new RSASSAVerifier(keys.publicKey());
        this.ttl = settings.accessTtl();
        this.json = json;
    }

    public String issue(int userId, @Nullable String email, @Nullable Instant emailVerifiedAt) {
        long now = Instant.now().getEpochSecond();
        Map<String, @Nullable Object> claims = new LinkedHashMap<>();
        claims.put("sub", String.valueOf(userId));
        claims.put("email", email);
        claims.put("email_verified", StringUtils.hasLength(email) && emailVerifiedAt != null);
        claims.put("iat", now);
        claims.put("exp", now + ttl.toSeconds());

        JWSObject token = new JWSObject(header, new Payload(json.writeValueAsBytes(claims)));
        try {
            token.sign(signer);
        } catch (JOSEException e) {
            throw new IllegalStateException(e);
        }
        return token.serialize();
    }

    /** 서명과 유효 기간을 확인하고 토큰에 들어 있던 claim을 그대로 반환 */
    Map<String, @Nullable Object> verify(String token) {
        Map<String, @Nullable Object> claims = parseSigned(token);
        BigInteger now = BigInteger.valueOf(Instant.now().getEpochSecond());
        boolean valid = (!claims.containsKey("exp") || seconds(claims.get("exp")).compareTo(now) > 0)
                && (!claims.containsKey("iat") || seconds(claims.get("iat")).compareTo(now) <= 0)
                && (!claims.containsKey("nbf") || seconds(claims.get("nbf")).compareTo(now) <= 0)
                && isBlankAudience(claims.get("aud"))
                && (!claims.containsKey("sub") || claims.get("sub") instanceof String)
                && (!claims.containsKey("jti") || claims.get("jti") instanceof String);
        if (!valid) {
            throw new InvalidTokenException();
        }
        return claims;
    }

    /** 검증한 claim의 사용자 번호 */
    public static int userId(Map<String, @Nullable Object> claims) {
        try {
            return Integer.parseInt((String) claims.get("sub"));
        } catch (NumberFormatException e) {
            throw new ApiException(HttpStatus.UNAUTHORIZED, "invalid token");
        }
    }

    private Map<String, @Nullable Object> parseSigned(String token) {
        try {
            JWSObject jws = JWSObject.parse(token);
            // alg를 고정하지 않으면 토큰이 검증 방식을 정하게 됨
            // Nimbus는 앞뒤 공백을 제거하고 해석하므로 따로 거부
            if (!jws.getHeader().getAlgorithm().equals(JWSAlgorithm.RS256)
                    || !token.equals(token.trim())
                    || !jws.verify(verifier)) {
                throw new InvalidTokenException();
            }
            Map<String, @Nullable Object> claims = json.readValue(jws.getPayload().toBytes(), CLAIMS);
            if (claims == null) {
                throw new InvalidTokenException();
            }
            return claims;
        } catch (ParseException | JOSEException | JacksonException | IllegalArgumentException e) {
            throw new InvalidTokenException();
        }
    }

    // Python int()와 같은 변환. 소수는 버림
    private static BigInteger seconds(@Nullable Object value) {
        try {
            return switch (value) {
                case Boolean flag -> flag ? BigInteger.ONE : BigInteger.ZERO;
                case Number number -> new BigDecimal(number.toString()).toBigInteger();
                case String text -> PythonInteger.parse(text);
                case null, default -> throw new InvalidTokenException();
            };
        } catch (NumberFormatException e) {
            throw new InvalidTokenException();
        }
    }

    // 이 서비스는 aud를 지정하지 않으므로 값이 있는 토큰은 다른 용도로 판단
    private static boolean isBlankAudience(@Nullable Object audience) {
        return switch (audience) {
            case null -> true;
            case Boolean flag -> !flag;
            case Number number -> number.doubleValue() == 0;
            case String text -> text.isEmpty();
            case List<?> list -> list.isEmpty();
            case Map<?, ?> map -> map.isEmpty();
            default -> false;
        };
    }
}
