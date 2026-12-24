package ai.deepi.auth.mail;

import java.time.Duration;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.springframework.boot.web.server.context.WebServerApplicationContext;
import org.springframework.context.SmartLifecycle;
import org.springframework.stereotype.Component;

/** 메일 발송 스레드. Spring의 기본 실행기는 종료 신호를 받는 즉시 접수를 거부하므로 사용하지 않음 */
@Component
class MailExecutor implements SmartLifecycle {

    // 요청 대기 3초와 합하여 Docker의 종료 제한 10초를 넘지 않아야 함
    private static final Duration SHUTDOWN_TIMEOUT = Duration.ofSeconds(3);

    private final ExecutorService executor = Executors.newVirtualThreadPerTaskExecutor();

    void execute(Runnable task) {
        executor.execute(task);
    }

    @Override
    public void start() {}

    @Override
    public void stop() {
        executor.shutdown();
        try {
            if (!executor.awaitTermination(SHUTDOWN_TIMEOUT.toMillis(), TimeUnit.MILLISECONDS)) {
                executor.shutdownNow();
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    @Override
    public boolean isRunning() {
        return !executor.isShutdown();
    }

    // 종료는 값이 큰 순서. 진행 중이던 요청이 끝난 뒤에 멈춰야 그 요청의 메일까지 접수함
    @Override
    public int getPhase() {
        return WebServerApplicationContext.START_STOP_LIFECYCLE_PHASE - 1024;
    }

    // 테스트가 서버를 일시 정지했다가 다시 사용할 때 실행기가 종료되지 않도록 제외
    @Override
    public boolean isPauseable() {
        return false;
    }
}
