package ai.deepi.auth.common.web;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.http.HttpStatus;
import org.springframework.mock.web.MockHttpServletRequest;

class QueryReaderTest {

    // 기대값은 v1.4.0 서버(starlette)의 실행 결과
    @ParameterizedTest
    @CsvSource(emptyValue = "", nullValues = "NULL", value = {
        "a=1, 1", "a=1&a=2, 2", "a=1&a=, ''", "a, ''", "b=1, NULL", "A=1, NULL", "'', NULL", "NULL, NULL",
        "a=%ED%99%8D+x%2B, 홍 x+", "a=%zz%, %zz%", "a=1;b=2, 1;b=2", "a=1=2&&c=3, 1=2", "%61=enc, enc",
        "a=%C3%28, \uFFFD(", "a=%E2%82, \uFFFD", "=x&a=1, 1"})
    void v1_4_0과_같은_query_해석(String query, String expected) {
        assertThat(QueryReader.read(request(query), "a")).isEqualTo(expected);
    }

    @ParameterizedTest
    @CsvSource(nullValues = "NULL", value = {
        "NULL, false", "b=1, false", "a=1, true", "a=t, true", "a=TRUE, true", "a=y, true", "a=Yes, true", "a=on, true",
        "a=0, false", "a=f, false", "a=False, false", "a=n, false", "a=NO, false", "a=off, false", "a=maybe&a=1, true"})
    void 참_거짓_해석(String query, boolean expected) {
        assertThat(QueryReader.readFlag(request(query), "a")).isEqualTo(expected);
    }

    @ParameterizedTest
    @ValueSource(strings = {"a=", "a", "a=2", "a=maybe", "a=+true", "a=true+", "a=1.0", "a=1&a=x"})
    void 참_거짓이_아니면_422(String query) {
        assertThatThrownBy(() -> QueryReader.readFlag(request(query), "a"))
                .isInstanceOfSatisfying(ApiException.class, e -> assertThat(e.status()).isEqualTo(HttpStatus.UNPROCESSABLE_CONTENT));
    }

    private static MockHttpServletRequest request(String query) {
        MockHttpServletRequest request = new MockHttpServletRequest();
        request.setQueryString(query);
        return request;
    }
}
