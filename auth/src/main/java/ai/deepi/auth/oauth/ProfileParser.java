package ai.deepi.auth.oauth;

import ai.deepi.auth.common.text.UnicodeText;
import java.util.Set;
import java.util.stream.Stream;
import org.jspecify.annotations.Nullable;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.JsonNodeFactory;

/** 제공자마다 형식이 다른 프로필 응답의 해석. HTTP 200으로 오류를 알리는 제공자도 있어 모든 값을 확인 */
final class ProfileParser {

    // 문자열 "false"가 확인된 것으로 처리되지 않도록 참으로 인정할 값을 나열
    private static final Set<String> TRUE = Set.of("true", "True", "TRUE", "1");

    private final Provider provider;

    private ProfileParser(Provider provider) {
        this.provider = provider;
    }

    static SnsProfile parse(Provider provider, JsonNode root) {
        ProfileParser parser = new ProfileParser(provider);
        if (!root.isObject()) {
            throw parser.unexpectedFormat();
        }
        return switch (provider) {
            case GOOGLE -> parser.google(root);
            case KAKAO -> parser.kakao(root);
            case NAVER -> parser.naver(root);
            case GITHUB -> parser.github(root);
        };
    }

    private SnsProfile google(JsonNode root) {
        return new SnsProfile(uid(root, "sub", "sub"), text(root.path("email")), isTrue(root.path("email_verified")), null);
    }

    private SnsProfile kakao(JsonNode root) {
        String uid = uid(root, "id", "id");
        JsonNode account = object(root.path("kakao_account"));
        // is_email_valid가 거짓이면 이메일이 다른 카카오 계정으로 넘어가 현재 소유자가 아닐 수 있음
        boolean verified = isTrue(account.path("is_email_valid")) && isTrue(account.path("is_email_verified"));
        return new SnsProfile(uid, text(account.path("email")), verified,
                usernameHint(object(account.path("profile")).path("nickname")));
    }

    private SnsProfile naver(JsonNode root) {
        JsonNode result = root.path("resultcode");
        if (!result.isMissingNode() && !result.isNull() && !display(result).equals("00")) {
            JsonNode message = root.path("message");
            throw new ProviderException("naver auth failed: " + display(isEmpty(message) ? result : message));
        }
        JsonNode response = object(root.path("response"));
        String uid = uid(response, "id", "response.id");
        String email = text(response.path("email"));
        String hint = naverId(email);
        // 네이버의 이메일은 사용자가 바꿀 수 있는 연락처이므로 확인된 이메일로 인정하지 않음
        return new SnsProfile(uid, email, false,
                hint == null ? usernameHint(response.path("nickname"), response.path("name")) : hint);
    }

    private SnsProfile github(JsonNode root) {
        String uid = uid(root, "id", "id");
        // 프로필의 공개 이메일은 확인 여부를 알 수 없어 사용하지 않음
        JsonNode primary = root.path("emails").valueStream()
                .filter(email -> email.isObject() && !isEmpty(email.path("primary")))
                .findFirst().orElse(JsonNodeFactory.instance.missingNode());
        return new SnsProfile(uid, text(primary.path("email")), isTrue(primary.path("verified")),
                usernameHint(root.path("login")));
    }

    // 네이버는 아이디를 알려 주지 않으므로 네이버 메일 주소에서 추정
    private static @Nullable String naverId(@Nullable String email) {
        String address = email == null ? "" : UnicodeText.strip(email);
        int at = address.lastIndexOf('@');
        String id = at > 0 && address.substring(at + 1).equalsIgnoreCase("naver.com") ? address.substring(0, at) : "";
        return id.isEmpty() ? null : UnicodeText.strip(id);
    }

    private String uid(JsonNode parent, String name, String path) {
        JsonNode node = parent.path(name);
        if (isEmpty(node)) {
            throw new ProviderException(provider.key() + " userinfo missing " + path);
        }
        return node.isIntegralNumber() ? node.asString() : requireText(node);
    }

    /** 문자열이고 공백이 아닌 첫 값 */
    private @Nullable String usernameHint(JsonNode... candidates) {
        return Stream.of(candidates).filter(JsonNode::isString)
                .map(candidate -> UnicodeText.strip(requireText(candidate)))
                .filter(candidate -> !candidate.isEmpty())
                .findFirst().orElse(null);
    }

    private @Nullable String text(JsonNode node) {
        return node.isMissingNode() || node.isNull() ? null : requireText(node);
    }

    private String requireText(JsonNode node) {
        if (!node.isString() || !isStorable(node.stringValue())) {
            throw unexpectedFormat();
        }
        return node.stringValue();
    }

    private JsonNode object(JsonNode node) {
        if (!node.isObject() && !isEmpty(node)) {
            throw unexpectedFormat();
        }
        return node;
    }

    private boolean isTrue(JsonNode node) {
        if (node.isContainer()) {
            throw unexpectedFormat();
        }
        return node.isNumber() ? node.doubleValue() == 1 : TRUE.contains(node.asString(""));
    }

    // Python에서 거짓으로 판정하는 값
    private static boolean isEmpty(JsonNode node) {
        return switch (node.getNodeType()) {
            case STRING -> node.stringValue().isEmpty();
            case NUMBER -> node.doubleValue() == 0;
            case BOOLEAN -> !node.booleanValue();
            case ARRAY, OBJECT -> node.isEmpty();
            default -> true;
        };
    }

    private static boolean isStorable(String value) {
        return value.indexOf('\0') < 0 && !UnicodeText.hasLoneSurrogate(value);
    }

    private static String display(JsonNode node) {
        return node.isString() ? node.stringValue() : node.toString();
    }

    private ProviderException unexpectedFormat() {
        return new ProviderException(provider.key() + " userinfo has unexpected format");
    }
}
