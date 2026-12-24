package ai.deepi.auth.common.web;

import ai.deepi.auth.common.text.UnicodeText;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.ConstraintViolation;
import jakarta.validation.Validator;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import java.lang.annotation.Annotation;
import java.lang.reflect.RecordComponent;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import org.hibernate.validator.constraints.CodePointLength;
import org.jspecify.annotations.Nullable;
import org.springframework.core.MethodParameter;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.method.HandlerMethod;
import tools.jackson.core.JacksonException;
import tools.jackson.core.exc.StreamConstraintsException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * 입력 검증에 실패한 본문을 다시 읽어 모든 필드의 오류를 FastAPI 형식으로 수집.
 * Jackson은 첫 오류에서 멈추고 Bean Validation은 누락과 null을 구분하지 못하므로 따로 수집함
 */
@Component
class ValidationErrors {

    record Error(String type, List<Object> loc, String msg) {}

    private final JsonMapper json;
    private final Validator validator;

    ValidationErrors(JsonMapper json, Validator validator) {
        this.json = json;
        this.validator = validator;
    }

    List<Error> collect(HttpServletRequest request, HandlerMethod handler) {
        byte[] body = JsonBodyFilter.body(request);
        if (body.length == 0) {
            return List.of(new Error("missing", List.of("body"), "Field required"));
        }
        if (!JsonBodyFilter.isJson(request)) {
            return List.of(notAnObject());
        }
        JsonNode root;
        try {
            root = json.readTree(body);
        } catch (StreamConstraintsException e) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "There was an error parsing the body");
        } catch (JacksonException e) {
            return List.of(invalidJson(e.getLocation().getByteOffset()));
        }
        if (root.isMissingNode()) {
            return List.of(invalidJson(body.length));
        }
        if (root.isNull()) {
            return List.of(new Error("missing", List.of("body"), "Field required"));
        }
        if (!root.isObject()) {
            return List.of(notAnObject());
        }
        List<Error> errors = new ArrayList<>();
        Class<?> type = bodyType(handler);
        for (RecordComponent component : type.getRecordComponents()) {
            Error error = check(type, component, root);
            if (error != null) {
                errors.add(error);
            }
        }
        return errors;
    }

    private @Nullable Error check(Class<?> type, RecordComponent component, JsonNode root) {
        String name = component.getName().replaceAll("([A-Z])", "_$1").toLowerCase(Locale.ROOT);
        List<Object> loc = List.of("body", name);
        boolean required = component.getAccessor().isAnnotationPresent(NotNull.class);
        JsonNode node = root.get(name);
        if (node == null) {
            return required ? new Error("missing", loc, "Field required") : null;
        }
        if (node.isNull() && !required) {
            return null;
        }
        if (!node.isString()) {
            return new Error("string_type", loc, "Input should be a valid string");
        }
        String value = node.stringValue();
        if (UnicodeText.hasLoneSurrogate(value)) {
            return new Error("string_unicode", loc,
                    "Input should be a valid string, unable to parse raw data as a unicode string");
        }
        return validator.validateValue(type, component.getName(), value).stream()
                .min(Comparator.comparingInt(violation -> order(annotation(violation))))
                .map(violation -> toError(violation, value, loc))
                .orElse(null);
    }

    // pydantic은 길이, 형식, 값 순서로 확인하고 첫 오류만 알림
    private static int order(Annotation constraint) {
        return switch (constraint) {
            case CodePointLength length -> 0;
            case Pattern pattern -> 1;
            default -> 2;
        };
    }

    private static Error toError(ConstraintViolation<?> violation, String value, List<Object> loc) {
        return switch (annotation(violation)) {
            case CodePointLength length when value.codePointCount(0, value.length()) < length.min() ->
                    new Error("string_too_short", loc,
                            "String should have at least " + length.min() + (length.min() == 1 ? " character" : " characters"));
            case CodePointLength length ->
                    new Error("string_too_long", loc, "String should have at most " + length.max() + " characters");
            case Pattern pattern ->
                    new Error("string_pattern_mismatch", loc, "String should match pattern '" + pattern.regexp() + "'");
            default -> new Error("value_error", loc, violation.getMessage());
        };
    }

    private static Annotation annotation(ConstraintViolation<?> violation) {
        return violation.getConstraintDescriptor().getAnnotation();
    }

    private static Error notAnObject() {
        return new Error("model_attributes_type", List.of("body"),
                "Input should be a valid dictionary or object to extract fields from");
    }

    private static Error invalidJson(long offset) {
        return new Error("json_invalid", List.of("body", Math.max(0, offset)), "JSON decode error");
    }

    private static Class<?> bodyType(HandlerMethod handler) {
        return Arrays.stream(handler.getMethodParameters())
                .filter(parameter -> parameter.hasParameterAnnotation(RequestBody.class))
                .findFirst()
                .map(MethodParameter::getParameterType)
                .orElseThrow();
    }
}
