package ai.deepi.auth.oauth;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.common.security.SecureTokens;
import ai.deepi.auth.support.ApiClient.Response;
import ai.deepi.auth.support.DatabaseFault;
import java.util.List;
import java.util.Map;
import java.util.function.Supplier;
import java.util.stream.IntStream;
import org.junit.jupiter.api.RepeatedTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import tools.jackson.databind.JsonNode;

class OAuthExchangeApiTest extends OAuthApiTest {

    private static final String INVALID = "{\"detail\":\"invalid or expired code\"}";
    private final String browserNonce = SecureTokens.random(32);

    @Test
    void 콜백을_받은_브라우저만_교환하고_실패한_요청은_code를_소비하지_않음() {
        googleProfile("c", "g-1", null, false);
        Attempt attempt = start("google");
        Response callback = callback(attempt, "c");
        String code = codeIn(callback);

        assertInvalid(api.post("/auth/oauth/exchange", Map.of("code", code)));
        for (String nonce : List.of("", attempt.nonce(), SecureTokens.random(32))) {
            Response rejected = exchange(code, nonce);
            assertInvalid(rejected);
            assertThat(rejected.cookies()).isEmpty();
        }
        assertThat(count("refresh_tokens")).isZero();
        assertThat(db.sql("SELECT used FROM oauth_codes").query(Boolean.class).single()).isFalse();

        assertThat(exchange(callback).status()).isEqualTo(200);
        assertInvalid(exchange(callback));
    }

    @Test
    void code를_토큰으로_교환하고_refresh_token은_쿠키로_전달() {
        int userId = createUser("sns@e.com");
        String code = createCode(userId);

        Response response = exchange(code);

        assertThat(response.status()).isEqualTo(200);
        assertThat(response.json().propertyNames()).containsExactly("access_token");
        assertThat(claims(response).get("sub").stringValue()).isEqualTo(String.valueOf(userId));
        assertThat(response.cookies()).hasSize(3);
        assertThat(response.cookies().get(0).split("; ")).contains("refresh_token=", "Path=/", "Max-Age=0");
        assertThat(response.cookies().get(1).split("; ")).contains("Path=/auth", "HttpOnly", "Secure", "SameSite=lax");
        assertThat(response.cookies().get(2).split("; "))
                .contains("oauth_browser_nonce=", "Max-Age=0", "Path=/auth/oauth", "HttpOnly", "SameSite=lax", "Secure");
        String refreshToken = match("^refresh_token=([^;]+);", response.cookies().get(1));
        assertThat(api.post("/auth/token/refresh", "", "Cookie", "refresh_token=" + refreshToken).status()).isEqualTo(200);
        assertInvalid(exchange(code));
    }

    @ParameterizedTest
    @CsvSource(nullValues = "NULL", value = {"sns@e.com, true, true", "sns@e.com, false, false", "NULL, false, false"})
    void access_token에_이메일의_인증_여부를_표시(String email, boolean verified, boolean expected) {
        int userId = createUser(email);
        if (verified) {
            db.sql("UPDATE users SET email_verified_at = now()").update();
        }

        JsonNode claims = claims(exchange(createCode(userId)));

        assertThat(claims.get("email").asString(null)).isEqualTo(email);
        assertThat(claims.get("email_verified").booleanValue()).isEqualTo(expected);
    }

    @Test
    void 만료되었거나_등록되지_않은_code는_400() {
        String code = createCode(createUser("sns@e.com"));
        db.sql("UPDATE oauth_codes SET expires_at = now()").update();

        assertInvalid(exchange(code));
        assertInvalid(exchange("unknown"));
        assertInvalid(exchange(""));
        assertThat(db.sql("SELECT used FROM oauth_codes").query(Boolean.class).single()).isFalse();
    }

    @Test
    void 필드_오류() {
        Response response = api.post("/auth/oauth/exchange", "{}");

        assertThat(response.status()).isEqualTo(422);
        assertThat(response.json().at("/detail/0/type").stringValue()).isEqualTo("missing");
        assertThat(response.json().at("/detail/0/loc/1").stringValue()).isEqualTo("code");
    }

    @RepeatedTest(3)
    void 동시에_교환해도_한_요청만_토큰을_받고_나머지는_400() {
        String code = createCode(createUser("sns@e.com"));

        List<Response> responses = concurrently(IntStream.range(0, 12)
                .<Supplier<Response>>mapToObj(i -> () -> exchange(code)).toList());

        assertThat(responses).filteredOn(response -> response.status() == 200).hasSize(1);
        assertThat(responses).filteredOn(response -> response.status() == 400).hasSize(11);
        assertThat(count("refresh_tokens")).isEqualTo(1);
    }

    @ParameterizedTest
    @CsvSource({"40P01, 1, 200", "40001, 2, 500", "XX000, 1, 500"})
    void 락_경쟁에서_지면_한_번_재시도(String sqlState, int times, int status) {
        String code = createCode(createUser("sns@e.com"));

        try (DatabaseFault _ = DatabaseFault.on(db, "UPDATE", "oauth_codes", sqlState, times)) {
            assertThat(exchange(code).status()).isEqualTo(status);
        }

        assertThat(exchange(code).status()).isEqualTo(status == 200 ? 400 : 200);
    }

    private String createCode(int userId) {
        String code = SecureTokens.random(32);
        db.sql("""
                INSERT INTO oauth_codes (user_id, code_hash, expires_at, used)
                VALUES (?, ?, now() + interval '1 minute', false)
                """).params(userId, OAuthCode.hash(code, browserNonce)).update();
        return code;
    }

    private Response exchange(String code) {
        return exchange(code, browserNonce);
    }

    private static void assertInvalid(Response response) {
        assertThat(response.status()).isEqualTo(400);
        assertThat(response.body()).isEqualTo(INVALID);
    }
}
