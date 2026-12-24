package ai.deepi.auth.session;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.common.config.AuthSettings;
import ai.deepi.auth.support.TestEnvironment;
import java.util.Map;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.mock.web.MockHttpServletResponse;

class RefreshCookieTest {

    @ParameterizedTest
    @CsvSource({"false, false", "true, true"})
    void COOKIE_SECURE로_Secure_속성_지정(String setting, boolean secure) {
        Map<String, String> env = TestEnvironment.variables();
        env.put("COOKIE_SECURE", setting);
        MockHttpServletResponse response = new MockHttpServletResponse();

        new RefreshCookie(AuthSettings.from(env)).issue(response, "token");

        assertThat(response.getHeaders("Set-Cookie").get(1).contains("; Secure")).isEqualTo(secure);
    }
}
