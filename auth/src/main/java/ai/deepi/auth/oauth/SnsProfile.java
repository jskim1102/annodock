package ai.deepi.auth.oauth;

import org.jspecify.annotations.Nullable;
import org.springframework.util.StringUtils;

/** 제공자가 알려 준 사용자 정보. usernameHint는 아이디로 쓸 후보이며 앞뒤 공백이 없음 */
record SnsProfile(
        String providerUid, @Nullable String email, boolean emailVerified, @Nullable String usernameHint) {

    /** 소유가 확인된 이메일. 이 값으로만 계정을 찾거나 연결. 확인되지 않은 이메일을 쓰면 남의 계정에 연결됨 */
    @Nullable String verifiedEmail() {
        return emailVerified && StringUtils.hasLength(email) ? email : null;
    }
}
