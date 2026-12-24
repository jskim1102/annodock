package ai.deepi.auth.oauth;

import org.jspecify.annotations.Nullable;

/** SNS 로그인의 결과 */
sealed interface SnsLogin {

    /** code는 이동 주소로, exchangeNonce는 쿠키로만 전달한다. linkedUserId는 이번에 SNS를 연결한 기존 계정 */
    record Success(String code, String exchangeNonce, @Nullable Integer linkedUserId) implements SnsLogin {}

    /** 이메일이 같은 미인증 계정이 있어 로그인하지 않음 */
    record UnverifiedAccount() implements SnsLogin {}
}
