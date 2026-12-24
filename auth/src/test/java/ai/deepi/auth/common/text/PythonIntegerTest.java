package ai.deepi.auth.common.text;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.math.BigInteger;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;

/** 기대값은 Python 3.11의 int() 실행 결과 */
class PythonIntegerTest {

    @ParameterizedTest
    @CsvSource({
        "0, 0",
        "-12, -12",
        "+7, 7",
        "' 000587 ', 587",
        "4_102_444_800, 4102444800",
        "１２, 12",
        "𝟜𝟚, 42",
        "123456789012345678901234567890, 123456789012345678901234567890",
    })
    void 정수로_해석(String text, BigInteger expected) {
        assertThat(PythonInteger.parse(text)).isEqualTo(expected);
    }

    @ParameterizedTest
    @ValueSource(strings = {"", " ", "+", "_", "_1", "1_", "1__0", "+_1", "+-1", "- 1", "1 0", "1.0", "0x10", "1e3", "a"})
    void 정수가_아니면_거부(String text) {
        assertThatThrownBy(() -> PythonInteger.parse(text)).isInstanceOf(NumberFormatException.class);
    }

    @Test
    void 자릿수는_구분자를_제외하고_4300개까지_허용() {
        assertThat(PythonInteger.parse("1_".repeat(4299) + "1")).isEqualTo(new BigInteger("1".repeat(4300)));
        assertThatThrownBy(() -> PythonInteger.parse("1".repeat(4301))).isInstanceOf(NumberFormatException.class);
    }
}
