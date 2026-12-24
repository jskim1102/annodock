package ai.deepi.auth.oauth;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.support.ApiClient.Response;
import ai.deepi.auth.support.IntegrationTest;
import ai.deepi.auth.support.StubServer.Reply;
import ai.deepi.auth.support.StubServer.Request;
import ai.deepi.auth.support.TestKeys;
import ai.deepi.auth.support.TestServices;
import java.time.OffsetDateTime;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Supplier;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.junit.jupiter.api.BeforeEach;
import org.springframework.test.context.TestPropertySource;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** 대역 제공자를 사용하는 SNS 로그인 테스트. 제공자의 응답은 callback에 전달한 code마다 다르게 지정 가능 */
@TestPropertySource(properties = {
    "env.OAUTH_REDIRECT_BASE=http://localhost:5176",
    "env.NAVER_CLIENT_ID=naver-id",
    "env.KAKAO_CLIENT_ID=kakao-id",
    "env.GOOGLE_CLIENT_ID=google-id",
    "env.GITHUB_CLIENT_ID=github-id",
    "env.GOOGLE_CLIENT_SECRET=google-secret",
})
abstract class OAuthApiTest extends IntegrationTest {

    protected static final String SUCCESS = "http://localhost:5176/auth/callback";
    protected static final String INVALID_STATE = "{\"detail\":\"invalid or expired state\"}";

    protected record Attempt(String provider, String state, String nonce, String challenge) {}

    protected record Account(
            int userId, String email, OffsetDateTime emailVerifiedAt, String username, String identityEmail) {}

    private final Map<String, String> profiles = new ConcurrentHashMap<>();

    @BeforeEach
    void resetProviders() {
        TestServices.PROVIDERS.reply(this::reply);
    }

    // access token으로 code를 그대로 돌려주어, 프로필 조회 때 어느 로그인인지 구분
    protected Reply reply(Request request) {
        if (request.uri().getPath().endsWith("/token")) {
            return Reply.of(200, "{\"access_token\":\"" + match("(?:^|&)code=([^&]*)", request.body()) + "\"}");
        }
        String code = request.header("Authorization").substring("Bearer ".length());
        String body = profiles.get(request.uri().getPath() + " " + code);
        return body == null ? Reply.of(404, "") : Reply.of(200, body);
    }

    protected void profile(String provider, String code, String json) {
        profiles.put("/" + provider + "/user " + code, json);
    }

    protected void googleProfile(String code, String uid, String email, boolean verified) {
        profile("google", code, "{\"sub\":\"%s\",\"email\":%s,\"email_verified\":%s}".formatted(
                uid, email == null ? "null" : "\"" + email + "\"", verified));
    }

    protected void kakaoProfile(String code, long uid, String email, String nickname) {
        profile("kakao", code, """
                {"id":%d,"kakao_account":{"email":%s,"is_email_valid":true,"is_email_verified":true,"profile":{"nickname":%s}}}
                """.formatted(uid, email == null ? "null" : "\"" + email + "\"", nickname == null ? "null" : "\"" + nickname + "\""));
    }

    protected Attempt start(String provider) {
        Response response = api.get("/auth/oauth/" + provider + "/authorize");
        assertThat(response.status()).isEqualTo(302);
        String location = response.header("Location");
        return new Attempt(provider, match("[?&]state=([^&]+)", location),
                match("^oauth_browser_nonce=([^;]+);", response.cookies().getFirst()),
                match("[?&]code_challenge=([^&]+)", location));
    }

    protected Response callback(Attempt attempt, String code) {
        return api.get("/auth/oauth/%s/callback?code=%s&state=%s".formatted(attempt.provider(), code, attempt.state()),
                "Cookie", "oauth_browser_nonce=" + attempt.nonce());
    }

    protected Response login(String provider, String code) {
        return callback(start(provider), code);
    }

    /** 로그인 성공을 확인하고 이동 주소의 일회용 code를 반환 */
    protected static String codeIn(Response response) {
        assertThat(response.status()).isEqualTo(302);
        return match("^" + Pattern.quote(SUCCESS) + "\\?code=([A-Za-z0-9_-]{43})$", response.header("Location"));
    }

    protected static String nonceIn(Response response) {
        return match("^oauth_browser_nonce=([A-Za-z0-9_-]{43});", response.cookies().getFirst());
    }

    protected Response exchange(Response callback) {
        return exchange(codeIn(callback), nonceIn(callback));
    }

    protected Response exchange(String code, String nonce) {
        return api.post("/auth/oauth/exchange", Map.of("code", code), "Cookie", "oauth_browser_nonce=" + nonce);
    }

    protected static JsonNode claims(Response response) {
        assertThat(response.status()).isEqualTo(200);
        return new JsonMapper().readTree(TestKeys.decode(response.json().get("access_token").stringValue(), 1));
    }

    protected Account account(String provider, String uid) {
        return db.sql("""
                SELECT user_id, u.email, email_verified_at, username, i.email AS identity_email
                FROM auth_identities i JOIN users u ON u.id = user_id WHERE provider = ? AND provider_uid = ?
                """).params(provider, uid).query(Account.class).single();
    }

    protected static <T> List<T> concurrently(List<Supplier<T>> tasks) {
        List<CompletableFuture<T>> futures = tasks.stream()
                .map(task -> CompletableFuture.supplyAsync(task, Thread::startVirtualThread)).toList();
        return futures.stream().map(CompletableFuture::join).toList();
    }

    protected static String match(String regex, String text) {
        Matcher matcher = Pattern.compile(regex).matcher(text);
        assertThat(matcher.find()).as(regex + " in " + text).isTrue();
        return matcher.group(1);
    }
}
