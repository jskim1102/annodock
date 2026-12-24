package ai.deepi.auth.mail;

import ai.deepi.auth.common.config.AuthSettings.Smtp;
import ai.deepi.auth.common.config.AuthSettings.SmtpTlsMode;
import jakarta.mail.MessagingException;
import jakarta.mail.Transport;
import java.util.Map;
import org.eclipse.angus.mail.smtp.SMTPTransport;
import org.springframework.mail.javamail.JavaMailSenderImpl;
import org.springframework.util.StringUtils;

/** SMTP 설정을 적용한 발송 객체 생성 */
final class SmtpSender {

    private SmtpSender() {}

    /** unicodeAddress는 발신자나 수신자의 주소에 한글이 있을 때만 지정. 이 확장(SMTPUTF8)을 지원하지 않는 서버가 있음 */
    static JavaMailSenderImpl create(Smtp smtp, boolean unicodeAddress) {
        JavaMailSenderImpl sender = new JavaMailSenderImpl() {
            // 라이브러리는 지원 여부와 관계없이 한글 주소를 그대로 보냄
            @Override
            protected Transport connectTransport() throws MessagingException {
                Transport transport = super.connectTransport();
                if (unicodeAddress && !((SMTPTransport) transport).supportsExtension("SMTPUTF8")) {
                    transport.close();
                    throw new MessagingException("SMTPUTF8 is not supported by the server");
                }
                return transport;
            }
        };
        sender.setHost(smtp.host());
        if (smtp.port() != null) {
            sender.setPort(smtp.port());
        }
        boolean login = StringUtils.hasLength(smtp.user());
        if (login) {
            sender.setUsername(smtp.user());
            sender.setPassword(smtp.password());
        }
        boolean startTls = smtp.tlsMode() == SmtpTlsMode.STARTTLS;
        sender.getJavaMailProperties().putAll(Map.of(
                "mail.smtp.auth", String.valueOf(login),
                "mail.smtp.ssl.enable", String.valueOf(smtp.tlsMode() == SmtpTlsMode.TLS),
                "mail.smtp.ssl.checkserveridentity", "true",
                "mail.smtp.starttls.enable", String.valueOf(startTls),
                // enable만 지정하면 TLS를 지원하지 않는 서버에 평문으로 보냄
                "mail.smtp.starttls.required", String.valueOf(startTls),
                // 기본값은 무제한
                "mail.smtp.connectiontimeout", "60000",
                "mail.smtp.timeout", "60000",
                "mail.smtp.writetimeout", "60000",
                "mail.mime.allowutf8", String.valueOf(unicodeAddress)));
        return sender;
    }
}
