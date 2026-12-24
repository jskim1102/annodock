package ai.deepi.auth.common.web;

import jakarta.servlet.http.HttpServletRequest;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;
import org.springframework.http.HttpHeaders;

/** v1.4.0과 같은 쿠키 해석. 같은 이름이 반복되면 마지막 값 사용(Spring과 Tomcat은 첫 값) */
public final class CookieReader {

    private static final Pattern ESCAPE = Pattern.compile("\\\\(?:([0-3][0-7][0-7])|(.))");

    private CookieReader() {}

    public static @Nullable String read(HttpServletRequest request, String name) {
        String header = request.getHeader(HttpHeaders.COOKIE);
        if (header == null) {
            return null;
        }
        String value = null;
        for (String cookie : header.split(";")) {
            String[] pair = cookie.split("=", 2);
            if (pair.length == 2 && pair[0].strip().equals(name)) {
                value = unquote(pair[1].strip());
            }
        }
        return value;
    }

    private static String unquote(String value) {
        if (value.length() < 2 || !value.startsWith("\"") || !value.endsWith("\"")) {
            return value;
        }
        return ESCAPE.matcher(value.substring(1, value.length() - 1)).replaceAll(match -> Matcher.quoteReplacement(
                match.group(1) == null ? match.group(2) : String.valueOf((char) Integer.parseInt(match.group(1), 8))));
    }
}
