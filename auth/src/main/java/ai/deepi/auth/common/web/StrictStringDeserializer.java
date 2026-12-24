package ai.deepi.auth.common.web;

import ai.deepi.auth.common.text.UnicodeText;
import org.springframework.boot.jackson.JacksonComponent;
import tools.jackson.core.JsonParser;
import tools.jackson.core.JsonToken;
import tools.jackson.databind.DeserializationContext;
import tools.jackson.databind.ValueDeserializer;

/** 숫자를 문자열로 바꾸는 기본 동작과, DB에 저장할 수 없는 짝 없는 서로게이트를 거부 */
@JacksonComponent
class StrictStringDeserializer extends ValueDeserializer<String> {

    @Override
    public String deserialize(JsonParser parser, DeserializationContext context) {
        if (!parser.hasToken(JsonToken.VALUE_STRING)) {
            return context.reportInputMismatch(String.class, "not a string");
        }
        String value = parser.getString();
        if (UnicodeText.hasLoneSurrogate(value)) {
            return context.reportInputMismatch(String.class, "lone surrogate");
        }
        return value;
    }
}
