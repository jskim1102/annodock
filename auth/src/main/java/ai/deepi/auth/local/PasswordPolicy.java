package ai.deepi.auth.local;

import ai.deepi.auth.common.web.ApiException;
import com.ibm.icu.lang.UCharacter;
import com.ibm.icu.util.ULocale;
import org.jspecify.annotations.Nullable;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;

/** 가입과 재설정에서 사용할 수 없는 비밀번호를 422로 거부 */
@Component
public class PasswordPolicy {

    // 이보다 짧으면 우연히 겹치기 쉬움
    private static final int MIN_IDENTITY_LENGTH = 4;

    private final BreachedPasswordClient breachedPasswords;

    PasswordPolicy(BreachedPasswordClient breachedPasswords) {
        this.breachedPasswords = breachedPasswords;
    }

    public void check(String password, @Nullable String username, @Nullable String email) {
        if (contains(password, username) || contains(password, email == null ? null : email.split("@", 2)[0])) {
            throw rejected("password_contains_identity", "password must not contain username or email");
        }
        if (breachedPasswords.isBreached(password)) {
            throw rejected("password_breached", "password found in a known data breach");
        }
    }

    private static boolean contains(String password, @Nullable String identity) {
        return identity != null
                && identity.codePointCount(0, identity.length()) >= MIN_IDENTITY_LENGTH
                && lower(password).contains(lower(identity));
    }

    // String.toLowerCase()는 그리스어 Σ의 단어 끝 판정이 v1.4.0과 다름
    private static String lower(String value) {
        return UCharacter.toLowerCase(ULocale.ROOT, value);
    }

    private static ApiException rejected(String code, String message) {
        return new ApiException(HttpStatus.UNPROCESSABLE_CONTENT, code, message);
    }
}
