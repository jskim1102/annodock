package ai.deepi.auth.common.web;

import org.springframework.boot.jackson.autoconfigure.JsonFactoryBuilderCustomizer;
import org.springframework.stereotype.Component;
import tools.jackson.core.StreamReadConstraints;
import tools.jackson.core.json.JsonFactoryBuilder;

/** JSON 해석 한도를 v1.4.0(Python)과 같게 지정. Jackson 기본값은 사용하지 않는 필드의 큰 값까지 거부 */
@Component
class JsonLimits extends StreamReadConstraints implements JsonFactoryBuilderCustomizer {

    private static final int MAX_NESTING_DEPTH = 1000;
    private static final int MAX_INTEGER_LENGTH = 4300;

    JsonLimits() {
        super(MAX_NESTING_DEPTH, DEFAULT_MAX_DOC_LEN, DEFAULT_MAX_TOKEN_COUNT, MAX_INTEGER_LENGTH,
                DEFAULT_MAX_STRING_LEN, DEFAULT_MAX_STRING_LEN);
    }

    // Python은 정수의 자릿수만 제한
    @Override
    public void validateFPLength(int length) {}

    @Override
    public void customize(JsonFactoryBuilder builder) {
        builder.streamReadConstraints(this);
    }
}
