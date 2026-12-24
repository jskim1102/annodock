package ai.deepi.auth.mail;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.common.config.AuthSettings;
import ai.deepi.auth.support.RecordingSmtpServer;
import ai.deepi.auth.support.TestEnvironment;
import com.icegreen.greenmail.util.GreenMail;
import com.icegreen.greenmail.util.ServerSetup;
import jakarta.mail.Message.RecipientType;
import jakarta.mail.internet.InternetAddress;
import jakarta.mail.internet.MimeMessage;
import java.net.ServerSocket;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.concurrent.locks.LockSupport;
import java.util.function.Consumer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;

@ExtendWith(OutputCaptureExtension.class)
class AuthMailerTest {

    private static final String TO = "Victim@example.com";

    private GreenMail server;

    @AfterEach
    void stop() {
        if (server != null) {
            server.stop();
        }
    }

    private void start(String protocol) {
        server = new GreenMail(new ServerSetup(0, "127.0.0.1", protocol));
        server.start();
    }

    private AuthMailer mailer(Map<String, String> changes) {
        Map<String, String> env = TestEnvironment.variables();
        if (server != null) {
            env.put("SMTP_PORT", String.valueOf((server.getSmtp() != null ? server.getSmtp() : server.getSmtps()).getPort()));
        }
        env.putAll(changes);
        env.values().removeIf(""::equals);
        AuthSettings settings = AuthSettings.from(env);
        return new AuthMailer(settings, new MailExecutor());
    }

    private MimeMessage receive(Map<String, String> changes, Consumer<AuthMailer> send) {
        start(ServerSetup.PROTOCOL_SMTP);
        send.accept(mailer(changes));
        assertThat(server.waitForIncomingEmail(5000, 1)).isTrue();
        return server.getReceivedMessages()[0];
    }

    @Test
    void 인증_메일() throws Exception {
        MimeMessage message = receive(Map.of("APP_BASE_URL", "https://app.example.com//"),
                mailer -> mailer.sendVerification(TO, "TOK123"));

        assertThat(message.getSubject()).isEqualTo("Verify your email address");
        assertThat(message.getFrom()).containsExactly(new InternetAddress("no-reply@auth.example"));
        assertThat(message.getRecipients(RecipientType.TO)).containsExactly(new InternetAddress(TO));
        assertThat(message.getContentType()).isEqualToIgnoringCase("text/plain; charset=UTF-8");
        assertThat(content(message)).isEqualTo(
                "Verify your email address using this link:\n\nhttps://app.example.com/verify-email?token=TOK123");
    }

    @Test
    void 재설정_메일() throws Exception {
        MimeMessage message = receive(Map.of(), mailer -> mailer.sendPasswordReset(TO, "TOK123"));

        assertThat(message.getSubject()).isEqualTo("Password reset");
        assertThat(content(message)).isEqualTo("""
                A password reset was requested for your account.

                Reset your password: http://localhost:5176/reset?token=TOK123

                (Or enter this token manually: TOK123)

                If you did not request this, you can ignore this email.""");
    }

    @Test
    void 아이디_메일() throws Exception {
        MimeMessage message = receive(Map.of(), mailer -> mailer.sendUsername(TO, "홍길동-user"));

        assertThat(message.getSubject()).isEqualTo("Your username");
        assertThat(content(message)).isEqualTo("""
                You requested to recover the username for your account.

                Your username is: 홍길동-user

                Sign in with this username (or your email) and your password.
                If you did not request this, you can ignore this email.""");
    }

    @Test
    void 발신자_이름의_한글은_인코딩() throws Exception {
        MimeMessage message = receive(Map.of("SMTP_FROM", "인증 서비스 <no-reply@auth.example>"),
                mailer -> mailer.sendUsername(TO, "user"));

        assertThat(message.getHeader("From")[0]).matches("\\p{ASCII}+");
        InternetAddress from = (InternetAddress) message.getFrom()[0];
        assertThat(from.getPersonal()).isEqualTo("인증 서비스");
        assertThat(from.getAddress()).isEqualTo("no-reply@auth.example");
    }

    @Test
    void 한글_주소로_보낼_때만_SMTPUTF8_사용() throws Exception {
        try (RecordingSmtpServer smtp = new RecordingSmtpServer("SMTPUTF8")) {
            AuthMailer mailer = mailer(Map.of("SMTP_PORT", String.valueOf(smtp.port())));

            mailer.sendUsername("user@example.com", "user");
            awaitLine(smtp, "RCPT TO:<user@example.com>");
            assertThat(smtp.lines()).contains("MAIL FROM:<no-reply@auth.example>");

            mailer.sendUsername("홍길동@example.com", "user");
            awaitLine(smtp, "To: 홍길동@example.com");
            assertThat(smtp.lines()).contains("MAIL FROM:<no-reply@auth.example> SMTPUTF8", "RCPT TO:<홍길동@example.com>");
        }
    }

    @Test
    void 한글_주소에서_보낼_때도_SMTPUTF8_사용() throws Exception {
        try (RecordingSmtpServer smtp = new RecordingSmtpServer("SMTPUTF8")) {
            mailer(Map.of("SMTP_PORT", String.valueOf(smtp.port()), "SMTP_FROM", "발신@example.com"))
                    .sendUsername("user@example.com", "user");

            awaitLine(smtp, "From: 발신@example.com");
            assertThat(smtp.lines()).contains("MAIL FROM:<발신@example.com> SMTPUTF8");
        }
    }

    @ParameterizedTest
    @CsvSource({"no-reply@auth.example, 홍길동@example.com", "발신@example.com, user@example.com"})
    void SMTPUTF8을_지원하지_않는_서버에는_한글_주소로_보내지_않음(String from, String to, CapturedOutput output) throws Exception {
        try (RecordingSmtpServer smtp = new RecordingSmtpServer("8BITMIME")) {
            mailer(Map.of("SMTP_PORT", String.valueOf(smtp.port()), "SMTP_FROM", from)).sendUsername(to, "user");

            await(output, "Username email delivery failed (MessagingException)", 1);
            assertThat(smtp.lines()).noneMatch(line -> line.startsWith("MAIL FROM"));
        }
    }

    // 종료 대기를 넘긴 가입 요청이 계정을 저장한 뒤 500으로 끝나지 않아야 함
    @Test
    void 종료된_뒤의_발송은_예외_없이_기록만_남김(CapturedOutput output) {
        MailExecutor executor = new MailExecutor();
        executor.stop();

        new AuthMailer(AuthSettings.from(TestEnvironment.variables()), executor).sendUsername(TO, "user");

        assertThat(output).contains("Username email delivery failed (RejectedExecutionException)");
    }

    @Test
    void SMTP_USER가_있으면_로그인() throws Exception {
        start(ServerSetup.PROTOCOL_SMTP);
        server.setUser("sender@auth.example", "sender", "smtp-pass");
        mailer(Map.of("SMTP_USER", "sender", "SMTP_PASSWORD", "smtp-pass")).sendUsername(TO, "user");

        assertThat(server.waitForIncomingEmail(5000, 1)).isTrue();
    }

    @Test
    void 로그인에_실패하면_발송하지_않고_종류만_기록(CapturedOutput output) {
        start(ServerSetup.PROTOCOL_SMTP);
        server.setUser("sender@auth.example", "sender", "smtp-pass");
        mailer(Map.of("SMTP_USER", "sender", "SMTP_PASSWORD", "wrong-pass")).sendUsername(TO, "secret-username");

        assertFailed(output, "Username email delivery failed (AuthenticationFailedException)");
        assertThat(output).doesNotContain("wrong-pass");
    }

    @Test
    void STARTTLS를_지원하지_않는_서버에는_평문으로_보내지_않음(CapturedOutput output) throws Exception {
        try (RecordingSmtpServer smtp = new RecordingSmtpServer("HELP")) {
            mailer(Map.of("SMTP_TLS_MODE", "starttls", "SMTP_PORT", String.valueOf(smtp.port())))
                    .sendPasswordReset(TO, "SECRET-TOKEN");

            await(output, "Password reset email delivery failed (MessagingException)", 1);
            assertThat(smtp.lines()).anyMatch(line -> line.startsWith("EHLO")).noneMatch(line -> line.startsWith("MAIL"));
        }
    }

    @Test
    void 인증서를_신뢰할_수_없으면_STARTTLS_후에도_보내지_않음(CapturedOutput output) {
        start(ServerSetup.PROTOCOL_SMTP);
        mailer(Map.of("SMTP_TLS_MODE", "starttls")).sendPasswordReset(TO, "SECRET-TOKEN");

        assertFailed(output, "Password reset email delivery failed (SunCertPathBuilderException)");
    }

    @Test
    void 인증서를_신뢰할_수_없는_TLS_서버에는_보내지_않음(CapturedOutput output) {
        start(ServerSetup.PROTOCOL_SMTPS);
        mailer(Map.of("SMTP_TLS_MODE", "tls")).sendPasswordReset(TO, "SECRET-TOKEN");

        assertFailed(output, "Password reset email delivery failed (SunCertPathBuilderException)");
    }

    @Test
    void 메일_설정이_없으면_발송하지_않고_기록(CapturedOutput output) {
        start(ServerSetup.PROTOCOL_SMTP);
        for (String missing : new String[] {"SMTP_HOST", "SMTP_PORT", "SMTP_FROM", "APP_BASE_URL"}) {
            mailer(Map.of(missing, "")).sendVerification(TO, "SECRET-TOKEN");
        }

        await(output, "Verification email delivery failed (IllegalStateException)", 4);
        assertThat(server.getReceivedMessages()).isEmpty();
    }

    @Test
    void 메일_서버가_응답하지_않아도_호출자는_기다리지_않음() throws Exception {
        try (ServerSocket silent = new ServerSocket(0)) {
            AuthMailer mailer = mailer(Map.of("SMTP_PORT", String.valueOf(silent.getLocalPort())));

            Instant start = Instant.now();
            mailer.sendVerification(TO, "SECRET-TOKEN");

            assertThat(Duration.between(start, Instant.now())).isLessThan(Duration.ofSeconds(1));
        }
    }

    @Test
    void 연결과_읽기와_쓰기_제한은_60초() {
        Map<Object, Object> properties =
                SmtpSender.create(AuthSettings.from(TestEnvironment.variables()).smtp(), false).getJavaMailProperties();

        assertThat(properties).containsEntry("mail.smtp.connectiontimeout", "60000")
                .containsEntry("mail.smtp.timeout", "60000").containsEntry("mail.smtp.writetimeout", "60000");
    }

    private void assertFailed(CapturedOutput output, String log) {
        await(output, log, 1);
        assertThat(server.getReceivedMessages()).isEmpty();
        assertThat(output).doesNotContain(TO, "SECRET-TOKEN", "secret-username");
    }

    private static void awaitLine(RecordingSmtpServer smtp, String line) {
        Instant deadline = Instant.now().plusSeconds(10);
        while (!smtp.lines().contains(line)) {
            assertThat(Instant.now()).as("받지 못한 줄: " + line + " " + smtp.lines()).isBefore(deadline);
            LockSupport.parkNanos(20_000_000);
        }
    }

    // 앞 테스트의 메일이 늦게 기록한 실패와 섞이지 않도록 text에 오류 종류까지 지정
    private static void await(CapturedOutput output, String text, int count) {
        Instant deadline = Instant.now().plusSeconds(10);
        while (output.toString().split(java.util.regex.Pattern.quote(text), -1).length - 1 < count) {
            assertThat(Instant.now()).as("로그에 없음: " + text).isBefore(deadline);
            LockSupport.parkNanos(20_000_000);
        }
    }

    private static String content(MimeMessage message) throws Exception {
        return ((String) message.getContent()).replace("\r\n", "\n").strip();
    }
}
