package ai.deepi.auth.common.config;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.time.Duration;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;

class RateLimitTest {

    @ParameterizedTest
    @CsvSource({
        "60/minute, 60, 60",
        "10/30minute, 10, 1800",
        "20/hour, 20, 3600",
        "5 per 2 hours, 5, 7200",
        "5per2hours, 5, 7200",
        "' 3 / DAY ', 3, 86400",
        "1/second, 1, 1",
        "1/month, 1, 2592000",
        "1/years, 1, 31104000",
        "7/0minute, 7, 60",
        "0/minute, 0, 60",
    })
    void 횟수와_기간_해석(String text, int amount, long seconds) {
        RateLimit limit = RateLimit.parseMany(text).getFirst();

        assertThat(limit.amount()).isEqualTo(amount);
        assertThat(limit.period()).isEqualTo(Duration.ofSeconds(seconds));
    }

    @Test
    void 구분자_세_종류로_여러_한도_지정() {
        assertThat(RateLimit.parseMany("1/second; 5/minute, 9/hour|20/day")).containsExactly(
                new RateLimit(1, 1, Duration.ofSeconds(1)),
                new RateLimit(5, 1, Duration.ofMinutes(1)),
                new RateLimit(9, 1, Duration.ofHours(1)),
                new RateLimit(20, 1, Duration.ofDays(1)));
    }

    @ParameterizedTest
    @ValueSource(strings = {"", " ", "abc", "10", "10/", "/minute", "10/week", "-1/minute", "1.5/minute", "10/minute,", "10/minute 5/hour"})
    void 형식_오류_거부(String text) {
        assertThatThrownBy(() -> RateLimit.parseMany(text)).isInstanceOf(IllegalArgumentException.class);
    }

    @ParameterizedTest
    @CsvSource({
        "1000000000/hour, 1000000000, 3600",
        "99999999999999999999/hour, 2147483647, 3600",
        "5/000000000060 seconds, 5, 60",
        // 최대 기간은 100년(36500일)
        "1/300years, 1, 3153600000",
        "1/99999999999999999999 years, 1, 3153600000",
    })
    void 큰_값은_줄여서_적용(String text, int amount, long seconds) {
        RateLimit limit = RateLimit.parseMany(text).getFirst();

        assertThat(limit.amount()).isEqualTo(amount);
        assertThat(limit.period()).isEqualTo(Duration.ofSeconds(seconds));
    }

    @Test
    void 줄이기_전의_기간이_다르면_다른_한도() {
        assertThat(RateLimit.parseMany("2/300years,2/301years")).doesNotHaveDuplicates();
    }

    @Test
    void v1_4_0이_해석하지_못하는_4301자리_숫자는_거부() {
        assertThatThrownBy(() -> RateLimit.parseMany("1".repeat(4301) + "/hour")).isInstanceOf(IllegalArgumentException.class);
    }
}
