package ai.deepi.auth.jwt;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.MediaType;
import org.springframework.security.authentication.AuthenticationManager;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configurers.AbstractHttpConfigurer;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.core.Authentication;
import org.springframework.security.oauth2.server.resource.InvalidBearerTokenException;
import org.springframework.security.oauth2.server.resource.authentication.BearerTokenAuthenticationToken;
import org.springframework.security.web.AuthenticationEntryPoint;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.firewall.HttpFirewall;
import org.springframework.security.web.firewall.StrictHttpFirewall;
import tools.jackson.databind.json.JsonMapper;

/** access token이 필요한 API의 인증. 나머지 API는 이 필터 체인을 거치지 않음 */
@Configuration(proxyBeanMethods = false)
class SecurityConfig {

    private static final String PREFIX = "Bearer ";

    @Bean
    SecurityFilterChain accessToken(HttpSecurity http, AccessTokenService tokens, JsonMapper json) {
        AuthenticationManager manager = authentication -> authenticate(authentication, tokens);
        return http
                // GET만 지정. HEAD와 다른 메서드는 v1.4.0처럼 토큰을 확인하지 않고 405
                .securityMatchers(matchers -> matchers
                        .requestMatchers(HttpMethod.GET, "/auth/me", "/auth/verify")
                        .requestMatchers(HttpMethod.POST, "/auth/email/verify"))
                .authorizeHttpRequests(requests -> requests.anyRequest().authenticated())
                .oauth2ResourceServer(server -> server
                        .authenticationManagerResolver(request -> manager)
                        .bearerTokenResolver(SecurityConfig::bearerToken)
                        .authenticationEntryPoint(unauthorized(json)))
                .sessionManagement(session -> session.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                // 쿠키로 인증하지 않으므로 CSRF 대상이 아님
                .csrf(AbstractHttpConfigurer::disable)
                // v1.4.0에 없는 응답 헤더와 경로를 추가하지 않음
                .headers(AbstractHttpConfigurer::disable)
                .requestCache(AbstractHttpConfigurer::disable)
                .logout(AbstractHttpConfigurer::disable)
                .build();
    }

    // 기본값은 한글이 있는 헤더를 거부. 같은 호스트의 다른 서비스가 저장한 한글 쿠키가 있으면 로그인 갱신이 실패함
    // 줄바꿈 등 헤더에 쓸 수 없는 문자는 Tomcat이 먼저 거부
    @Bean
    HttpFirewall httpFirewall() {
        StrictHttpFirewall firewall = new StrictHttpFirewall();
        firewall.setAllowedHeaderValues(value -> true);
        return firewall;
    }

    private static Authentication authenticate(Authentication authentication, AccessTokenService tokens) {
        try {
            Map<String, @Nullable Object> claims =
                    tokens.verify(((BearerTokenAuthenticationToken) authentication).getToken());
            return UsernamePasswordAuthenticationToken.authenticated(claims, null, List.of());
        } catch (InvalidTokenException e) {
            throw new InvalidBearerTokenException("invalid token");
        }
    }

    // Spring 기본 해석기와 달리 대소문자를 구분하고, 토큰의 문자 종류는 검사하지 않음
    private static @Nullable String bearerToken(HttpServletRequest request) {
        String header = request.getHeader(HttpHeaders.AUTHORIZATION);
        return header != null && header.startsWith(PREFIX) ? header.substring(PREFIX.length()) : null;
    }

    private static AuthenticationEntryPoint unauthorized(JsonMapper json) {
        return (request, response, e) -> {
            response.setStatus(HttpServletResponse.SC_UNAUTHORIZED);
            response.setContentType(MediaType.APPLICATION_JSON_VALUE);
            json.writeValue(response.getOutputStream(), Map.of("detail",
                    e instanceof InvalidBearerTokenException ? "invalid token" : "missing bearer token"));
        };
    }
}
