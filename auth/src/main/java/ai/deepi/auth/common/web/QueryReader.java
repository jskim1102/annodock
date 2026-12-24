package ai.deepi.auth.common.web;

import jakarta.servlet.http.HttpServletRequest;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import org.jspecify.annotations.Nullable;
import org.springframework.http.HttpStatus;

/** v1.4.0과 같은 query 해석. Spring의 @RequestParam은 같은 이름이 반복되면 값을 쉼표로 이음 */
public final class QueryReader {

    private static final Set<String> TRUE = Set.of("1", "t", "true", "y", "yes", "on");
    private static final Set<String> FALSE = Set.of("0", "f", "false", "n", "no", "off");

    private QueryReader() {}

    /** 같은 이름이 반복되면 마지막 값. 이름이 없으면 null */
    public static @Nullable String read(HttpServletRequest request, String name) {
        String query = request.getQueryString();
        if (query == null) {
            return null;
        }
        String value = null;
        for (String parameter : query.split("&")) {
            String[] pair = parameter.split("=", 2);
            if (decode(pair[0]).equals(name)) {
                value = pair.length == 2 ? decode(pair[1]) : "";
            }
        }
        return value;
    }

    /** 참이나 거짓으로 해석할 수 없으면 422. 이름이 없으면 false */
    public static boolean readFlag(HttpServletRequest request, String name) {
        String value = read(request, name);
        String flag = value == null ? "false" : value.toLowerCase(Locale.ROOT);
        if (!TRUE.contains(flag) && !FALSE.contains(flag)) {
            throw new ApiException(HttpStatus.UNPROCESSABLE_CONTENT, List.of(new ValidationErrors.Error("bool_parsing",
                    List.of("query", name), "Input should be a valid boolean, unable to interpret input")));
        }
        return TRUE.contains(flag);
    }

    // URLDecoder는 잘못된 % 표기에서 예외를 던지므로 그대로 남도록 먼저 변환
    private static String decode(String text) {
        return URLDecoder.decode(text.replaceAll("%(?![0-9A-Fa-f]{2})", "%25"), StandardCharsets.UTF_8);
    }
}
