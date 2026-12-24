package ai.deepi.auth.mail;

import ai.deepi.auth.common.config.AuthSettings;
import jakarta.mail.internet.AddressException;
import jakarta.mail.internet.InternetAddress;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.RejectedExecutionException;
import java.util.function.Supplier;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.core.NestedExceptionUtils;
import org.springframework.mail.javamail.JavaMailSender;
import org.springframework.mail.javamail.MimeMessageHelper;
import org.springframework.stereotype.Component;

/** 인증, 재설정, 아이디 메일. 응답은 발송을 기다리지 않으며 실패해도 사용자가 다시 요청할 수 있음 */
@Component
public class AuthMailer {

    private static final Logger log = LoggerFactory.getLogger(AuthMailer.class);

    private final AuthSettings settings;
    private final JavaMailSender sender;
    private final JavaMailSender unicodeSender;
    private final MailExecutor executor;

    AuthMailer(AuthSettings settings, MailExecutor executor) {
        this.settings = settings;
        this.executor = executor;
        this.sender = SmtpSender.create(settings.smtp(), false);
        this.unicodeSender = SmtpSender.create(settings.smtp(), true);
    }

    public void sendVerification(String to, String token) {
        submit("Verification", to, "Verify your email address", () -> """
                Verify your email address using this link:

                %s
                """.formatted(link("/verify-email", token)));
    }

    public void sendPasswordReset(String to, String token) {
        submit("Password reset", to, "Password reset", () -> """
                A password reset was requested for your account.

                Reset your password: %s

                (Or enter this token manually: %s)

                If you did not request this, you can ignore this email.
                """.formatted(link("/reset", token), token));
    }

    public void sendUsername(String to, String username) {
        submit("Username", to, "Your username", () -> """
                You requested to recover the username for your account.

                Your username is: %s

                Sign in with this username (or your email) and your password.
                If you did not request this, you can ignore this email.
                """.formatted(username));
    }

    private String link(String path, String token) {
        if (settings.appBaseUrl() == null) {
            throw new IllegalStateException("APP_BASE_URL");
        }
        return settings.appBaseUrl().replaceAll("/+$", "") + path + "?token=" + token;
    }

    private void submit(String kind, String to, String subject, Supplier<String> text) {
        try {
            executor.execute(() -> {
                try {
                    deliver(to, subject, text.get());
                } catch (Exception e) {
                    logFailure(kind, e);
                }
            });
        } catch (RejectedExecutionException e) {
            // 종료 대기를 넘긴 요청. 계정은 이미 저장되었으므로 요청을 실패로 처리하지 않음
            logFailure(kind, e);
        }
    }

    // 예외 메시지에 수신자와 본문(토큰)이 들어 있을 수 있으므로 종류만 기록
    private static void logFailure(String kind, Exception e) {
        log.warn("{} email delivery failed ({})", kind,
                NestedExceptionUtils.getMostSpecificCause(e).getClass().getSimpleName());
    }

    private void deliver(String to, String subject, String text) throws AddressException {
        AuthSettings.Smtp smtp = settings.smtp();
        // 지정하지 않으면 Jakarta Mail이 localhost:25로 보냄
        if (smtp.host() == null || smtp.port() == null || smtp.from() == null) {
            throw new IllegalStateException("SMTP_HOST, SMTP_PORT, SMTP_FROM");
        }
        // 발신자 이름의 한글은 인코딩되므로 주소만 확인
        boolean ascii = StandardCharsets.US_ASCII.newEncoder().canEncode(to + new InternetAddress(smtp.from()).getAddress());
        (ascii ? sender : unicodeSender).send(message -> {
            MimeMessageHelper mail = new MimeMessageHelper(message, StandardCharsets.UTF_8.name());
            mail.setFrom(smtp.from());
            mail.setTo(to);
            mail.setSubject(subject);
            mail.setText(text);
        });
    }
}
