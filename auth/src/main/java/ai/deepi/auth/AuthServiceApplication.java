package ai.deepi.auth;

import ai.deepi.auth.common.config.AuthSettings;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class AuthServiceApplication {

    public static void main(String[] args) {
        SpringApplication application = new SpringApplication(AuthServiceApplication.class);
        application.addInitializers(new SettingsInitializer(AuthSettings.from(System.getenv())));
        application.run(args);
    }
}
