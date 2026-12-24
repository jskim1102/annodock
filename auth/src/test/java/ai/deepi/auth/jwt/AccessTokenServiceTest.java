package ai.deepi.auth.jwt;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import ai.deepi.auth.common.config.AuthSettings;
import ai.deepi.auth.support.TestEnvironment;
import ai.deepi.auth.support.TestKeys;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.Map;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import tools.jackson.databind.json.JsonMapper;

class AccessTokenServiceTest {

    private static final String HEADER = "{\"alg\":\"RS256\",\"typ\":\"JWT\"}";

    private final SigningKeys keys = SigningKeys.load(TestKeys.PRIVATE_KEY, TestKeys.PUBLIC_KEY);
    private final AccessTokenService tokens = withTtl("900");

    private AccessTokenService withTtl(String seconds) {
        Map<String, String> env = TestEnvironment.variables();
        env.put("ACCESS_TTL", seconds);
        return new AccessTokenService(keys, AuthSettings.from(env), new JsonMapper());
    }

    @Test
    void 발급한_토큰의_header와_claim_구성() {
        String token = tokens.issue(7, "a@example.com", Instant.now());

        long iat = ((Number) tokens.verify(token).get("iat")).longValue();
        assertThat(new JsonMapper().readTree(TestKeys.decode(token, 0)))
                .isEqualTo(new JsonMapper().valueToTree(Map.of("alg", "RS256", "typ", "JWT", "kid", keys.keyId())));
        assertThat(TestKeys.decode(token, 1)).isEqualTo(
                "{\"sub\":\"7\",\"email\":\"a@example.com\",\"email_verified\":true,\"iat\":" + iat + ",\"exp\":" + (iat + 900) + "}");
        assertThat(Instant.ofEpochSecond(iat)).isBetween(Instant.now().minusSeconds(5), Instant.now());
    }

    @Test
    void 이메일이_없어도_email은_null로_포함하고_인증되지_않은_것으로_표시() {
        assertThat(tokens.verify(tokens.issue(7, null, Instant.now())))
                .containsEntry("email", null).containsEntry("email_verified", false);
        assertThat(tokens.verify(tokens.issue(7, "a@example.com", null))).containsEntry("email_verified", false);
        assertThat(tokens.verify(tokens.issue(7, "", Instant.now()))).containsEntry("email", "").containsEntry("email_verified", false);
    }

    @ParameterizedTest
    @CsvSource({"300, 300", "900, 900", "100000, 900"})
    void 수명은_설정을_따르되_900초를_넘지_않음(String setting, long expected) {
        Map<String, Object> claims = tokens.verify(withTtl(setting).issue(1, null, null));

        assertThat(((Number) claims.get("exp")).longValue() - ((Number) claims.get("iat")).longValue()).isEqualTo(expected);
    }

    // 기대값은 PyJWT 2.10.1의 판정. NOW는 현재, NEXT는 1시간 뒤, PAST는 1시간 전(초)
    @ParameterizedTest
    @ValueSource(strings = {
        "{}",
        "{\"sub\":\"1\",\"iat\":NOW,\"exp\":NEXT}",
        "{\"exp\":NEXT.9}",
        "{\"exp\":\"NEXT\"}",
        "{\"exp\":\" +NEXT \"}",
        "{\"exp\":\"4_102_444_800\"}",
        "{\"iat\":NOW.9}",
        "{\"iat\":true,\"nbf\":false}",
        "{\"nbf\":PAST}",
        "{\"aud\":null}",
        "{\"aud\":false}",
        "{\"aud\":0}",
        "{\"aud\":0.0}",
        "{\"aud\":\"\"}",
        "{\"aud\":[]}",
        "{\"aud\":{}}",
        "{\"jti\":\"a\"}",
        "{\"iss\":1}",
    })
    void v1_4_0이_허용하는_claim(String payload) {
        String claims = at(payload);

        assertThat(tokens.verify(TestKeys.sign(HEADER, claims))).isEqualTo(new JsonMapper().readValue(claims, Map.class));
    }

    @ParameterizedTest
    @ValueSource(strings = {
        "{\"exp\":NOW}",
        "{\"exp\":PAST}",
        "{\"exp\":true}",
        "{\"exp\":\"NEXT.0\"}",
        "{\"exp\":\"abc\"}",
        "{\"exp\":\"4__102444800\"}",
        "{\"exp\":\"\"}",
        "{\"exp\":null}",
        "{\"exp\":[NEXT]}",
        "{\"exp\":{}}",
        "{\"iat\":NEXT}",
        "{\"iat\":\"abc\"}",
        "{\"iat\":null}",
        "{\"nbf\":NEXT}",
        "{\"nbf\":\"abc\"}",
        "{\"aud\":\"x\"}",
        "{\"aud\":[\"x\"]}",
        "{\"aud\":1}",
        "{\"aud\":true}",
        "{\"aud\":{\"a\":1}}",
        "{\"sub\":1}",
        "{\"sub\":null}",
        "{\"jti\":1}",
        "{\"jti\":null}",
        "[]",
        "\"x\"",
        "null",
        "{",
    })
    void v1_4_0이_거부하는_claim(String payload) {
        assertRejected(TestKeys.sign(HEADER, at(payload)));
    }

    @Test
    void 다른_키나_다른_알고리즘으로_만든_토큰_거부() throws Exception {
        String payload = "{\"sub\":\"1\"}";
        assertRejected(TestKeys.sign("SHA256withRSA", TestKeys.generate().getPrivate(), HEADER, payload));
        assertRejected(TestKeys.encode("{\"alg\":\"none\"}") + "." + TestKeys.encode(payload) + ".");
        assertRejected(TestKeys.sign("SHA512withRSA", TestKeys.PAIR.getPrivate(), "{\"alg\":\"RS512\"}", payload));
        assertRejected(TestKeys.sign("{\"typ\":\"JWT\"}", payload));

        // 공개키를 HMAC 비밀키로 사용한 위조
        String input = TestKeys.encode("{\"alg\":\"HS256\"}") + "." + TestKeys.encode(payload);
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(java.nio.file.Files.readAllBytes(TestKeys.PUBLIC_KEY), "HmacSHA256"));
        byte[] signature = mac.doFinal(input.getBytes(StandardCharsets.US_ASCII));
        assertRejected(input + "." + java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(signature));
    }

    @Test
    void kid는_검증에_사용하지_않음() {
        String token = TestKeys.sign("{\"alg\":\"RS256\",\"kid\":\"unknown\"}", "{\"sub\":\"1\"}");

        assertThat(tokens.verify(token)).containsEntry("sub", "1");
    }

    @Test
    void 변조되거나_형식이_잘못된_토큰_거부() {
        String token = tokens.issue(1, null, null);
        String end = token.substring(token.length() - 3);

        assertRejected(token.substring(0, token.length() - 3) + (end.equals("aaa") ? "bbb" : "aaa"));
        assertRejected(token.replace(".", ".."));
        for (String malformed : new String[] {"", "x", "not-a-jwt", "a.b.c", "..", " " + token, "토큰"}) {
            assertRejected(malformed);
        }
    }

    private void assertRejected(String token) {
        assertThatThrownBy(() -> tokens.verify(token)).isInstanceOf(InvalidTokenException.class);
    }

    private static String at(String payload) {
        long now = Instant.now().getEpochSecond();
        return payload.replace("NOW", "" + now).replace("NEXT", "" + (now + 3600)).replace("PAST", "" + (now - 3600));
    }
}
