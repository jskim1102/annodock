package ai.deepi.auth.common.config;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import ai.deepi.auth.common.config.AuthSettings.SmtpTlsMode;
import java.nio.file.Path;
import java.time.Duration;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.NullSource;
import org.junit.jupiter.params.provider.ValueSource;

class AuthSettingsTest {

    private final Map<String, String> env = new HashMap<>(Map.of(
            "DATABASE_URL", "postgresql+asyncpg://postgres:db-secret@postgres:5432/auth",
            "ALLOWED_REDIRECT_URIS", "http://localhost:5176/auth/callback,https://app.example.com/cb",
            "CORS_ORIGINS", "http://localhost:5176,https://app.example.com",
            "SMTP_TLS_MODE", "starttls",
            "JWT_PRIVATE_KEY_PATH", "keys/jwt_private.pem",
            "JWT_PUBLIC_KEY_PATH", "keys/jwt_public.pem"));

    @Test
    void 필수_변수_해석() {
        AuthSettings settings = AuthSettings.from(env);

        assertThat(settings.databaseUrl().user()).isEqualTo("postgres");
        assertThat(settings.smtp().tlsMode()).isEqualTo(SmtpTlsMode.STARTTLS);
        assertThat(settings.allowedRedirectUris())
                .containsExactly("http://localhost:5176/auth/callback", "https://app.example.com/cb");
        assertThat(settings.corsOrigins()).containsExactly("http://localhost:5176", "https://app.example.com");
        assertThat(settings.jwtPrivateKeyPath()).isEqualTo(Path.of("keys/jwt_private.pem"));
        assertThat(settings.jwtPublicKeyPath()).isEqualTo(Path.of("keys/jwt_public.pem"));
    }

    @Test
    void 선택_변수의_기본값() {
        AuthSettings settings = AuthSettings.from(env);

        assertThat(settings.accessTtl()).isEqualTo(Duration.ofSeconds(900));
        assertThat(settings.resetTtl()).isEqualTo(Duration.ofMinutes(30));
        assertThat(settings.oauthStateTtl()).isEqualTo(Duration.ofMinutes(10));
        assertThat(settings.oauthCodeTtl()).isEqualTo(Duration.ofMinutes(2));
        assertThat(settings.loginLimits()).containsExactly(new RateLimit(60, 1, Duration.ofMinutes(1)));
        assertThat(settings.resetLimits()).containsExactly(new RateLimit(20, 1, Duration.ofMinutes(1)));
        assertThat(settings.oauthLimits()).containsExactly(new RateLimit(20, 1, Duration.ofMinutes(1)));
        assertThat(settings.mailIpLimit()).isEqualTo(new RateLimit(20, 1, Duration.ofHours(1)));
        assertThat(settings.mailAddressLimit()).isEqualTo(new RateLimit(10, 30, Duration.ofMinutes(1)));
        assertThat(settings.trustedProxies()).isEmpty();
        assertThat(settings.cookieSecure()).isTrue();
        assertThat(settings.oauthRedirectBase()).isNull();
        assertThat(settings.oauthClient("naver")).isEqualTo(new AuthSettings.OAuthClient("", "", null));
    }

    @ParameterizedTest
    @ValueSource(strings = {
        "DATABASE_URL", "ALLOWED_REDIRECT_URIS", "CORS_ORIGINS", "SMTP_TLS_MODE", "JWT_PRIVATE_KEY_PATH", "JWT_PUBLIC_KEY_PATH",
    })
    void 필수_변수_누락시_이름을_알리고_중단(String name) {
        env.remove(name);

        assertRejected(name);
    }

    @ParameterizedTest
    @NullSource
    @ValueSource(strings = {"", "true", "ssl", "STARTTLS"})
    void 메일_암호화_방식_오류는_다른_값을_노출하지_않고_중단(String value) {
        env.remove("SMTP_TLS_MODE");
        if (value != null) {
            env.put("SMTP_TLS_MODE", value);
        }

        assertThatThrownBy(() -> AuthSettings.from(env))
                .isInstanceOf(InvalidSettingsException.class)
                .hasMessageContaining("SMTP_TLS_MODE")
                .hasMessageNotContaining("db-secret");
    }

    @Test
    void 오류가_여럿이면_한_번에_표시() {
        env.remove("DATABASE_URL");
        env.put("RATE_LIMIT_LOGIN", "abc");
        env.put("FORWARDED_ALLOW_IPS", "nginx");

        assertThatThrownBy(() -> AuthSettings.from(env))
                .hasMessageContainingAll("DATABASE_URL", "RATE_LIMIT_LOGIN", "FORWARDED_ALLOW_IPS");
    }

    @Test
    void 목록의_공백과_빈_항목_제거() {
        env.put("CORS_ORIGINS", " https://a.example.com, ,https://b.example.com,");
        env.put("ALLOWED_REDIRECT_URIS", "");

        AuthSettings settings = AuthSettings.from(env);

        assertThat(settings.corsOrigins()).containsExactly("https://a.example.com", "https://b.example.com");
        assertThat(settings.allowedRedirectUris()).isEmpty();
    }

    @ParameterizedTest
    @CsvSource({
        "RATE_LIMIT_LOGIN, ''", "RATE_LIMIT_LOGIN, abc", "RATE_LIMIT_RESET, 20", "RATE_LIMIT_OAUTH, 20/week",
        "RATE_LIMIT_MAIL_IP, ''", "RATE_LIMIT_MAIL_IP, '20/hour,5/minute'",
        "RATE_LIMIT_MAIL_ADDRESS, abc", "RATE_LIMIT_MAIL_ADDRESS, '10/30minute;1/second'",
    })
    void 요청_한도_오류시_중단(String name, String value) {
        env.put(name, value);

        assertRejected(name);
    }

    @Test
    void 로그인_한도는_여러_개_지정_가능() {
        env.put("RATE_LIMIT_LOGIN", "5/minute;20/hour");

        assertThat(AuthSettings.from(env).loginLimits())
                .containsExactly(new RateLimit(5, 1, Duration.ofMinutes(1)), new RateLimit(20, 1, Duration.ofHours(1)));
    }

    @Test
    void 신뢰_프록시의_IP와_대역_해석() {
        env.put("FORWARDED_ALLOW_IPS", "10.0.0.2, 172.18.0.0/16");

        assertThat(AuthSettings.from(env).trustedProxies())
                .containsExactly(IpNetwork.parse("10.0.0.2"), IpNetwork.parse("172.18.0.0/16"));
    }

    @ParameterizedTest
    @ValueSource(strings = {"*", "0.0.0.0/0", "::/0", "nginx", "127.0.0.1/8", "10.0.0.2,bad"})
    void 신뢰_프록시_오류시_중단(String value) {
        env.put("FORWARDED_ALLOW_IPS", value);

        assertRejected("FORWARDED_ALLOW_IPS");
    }

    @ParameterizedTest
    @NullSource
    @ValueSource(strings = {"", " "})
    void 신뢰_프록시_미지정시_경고(String value) {
        if (value != null) {
            env.put("FORWARDED_ALLOW_IPS", value);
        }

        AuthSettings settings = AuthSettings.from(env);

        assertThat(settings.trustedProxies()).isEmpty();
        assertThat(settings.warnings()).anyMatch(warning -> warning.contains("FORWARDED_ALLOW_IPS"));
    }

    @Test
    void 평문_메일_설정시_경고() {
        env.put("SMTP_TLS_MODE", "none");

        assertThat(AuthSettings.from(env).warnings())
                .contains("SMTP_TLS_MODE=none: mail is sent without encryption");
    }

    @Test
    void 메일_설정_누락은_시작을_허용하고_경고() {
        env.put("SMTP_HOST", "smtp.example.com");
        env.put("SMTP_PORT", "abc");

        AuthSettings settings = AuthSettings.from(env);

        assertThat(settings.smtp().port()).isNull();
        assertThat(settings.warnings())
                .anyMatch(warning -> warning.contains("SMTP_PORT, SMTP_FROM, APP_BASE_URL"));
    }

    // 더 크면 만료 시각이 v1.4.0(Python)의 최대 연도 9999를 넘음
    @Test
    void 긴_토큰_수명도_허용() {
        env.put("RESET_TTL", "2147483648");

        assertThat(AuthSettings.from(env).resetTtl()).isEqualTo(Duration.ofSeconds(2147483648L));
    }

    @Test
    void 그_밖의_변수는_대문자_이름만_사용() {
        env.put("access_ttl", "60");

        assertThat(AuthSettings.from(env).accessTtl()).isEqualTo(Duration.ofSeconds(900));
    }

    @ParameterizedTest
    @CsvSource(nullValues = "NULL", value = {"587, 587", "000587, 587", "' 587 ', 587", "5_87, 587", "-1, NULL", "65536, NULL", "'', NULL"})
    void 메일_포트_해석(String value, Integer port) {
        env.put("SMTP_PORT", value);

        assertThat(AuthSettings.from(env).smtp().port()).isEqualTo(port);
    }

    // v1.4.0에서 pydantic이 읽던 변수
    @ParameterizedTest
    @ValueSource(strings = {"ALLOWED_REDIRECT_URIS", "CORS_ORIGINS", "SMTP_TLS_MODE"})
    void 이름의_대소문자를_구분하지_않는_변수(String name) {
        AuthSettings expected = AuthSettings.from(env);
        env.put(name.toLowerCase(Locale.ROOT), env.remove(name));

        assertThat(AuthSettings.from(env)).isEqualTo(expected);
    }

    @Test
    void 필요한_설정이_모두_있으면_경고_없음() {
        env.putAll(Map.of(
                "SMTP_HOST", "smtp.example.com", "SMTP_PORT", "587", "SMTP_FROM", "auth@example.com",
                "APP_BASE_URL", "https://app.example.com", "FORWARDED_ALLOW_IPS", "10.0.0.2"));

        AuthSettings settings = AuthSettings.from(env);

        assertThat(settings.warnings()).isEmpty();
        assertThat(settings.smtp().port()).isEqualTo(587);
        assertThat(settings.appBaseUrl()).isEqualTo("https://app.example.com");
    }

    @ParameterizedTest
    @CsvSource({"900, 900", "60, 60", "901, 900", "86400, 900", "1000000000000, 900", "' +0_600 ', 600"})
    void access_token_수명의_상한은_900초(String value, long seconds) {
        env.put("ACCESS_TTL", value);

        assertThat(AuthSettings.from(env).accessTtl()).isEqualTo(Duration.ofSeconds(seconds));
    }

    @ParameterizedTest
    @CsvSource({"ACCESS_TTL, ''", "ACCESS_TTL, 15m", "RESET_TTL, abc", "OAUTH_STATE_TTL, 1.5", "OAUTH_CODE_TTL, abc",
        "RESET_TTL, 6__0", "RESET_TTL, 1000000000000"})
    void 토큰_수명_오류시_중단(String name, String value) {
        env.put(name, value);

        assertRejected(name);
    }

    @ParameterizedTest
    @CsvSource({"false, false", "FALSE, false", "true, true", "0, true", "'', true"})
    void 쿠키_Secure는_false일_때만_해제(String value, boolean expected) {
        env.put("COOKIE_SECURE", value);

        assertThat(AuthSettings.from(env).cookieSecure()).isEqualTo(expected);
    }

    @Test
    void SNS_제공자_설정_해석() {
        env.putAll(Map.of(
                "KAKAO_CLIENT_ID", "kakao-id", "KAKAO_CLIENT_SECRET", "kakao-secret", "KAKAO_SCOPE", "",
                "OAUTH_REDIRECT_BASE", "https://app.example.com/"));

        AuthSettings settings = AuthSettings.from(env);

        assertThat(settings.oauthClient("kakao")).isEqualTo(new AuthSettings.OAuthClient("kakao-id", "kakao-secret", ""));
        assertThat(settings.oauthRedirectBase()).isEqualTo("https://app.example.com");
    }

    @Test
    void 빈_SNS_콜백_주소는_미지정으로_처리() {
        env.put("OAUTH_REDIRECT_BASE", "");

        assertThat(AuthSettings.from(env).oauthRedirectBase()).isNull();
    }

    @Test
    void 테스트_DB_주소는_사용하지_않음() {
        env.put("TEST_DATABASE_URL", "postgresql+asyncpg://u:p@test-host:5435/test");

        assertThat(AuthSettings.from(env).databaseUrl().jdbcUrl()).doesNotContain("test-host");
    }

    @Test
    void 문자열_표현에_비밀값_미포함() {
        env.putAll(Map.of("SMTP_PASSWORD", "smtp-secret", "KAKAO_CLIENT_SECRET", "kakao-secret"));

        assertThat(AuthSettings.from(env).toString()).doesNotContain("db-secret", "smtp-secret", "kakao-secret");
    }

    @Test
    void 허용한_이동_주소와_전체가_일치할_때만_허용() {
        env.put("ALLOWED_REDIRECT_URIS", "https://app.example.com/auth/callback,https://web.example.com/cb");
        AuthSettings settings = AuthSettings.from(env);

        assertThat(List.of("https://app.example.com/auth/callback", "https://web.example.com/cb"))
                .allMatch(settings::allowsRedirect);
        assertThat(List.of(
                        "https://app.example.com",
                        "https://app.example.com/auth/callback/extra",
                        "https://app.example.com/auth/callback?next=evil",
                        "https://app.example.com/auth/callback#frag",
                        "https://app.example.com.evil.com/auth/callback",
                        "https://evil.com/auth/callback",
                        "https://evilapp.example.com/auth/callback",
                        "http://app.example.com/auth/callback",
                        "https://app.example.com:443/auth/callback",
                        "https://app.example.com/auth/callback ",
                        "//app.example.com/auth/callback",
                        "",
                        "https://web.example.com/cb/"))
                .noneMatch(settings::allowsRedirect);
    }

    private void assertRejected(String name) {
        assertThatThrownBy(() -> AuthSettings.from(env))
                .isInstanceOf(InvalidSettingsException.class)
                .hasMessageContaining(name);
    }
}
