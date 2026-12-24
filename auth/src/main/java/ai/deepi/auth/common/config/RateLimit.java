package ai.deepi.auth.common.config;

import ai.deepi.auth.common.text.PythonInteger;
import java.math.BigInteger;
import java.time.Duration;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;
import org.jspecify.annotations.Nullable;

/** 기간(unit의 multiple배) 안에 허용할 횟수. 예: 10/30minute, 5 per 2 hours */
public record RateLimit(int amount, long multiple, Duration unit) {

    private static final Pattern FORMAT = Pattern.compile(
            "\\s*([0-9]+)\\s*(?:/|per)\\s*([0-9]+)?\\s*(second|minute|hour|day|month|year)s?\\s*",
            Pattern.CASE_INSENSITIVE);

    // 더 긴 기간은 서버가 실행되는 동안 끝나지 않으므로 결과가 같음. 나노초(long)로 나타낼 수 있는 범위
    private static final Duration MAX_PERIOD = Duration.ofDays(36_500);

    public static List<RateLimit> parseMany(String text) {
        return Stream.of(text.split("[,;|]", -1)).map(RateLimit::parse).toList();
    }

    private static RateLimit parse(String text) {
        Matcher limit = FORMAT.matcher(text);
        if (!limit.matches()) {
            throw new IllegalArgumentException("invalid rate limit");
        }
        Duration unit = switch (limit.group(3).toLowerCase(Locale.ROOT)) {
            case "second" -> Duration.ofSeconds(1);
            case "minute" -> Duration.ofMinutes(1);
            case "hour" -> Duration.ofHours(1);
            case "day" -> Duration.ofDays(1);
            case "month" -> Duration.ofDays(30);
            default -> Duration.ofDays(360);
        };
        // 배수 0은 1로 처리
        long multiple = Math.max(1, clamp(limit.group(2), Long.MAX_VALUE));
        return new RateLimit((int) clamp(limit.group(1), Integer.MAX_VALUE), multiple, unit);
    }

    private static long clamp(@Nullable String digits, long max) {
        return digits == null ? 1 : PythonInteger.parse(digits).min(BigInteger.valueOf(max)).longValue();
    }

    public Duration period() {
        return multiple > MAX_PERIOD.dividedBy(unit) ? MAX_PERIOD : unit.multipliedBy(multiple);
    }
}
