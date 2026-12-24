package ai.deepi.auth.ratelimit;

import ai.deepi.auth.common.config.RateLimit;
import ai.deepi.auth.common.security.SecureTokens;
import java.time.Duration;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.LongSupplier;
import org.jspecify.annotations.Nullable;

/** 최근 일정 기간의 요청 수를 제한. 고정 구간은 경계 앞뒤로 한도의 두 배까지 허용하므로 메일 발송에는 이 방식을 사용 */
class SlidingWindowLimiter implements Limiter {

    private static final long SWEEP_INTERVAL = Duration.ofMinutes(1).toNanos();

    private final int amount;
    private final long period;
    private final LongSupplier nanoTime;
    private final ConcurrentMap<String, Deque<Long>> hits = new ConcurrentHashMap<>();
    private final AtomicLong sweptAt;

    SlidingWindowLimiter(RateLimit limit, LongSupplier nanoTime) {
        this.amount = limit.amount();
        this.period = limit.period().toNanos();
        this.nanoTime = nanoTime;
        this.sweptAt = new AtomicLong(nanoTime.getAsLong());
    }

    @Override
    public boolean tryAcquire(String key) {
        sweep();
        boolean[] acquired = new boolean[1];
        // 키는 해시로 보관하여 메모리에 주소를 남기지 않음
        // 만료 제거, 비교, 추가를 compute 안에서 함께 실행하여 동시 요청이 한도를 넘지 않게 함
        hits.compute(SecureTokens.sha256Hex(key), (hash, times) -> {
            Deque<Long> recent = times == null ? new ArrayDeque<>() : times;
            long now = nanoTime.getAsLong();
            removeExpired(recent, now);
            if (recent.size() < amount) {
                recent.addLast(now);
                acquired[0] = true;
            }
            return nullIfEmpty(recent);
        });
        return acquired[0];
    }

    int size() {
        return hits.size();
    }

    private void sweep() {
        long now = nanoTime.getAsLong();
        long last = sweptAt.get();
        if (now - last >= SWEEP_INTERVAL && sweptAt.compareAndSet(last, now)) {
            for (String key : hits.keySet()) {
                hits.computeIfPresent(key, (hash, times) -> {
                    removeExpired(times, now);
                    return nullIfEmpty(times);
                });
            }
        }
    }

    // nanoTime은 순환할 수 있으므로 크기 대신 차이를 비교
    private void removeExpired(Deque<Long> times, long now) {
        while (!times.isEmpty() && now - times.getFirst() >= period) {
            times.removeFirst();
        }
    }

    private static @Nullable Deque<Long> nullIfEmpty(Deque<Long> times) {
        return times.isEmpty() ? null : times;
    }
}
