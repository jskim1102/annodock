package ai.deepi.auth.cleanup;

import java.time.Duration;
import java.time.Instant;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.scheduling.annotation.SchedulingConfigurer;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;
import org.springframework.scheduling.config.ScheduledTaskRegistrar;

/** 정리 작업을 서버 시작 직후와 하루마다 실행 */
@Configuration(proxyBeanMethods = false)
@EnableScheduling
class CleanupScheduler implements SchedulingConfigurer {

    private static final Duration INTERVAL = Duration.ofDays(1);
    private static final Duration RETRY_INTERVAL = Duration.ofHours(1);

    private final CleanupService cleanup;
    private volatile boolean succeeded;

    CleanupScheduler(CleanupService cleanup) {
        this.cleanup = cleanup;
    }

    // 가상 스레드용 기본 스케줄러는 작업이 끝나기 전에 다음 실행 시각을 결정하여 이번 결과를 반영하지 못함
    @Bean
    static ThreadPoolTaskScheduler taskScheduler() {
        ThreadPoolTaskScheduler scheduler = new ThreadPoolTaskScheduler();
        // 종료할 때 실행 중인 정리를 기다리지 않음. 남은 행은 다음 시작 때 삭제
        scheduler.setAcceptTasksAfterContextClose(true);
        return scheduler;
    }

    // @Scheduled는 결과에 따라 간격을 바꿀 수 없음
    @Override
    public void configureTasks(ScheduledTaskRegistrar registrar) {
        registrar.addTriggerTask(() -> succeeded = cleanup.run(), context -> {
            Instant completion = context.lastCompletion();
            return completion == null ? Instant.now() : completion.plus(succeeded ? INTERVAL : RETRY_INTERVAL);
        });
    }
}
