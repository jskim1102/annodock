package ai.deepi.auth.ratelimit;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.common.config.RateLimit;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;

class FixedWindowLimiterTest {

    private static final Duration MINUTE = Duration.ofMinutes(1);

    private Instant now = Instant.parse("2026-01-01T00:00:30Z");

    private FixedWindowLimiter limiter(RateLimit... limits) {
        return new FixedWindowLimiter(List.of(limits), () -> now);
    }

    @Test
    void 구간은_첫_요청부터_시작하고_끝나면_초기화() {
        FixedWindowLimiter limiter = limiter(new RateLimit(2, 1, MINUTE));

        assertThat(acquire(limiter, "a", 3)).containsExactly(true, true, false);
        assertThat(limiter.tryAcquire("b")).isTrue();
        now = now.plusSeconds(59);
        assertThat(limiter.tryAcquire("a")).isFalse();
        now = now.plusSeconds(1);
        assertThat(acquire(limiter, "a", 3)).containsExactly(true, true, false);
    }

    @Test
    void 구간의_끝_시각부터_새_구간() {
        // 1분마다 실행하는 메모리 정리와 겹치지 않는 짧은 구간
        FixedWindowLimiter limiter = limiter(new RateLimit(1, 1, Duration.ofSeconds(10)));

        limiter.tryAcquire("a");
        now = now.plusSeconds(10);

        assertThat(limiter.tryAcquire("a")).isTrue();
    }

    @Test
    void 여러_한도는_순서대로_확인하고_거부한_한도에서_중단() {
        FixedWindowLimiter limiter = limiter(new RateLimit(1, 1, MINUTE), new RateLimit(2, 1, Duration.ofHours(1)));

        // 첫 한도에서 거부된 요청은 둘째 한도에 집계하지 않음
        assertThat(acquire(limiter, "a", 5)).containsExactly(true, false, false, false, false);
        now = now.plus(MINUTE);
        assertThat(limiter.tryAcquire("a")).isTrue();
        now = now.plus(MINUTE);
        assertThat(limiter.tryAcquire("a")).isFalse();
    }

    @Test
    void 같은_한도를_중복_지정하면_집계를_공유() {
        assertThat(acquire(limiter(new RateLimit(4, 1, MINUTE), new RateLimit(4, 1, MINUTE)), "a", 3))
                .containsExactly(true, true, false);
    }

    @Test
    void 기간이_같아도_단위를_다르게_적은_한도는_따로_집계() {
        FixedWindowLimiter limiter = limiter(RateLimit.parseMany("2/minute,2/60seconds").toArray(RateLimit[]::new));

        assertThat(acquire(limiter, "a", 3)).containsExactly(true, true, false);
    }

    @Test
    void 횟수가_0이면_모두_거부() {
        assertThat(limiter(new RateLimit(0, 1, MINUTE)).tryAcquire("a")).isFalse();
    }

    @Test
    void 동시_요청도_한도만큼만_허용() {
        FixedWindowLimiter limiter = limiter(new RateLimit(100, 1, MINUTE));

        assertThat(IntStream.range(0, 5000).parallel().filter(i -> limiter.tryAcquire("a")).count()).isEqualTo(100);
    }

    @Test
    void 끝난_구간은_메모리에서_제거() {
        FixedWindowLimiter limiter = limiter(new RateLimit(1, 1, MINUTE));
        IntStream.range(0, 10).forEach(i -> limiter.tryAcquire("key-" + i));
        now = now.plus(MINUTE);
        limiter.tryAcquire("a");

        assertThat(limiter.size()).isEqualTo(1);
    }

    private static List<Boolean> acquire(FixedWindowLimiter limiter, String key, int count) {
        return IntStream.range(0, count).mapToObj(i -> limiter.tryAcquire(key)).toList();
    }
}
