package ai.deepi.auth.ratelimit;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.common.config.RateLimit;
import java.time.Duration;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;

class SlidingWindowLimiterTest {

    private static final Duration WINDOW = Duration.ofMinutes(30);

    // System.nanoTime()은 음수일 수 있고 범위를 넘으면 순환함
    private long now = Long.MAX_VALUE - Duration.ofMinutes(10).toNanos();

    private final SlidingWindowLimiter limiter = new SlidingWindowLimiter(new RateLimit(10, 1, WINDOW), () -> now);

    @Test
    void 어느_구간에서도_한도를_넘지_않고_거부된_요청은_집계하지_않음() {
        assertThat(allowed(1)).isEqualTo(1);
        advance(WINDOW.minusSeconds(1));
        assertThat(allowed(10)).isEqualTo(9);
        advance(Duration.ofSeconds(1));
        // 첫 요청 하나만 구간을 벗어남
        assertThat(allowed(2)).isEqualTo(1);
        advance(WINDOW.minusSeconds(1));
        assertThat(allowed(10)).isEqualTo(9);
    }

    @Test
    void 키마다_따로_집계() {
        assertThat(allowed(11)).isEqualTo(10);
        assertThat(limiter.tryAcquire("other")).isTrue();
    }

    @Test
    void 동시_요청도_한도만큼만_허용() {
        assertThat(IntStream.range(0, 5000).parallel().filter(i -> limiter.tryAcquire("a")).count()).isEqualTo(10);
    }

    @Test
    void 횟수가_0이면_모두_거부() {
        assertThat(new SlidingWindowLimiter(new RateLimit(0, 1, WINDOW), () -> now).tryAcquire("a")).isFalse();
    }

    @Test
    void 구간을_벗어난_키는_메모리에서_제거() {
        IntStream.range(0, 10).forEach(i -> limiter.tryAcquire("key-" + i));
        advance(WINDOW);
        limiter.tryAcquire("a");

        assertThat(limiter.size()).isEqualTo(1);
    }

    private long allowed(int count) {
        return IntStream.range(0, count).filter(i -> limiter.tryAcquire("a")).count();
    }

    private void advance(Duration duration) {
        now += duration.toNanos();
    }

    @Test
    void 나노초로_나타낼_수_없는_기간도_적용() {
        SlidingWindowLimiter limiter = new SlidingWindowLimiter(RateLimit.parseMany("1/300years").getFirst(), () -> now);

        assertThat(limiter.tryAcquire("a")).isTrue();
        advance(Duration.ofDays(36_499));
        assertThat(limiter.tryAcquire("a")).isFalse();
    }
}
