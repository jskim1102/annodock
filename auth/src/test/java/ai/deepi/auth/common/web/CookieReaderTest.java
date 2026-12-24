package ai.deepi.auth.common.web;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.mock.web.MockHttpServletRequest;

class CookieReaderTest {

    // 기대값은 v1.4.0이 사용한 라이브러리(starlette)의 cookie_parser 실행 결과
    @ParameterizedTest
    @CsvSource(delimiter = '|', quoteCharacter = '\u0001', nullValues = "none", value = {
        "a=1 | 1",
        "b=2; a=1 | 1",
        "a=1; a=2 | 2",
        "a=1; a= | ''",
        "a = 1 ;b=2 | 1",
        "a=x=y | x=y",
        "a=\"quoted\" | quoted",
        "a=\"q\\\"x\\073\" | q\"x;",
        "a=\"open | \"open",
        "a=\" | \"",
        "A=1 | none",
        "a | none",
        "aa=1 | none",
    })
    void v1_4_0과_같은_값_선택(String header, String expected) {
        MockHttpServletRequest request = new MockHttpServletRequest();
        request.addHeader("Cookie", header);

        assertThat(CookieReader.read(request, "a")).isEqualTo("''".equals(expected) ? "" : expected);
    }

    @Test
    void 첫_번째_Cookie_헤더만_사용() {
        MockHttpServletRequest request = new MockHttpServletRequest();
        request.addHeader("Cookie", "b=2");
        request.addHeader("Cookie", "a=1");

        assertThat(CookieReader.read(request, "a")).isNull();
        assertThat(CookieReader.read(request, "b")).isEqualTo("2");
    }

    @Test
    void 헤더가_없으면_null() {
        assertThat(CookieReader.read(new MockHttpServletRequest(), "a")).isNull();
    }
}
