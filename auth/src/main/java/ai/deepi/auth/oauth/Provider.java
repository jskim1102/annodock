package ai.deepi.auth.oauth;

import java.util.Locale;
import java.util.Optional;
import java.util.stream.Stream;

/**
 * SNS 제공자. accountPrompt는 제공자에 로그인이 남아 있어도 계정 선택이나 재로그인을 요구하는 파라미터.
 * 없으면 로그아웃한 뒤 다른 계정으로 로그인할 수 없음
 */
enum Provider {
    NAVER("name email", "auth_type", "reauthenticate"),
    // 심사 전 앱이 account_email을 요청하면 카카오가 거부하므로 기본값은 비어 있음
    KAKAO("", "prompt", "login"),
    GOOGLE("openid email profile", "prompt", "select_account"),
    GITHUB("read:user user:email", "prompt", "select_account");

    final String defaultScope;
    final String accountPromptName;
    final String accountPromptValue;

    Provider(String defaultScope, String accountPromptName, String accountPromptValue) {
        this.defaultScope = defaultScope;
        this.accountPromptName = accountPromptName;
        this.accountPromptValue = accountPromptValue;
    }

    static Optional<Provider> find(String key) {
        return Stream.of(values()).filter(provider -> provider.key().equals(key)).findFirst();
    }

    /** API 경로와 DB에 사용하는 이름 */
    String key() {
        return name().toLowerCase(Locale.ROOT);
    }
}
