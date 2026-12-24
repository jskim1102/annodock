package ai.deepi.auth.oauth;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.within;

import ai.deepi.auth.common.security.SecureTokens;
import ai.deepi.auth.support.ApiClient.Response;
import ai.deepi.auth.support.DatabaseFault;
import ai.deepi.auth.support.SecurityEvents;
import ai.deepi.auth.support.StubServer.Reply;
import ai.deepi.auth.support.TestServices;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Duration;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.temporal.ChronoUnit;
import java.util.Base64;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.Supplier;
import java.util.stream.IntStream;
import org.junit.jupiter.api.RepeatedTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;

@ExtendWith(OutputCaptureExtension.class)
class OAuthCallbackApiTest extends OAuthApiTest {

    private static final String UNVERIFIED_ACCOUNT = SUCCESS + "?error=account_exists_unverified";

    private record Code(int userId, String codeHash, OffsetDateTime expiresAt, boolean used) {}

    // ---- 흐름과 state ----

    @Test
    void 처음_로그인하면_인증된_계정을_만들고_일회용_code만_전달(CapturedOutput output) {
        googleProfile("c", "g-1", "sns@e.com", true);

        Response response = login("google", "c");

        String code = codeIn(response);
        Account account = account("google", "g-1");
        assertThat(account.email()).isEqualTo("sns@e.com");
        assertThat(account.emailVerifiedAt()).isNotNull();
        assertThat(account.username()).isNull();
        assertThat(account.identityEmail()).isEqualTo("sns@e.com");
        assertThat(db.sql("SELECT password_hash IS NULL AND NOT email_verification_required FROM users")
                .query(Boolean.class).single()).isTrue();
        Code row = db.sql("SELECT user_id, code_hash, expires_at, used FROM oauth_codes").query(Code.class).single();
        assertThat(row.userId()).isEqualTo(account.userId());
        assertThat(row.codeHash()).isEqualTo(SecureTokens.sha256Hex(code + "." + nonceIn(response)));
        assertThat(row.used()).isFalse();
        assertThat(row.expiresAt().toInstant())
                .isCloseTo(Instant.now().plus(Duration.ofMinutes(2)), within(10, ChronoUnit.SECONDS));
        assertThat(count("refresh_tokens")).isZero();
        assertThat(SecurityEvents.in(output)).isEmpty();
        assertThat(output).doesNotContain(code, nonceIn(response), "sns@e.com", "google-secret");
    }

    @Test
    void 콜백은_교환에만_쓸_새_nonce를_code_수명만큼_설정() {
        googleProfile("c", "g-1", null, false);
        Attempt attempt = start("google");

        Response response = callback(attempt, "c");
        String nonce = nonceIn(response);

        assertThat(nonce).isNotEqualTo(attempt.nonce());
        assertThat(response.header("Location")).doesNotContain(nonce);
        assertThat(response.cookies()).hasSize(1);
        assertThat(response.cookies().getFirst().split("; "))
                .contains("oauth_browser_nonce=" + nonce, "Max-Age=120", "Path=/auth/oauth", "HttpOnly", "SameSite=lax", "Secure");
    }

    @Test
    void 제공자에_동의_화면의_challenge와_대응하는_verifier를_전달() throws Exception {
        googleProfile("c", "g-1", null, false);
        Attempt attempt = start("google");

        callback(attempt, "c");

        String form = TestServices.PROVIDERS.requests().getFirst().body();
        byte[] digest = MessageDigest.getInstance("SHA-256")
                .digest(match("code_verifier=([^&]+)", form).getBytes(StandardCharsets.US_ASCII));
        assertThat(Base64.getUrlEncoder().withoutPadding().encodeToString(digest)).isEqualTo(attempt.challenge());
        assertThat(form).contains("redirect_uri=http%3A%2F%2Flocalhost%3A5176%2Fauth%2Foauth%2Fgoogle%2Fcallback");
    }

    @ParameterizedTest
    @CsvSource(nullValues = "NULL", value = {
        "error=access_denied&error_description=user+cancelled&state=s, user cancelled",
        "error=access_denied&code=c&state=s, access_denied",
        "error=invalid_scope&error_description=, invalid_scope",
        "error_description=ignored&code=c, ignored",
        "state=s, missing code/state in provider callback",
        "code=c, missing code/state in provider callback",
        "code=&state=s&error=, missing code/state in provider callback",
        "error=%EC%B7%A8%EC%86%8C, 취소",
    })
    void 제공자가_오류를_알리거나_값이_없으면_400(String query, String detail) {
        Response response = api.get("/auth/oauth/kakao/callback?" + query);

        assertThat(response.status()).isEqualTo(400);
        assertThat(response.json().get("detail").stringValue()).isEqualTo("provider error: " + detail);
        assertThat(response.cookies()).isEmpty();
    }

    // 공격자가 시작한 로그인의 콜백 주소를 다른 사람의 브라우저에서 열어도 로그인되지 않아야 함
    @ParameterizedTest
    @ValueSource(strings = {"unknown state", "no cookie", "empty cookie", "other browser", "other provider", "expired", "no browser hash"})
    void 시작한_브라우저의_유효한_state가_아니면_소비하지_않고_400(String problem) {
        Attempt attempt = start("google");
        if (problem.equals("expired")) {
            db.sql("UPDATE oauth_states SET expires_at = now()").update();
        }
        if (problem.equals("no browser hash")) {
            db.sql("UPDATE oauth_states SET browser_hash = NULL").update();
        }
        String provider = problem.equals("other provider") ? "kakao" : "google";
        String state = problem.equals("unknown state") ? "unknown" : attempt.state();
        String cookie = switch (problem) {
            case "no cookie" -> "other=1";
            case "empty cookie" -> "oauth_browser_nonce=";
            case "other browser" -> "oauth_browser_nonce=" + start("google").nonce();
            default -> "oauth_browser_nonce=" + attempt.nonce();
        };

        Response response = api.get("/auth/oauth/" + provider + "/callback?code=c&state=" + state, "Cookie", cookie);

        assertThat(response.status()).isEqualTo(400);
        assertThat(response.body()).isEqualTo(INVALID_STATE);
        assertThat(db.sql("SELECT bool_or(used) FROM oauth_states").query(Boolean.class).single()).isFalse();
        assertThat(TestServices.PROVIDERS.requests()).isEmpty();
    }

    @Test
    void 같은_state는_한_번만_사용() {
        googleProfile("c", "g-1", null, false);
        Attempt attempt = start("google");
        codeIn(callback(attempt, "c"));

        Response replayed = callback(attempt, "c");

        assertThat(replayed.status()).isEqualTo(400);
        assertThat(replayed.body()).isEqualTo(INVALID_STATE);
    }

    @Test
    void 같은_state를_동시에_사용해도_한_번만_성공() {
        googleProfile("c", "g-1", "sns@e.com", true);
        Attempt attempt = start("google");

        List<Response> responses = concurrently(IntStream.range(0, 12)
                .<Supplier<Response>>mapToObj(i -> () -> callback(attempt, "c")).toList());

        assertThat(responses).filteredOn(response -> response.status() == 302).hasSize(1);
        assertThat(responses).filteredOn(response -> response.status() == 400).hasSize(11);
        assertThat(count("users")).isEqualTo(1);
    }

    @ParameterizedTest
    @CsvSource({"40P01, 1, 302", "40001, 2, 400", "XX000, 1, 500"})
    void state_소비가_락_경쟁에서_지면_한_번_재시도(String sqlState, int times, int status) {
        googleProfile("c", "g-1", null, false);
        Attempt attempt = start("google");

        try (DatabaseFault _ = DatabaseFault.on(db, "UPDATE", "oauth_states", sqlState, times)) {
            assertThat(callback(attempt, "c").status()).isEqualTo(status);
        }

        assertThat(callback(attempt, "c").status()).isEqualTo(status == 302 ? 400 : 302);
    }

    @ParameterizedTest
    @CsvSource(delimiter = '|', textBlock = """
            token | 500 | {}                                | token exchange failed: HTTP 500
            token | 200 | <html>                            | token response not JSON: invalid syntax
            token | 200 | {"error":"bad_verification_code"} | provider token response missing access_token
            user  | 503 | {}                                | userinfo fetch failed: HTTP 503
            user  | 200 | <html>                            | userinfo not JSON: invalid syntax
            user  | 200 | []                                | google userinfo has unexpected format
            user  | 200 | {"error":"x"}                     | google userinfo missing sub
            """)
    void 제공자의_응답이_비정상이면_계정을_만들지_않고_400(String failing, int status, String body, String detail) {
        googleProfile("c", "g-1", "sns@e.com", true);
        TestServices.PROVIDERS.reply(request -> request.uri().getPath().endsWith("/" + failing)
                ? Reply.of(status, body) : reply(request));
        Attempt attempt = start("google");

        Response response = callback(attempt, "c");

        assertThat(response.status()).isEqualTo(400);
        assertThat(response.json().get("detail").stringValue()).isEqualTo("provider error: " + detail);
        assertThat(response.cookies()).isEmpty();
        assertThat(count("users") + count("oauth_codes")).isZero();
        // state는 제공자와 통신하기 전에 소비됨
        assertThat(callback(attempt, "c").body()).isEqualTo(INVALID_STATE);
    }

    @Test
    void 제공자와_통신하는_동안_DB_연결을_사용하지_않음() {
        googleProfile("c", "g-1", null, false);
        List<Integer> connections = new CopyOnWriteArrayList<>();
        TestServices.PROVIDERS.reply(request -> {
            connections.add(activeConnections());
            return reply(request);
        });

        codeIn(login("google", "c"));

        assertThat(connections).containsExactly(0, 0);
    }

    // ---- 계정 확정 ----

    @Test
    void 다시_로그인하면_이메일이_달라져도_같은_계정(CapturedOutput output) {
        googleProfile("first", "g-1", "sns@e.com", true);
        googleProfile("again", "g-1", "changed@e.com", true);
        codeIn(login("google", "first"));
        Account created = account("google", "g-1");

        codeIn(login("google", "again"));

        assertThat(account("google", "g-1")).isEqualTo(created);
        assertThat(count("users")).isEqualTo(1);
        assertThat(count("auth_identities")).isEqualTo(1);
        assertThat(SecurityEvents.in(output)).isEmpty();
    }

    @Test
    void 이메일_없이_가입한_계정은_나중에_확인된_이메일로_채움() {
        googleProfile("first", "g-1", null, true);
        googleProfile("again", "g-1", "sns@e.com", true);
        codeIn(login("google", "first"));
        Account created = account("google", "g-1");
        assertThat(created.email()).isNull();
        assertThat(created.emailVerifiedAt()).isNull();

        codeIn(login("google", "again"));

        Account filled = account("google", "g-1");
        assertThat(filled.userId()).isEqualTo(created.userId());
        assertThat(filled.email()).isEqualTo("sns@e.com");
        assertThat(filled.emailVerifiedAt()).isNotNull();
        assertThat(filled.identityEmail()).isEqualTo("sns@e.com");
    }

    @Test
    void 다른_계정이_사용하는_이메일로는_채우지_않음() {
        createAccount("owner", "sns@e.com");
        googleProfile("first", "g-1", null, true);
        googleProfile("again", "g-1", "sns@e.com", true);
        codeIn(login("google", "first"));

        codeIn(login("google", "again"));

        Account account = account("google", "g-1");
        assertThat(account.email()).isNull();
        assertThat(account.emailVerifiedAt()).isNull();
        assertThat(account.identityEmail()).isEqualTo("sns@e.com");
    }

    @ParameterizedTest
    @CsvSource({"google", "naver"})
    void 확인되지_않은_이메일로는_기존_계정에_연결하지_않음(String provider) {
        int victim = createAccount("victim", "sns@e.com");
        googleProfile("c", "uid-1", "sns@e.com", false);
        profile("naver", "c", "{\"resultcode\":\"00\",\"response\":{\"id\":\"uid-1\",\"email\":\"sns@e.com\"}}");

        codeIn(login(provider, "c"));

        Account account = account(provider, "uid-1");
        assertThat(account.userId()).isNotEqualTo(victim);
        assertThat(account.email()).isNull();
        assertThat(account.emailVerifiedAt()).isNull();
        assertThat(account.identityEmail()).isEqualTo("sns@e.com");
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void 이메일이_같은_인증된_계정에는_연결하고_처음_한_번만_기록(boolean hasPassword, CapturedOutput output) {
        int existing = hasPassword ? createAccount("owner", "sns@e.com") : createUser("sns@e.com");
        OffsetDateTime verifiedAt = OffsetDateTime.parse("2025-01-01T00:00:00Z");
        db.sql("UPDATE users SET email_verified_at = ?").param(verifiedAt).update();
        googleProfile("c", "g-1", "sns@e.com", true);

        codeIn(login("google", "c"));
        codeIn(login("google", "c"));

        Account account = account("google", "g-1");
        assertThat(account.userId()).isEqualTo(existing);
        assertThat(account.emailVerifiedAt().toInstant()).isEqualTo(verifiedAt.toInstant());
        assertThat(account.username()).isEqualTo(hasPassword ? "owner" : null);
        assertThat(count("users")).isEqualTo(1);
        assertThat(db.sql("SELECT DISTINCT user_id FROM oauth_codes").query(Integer.class).single()).isEqualTo(existing);
        assertThat(SecurityEvents.in(output)).containsExactly("sns_auto_link " + existing);
    }

    // 다른 사람이 내 이메일로 먼저 가입해 둔 계정에 내 SNS 로그인이 연결되면 안 됨
    @Test
    void 이메일이_같은_미인증_계정에는_연결하지_않고_화면에_알림(CapturedOutput output) {
        createAccount("owner", "sns@e.com");
        kakaoProfile("c", 1, "sns@e.com", "길동");

        Response response = login("kakao", "c");

        assertThat(response.status()).isEqualTo(302);
        assertThat(response.header("Location")).isEqualTo(UNVERIFIED_ACCOUNT);
        assertThat(response.cookies()).singleElement().asString().startsWith("oauth_browser_nonce=;");
        assertThat(count("users")).isEqualTo(1);
        assertThat(count("auth_identities") + count("oauth_codes")).isZero();
        assertThat(db.sql("SELECT email_verified_at IS NULL FROM users").query(Boolean.class).single()).isTrue();
        assertThat(SecurityEvents.in(output)).isEmpty();
    }

    @ParameterizedTest
    @CsvSource({"google, kakao", "kakao, google"})
    void 이메일이_같으면_제공자의_순서와_관계없이_한_계정(String first, String second) {
        googleProfile("c", "g-1", "sns@e.com", true);
        kakaoProfile("c", 1, "sns@e.com", null);

        codeIn(login(first, "c"));
        codeIn(login(second, "c"));

        assertThat(account("google", "g-1").userId()).isEqualTo(account("kakao", "1").userId());
        assertThat(count("users")).isEqualTo(1);
    }

    @Test
    void 카카오에서_무효가_된_이메일로는_연결하지_않음() {
        googleProfile("c", "g-1", "sns@e.com", true);
        codeIn(login("google", "c"));
        profile("kakao", "c", """
                {"id":1,"kakao_account":{"email":"sns@e.com","is_email_valid":false,"is_email_verified":true}}
                """);

        codeIn(login("kakao", "c"));
        codeIn(login("kakao", "c"));

        assertThat(account("kakao", "1").userId()).isNotEqualTo(account("google", "g-1").userId());
        assertThat(account("kakao", "1").email()).isNull();
        assertThat(count("users")).isEqualTo(2);
    }

    @Test
    void 깃허브는_확인된_기본_이메일과_아이디_사용() {
        profile("github", "c", "{\"id\":583231,\"login\":\"octocat\",\"email\":\"public@e.com\"}");
        TestServices.PROVIDERS.reply(request -> request.uri().getPath().equals("/github/user/emails")
                ? Reply.of(200, "[{\"email\":\"octo@e.com\",\"primary\":true,\"verified\":true}]") : reply(request));

        codeIn(login("github", "c"));

        Account account = account("github", "583231");
        assertThat(account.email()).isEqualTo("octo@e.com");
        assertThat(account.username()).isEqualTo("octocat");
    }

    // ---- 아이디 채우기 ----

    @Test
    void 아이디가_없는_계정은_나중에_받은_이름으로_채움() {
        profile("naver", "first", "{\"response\":{\"id\":\"n-1\"}}");
        profile("naver", "again", "{\"response\":{\"id\":\"n-1\",\"email\":\"naver-user@naver.com\",\"nickname\":\"별명\"}}");
        codeIn(login("naver", "first"));
        db.sql("UPDATE users SET username = ''").update();

        codeIn(login("naver", "again"));

        Account account = account("naver", "n-1");
        assertThat(account.username()).isEqualTo("naver-user");
        assertThat(account.email()).isNull();
        assertThat(account.identityEmail()).isEqualTo("naver-user@naver.com");
    }

    @Test
    void 이미_있는_아이디는_바꾸지_않음() {
        kakaoProfile("first", 1, null, "길동");
        kakaoProfile("again", 1, null, "새이름");
        codeIn(login("kakao", "first"));

        codeIn(login("kakao", "again"));

        assertThat(account("kakao", "1").username()).isEqualTo("길동");
    }

    @ParameterizedTest
    @CsvSource(nullValues = "NULL", value = {
        "길동, 777333, 길동",
        "taken, 777333, taken-7333",
        "taken, 33, taken-33",
        "sample@example.com, 1, NULL",
        "😀2345678901234567890123456789012345678901234, 1, 😀234567890123456789012345678901234567890",
    })
    void 이름의_앞_40자를_사용하고_사용_중이면_사용자_번호의_끝_4자리를_붙임(String nickname, long uid, String username) {
        createAccount("taken", "taken@e.com");
        kakaoProfile("c", uid, null, nickname);

        codeIn(login("kakao", "c"));

        assertThat(account("kakao", String.valueOf(uid)).username()).isEqualTo(username);
    }

    @Test
    void 사용자_번호의_이모지는_한_글자로_계산() {
        createAccount("taken", "taken@e.com");
        profile("naver", "c", "{\"response\":{\"id\":\"😀b😀12\",\"nickname\":\"taken\"}}");

        codeIn(login("naver", "c"));

        assertThat(account("naver", "😀b😀12").username()).isEqualTo("taken-b😀12");
    }

    @Test
    void 후보가_모두_사용_중이거나_골뱅이가_붙으면_아이디_없이_로그인() {
        createAccount("taken", "taken@e.com");
        createAccount("taken-7333", "taken-2@e.com");
        kakaoProfile("c", 777333, null, "taken");
        profile("naver", "c", "{\"response\":{\"id\":\"n@uid\",\"nickname\":\"taken\"}}");

        codeIn(login("kakao", "c"));
        codeIn(login("naver", "c"));

        assertThat(account("kakao", "777333").username()).isNull();
        assertThat(account("naver", "n@uid").username()).isNull();
    }

    // ---- 동시성 ----

    // v1.4.0은 일부 요청이 500
    @RepeatedTest(4)
    void 새_SNS_계정의_동시_로그인은_모두_같은_계정으로_성공() {
        googleProfile("c", "g-1", "sns@e.com", true);
        kakaoProfile("c", 1, null, "길동");

        for (String provider : List.of("google", "kakao")) {
            List<Attempt> attempts = IntStream.range(0, 8).mapToObj(i -> start(provider)).toList();
            List<Response> responses = concurrently(attempts.stream()
                    .<Supplier<Response>>map(attempt -> () -> callback(attempt, "c")).toList());

            int userId = account(provider, provider.equals("google") ? "g-1" : "1").userId();
            assertThat(responses).allSatisfy(response -> assertThat(
                    claims(exchange(response)).get("sub").stringValue()).isEqualTo(String.valueOf(userId)));
        }
        assertThat(count("users")).isEqualTo(2);
        assertThat(count("auth_identities")).isEqualTo(2);
    }

    @RepeatedTest(4)
    void 이메일이_같은_두_제공자로_동시에_가입해도_한_계정(CapturedOutput output) {
        googleProfile("c", "g-1", "sns@e.com", true);
        kakaoProfile("c", 1, "sns@e.com", null);
        List<Attempt> attempts = List.of(start("google"), start("kakao"));

        concurrently(attempts.stream().<Supplier<Response>>map(attempt -> () -> callback(attempt, "c")).toList())
                .forEach(OAuthApiTest::codeIn);

        assertThat(count("users")).isEqualTo(1);
        assertThat(account("google", "g-1").userId()).isEqualTo(account("kakao", "1").userId());
        assertThat(SecurityEvents.in(output)).containsExactly("sns_auto_link " + account("google", "g-1").userId());
    }

    @RepeatedTest(4)
    void 이름이_같은_사용자들이_동시에_가입해도_아이디가_겹치지_않음() {
        List<Attempt> attempts = IntStream.range(0, 6).mapToObj(i -> {
            kakaoProfile("c" + i, 1000 + i, null, "길동");
            return start("kakao");
        }).toList();

        concurrently(IntStream.range(0, 6).<Supplier<Response>>mapToObj(i -> () -> callback(attempts.get(i), "c" + i)).toList())
                .forEach(OAuthApiTest::codeIn);

        List<String> usernames = db.sql("SELECT username FROM users").query(String.class).list();
        assertThat(usernames).hasSize(6).doesNotHaveDuplicates().contains("길동")
                .allMatch(username -> username.matches("길동(-100[0-5])?"));
    }

    @ParameterizedTest
    @CsvSource({"40P01, 4, 302", "40P01, 5, 500", "XX000, 1, 500"})
    void 계정_확정은_락_경쟁에서_지면_다섯_번까지_실행(String sqlState, int times, int status) {
        googleProfile("c", "g-1", "sns@e.com", true);
        try (DatabaseFault _ = DatabaseFault.on(db, "INSERT", "oauth_codes", sqlState, times)) {
            assertThat(login("google", "c").status()).isEqualTo(status);
        }

        assertThat(count("users")).isEqualTo(status == 302 ? 1 : 0);
        assertThat(count("auth_identities")).isEqualTo(status == 302 ? 1 : 0);
    }

    @Test
    void 연결할_계정이_확인하는_동안_삭제되면_새_계정으로_가입() {
        int deleted = createUser("sns@e.com");
        googleProfile("c", "g-1", "sns@e.com", true);
        Attempt attempt = start("google");

        CompletableFuture<Response> login = transaction.execute(status -> {
            db.sql("SELECT id FROM users FOR UPDATE").query(Integer.class).single();
            CompletableFuture<Response> request = CompletableFuture.supplyAsync(() -> callback(attempt, "c"));
            awaitBlockedConnection();
            db.sql("DELETE FROM users").update();
            return request;
        });

        codeIn(login.join());
        assertThat(account("google", "g-1").userId()).isNotEqualTo(deleted);
    }

    // annodock의 계정 삭제는 연결 정보를 먼저 삭제하므로 순서가 반대면 교착이 발생함
    @Test
    void 연결_정보를_계정보다_먼저_변경() {
        googleProfile("first", "g-1", null, true);
        googleProfile("again", "g-1", "sns@e.com", true);
        codeIn(login("google", "first"));
        Attempt attempt = start("google");

        CompletableFuture<Response> login = transaction.execute(status -> {
            db.sql("SELECT id FROM auth_identities FOR UPDATE").query(Integer.class).single();
            CompletableFuture<Response> request = CompletableFuture.supplyAsync(() -> callback(attempt, "again"));
            awaitBlockedConnection();
            // 계정의 락을 먼저 잡았다면 오류 발생
            db.sql("SELECT id FROM users FOR UPDATE NOWAIT").query(Integer.class).single();
            return request;
        });

        codeIn(login.join());
        assertThat(account("google", "g-1").email()).isEqualTo("sns@e.com");
    }
}
