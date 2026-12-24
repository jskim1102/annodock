package ai.deepi.auth.ratelimit;

import ai.deepi.auth.common.web.JsonBodyFilter;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.stereotype.Component;
import org.springframework.web.servlet.HandlerInterceptor;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.json.JsonMapper;

/** 메일을 보내는 API의 IP 한도. v1.4.0은 필드 검증보다 먼저, JSON 해석보다는 나중에 확인 */
@Component
class MailIpLimitInterceptor implements HandlerInterceptor, WebMvcConfigurer {

    private final RateLimits rateLimits;
    private final JsonMapper json;

    MailIpLimitInterceptor(RateLimits rateLimits, JsonMapper json) {
        this.rateLimits = rateLimits;
        this.json = json;
    }

    @Override
    public void addInterceptors(InterceptorRegistry registry) {
        registry.addInterceptor(this).addPathPatterns(
                "/auth/signup", "/auth/email/verify/resend", "/auth/password/reset-request", "/auth/username/find");
    }

    @Override
    public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler) {
        if (request.getMethod().equals("POST") && !hasJsonSyntaxError(request)) {
            rateLimits.checkMailIp(request);
        }
        return true;
    }

    private boolean hasJsonSyntaxError(HttpServletRequest request) {
        byte[] body = JsonBodyFilter.body(request);
        if (body.length == 0 || !JsonBodyFilter.isJson(request)) {
            return false;
        }
        try {
            // 공백만 있는 본문은 예외 없이 MissingNode가 됨
            return json.readTree(body).isMissingNode();
        } catch (JacksonException e) {
            return true;
        }
    }
}
