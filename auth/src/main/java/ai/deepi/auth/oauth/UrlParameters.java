package ai.deepi.auth.oauth;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

/** query와 form 본문의 인코딩. 결과는 Python urlencode와 같음 */
final class UrlParameters {

    private static final Pattern NOT_ALLOWED_IN_URL = Pattern.compile("[^A-Za-z0-9_.~:/%#?=@\\[\\]!$&'()*+,;-]+");

    private UrlParameters() {}

    static String encode(Map<String, String> parameters) {
        return parameters.entrySet().stream()
                .map(parameter -> encode(parameter.getKey()) + "=" + encode(parameter.getValue()))
                .collect(Collectors.joining("&"));
    }

    /** 주소에 쓸 수 없는 문자만 인코딩. 구분 기호와 이미 인코딩된 부분은 유지 */
    static String encodeUrl(String url) {
        return NOT_ALLOWED_IN_URL.matcher(url)
                .replaceAll(part -> Matcher.quoteReplacement(encode(part.group()).replace("+", "%20")));
    }

    // URLEncoder는 *를 그대로 두고 ~를 바꿈
    private static String encode(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8).replace("*", "%2A").replace("%7E", "~");
    }
}
