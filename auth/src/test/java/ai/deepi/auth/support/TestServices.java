package ai.deepi.auth.support;

import com.icegreen.greenmail.util.GreenMail;
import com.icegreen.greenmail.util.ServerSetup;

/** 모든 통합 테스트가 함께 쓰는 외부 서비스 대역 */
public final class TestServices {

    /** 유출 비밀번호 조회. 기본 응답은 유출되지 않음 */
    public static final StubServer BREACHED_PASSWORDS = new StubServer();

    /** SNS 제공자. 경로는 /{제공자}/token, /{제공자}/user */
    public static final StubServer PROVIDERS = new StubServer();

    public static final GreenMail MAIL = startMail();

    private TestServices() {}

    private static GreenMail startMail() {
        GreenMail mail = new GreenMail(new ServerSetup(0, "127.0.0.1", ServerSetup.PROTOCOL_SMTP));
        mail.start();
        return mail;
    }
}
