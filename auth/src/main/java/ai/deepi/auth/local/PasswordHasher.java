package ai.deepi.auth.local;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.springframework.security.crypto.argon2.Argon2PasswordEncoder;
import org.springframework.stereotype.Component;

/** Argon2 비밀번호 해시. 저장 형식과 강도는 v1.4.0의 passlib 기본값과 같음 */
@Component
public class PasswordHasher implements AutoCloseable {

    private final Argon2PasswordEncoder encoder = new Argon2PasswordEncoder(16, 32, 4, 65536, 3);

    // 가상 스레드에서 계산하면 운반 스레드를 점유하여 다른 요청이 멈춤
    // 계산 1건이 메모리 64MB를 사용하므로 4건으로 제한
    private final ExecutorService pool =
            Executors.newFixedThreadPool(4, Thread.ofPlatform().daemon().name("password-hash-", 0).factory());

    public String hash(String password) {
        return CompletableFuture.supplyAsync(() -> encoder.encode(password), pool).join();
    }

    public boolean matches(String password, String hash) {
        return CompletableFuture.supplyAsync(() -> encoder.matches(password, hash), pool).join();
    }

    @Override
    public void close() {
        pool.shutdown();
    }
}
