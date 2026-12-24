package ai.deepi.auth.mail;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.Duration;
import java.time.Instant;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import org.junit.jupiter.api.Test;

class MailExecutorTest {

    private final MailExecutor executor = new MailExecutor();

    @Test
    void 종료하면_접수한_작업이_끝날_때까지_대기() {
        AtomicBoolean finished = new AtomicBoolean();
        executor.execute(() -> {
            sleep(Duration.ofMillis(300));
            finished.set(true);
        });

        executor.stop();

        assertThat(finished).isTrue();
        assertThat(executor.isRunning()).isFalse();
    }

    @Test
    void 끝나지_않는_작업은_3초_뒤에_중단() throws Exception {
        CountDownLatch interrupted = new CountDownLatch(1);
        executor.execute(() -> {
            if (!sleep(Duration.ofSeconds(20))) {
                interrupted.countDown();
            }
        });
        Instant start = Instant.now();

        executor.stop();

        assertThat(Duration.between(start, Instant.now())).isBetween(Duration.ofMillis(2900), Duration.ofMillis(4000));
        assertThat(interrupted.await(1, TimeUnit.SECONDS)).isTrue();
    }

    private static boolean sleep(Duration duration) {
        try {
            Thread.sleep(duration);
            return true;
        } catch (InterruptedException e) {
            return false;
        }
    }
}
