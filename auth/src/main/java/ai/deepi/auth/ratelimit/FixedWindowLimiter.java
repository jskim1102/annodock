package ai.deepi.auth.ratelimit;

import ai.deepi.auth.common.config.RateLimit;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.List;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;
import java.util.concurrent.atomic.AtomicReference;

/** 첫 요청부터 정해진 기간의 요청 수를 제한. 거부한 요청도 집계 */
class FixedWindowLimiter implements Limiter {

    private static final Duration SWEEP_INTERVAL = Duration.ofMinutes(1);

    private record Key(RateLimit limit, String key) {}

    private record Window(Instant endsAt, int count) {}

    private final List<RateLimit> limits;
    private final InstantSource clock;
    private final ConcurrentMap<Key, Window> windows = new ConcurrentHashMap<>();
    private final AtomicReference<Instant> sweptAt;

    FixedWindowLimiter(List<RateLimit> limits, InstantSource clock) {
        this.limits = limits;
        this.clock = clock;
        this.sweptAt = new AtomicReference<>(clock.instant());
    }

    @Override
    public boolean tryAcquire(String key) {
        sweep(clock.instant());
        // 거부한 한도에서 중단하여 뒤의 한도에는 집계하지 않음
        return limits.stream().allMatch(limit -> hit(limit, key) <= limit.amount());
    }

    int size() {
        return windows.size();
    }

    private int hit(RateLimit limit, String key) {
        return windows.compute(new Key(limit, key), (k, window) -> {
            Instant now = clock.instant();
            return window == null || !window.endsAt().isAfter(now)
                    ? new Window(now.plus(limit.period()), 1)
                    : new Window(window.endsAt(), window.count() + 1);
        }).count();
    }

    private void sweep(Instant now) {
        Instant last = sweptAt.get();
        if (!now.isBefore(last.plus(SWEEP_INTERVAL)) && sweptAt.compareAndSet(last, now)) {
            windows.values().removeIf(window -> !window.endsAt().isAfter(now));
        }
    }
}
