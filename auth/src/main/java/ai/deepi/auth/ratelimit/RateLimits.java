package ai.deepi.auth.ratelimit;

import ai.deepi.auth.common.config.AuthSettings;
import ai.deepi.auth.common.web.ApiException;
import com.ibm.icu.lang.UCharacter;
import com.ibm.icu.util.ULocale;
import jakarta.servlet.http.HttpServletRequest;
import java.time.InstantSource;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;

/** API별 요청 한도. 넘으면 429 */
@Component
public class RateLimits {

    private final Limiter login;
    private final Limiter feature;
    private final Limiter oauthStart;
    private final Limiter mailIp;
    private final Limiter mailAddress;
    // 프록시 설정이 없으면 모든 사용자가 한 IP로 보여 서로를 막으므로 일부 한도를 적용하지 않음
    private final boolean clientsDistinguished;

    RateLimits(AuthSettings settings) {
        this.login = new FixedWindowLimiter(settings.loginLimits(), InstantSource.system());
        this.feature = new FixedWindowLimiter(settings.resetLimits(), InstantSource.system());
        this.oauthStart = new FixedWindowLimiter(settings.oauthLimits(), InstantSource.system());
        this.mailIp = new SlidingWindowLimiter(settings.mailIpLimit(), System::nanoTime);
        this.mailAddress = new SlidingWindowLimiter(settings.mailAddressLimit(), System::nanoTime);
        this.clientsDistinguished = !settings.trustedProxies().isEmpty();
    }

    public void checkLogin(HttpServletRequest request) {
        check(login.tryAcquire(request.getRemoteAddr()));
    }

    /** 재설정 요청, 아이디 찾기, 인증 메일 재발송. 한도는 같고 집계는 기능마다 따로 함 */
    public void checkFeature(String name, HttpServletRequest request) {
        check(feature.tryAcquire(name + ":" + request.getRemoteAddr()));
    }

    /** SNS 로그인 시작. 제공자 네 곳을 합하여 집계 */
    public void checkOAuthStart(HttpServletRequest request) {
        check(!clientsDistinguished || oauthStart.tryAcquire(request.getRemoteAddr()));
    }

    /** 메일을 보내는 API 네 개를 합하여 집계 */
    void checkMailIp(HttpServletRequest request) {
        check(!clientsDistinguished || mailIp.tryAcquire(request.getRemoteAddr()));
    }

    /** 입력한 이메일이나 아이디의 한도. 계정을 조회하기 전에 확인하여 429가 계정 존재 여부를 알리지 않게 함 */
    public void checkMailInput(String name, String value) {
        check(mailAddress.tryAcquire(name + ":" + lower(value)));
    }

    /** 재설정 메일을 받을 주소의 한도. 429로 알리면 입력한 아이디와 이메일이 같은 계정인지 드러남 */
    public boolean allowsResetDelivery(String address) {
        return mailAddress.tryAcquire("reset-delivery:" + lower(address));
    }

    private static void check(boolean acquired) {
        if (!acquired) {
            throw new ApiException(HttpStatus.TOO_MANY_REQUESTS, "rate limit exceeded");
        }
    }

    // String.toLowerCase()는 그리스어 Σ의 단어 끝 판정이 v1.4.0과 다름
    private static String lower(String value) {
        return UCharacter.toLowerCase(ULocale.ROOT, value);
    }
}
