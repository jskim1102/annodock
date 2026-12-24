package ai.deepi.auth.common.web;

import ai.deepi.auth.common.config.AuthSettings;
import org.springframework.boot.tomcat.servlet.TomcatServletWebServerFactory;
import org.springframework.boot.web.server.WebServerFactoryCustomizer;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
class ServerConfig {

    @Bean
    WebServerFactoryCustomizer<TomcatServletWebServerFactory> valves(AuthSettings settings) {
        return factory -> factory.addEngineValves(
                new StdoutAccessLogValve(), new ForwardedHeaderValve(settings.trustedProxies()));
    }
}
