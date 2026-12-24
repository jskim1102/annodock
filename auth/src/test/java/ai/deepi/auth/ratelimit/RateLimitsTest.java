package ai.deepi.auth.ratelimit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import ai.deepi.auth.common.config.AuthSettings;
import ai.deepi.auth.common.web.ApiException;
import ai.deepi.auth.support.TestEnvironment;
import java.util.Map;
import org.assertj.core.api.ThrowableAssert.ThrowingCallable;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.mock.web.MockHttpServletRequest;

class RateLimitsTest {

    private static RateLimits limits(String proxies) {
        Map<String, String> env = TestEnvironment.variables();
        env.put("RATE_LIMIT_LOGIN", "1/minute");
        env.put("RATE_LIMIT_RESET", "1/minute");
        env.put("RATE_LIMIT_OAUTH", "1/minute");
        env.put("RATE_LIMIT_MAIL_IP", "1/hour");
        env.put("RATE_LIMIT_MAIL_ADDRESS", "1/hour");
        env.put("FORWARDED_ALLOW_IPS", proxies);
        return new RateLimits(AuthSettings.from(env));
    }

    private static MockHttpServletRequest from(String ip) {
        MockHttpServletRequest request = new MockHttpServletRequest();
        request.setRemoteAddr(ip);
        return request;
    }

    @Test
    void 로그인은_IP마다_집계() {
        RateLimits limits = limits("");

        limits.checkLogin(from("203.0.113.7"));

        assertRejected(() -> limits.checkLogin(from("203.0.113.7")));
        assertThatCode(() -> limits.checkLogin(from("203.0.113.8"))).doesNotThrowAnyException();
    }

    @Test
    void 기능별_한도는_IP와_기능마다_집계() {
        RateLimits limits = limits("");

        limits.checkFeature("find", from("203.0.113.7"));

        assertRejected(() -> limits.checkFeature("find", from("203.0.113.7")));
        assertThatCode(() -> limits.checkFeature("reset", from("203.0.113.7"))).doesNotThrowAnyException();
    }

    @Test
    void 메일과_SNS의_IP_한도는_프록시_설정이_있을_때만_적용() {
        RateLimits proxied = limits("10.0.0.2");
        proxied.checkMailIp(from("203.0.113.7"));
        proxied.checkOAuthStart(from("203.0.113.7"));
        assertRejected(() -> proxied.checkMailIp(from("203.0.113.7")));
        assertRejected(() -> proxied.checkOAuthStart(from("203.0.113.7")));

        RateLimits direct = limits("");
        assertThatCode(() -> {
            for (int i = 0; i < 3; i++) {
                direct.checkMailIp(from("203.0.113.7"));
                direct.checkOAuthStart(from("203.0.113.7"));
            }
        }).doesNotThrowAnyException();
    }

    // 둘째와 셋째는 Java의 toLowerCase()로 바꾸면 서로 다른 값이 됨
    @ParameterizedTest
    @CsvSource({"Owner@Example.com, owner@EXAMPLE.com", "ʰΣ, ʰσ", "aΣʰ, aςʰ"})
    void 입력값은_대소문자를_구분하지_않고_기능마다_집계(String first, String same) {
        RateLimits limits = limits("");

        limits.checkMailInput("resend", first);

        assertRejected(() -> limits.checkMailInput("resend", same));
        assertThatCode(() -> limits.checkMailInput("signup", same)).doesNotThrowAnyException();
    }

    @Test
    void 재설정_수신_주소의_초과는_예외_없이_알림() {
        RateLimits limits = limits("");

        assertThat(limits.allowsResetDelivery("Owner@example.com")).isTrue();
        assertThat(limits.allowsResetDelivery("owner@example.com")).isFalse();
        assertThatCode(() -> limits.checkMailInput("reset", "owner@example.com")).doesNotThrowAnyException();
    }

    private static void assertRejected(ThrowingCallable check) {
        assertThatThrownBy(check).isInstanceOf(ApiException.class).hasMessageContaining("429");
    }
}
