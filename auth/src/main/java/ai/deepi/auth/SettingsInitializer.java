package ai.deepi.auth;

import ai.deepi.auth.common.config.AuthSettings;
import ai.deepi.auth.jwt.SigningKeys;
import org.slf4j.LoggerFactory;
import org.springframework.context.ApplicationContextInitializer;
import org.springframework.context.ConfigurableApplicationContext;

/** DB에 연결하기 전에 설정과 서명 키를 확인하여 Bean으로 등록하고 경고를 기록 */
public class SettingsInitializer implements ApplicationContextInitializer<ConfigurableApplicationContext> {

    private final AuthSettings settings;

    public SettingsInitializer(AuthSettings settings) {
        this.settings = settings;
    }

    @Override
    public void initialize(ConfigurableApplicationContext context) {
        SigningKeys signingKeys = SigningKeys.load(settings.jwtPrivateKeyPath(), settings.jwtPublicKeyPath());
        context.getBeanFactory().registerSingleton("authSettings", settings);
        context.getBeanFactory().registerSingleton("signingKeys", signingKeys);
        settings.warnings().forEach(LoggerFactory.getLogger(AuthSettings.class)::warn);
    }
}
