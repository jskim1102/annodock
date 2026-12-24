package ai.deepi.auth.local;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doAnswer;

import ai.deepi.auth.session.RefreshTokenService;
import ai.deepi.auth.support.ApiClient.Response;
import ai.deepi.auth.support.IntegrationTest;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;

class PasswordLoadTest extends IntegrationTest {

    @Autowired
    private RefreshTokenService refreshTokens;

    // 20건은 DB 연결의 최대 개수(15)보다 많음
    @Test
    void 로그인_20건이_비밀번호를_계산하는_동안_다른_요청을_처리() throws Exception {
        String refreshToken = refreshTokens.issue(createAccount("sample", "sample@example.com"));
        CountDownLatch entered = new CountDownLatch(20);
        CountDownLatch release = new CountDownLatch(1);
        doAnswer(call -> {
            entered.countDown();
            assertThat(release.await(40, TimeUnit.SECONDS)).isTrue();
            return call.callRealMethod();
        }).when(passwordHasher).matches(any(), any());

        List<CompletableFuture<Response>> logins = IntStream.range(0, 20).mapToObj(i -> CompletableFuture.supplyAsync(
                () -> api.post("/auth/login", Map.of("identifier", "sample", "password", PASSWORD)),
                Thread::startVirtualThread)).toList();
        try {
            assertThat(entered.await(20, TimeUnit.SECONDS)).as("계산을 시작하지 못한 로그인 " + entered.getCount() + "건").isTrue();

            assertThat(activeConnections()).isZero();
            assertThat(api.get("/.well-known/jwks.json").status()).isEqualTo(200);
            assertThat(api.post("/auth/token/refresh", Map.of("refresh_token", refreshToken)).status()).isEqualTo(200);
            assertThat(logins).noneMatch(CompletableFuture::isDone);
        } finally {
            release.countDown();
        }
        assertThat(logins).allSatisfy(login -> assertThat(login.join().status()).isEqualTo(200));
    }
}
