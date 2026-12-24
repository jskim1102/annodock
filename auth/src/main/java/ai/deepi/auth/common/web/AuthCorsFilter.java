package ai.deepi.auth.common.web;

import ai.deepi.auth.common.config.AuthSettings;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import org.springframework.core.annotation.Order;
import org.springframework.http.HttpHeaders;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

/** v1.4.0과 같은 CORS 처리. Spring의 CorsFilter는 비허용 출처의 일반 요청을 403으로 막으므로 사용하지 않음 */
@Component
@Order(AuthCorsFilter.ORDER)
class AuthCorsFilter extends OncePerRequestFilter {

    // Spring Security(-100)의 401 응답에도 헤더가 붙도록 앞에 배치
    static final int ORDER = -200;

    private static final List<String> METHODS = List.of("DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT");

    private final List<String> allowedOrigins;

    AuthCorsFilter(AuthSettings settings) {
        this.allowedOrigins = settings.corsOrigins();
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        String origin = request.getHeader(HttpHeaders.ORIGIN);
        String requestedMethod = request.getHeader(HttpHeaders.ACCESS_CONTROL_REQUEST_METHOD);
        if (origin == null) {
            chain.doFilter(request, response);
        } else if (request.getMethod().equals("OPTIONS") && requestedMethod != null) {
            preflight(origin, requestedMethod, request.getHeader(HttpHeaders.ACCESS_CONTROL_REQUEST_HEADERS), response);
        } else {
            addHeaders(origin, request.getHeader(HttpHeaders.COOKIE) != null, response);
            chain.doFilter(request, response);
        }
    }

    private void addHeaders(String origin, boolean hasCookie, HttpServletResponse response) {
        response.setHeader(HttpHeaders.ACCESS_CONTROL_ALLOW_CREDENTIALS, "true");
        if (allowsEveryOrigin() && !hasCookie) {
            response.setHeader(HttpHeaders.ACCESS_CONTROL_ALLOW_ORIGIN, "*");
        } else if (allows(origin)) {
            response.setHeader(HttpHeaders.ACCESS_CONTROL_ALLOW_ORIGIN, origin);
            response.addHeader(HttpHeaders.VARY, HttpHeaders.ORIGIN);
        }
    }

    private void preflight(String origin, String method, String headers, HttpServletResponse response) throws IOException {
        List<String> failures = new ArrayList<>();
        response.setHeader(HttpHeaders.VARY, HttpHeaders.ORIGIN);
        response.setHeader(HttpHeaders.ACCESS_CONTROL_ALLOW_METHODS, String.join(", ", METHODS));
        response.setHeader(HttpHeaders.ACCESS_CONTROL_MAX_AGE, "600");
        response.setHeader(HttpHeaders.ACCESS_CONTROL_ALLOW_CREDENTIALS, "true");
        if (allows(origin)) {
            response.setHeader(HttpHeaders.ACCESS_CONTROL_ALLOW_ORIGIN, origin);
        } else {
            failures.add("origin");
        }
        if (!METHODS.contains(method)) {
            failures.add("method");
        }
        if (headers != null) {
            response.setHeader(HttpHeaders.ACCESS_CONTROL_ALLOW_HEADERS, headers);
        }
        response.setStatus(failures.isEmpty() ? 200 : 400);
        response.setContentType("text/plain;charset=utf-8");
        response.getWriter().write(failures.isEmpty() ? "OK" : "Disallowed CORS " + String.join(", ", failures));
    }

    private boolean allowsEveryOrigin() {
        return allowedOrigins.contains("*");
    }

    private boolean allows(String origin) {
        return allowsEveryOrigin() || allowedOrigins.contains(origin);
    }
}
