package ai.deepi.auth.oauth;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

class OAuthControllerTest {

    @ParameterizedTest
    @CsvSource({
        "/auth/callback, /auth/callback?code=c",
        "https://a.example/?app=1/auth/callback, https://a.example/?app=1/auth/callback&code=c",
    })
    void 이동_주소에_query가_있으면_이어_붙임(String url, String expected) {
        assertThat(OAuthController.withParameter(url, "code", "c")).isEqualTo(expected);
    }

    // 기대값은 v1.4.0이 사용한 Starlette의 결과
    @Test
    void 이동_주소에_쓸_수_없는_문자만_인코딩() {
        assertThat(UrlParameters.encodeUrl("/한글/a b\"<>\\^`{|}~%41%zz?x=1&y=é#f"))
                .isEqualTo("/%ED%95%9C%EA%B8%80/a%20b%22%3C%3E%5C%5E%60%7B%7C%7D~%41%zz?x=1&y=%C3%A9#f");
        String allowed = "https://a.example:1/-._~?#[]@!$&'()*+,;=%2F";
        assertThat(UrlParameters.encodeUrl(allowed)).isEqualTo(allowed);
    }
}
