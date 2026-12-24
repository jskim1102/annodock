package ai.deepi.auth.common.config;

import ai.deepi.auth.common.text.PythonInteger;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** SQLAlchemy 형식의 DATABASE_URL을 해석한 접속 정보 */
public record DatabaseUrl(String jdbcUrl, String user, String password) {

    // SQLAlchemy의 해석 규칙과 같음: 비밀번호는 첫 @까지이며 /와 :를 포함할 수 있음
    private static final Pattern FORMAT = Pattern.compile(
            "postgresql\\+asyncpg://(?<user>[^:/]*)(?::(?<password>[^@]*))?@"
                    + "(?<host>\\[[^/?]+]|[^/:?]+)(?::(?<port>[0-9]+))?/(?<database>[^?]+)(?:\\?(?<query>.*))?");
    private static final Pattern PERCENT_ENCODED = Pattern.compile("(?:%[0-9A-Fa-f]{2})+");
    private static final Set<String> SSL_MODES =
            Set.of("disable", "allow", "prefer", "require", "verify-ca", "verify-full");

    /** 오류 메시지에 주소를 넣지 않음. 비밀번호가 들어 있음 */
    static DatabaseUrl parse(String value) {
        Matcher url = FORMAT.matcher(value);
        if (!url.matches() || url.group("user").isEmpty()) {
            throw new IllegalArgumentException(
                    "expected postgresql+asyncpg://user:password@host:port/database");
        }
        String port = url.group("port");
        // logServerErrorDetail=false: UNIQUE 위반 오류에 붙는 이메일을 로그에서 제외
        String jdbcUrl = "jdbc:postgresql://" + url.group("host")
                + ":" + (port == null ? "5432" : port)
                + "/" + URLEncoder.encode(url.group("database"), StandardCharsets.UTF_8)
                + "?logServerErrorDetail=false"
                + sslOption(url.group("query"));
        String password = url.group("password");
        return new DatabaseUrl(jdbcUrl, decode(url.group("user")), password == null ? "" : decode(password));
    }

    private static String sslOption(String query) {
        String sslMode = "";
        if (query == null) {
            return sslMode;
        }
        Set<String> names = new HashSet<>();
        for (String pair : query.split("&")) {
            String[] option = pair.split("=", 2);
            String name = decode(option[0]);
            String value = option.length == 2 ? decode(option[1]) : "";
            // 값이 빈 옵션은 v1.4.0도 무시함
            if (value.isEmpty()) {
                continue;
            }
            if (!names.add(name)) {
                throw new IllegalArgumentException("duplicate option " + name);
            }
            switch (name) {
                case "ssl" -> {
                    String mode = value.replace('_', '-');
                    if (!SSL_MODES.contains(mode)) {
                        throw new IllegalArgumentException("unsupported value for option ssl");
                    }
                    sslMode = "&sslmode=" + mode;
                }
                case "prepared_statement_cache_size" -> {
                    try {
                        PythonInteger.parse(value);
                    } catch (NumberFormatException e) {
                        throw new IllegalArgumentException("option " + name + " must be an integer");
                    }
                }
                default -> throw new IllegalArgumentException("unsupported option " + name);
            }
        }
        return sslMode;
    }

    // URLDecoder는 +를 공백으로 바꾸고 잘못된 %에서 실패함
    private static String decode(String value) {
        return PERCENT_ENCODED.matcher(value).replaceAll(match -> Matcher.quoteReplacement(new String(
                HexFormat.of().parseHex(match.group().replace("%", "")), StandardCharsets.UTF_8)));
    }

    @Override
    public String toString() {
        return "DatabaseUrl[" + jdbcUrl + "]";
    }
}
