package ai.deepi.auth.oauth;

import ai.deepi.auth.common.config.AuthSettings;
import ai.deepi.auth.common.config.AuthSettings.OAuthClient;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpRequest.BodyPublishers;
import java.net.http.HttpResponse;
import java.net.http.HttpResponse.BodyHandlers;
import java.time.Duration;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Supplier;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.stereotype.Component;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/** SNS 제공자와의 HTTP 통신 */
@Component
@EnableConfigurationProperties(ProviderEndpoints.class)
class ProviderClient {

    private static final Duration TIMEOUT = Duration.ofSeconds(10);

    // 리다이렉트는 따라가지 않음(HttpClient 기본값). 토큰이 다른 주소로 전달될 수 있음
    private final HttpClient client = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).build();
    private final JsonMapper json = new JsonMapper();
    private final AuthSettings settings;
    private final ProviderEndpoints endpoints;
    private final Duration timeout;

    @Autowired
    ProviderClient(AuthSettings settings, ProviderEndpoints endpoints) {
        this(settings, endpoints, TIMEOUT);
    }

    ProviderClient(AuthSettings settings, ProviderEndpoints endpoints, Duration timeout) {
        this.settings = settings;
        this.endpoints = endpoints;
        this.timeout = timeout;
    }

    /** authorization code를 제공자의 토큰으로 교환하여 프로필 조회. redirectUri는 동의 화면에 보낸 값과 같아야 함 */
    SnsProfile fetchProfile(Provider provider, String code, String codeVerifier, String redirectUri) {
        URI userUrl = endpoints.of(provider).userUrl();
        String accessToken = exchangeCode(provider, code, codeVerifier, redirectUri);
        JsonNode user = fetchJson("userinfo fetch", "userinfo", () -> authorized(userUrl, accessToken));
        if (provider == Provider.GITHUB && user instanceof ObjectNode profile) {
            profile.set("emails", githubEmails(URI.create(userUrl + "/emails"), accessToken));
        }
        return ProfileParser.parse(provider, user);
    }

    private String exchangeCode(Provider provider, String code, String codeVerifier, String redirectUri) {
        OAuthClient credentials = settings.oauthClient(provider.key());
        String form = UrlParameters.encode(Map.of(
                "grant_type", "authorization_code",
                "code", code,
                "code_verifier", codeVerifier,
                "client_id", credentials.id(),
                "client_secret", credentials.secret(),
                "redirect_uri", redirectUri));
        JsonNode token = fetchJson("token exchange", "token response", () -> HttpRequest
                .newBuilder(endpoints.of(provider).tokenUrl())
                // 깃허브는 JSON을 요청하지 않으면 form 형식으로 응답
                .header("Accept", "application/json")
                .header("Content-Type", "application/x-www-form-urlencoded")
                .POST(BodyPublishers.ofString(form))
                .build()).path("access_token");
        if (!token.isString() || token.stringValue().isEmpty()) {
            throw new ProviderException("provider token response missing access_token");
        }
        return token.stringValue();
    }

    // 이메일 권한에 동의하지 않았어도 사용자 번호로 로그인할 수 있으므로 실패하면 이메일 없음으로 처리
    private JsonNode githubEmails(URI url, String accessToken) {
        try {
            JsonNode emails = fetchJson("emails fetch", "emails", () -> authorized(url, accessToken));
            // 객체의 값까지 이메일로 읽으면 확인되지 않은 주소로 기존 계정에 연결할 수 있음
            if (emails.isArray()) {
                return emails;
            }
        } catch (ProviderException e) {
            // 아래에서 빈 목록 반환
        }
        return json.createArrayNode();
    }

    private static HttpRequest authorized(URI url, String accessToken) {
        return HttpRequest.newBuilder(url).header("Authorization", "Bearer " + accessToken).build();
    }

    private JsonNode fetchJson(String action, String content, Supplier<HttpRequest> request) {
        HttpResponse<byte[]> response;
        try {
            response = send(request.get());
        } catch (ExecutionException e) {
            throw failure(action, e.getCause());
        } catch (TimeoutException | IllegalArgumentException e) {
            // IllegalArgumentException은 제공자가 준 토큰을 헤더에 넣을 수 없는 경우
            throw failure(action, e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw failure(action, e);
        }
        if (response.statusCode() / 100 != 2) {
            throw new ProviderException(action + " failed: HTTP " + response.statusCode());
        }
        try {
            JsonNode body = json.readTree(response.body());
            if (!body.isMissingNode()) {
                return body;
            }
        } catch (JacksonException e) {
            // 메시지에 응답 내용이 들어 있을 수 있으므로 전달하지 않음
        }
        throw new ProviderException(content + " not JSON: invalid syntax");
    }

    private HttpResponse<byte[]> send(HttpRequest request)
            throws ExecutionException, TimeoutException, InterruptedException {
        CompletableFuture<HttpResponse<byte[]>> response = client.sendAsync(request, BodyHandlers.ofByteArray());
        try {
            // HttpRequest.timeout은 본문을 받는 시간을 제한하지 않음
            return response.get(timeout.toMillis(), TimeUnit.MILLISECONDS);
        } finally {
            response.cancel(true);
        }
    }

    private static ProviderException failure(String action, Throwable cause) {
        return new ProviderException(action + " failed: " + cause.getClass().getSimpleName());
    }
}
