package ai.deepi.auth.common.web;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.support.IntegrationTest;
import org.apache.coyote.http11.AbstractHttp11Protocol;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.tomcat.TomcatWebServer;
import org.springframework.boot.web.server.servlet.context.ServletWebServerApplicationContext;

class ServerConfigTest extends IntegrationTest {

    @Autowired
    private ServletWebServerApplicationContext context;

    // 요청을 다 보내지 않은 연결도 메모리를 차지하며, 메모리가 부족하면 서버가 종료됨
    @Test
    void 모든_연결의_메모리가_힙_512MB의_4분의_1을_넘지_않음() {
        // 헤더와 본문을 모두 상한까지 채운 연결 하나가 사용하는 메모리는 헤더 상한 64KB의 약 4배(실측 240KB)
        assertThat(4L * protocol().getMaxConnections() * protocol().getMaxHttpRequestHeaderSize())
                .isLessThanOrEqualTo(128L * 1024 * 1024);
    }

    @Test
    void 상한을_넘는_연결은_v1_4_0과_같이_2048개까지_대기() {
        assertThat(protocol().getAcceptCount()).isEqualTo(2048);
    }

    private AbstractHttp11Protocol<?> protocol() {
        return (AbstractHttp11Protocol<?>)
                ((TomcatWebServer) context.getWebServer()).getTomcat().getConnector().getProtocolHandler();
    }
}
