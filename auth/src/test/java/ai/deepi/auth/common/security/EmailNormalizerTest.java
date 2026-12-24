package ai.deepi.auth.common.security;

import static org.assertj.core.api.Assertions.assertThat;

import java.io.IOException;
import java.io.InputStream;
import java.util.List;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.FieldSource;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

class EmailNormalizerTest {

    // [분류, 입력, 결과]. 결과는 v1.4.0 서버의 pydantic EmailStr(email-validator 2.3.0)로 생성. null은 거부
    static final List<JsonNode> CASES = readCases();

    @ParameterizedTest
    @FieldSource("CASES")
    void v1_4_0과_같은_결과로_정규화하거나_거부(JsonNode emailCase) {
        String expected = emailCase.get(2).isNull() ? null : emailCase.get(2).stringValue();

        assertThat(EmailNormalizer.normalize(emailCase.get(1).stringValue()).orElse(null)).isEqualTo(expected);
    }

    // 허용하는 최대 반복 횟수는 v1.4.0 서버에서 측정
    @ParameterizedTest
    @CsvSource(quoteCharacter = '`', textBlock = """
            전체 254자,                      ``,   a, @example.com,           242
            전체 254바이트(한글),              ``,   가, @example.com,          80
            변환 전 도메인 포함,               ``,   a, @ＡＡＡＡＡＡＡＡＡＡＡＡＡＡＡＡＡＡＡＡ.com, 189
            ASCII로 바꾼 도메인 포함,          ``,   a, @가가가가가가가가가가가가가가가.kr, 205
            NFC로 짧아지는 이름,             ``,   a, e\u0301@가.kr,             240
            도메인 한 구간 63자,               a@,   b, .com,                  63
            ASCII로 바꾼 도메인 한 구간,        a@,   가, .kr,                   56
            이름 표기를 포함한 입력 2048자,      ``,   x, ` <a@example.com>`,     2032
            """)
    void 길이_제한(String name, String prefix, String repeated, String suffix, int max) {
        assertThat(EmailNormalizer.normalize(prefix + repeated.repeat(max) + suffix)).isPresent();
        assertThat(EmailNormalizer.normalize(prefix + repeated.repeat(max + 1) + suffix)).isEmpty();
    }

    private static List<JsonNode> readCases() {
        try (InputStream input = EmailNormalizerTest.class.getResourceAsStream("/email-cases.json")) {
            return new JsonMapper().readTree(input).valueStream().toList();
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
    }
}
