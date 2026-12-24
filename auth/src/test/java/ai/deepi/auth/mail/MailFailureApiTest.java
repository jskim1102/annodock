package ai.deepi.auth.mail;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.support.ApiClient.Response;
import ai.deepi.auth.support.IntegrationTest;
import java.io.IOException;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.time.Duration;
import java.time.Instant;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.locks.LockSupport;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

/** 메일 서버가 연결만 받고 응답하지 않는 상황 */
@ExtendWith(OutputCaptureExtension.class)
class MailFailureApiTest extends IntegrationTest {

    private static final ServerSocket SILENT_SERVER = open();

    @DynamicPropertySource
    static void useSilentServer(DynamicPropertyRegistry properties) {
        properties.add("env.SMTP_PORT", SILENT_SERVER::getLocalPort);
    }

    @AfterAll
    static void closeServer() throws IOException {
        SILENT_SERVER.close();
    }

    @ParameterizedTest
    @CsvSource(quoteCharacter = '`', textBlock = """
            /auth/signup,              `{"username":"new-user","email":"new@example.com","password":"S3cret-pass!"}`, 201, Verification
            /auth/email/verify/resend, `{"email":"owner@example.com"}`,                                              202, Verification
            /auth/username/find,       `{"email":"owner@example.com"}`,                                              202, Username
            /auth/password/reset-request, `{"identifier":"delivery-test"}`,                                          202, Password reset
            """)
    void 발송을_기다리지_않고_응답하며_실패하면_종류만_기록(
            String path, String body, int status, String kind, CapturedOutput output) throws Exception {
        createAccount("delivery-test", "owner@example.com");
        // 메일을 보내기 시작한 시점에 사용 중인 DB 연결의 수
        AtomicInteger connections = new AtomicInteger(-1);
        CompletableFuture<Socket> delivery = CompletableFuture.supplyAsync(() -> {
            Socket socket = accept();
            connections.set(activeConnections());
            return socket;
        });

        Response response = api.post(path, body);

        try (Socket _ = delivery.join()) {
            assertThat(response.status()).isEqualTo(status);
            assertThat(connections).hasValue(0);
            assertThat(output).doesNotContain("delivery failed");
        }
        awaitLog(output, kind + " email delivery failed (");
        assertThat(output).doesNotContain("owner@example.com", "new@example.com", "delivery-test", "new-user", "token=");
    }

    // 메일이 도착하지 않는 테스트
    @Override
    protected void awaitSentMails() {}

    private static void awaitLog(CapturedOutput output, String text) {
        Instant deadline = Instant.now().plus(Duration.ofSeconds(5));
        while (!output.toString().contains(text)) {
            assertThat(Instant.now()).as(text).isBefore(deadline);
            LockSupport.parkNanos(10_000_000);
        }
    }

    private static Socket accept() {
        try {
            return SILENT_SERVER.accept();
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
    }

    private static ServerSocket open() {
        try {
            ServerSocket server = new ServerSocket(0, 10, InetAddress.getLoopbackAddress());
            server.setSoTimeout(5000);
            return server;
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
    }
}
