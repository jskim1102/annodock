package ai.deepi.auth.common.security;

import static ai.deepi.auth.common.text.UnicodeText.SPACE;

import ai.deepi.auth.common.text.UnicodeText;
import com.ibm.icu.text.IDNA;
import com.ibm.icu.text.UnicodeSet;
import java.nio.charset.StandardCharsets;
import java.text.Normalizer;
import java.util.Locale;
import java.util.Optional;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** 이메일 형식 검사와 정규화. 결과는 v1.4.0의 pydantic EmailStr(email-validator 2.3.0)과 같음 */
public final class EmailNormalizer {

    private static final int MAX_INPUT_LENGTH = 2048;
    private static final int MAX_EMAIL_BYTES = 254;

    // Java의 \w는 Python과 범위가 달라 직접 나열
    private static final String NAME = "[\\p{L}\\p{N}_.!#$%&'*+\\-/=?^`{|}~]+";

    // 이름 <주소> 형식
    private static final Pattern NAMED = Pattern.compile(
            SPACE + "*(?:(?:" + NAME + SPACE + "+)*" + NAME + "|\"[\\s\\S]+\")?" + SPACE + "*<(.+)>" + SPACE + "*",
            Pattern.DOTALL);

    private static final String LOCAL_CHARACTERS = "[a-zA-Z0-9_!#$%&'*+\\-/=?^`{|}~\\x{80}-\\x{10ffff}]+";
    private static final Pattern LOCAL = Pattern.compile(LOCAL_CHARACTERS + "(?:\\." + LOCAL_CHARACTERS + ")*");

    // RFC 2142. 대소문자를 구분하지 않는 메일함
    private static final Set<String> CASE_INSENSITIVE_LOCALS = Set.of(
            "info", "marketing", "sales", "support", "abuse", "noc", "security", "postmaster", "hostmaster",
            "usenet", "news", "webmaster", "www", "uucp", "ftp");

    private static final String LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
    // 점이 하나 이상 있고 글자로 끝남
    private static final Pattern ASCII_DOMAIN = Pattern.compile("(?:" + LABEL + "\\.)+" + LABEL + "(?<=[a-z])");
    private static final Pattern RESERVED_DOMAIN =
            Pattern.compile("(?:.*\\.)?(?:arpa|invalid|local|localhost|onion|test)");

    private static final IDNA UTS46 = IDNA.getUTS46Instance(IDNA.NONTRANSITIONAL_TO_ASCII
            | IDNA.NONTRANSITIONAL_TO_UNICODE | IDNA.CHECK_BIDI | IDNA.CHECK_CONTEXTJ | IDNA.CHECK_CONTEXTO);

    private static final UnicodeSet UNSAFE =
            new UnicodeSet("[[:Cc:][:Cf:][:Cs:][:Co:][:Cn:][:Z:]]").freeze();
    private static final UnicodeSet COMBINING = new UnicodeSet("[[:M:]]").freeze();

    // RFC 5892가 도메인에 허용하는 문자. UTS #46은 기호와 이모지까지 허용
    private static final UnicodeSet DOMAIN_CHARACTERS = new UnicodeSet("""
            [[:Ll:][:Lu:][:Lo:][:Lm:][:Mn:][:Mc:][:Nd:]\\-.\
            \\u06FD\\u06FE\\u0F0B\\u3007\\u00B7\\u0375\\u05F3\\u05F4\\u30FB]""")
            .removeAll(new UnicodeSet("""
                    [[:Hangul_Syllable_Type=L:][:Hangul_Syllable_Type=V:][:Hangul_Syllable_Type=T:]\
                    [:Default_Ignorable_Code_Point:]\
                    [:Block=Combining_Diacritical_Marks_For_Symbols:]\
                    [:Block=Musical_Symbols:][:Block=Ancient_Greek_Musical_Notation:]\
                    \\u0640\\u07FA\\u302E\\u302F\\u3031-\\u3035\\u303B]"""))
            .freeze();

    private EmailNormalizer() {}

    /** 형식이 잘못되면 빈 값 */
    public static Optional<String> normalize(String input) {
        if (input.codePointCount(0, input.length()) > MAX_INPUT_LENGTH || input.contains("\r") || input.contains("\n")) {
            return Optional.empty();
        }
        Matcher named = NAMED.matcher(input);
        String address = UnicodeText.strip(named.matches() ? named.group(1) : input);
        int at = address.indexOf('@');
        if (at < 0) {
            return Optional.empty();
        }
        String local = address.substring(0, at);
        return normalizeLocal(local).flatMap(normalizedLocal ->
                asciiDomain(address.substring(at + 1)).flatMap(asciiDomain ->
                        unicodeDomain(asciiDomain)
                                .map(domain -> normalizedLocal + "@" + domain)
                                .filter(normalized -> fits(address) && fits(normalized)
                                        && fits(normalizedLocal + "@" + asciiDomain))));
    }

    private static Optional<String> normalizeLocal(String local) {
        // NFC로 바꾸면 허용하지 않는 ASCII 문자가 생길 수 있으므로 전후를 모두 검사
        String normalized = Normalizer.normalize(local, Normalizer.Form.NFC);
        if (!isValidLocal(local) || !isValidLocal(normalized)) {
            return Optional.empty();
        }
        String lower = normalized.toLowerCase(Locale.ROOT);
        return Optional.of(isAscii(local) && CASE_INSENSITIVE_LOCALS.contains(lower) ? lower : normalized);
    }

    private static boolean isValidLocal(String local) {
        return LOCAL.matcher(local).matches() && isSafe(local);
    }

    private static Optional<String> asciiDomain(String domain) {
        if (domain.isEmpty() || !isSafe(domain)) {
            return Optional.empty();
        }
        IDNA.Info info = new IDNA.Info();
        String ascii = UTS46.nameToASCII(domain, new StringBuilder(), info).toString();
        return info.hasErrors() || !ASCII_DOMAIN.matcher(ascii).matches() || RESERVED_DOMAIN.matcher(ascii).matches()
                ? Optional.empty() : Optional.of(ascii);
    }

    private static Optional<String> unicodeDomain(String asciiDomain) {
        IDNA.Info info = new IDNA.Info();
        String domain = UTS46.nameToUnicode(asciiDomain, new StringBuilder(), info).toString();
        return info.hasErrors() || !DOMAIN_CHARACTERS.containsAll(domain) ? Optional.empty() : Optional.of(domain);
    }

    private static boolean isSafe(String text) {
        return UNSAFE.containsNone(text) && !COMBINING.contains(text.codePointAt(0));
    }

    private static boolean isAscii(String text) {
        return StandardCharsets.US_ASCII.newEncoder().canEncode(text);
    }

    private static boolean fits(String email) {
        return email.getBytes(StandardCharsets.UTF_8).length <= MAX_EMAIL_BYTES;
    }
}
