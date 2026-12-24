package ai.deepi.auth.common.text;

import java.util.regex.Pattern;

/** Python과 범위가 같은 공백 처리와 문자 검사 */
public final class UnicodeText {

    // Java의 \s와 strip()은 Python과 범위가 달라 직접 나열
    public static final String SPACE =
            "[\\t-\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]";
    private static final Pattern SURROUNDING_SPACE = Pattern.compile("^" + SPACE + "+|" + SPACE + "+$");

    private UnicodeText() {}

    public static String strip(String value) {
        return SURROUNDING_SPACE.matcher(value).replaceAll("");
    }

    /** 짝 없는 서로게이트는 UTF-8로 바꿀 수 없어 DB에 저장할 수 없음 */
    public static boolean hasLoneSurrogate(String value) {
        return value.codePoints().anyMatch(c -> c >= Character.MIN_SURROGATE && c <= Character.MAX_SURROGATE);
    }
}
