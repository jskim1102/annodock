package ai.deepi.auth.cleanup;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.within;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.timeout;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.autoconfigure.task.TaskSchedulingAutoConfiguration;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.scheduling.config.ScheduledTask;
import org.springframework.scheduling.config.ScheduledTaskHolder;
import org.springframework.scheduling.config.ScheduledTaskRegistrar;
import org.springframework.scheduling.config.TriggerTask;
import org.springframework.scheduling.support.SimpleTriggerContext;

class CleanupSchedulerTest {

    private final CleanupService cleanup = mock(CleanupService.class);

    @ParameterizedTest
    @CsvSource({"true, PT24H", "false, PT1H"})
    void 바로_실행하고_성공하면_24시간_실패하면_1시간_뒤에_다시_실행(boolean succeeded, Duration delay) {
        when(cleanup.run()).thenReturn(succeeded);
        ScheduledTaskRegistrar registrar = new ScheduledTaskRegistrar();
        new CleanupScheduler(cleanup).configureTasks(registrar);
        TriggerTask task = registrar.getTriggerTaskList().getFirst();

        assertThat(task.getTrigger().nextExecution(new SimpleTriggerContext()))
                .isCloseTo(Instant.now(), within(1, ChronoUnit.SECONDS));

        task.getRunnable().run();
        Instant completion = Instant.parse("2026-01-01T00:00:05Z");
        SimpleTriggerContext context = new SimpleTriggerContext(completion.minusSeconds(5), completion.minusSeconds(5), completion);
        assertThat(task.getTrigger().nextExecution(context)).isEqualTo(completion.plus(delay));
    }

    @ParameterizedTest
    @CsvSource({"true, PT24H", "false, PT1H"})
    void 서버를_시작하면_실행하고_끝난_뒤에_다음_시각을_결정(boolean succeeded, Duration delay) {
        when(cleanup.run()).thenAnswer(call -> {
            Thread.sleep(300);
            return succeeded;
        });
        new ApplicationContextRunner()
                .withPropertyValues("spring.threads.virtual.enabled=true")
                .withConfiguration(AutoConfigurations.of(TaskSchedulingAutoConfiguration.class))
                .withBean(CleanupService.class, () -> cleanup)
                .withUserConfiguration(CleanupScheduler.class)
                .run(context -> {
                    verify(cleanup, timeout(5000)).run();
                    ScheduledTask task = context.getBean(ScheduledTaskHolder.class).getScheduledTasks().iterator().next();
                    assertThat(nextExecution(task)).isCloseTo(Instant.now().plus(delay), within(1, ChronoUnit.MINUTES));
                });
    }

    // 실행 중에는 null
    private static Instant nextExecution(ScheduledTask task) throws InterruptedException {
        for (int i = 0; i < 200 && task.nextExecution() == null; i++) {
            Thread.sleep(10);
        }
        return task.nextExecution();
    }
}
