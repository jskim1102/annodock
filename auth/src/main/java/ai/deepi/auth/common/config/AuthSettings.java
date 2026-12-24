package ai.deepi.auth.common.config;

import ai.deepi.auth.common.text.PythonInteger;
import java.math.BigInteger;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.function.Function;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import org.jspecify.annotations.Nullable;

/** 환경변수에서 읽은 설정 전체. 잘못된 값이 있으면 시작하지 않음 */
public record AuthSettings(
        DatabaseUrl databaseUrl,
        List<String> allowedRedirectUris,
        List<String> corsOrigins,
        Smtp smtp,
        @Nullable String appBaseUrl,
        List<RateLimit> loginLimits,
        List<RateLimit> resetLimits,
        List<RateLimit> oauthLimits,
        RateLimit mailIpLimit,
        RateLimit mailAddressLimit,
        List<IpNetwork> trustedProxies,
        Path jwtPrivateKeyPath,
        Path jwtPublicKeyPath,
        Duration accessTtl,
        Duration resetTtl,
        Duration oauthStateTtl,
        Duration oauthCodeTtl,
        Map<String, OAuthClient> oauthClients,
        @Nullable String oauthRedirectBase,
        boolean cookieSecure,
        List<String> warnings) {

    // access token은 만료 전에 폐기할 수 없으므로 수명에 상한을 둠
    private static final long MAX_ACCESS_TTL_SECONDS = 900;

    // 약 7900년. 만료 시각이 이보다 뒤이면 v1.4.0도 요청마다 500
    private static final long MAX_TTL_SECONDS = 250_000_000_000L;

    public enum SmtpTlsMode { STARTTLS, TLS, NONE }

    public record Smtp(
            SmtpTlsMode tlsMode,
            @Nullable String host,
            @Nullable Integer port,
            @Nullable String from,
            @Nullable String user,
            @Nullable String password) {

        @Override
        public String toString() {
            return "Smtp[" + host + ":" + port + ", " + tlsMode + "]";
        }
    }

    /** scope가 null이면 제공자의 기본값 사용, 빈 문자열이면 생략 */
    public record OAuthClient(String id, String secret, @Nullable String scope) {

        @Override
        public String toString() {
            return "OAuthClient[" + id + "]";
        }
    }

    /** Spring의 설정 바인딩을 쓰지 않는 이유: 비밀번호의 ${를 다른 변수의 참조로 해석함 */
    public static AuthSettings from(Map<String, String> env) {
        return new Reader(env).read();
    }

    public boolean allowsRedirect(String uri) {
        return allowedRedirectUris.contains(uri);
    }

    public OAuthClient oauthClient(String provider) {
        return oauthClients.get(provider);
    }

    private static final class Reader {

        // v1.4.0에서 이름의 대소문자를 구분하지 않던 변수
        private static final Set<String> ANY_CASE = Set.of("ALLOWED_REDIRECT_URIS", "CORS_ORIGINS", "SMTP_TLS_MODE");

        private final Map<String, String> env;
        private final List<String> errors = new ArrayList<>();
        private final List<String> warnings = new ArrayList<>();

        Reader(Map<String, String> env) {
            this.env = new HashMap<>(env);
            env.forEach((name, value) -> {
                String upper = name.toUpperCase(Locale.ROOT);
                if (ANY_CASE.contains(upper)) {
                    this.env.putIfAbsent(upper, value);
                }
            });
        }

        AuthSettings read() {
            AuthSettings settings = new AuthSettings(
                    required("DATABASE_URL", DatabaseUrl::parse),
                    required("ALLOWED_REDIRECT_URIS", Reader::splitCsv),
                    required("CORS_ORIGINS", Reader::splitCsv),
                    smtp(),
                    env.get("APP_BASE_URL"),
                    rateLimits("RATE_LIMIT_LOGIN", "60/minute"),
                    rateLimits("RATE_LIMIT_RESET", "20/minute"),
                    rateLimits("RATE_LIMIT_OAUTH", "20/minute"),
                    singleRateLimit("RATE_LIMIT_MAIL_IP", "20/hour"),
                    singleRateLimit("RATE_LIMIT_MAIL_ADDRESS", "10/30minute"),
                    trustedProxies(),
                    required("JWT_PRIVATE_KEY_PATH", Reader::path),
                    required("JWT_PUBLIC_KEY_PATH", Reader::path),
                    ttl("ACCESS_TTL", "900", MAX_ACCESS_TTL_SECONDS),
                    ttl("RESET_TTL", "1800", Long.MAX_VALUE),
                    ttl("OAUTH_STATE_TTL", "600", Long.MAX_VALUE),
                    ttl("OAUTH_CODE_TTL", "120", Long.MAX_VALUE),
                    Stream.of("naver", "kakao", "google", "github")
                            .collect(Collectors.toUnmodifiableMap(Function.identity(), this::oauthClient)),
                    oauthRedirectBase(),
                    !"false".equalsIgnoreCase(env.get("COOKIE_SECURE")),
                    warnings);
            if (!errors.isEmpty()) {
                throw new InvalidSettingsException("Invalid settings\n  " + String.join("\n  ", errors));
            }
            return settings;
        }

        // 오류를 모아 한 번에 알리기 위해 예외 대신 null 반환. 오류가 있으면 read()에서 중단하므로 밖으로 나가지 않음
        private <T> @Nullable T parse(String name, @Nullable String value, Function<String, T> parser) {
            if (value == null) {
                errors.add(name + ": required");
                return null;
            }
            try {
                return parser.apply(value);
            } catch (IllegalArgumentException e) {
                errors.add(name + ": " + e.getMessage());
                return null;
            }
        }

        private <T> @Nullable T required(String name, Function<String, T> parser) {
            return parse(name, env.get(name), parser);
        }

        private Smtp smtp() {
            SmtpTlsMode tlsMode = required("SMTP_TLS_MODE", value -> switch (value) {
                case "starttls" -> SmtpTlsMode.STARTTLS;
                case "tls" -> SmtpTlsMode.TLS;
                case "none" -> SmtpTlsMode.NONE;
                default -> throw new IllegalArgumentException("expected starttls, tls or none");
            });
            if (tlsMode == SmtpTlsMode.NONE) {
                warnings.add("SMTP_TLS_MODE=none: mail is sent without encryption");
            }
            Smtp smtp = new Smtp(tlsMode, env.get("SMTP_HOST"), port(env.getOrDefault("SMTP_PORT", "")),
                    env.get("SMTP_FROM"), env.get("SMTP_USER"), env.get("SMTP_PASSWORD"));
            List<String> missing = Stream.of("SMTP_HOST", "SMTP_PORT", "SMTP_FROM", "APP_BASE_URL")
                    .filter(name -> name.equals("SMTP_PORT") ? smtp.port() == null : env.getOrDefault(name, "").isBlank())
                    .toList();
            if (!missing.isEmpty()) {
                warnings.add(String.join(", ", missing) + " not set or invalid: mail delivery will fail");
            }
            return smtp;
        }

        private static @Nullable Integer port(String text) {
            try {
                int port = PythonInteger.parse(text).intValueExact();
                return port >= 0 && port <= 65535 ? port : null;
            } catch (ArithmeticException | NumberFormatException e) {
                return null;
            }
        }

        private List<RateLimit> rateLimits(String name, String defaultValue) {
            String value = env.getOrDefault(name, defaultValue);
            return parse(name, value, text -> {
                try {
                    return RateLimit.parseMany(text);
                } catch (IllegalArgumentException e) {
                    throw new IllegalArgumentException(
                            "invalid rate limit '" + text + "', expected a value like '" + defaultValue + "'");
                }
            });
        }

        private @Nullable RateLimit singleRateLimit(String name, String defaultValue) {
            List<RateLimit> limits = rateLimits(name, defaultValue);
            if (limits == null) {
                return null;
            }
            if (limits.size() > 1) {
                errors.add(name + ": only one limit is supported");
            }
            return limits.getFirst();
        }

        private List<IpNetwork> trustedProxies() {
            List<String> entries = splitCsv(env.getOrDefault("FORWARDED_ALLOW_IPS", ""));
            if (entries.isEmpty()) {
                warnings.add("FORWARDED_ALLOW_IPS is not set: clients behind a proxy share one IP, "
                        + "RATE_LIMIT_MAIL_IP and RATE_LIMIT_OAUTH are not applied");
            }
            return entries.stream().map(entry -> parse("FORWARDED_ALLOW_IPS", entry, text -> {
                IpNetwork network;
                try {
                    network = IpNetwork.parse(text);
                } catch (IllegalArgumentException e) {
                    throw new IllegalArgumentException("invalid IP or CIDR '" + text + "'");
                }
                if (network.coversEveryAddress()) {
                    throw new IllegalArgumentException("'" + text + "' trusts every address");
                }
                return network;
            })).toList();
        }

        private @Nullable Duration ttl(String name, String defaultSeconds, long max) {
            return parse(name, env.getOrDefault(name, defaultSeconds), text -> {
                BigInteger seconds;
                try {
                    seconds = PythonInteger.parse(text).min(BigInteger.valueOf(max));
                } catch (NumberFormatException e) {
                    throw new IllegalArgumentException("expected seconds as an integer");
                }
                if (seconds.abs().compareTo(BigInteger.valueOf(MAX_TTL_SECONDS)) > 0) {
                    throw new IllegalArgumentException("too large");
                }
                return Duration.ofSeconds(seconds.longValue());
            });
        }

        private OAuthClient oauthClient(String provider) {
            String prefix = provider.toUpperCase(Locale.ROOT);
            return new OAuthClient(
                    env.getOrDefault(prefix + "_CLIENT_ID", ""),
                    env.getOrDefault(prefix + "_CLIENT_SECRET", ""),
                    env.get(prefix + "_SCOPE"));
        }

        private @Nullable String oauthRedirectBase() {
            String base = env.getOrDefault("OAUTH_REDIRECT_BASE", "");
            return base.isEmpty() ? null : base.replaceAll("/+$", "");
        }

        private static Path path(String value) {
            if (value.isBlank()) {
                throw new IllegalArgumentException("required");
            }
            return Path.of(value);
        }

        private static List<String> splitCsv(String value) {
            return Stream.of(value.split(",")).map(String::strip).filter(item -> !item.isEmpty()).toList();
        }
    }
}
