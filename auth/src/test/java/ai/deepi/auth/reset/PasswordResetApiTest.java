package ai.deepi.auth.reset;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;

import ai.deepi.auth.common.security.SecureTokens;
import ai.deepi.auth.session.RefreshTokenService;
import ai.deepi.auth.session.RefreshTokenService.Rotation;
import ai.deepi.auth.support.ApiClient.Response;
import ai.deepi.auth.support.DatabaseFault;
import ai.deepi.auth.support.IntegrationTest;
import ai.deepi.auth.support.SecurityEvents;
import ai.deepi.auth.support.StubServer.Reply;
import ai.deepi.auth.support.TestServices;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.Supplier;
import java.util.stream.IntStream;
import java.util.stream.Stream;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;

@ExtendWith(OutputCaptureExtension.class)
class PasswordResetApiTest extends IntegrationTest {

    private static final String INVALID = "{\"detail\":\"invalid or expired reset token\"}";
    private static final String NEW_PASSWORD = "BrandNew1!";

    @Autowired
    private RefreshTokenService refreshTokens;

    private int userId;
    private String token;

    @BeforeEach
    void createOwner() {
        userId = createAccount("sample-user", "mailbox.name@example.com");
        token = createReset(userId);
    }

    @Test
    void 비밀번호를_바꾸고_이메일을_인증_처리(CapturedOutput output) {
        db.sql("UPDATE users SET email_verification_required = true").update();

        Response response = reset(token, NEW_PASSWORD);

        assertThat(response.status()).isEqualTo(204);
        assertThat(response.body()).isEmpty();
        assertThat(login("sample-user", NEW_PASSWORD).status()).isEqualTo(200);
        assertThat(login("sample-user", PASSWORD).status()).isEqualTo(401);
        assertInvalid(reset(token, "Another-pass-1"));
        assertThat(SecurityEvents.in(output)).containsExactly("password_reset " + userId, "login_failed " + userId);
    }

    @Test
    void 이미_인증한_시각은_유지하고_이메일이_없으면_인증_처리하지_않음() {
        OffsetDateTime verifiedAt = OffsetDateTime.parse("2025-01-01T00:00:00Z");
        db.sql("UPDATE users SET email_verified_at = ?").param(verifiedAt).update();
        int noEmail = createAccount("no-email", null);

        assertThat(reset(token, NEW_PASSWORD).status()).isEqualTo(204);
        assertThat(reset(createReset(noEmail), NEW_PASSWORD).status()).isEqualTo(204);

        assertThat(db.sql("SELECT email_verified_at FROM users WHERE id = ?").param(userId)
                .query(OffsetDateTime.class).single().toInstant()).isEqualTo(verifiedAt.toInstant());
        assertThat(db.sql("SELECT email_verified_at IS NULL FROM users WHERE id = ?").param(noEmail)
                .query(Boolean.class).single()).isTrue();
    }

    @Test
    void 아이디와_비밀번호가_없는_SNS_계정도_설정_가능() {
        int snsOnly = createUser("sns@example.com");

        assertThat(reset(createReset(snsOnly), "None-pass-123").status()).isEqualTo(204);

        assertThat(login("sns@example.com", "None-pass-123").status()).isEqualTo(200);
    }

    @Test
    void 사용할_수_없는_토큰은_비밀번호를_조회하거나_계산하지_않고_400(CapturedOutput output) {
        List<String> lookups = new CopyOnWriteArrayList<>();
        TestServices.BREACHED_PASSWORDS.reply(request -> {
            lookups.add("lookup");
            return Reply.of(200, "");
        });
        db.sql("UPDATE password_resets SET expires_at = now()").update();
        String used = createReset(userId);
        db.sql("UPDATE password_resets SET used = true WHERE token_hash = ?").param(SecureTokens.sha256Hex(used)).update();

        // Exclude the dummy hash created when the login service starts with a fresh test context.
        clearInvocations(passwordHasher);
        for (String unusable : List.of(token, used, "unknown", "", "un\0known")) {
            assertInvalid(reset(unusable, NEW_PASSWORD));
        }

        assertThat(lookups).isEmpty();
        verify(passwordHasher, never()).hash(any());
        assertThat(SecurityEvents.in(output)).isEmpty();
        assertThat(login("sample-user", PASSWORD).status()).isEqualTo(200);
    }

    @Test
    void 새로_발급해도_이전_토큰은_유효() {
        String second = createReset(userId);

        assertThat(reset(token, NEW_PASSWORD).status()).isEqualTo(204);
        assertThat(reset(second, "Another-pass-1").status()).isEqualTo(204);
    }

    @ParameterizedTest
    @CsvSource({"7, 8, string_too_short, 8", "129, 128, string_too_long, 128"})
    void 길이가_잘못되면_토큰을_소비하지_않음(int invalid, int valid, String type, int limit) {
        String password = "비밀번호-😀".repeat(30);

        Response response = reset(token, password.substring(0, password.offsetByCodePoints(0, invalid)));

        assertThat(response.status()).isEqualTo(422);
        assertThat(response.json().at("/detail/0/type").stringValue()).isEqualTo(type);
        assertThat(response.json().at("/detail/0/loc/1").stringValue()).isEqualTo("new_password");
        assertThat(response.json().at("/detail/0/msg").stringValue()).contains(" " + limit + " characters");
        assertThat(reset(token, password.substring(0, password.offsetByCodePoints(0, valid))).status()).isEqualTo(204);
    }

    @Test
    void 필드_오류를_토큰보다_먼저_확인() {
        Response response = api.post("/auth/password/reset", "{}");

        assertThat(response.status()).isEqualTo(422);
        assertThat(response.json().at("/detail/0/loc/1").stringValue()).isEqualTo("token");
        assertThat(response.json().at("/detail/1/loc/1").stringValue()).isEqualTo("new_password");
        assertThat(reset("unknown", "short").status()).isEqualTo(422);
    }

    @Test
    void 유출된_비밀번호는_거부하고_같은_토큰으로_다시_시도_가능() {
        // SHA-1("leaked-pass-1")의 6번째 글자부터
        TestServices.BREACHED_PASSWORDS.reply(request -> Reply.of(200, "8F257A32E3CB8063782C65C49C37584CF7B:3"));

        Response response = reset(token, "leaked-pass-1");

        assertThat(response.status()).isEqualTo(422);
        assertThat(response.body()).isEqualTo(
                "{\"detail\":{\"code\":\"password_breached\",\"message\":\"password found in a known data breach\"}}");
        assertThat(reset(token, NEW_PASSWORD).status()).isEqualTo(204);
    }

    @ParameterizedTest
    @ValueSource(strings = {"xx-sample-user-1", "SAMPLE-USER!!", "my.Mailbox.Name.9"})
    void 아이디나_이메일을_포함한_비밀번호_거부(String password) {
        Response response = reset(token, password);

        assertThat(response.status()).isEqualTo(422);
        assertThat(response.body()).isEqualTo("{\"detail\":{\"code\":\"password_contains_identity\","
                + "\"message\":\"password must not contain username or email\"}}");
        assertThat(reset(token, NEW_PASSWORD).status()).isEqualTo(204);
    }

    @Test
    void 유출_조회에_실패해도_재설정_가능() {
        TestServices.BREACHED_PASSWORDS.reply(request -> Reply.of(503, ""));

        assertThat(reset(token, NEW_PASSWORD).status()).isEqualTo(204);
    }

    @Test
    void 외부_조회와_비밀번호_계산_중에는_DB_연결을_사용하지_않음() {
        List<Integer> connections = new CopyOnWriteArrayList<>();
        TestServices.BREACHED_PASSWORDS.reply(request -> {
            connections.add(activeConnections());
            return Reply.of(200, "");
        });
        doAnswer(call -> {
            connections.add(activeConnections());
            return call.callRealMethod();
        }).when(passwordHasher).hash(any());

        assertThat(reset(token, NEW_PASSWORD).status()).isEqualTo(204);

        assertThat(connections).containsExactly(0, 0);
    }

    @Test
    void 계정의_모든_세션을_폐기하고_재사용으로_기록하지_않음(CapturedOutput output) {
        List<String> sessions = List.of(refreshTokens.issue(userId), refreshTokens.issue(userId));
        String other = refreshTokens.issue(createUser("other@example.com"));

        assertThat(reset(token, NEW_PASSWORD).status()).isEqualTo(204);

        for (String session : sessions) {
            assertThat(refresh(session).status()).isEqualTo(401);
        }
        assertThat(refresh(other).status()).isEqualTo(200);
        assertThat(SecurityEvents.in(output)).containsExactly("password_reset " + userId);
    }

    @Test
    void 재설정이_기다리는_동안_발급된_세션도_폐기() {
        String[] issued = new String[1];

        Response response = resetWhile(() -> db.sql("SELECT id FROM users FOR SHARE").query(Integer.class).single(),
                () -> issued[0] = refreshTokens.issue(userId));

        assertThat(response.status()).isEqualTo(204);
        assertThat(refresh(issued[0]).status()).isEqualTo(401);
    }

    // 폐기 UPDATE는 시작할 때 보이는 행만 대상으로 하므로 다시 확인해야 함
    @Test
    void 폐기가_기다리는_동안_교체된_토큰도_폐기() {
        String session = refreshTokens.issue(userId);
        Rotation[] rotation = new Rotation[1];

        Response response = resetWhile(() -> rotation[0] = refreshTokens.rotate(session), () -> null);

        assertThat(response.status()).isEqualTo(204);
        assertThat(refresh(((Rotation.Success) rotation[0]).token()).status()).isEqualTo(401);
    }

    @Test
    void 이전_비밀번호로_진행_중인_로그인을_기다렸다가_그_세션도_폐기() {
        List<CompletableFuture<Response>> requests = transaction.execute(status -> {
            // 로그인이 계정을 확인한 뒤 refresh token을 저장하는 단계에서 대기하게 함
            db.sql("LOCK TABLE refresh_tokens IN SHARE MODE").update();
            CompletableFuture<Response> login = CompletableFuture.supplyAsync(() -> login("sample-user", PASSWORD));
            awaitBlockedConnection();
            CompletableFuture<Response> reset = CompletableFuture.supplyAsync(() -> reset(token, NEW_PASSWORD));
            awaitTrue("재설정이 로그인을 기다림", """
                    SELECT EXISTS (SELECT 1 FROM pg_stat_activity, unnest(pg_blocking_pids(pid)) AS blocker
                                   WHERE pg_blocking_pids(blocker) <> '{}')
                    """);
            return List.of(login, reset);
        });

        Response login = requests.get(0).join();
        assertThat(login.status()).isEqualTo(200);
        assertThat(requests.get(1).join().status()).isEqualTo(204);
        String session = login.cookies().get(1).replaceFirst("^refresh_token=([^;]+);.*", "$1");
        assertThat(refresh(session).status()).isEqualTo(401);
    }

    @Test
    void 같은_토큰을_동시에_사용해도_한_번만_성공() {
        List<CompletableFuture<Response>> requests = IntStream.range(0, 12)
                .mapToObj(i -> CompletableFuture.supplyAsync(() -> reset(token, NEW_PASSWORD), Thread::startVirtualThread))
                .toList();

        assertThat(requests.stream().map(request -> request.join().status()).sorted())
                .containsExactlyElementsOf(Stream.concat(Stream.of(204), Stream.generate(() -> 400).limit(11)).toList());
        assertThat(login("sample-user", NEW_PASSWORD).status()).isEqualTo(200);
    }

    @Test
    void 여러_계정을_동시에_재설정해도_토큰_주인의_비밀번호만_변경() {
        List<String> names = List.of("first", "second", "third");
        List<String> tokens = names.stream().map(name -> createReset(createAccount(name, name + "@example.com"))).toList();
        // 토큰 번호와 계정 번호가 우연히 같으면 잘못된 번호를 사용해도 드러나지 않음
        db.sql("UPDATE password_resets SET id = id + 1000000").update();

        List<CompletableFuture<Response>> requests = new ArrayList<>();
        for (int i = 0; i < names.size(); i++) {
            int n = i;
            requests.add(CompletableFuture.supplyAsync(() -> reset(tokens.get(n), "BrandNew-" + n + "!")));
        }

        assertThat(requests).allSatisfy(request -> assertThat(request.join().status()).isEqualTo(204));
        for (int i = 0; i < names.size(); i++) {
            assertThat(login(names.get(i), "BrandNew-" + i + "!").status()).as(names.get(i)).isEqualTo(200);
        }
        assertThat(login("sample-user", PASSWORD).status()).isEqualTo(200);
    }

    @ParameterizedTest
    @CsvSource({"40P01, 1, 204", "40001, 1, 204", "40P01, 2, 500", "XX000, 1, 500"})
    void 락_경쟁에서_지면_한_번_재시도하고_실패하면_아무것도_바꾸지_않음(
            String sqlState, int times, int status, CapturedOutput output) {
        String session = refreshTokens.issue(userId);
        try (DatabaseFault _ = DatabaseFault.on(db, "UPDATE", "refresh_tokens", sqlState, times)) {
            assertThat(reset(token, NEW_PASSWORD).status()).isEqualTo(status);
        }

        boolean succeeded = status == 204;
        assertThat(SecurityEvents.in(output)).hasSize(succeeded ? 1 : 0);
        assertThat(login("sample-user", succeeded ? NEW_PASSWORD : PASSWORD).status()).isEqualTo(200);
        assertThat(refresh(session).status()).isEqualTo(succeeded ? 401 : 200);
        assertThat(reset(token, NEW_PASSWORD).status()).isEqualTo(succeeded ? 400 : 204);
    }

    /** 락을 잡은 상태에서 재설정을 시작하고, 재설정이 기다리는 동안 다른 작업을 실행한 뒤 함께 커밋 */
    private Response resetWhile(Supplier<?> lock, Supplier<?> whileWaiting) {
        CompletableFuture<Response> request = transaction.execute(status -> {
            lock.get();
            CompletableFuture<Response> reset = CompletableFuture.supplyAsync(() -> reset(token, NEW_PASSWORD));
            awaitBlockedConnection();
            whileWaiting.get();
            return reset;
        });
        return request.join();
    }

    private String createReset(int userId) {
        String token = SecureTokens.random(32);
        db.sql("""
                INSERT INTO password_resets (user_id, token_hash, expires_at, used)
                VALUES (?, ?, now() + interval '5 minutes', false)
                """).params(userId, SecureTokens.sha256Hex(token)).update();
        return token;
    }

    private Response reset(String token, String password) {
        return api.post("/auth/password/reset", Map.of("token", token, "new_password", password));
    }

    private Response login(String identifier, String password) {
        return api.post("/auth/login", Map.of("identifier", identifier, "password", password));
    }

    private Response refresh(String token) {
        return api.post("/auth/token/refresh", Map.of("refresh_token", token));
    }

    private static void assertInvalid(Response response) {
        assertThat(response.status()).isEqualTo(400);
        assertThat(response.body()).isEqualTo(INVALID);
    }
}
