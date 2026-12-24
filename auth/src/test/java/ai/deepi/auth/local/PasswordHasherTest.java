package ai.deepi.auth.local;

import static org.assertj.core.api.Assertions.assertThat;

import java.lang.management.ManagementFactory;
import java.lang.management.ThreadMXBean;
import java.time.Duration;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.stream.Collectors;
import java.util.stream.IntStream;
import org.junit.jupiter.api.AutoClose;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;

class PasswordHasherTest {

    @AutoClose
    private final PasswordHasher hasher = new PasswordHasher();

    // v1.4.0의 passlib이 만든 해시. 이관 후에도 기존 계정이 로그인할 수 있어야 함
    @ParameterizedTest
    @CsvSource(quoteCharacter = '`', delimiter = ' ', textBlock = """
            S3cret-pass! $argon2id$v=19$m=65536,t=3,p=4$sJZSqnUOQQiBMAbAeC/F2A$k+Dgm1mHelt5zHdedHD/KfMC7isbIkMAGzo1PAKSHqg
            `비밀번호 🔑 1` $argon2id$v=19$m=65536,t=3,p=4$dy6lVEpJaQ2BUMr531tLyQ$Ww22YwcGhvw59BG6uKbCgt8hN9P/SaJV1pHJKxCeRP8
            """)
    void v1_4_0_서버가_저장한_해시_확인(String password, String hash) {
        assertThat(hasher.matches(password, hash)).isTrue();
        assertThat(hasher.matches(password + "x", hash)).isFalse();
    }

    @Test
    void 저장_형식과_계산_강도는_v1_4_0과_같음() {
        String hash = hasher.hash("S3cret-pass!");

        assertThat(hash).matches("\\$argon2id\\$v=19\\$m=65536,t=3,p=4\\$[A-Za-z0-9+/]{22}\\$[A-Za-z0-9+/]{43}");
        assertThat(hasher.hash("S3cret-pass!")).isNotEqualTo(hash);
        assertThat(hasher.matches("S3cret-pass!", hash)).isTrue();
    }

    @Test
    void 전용_스레드_4개에서만_계산() {
        Set<Thread> others = hashThreads();
        ThreadMXBean cpu = ManagementFactory.getThreadMXBean();
        long before = cpu.getCurrentThreadCpuTime();
        String hash = hasher.hash("S3cret-pass!");
        boolean matched = hasher.matches("S3cret-pass!", hash);
        long used = cpu.getCurrentThreadCpuTime() - before;

        assertThat(matched).isTrue();
        // 한 번 계산하는 데 수십 ms가 걸리므로, 호출한 스레드의 CPU 시간이 짧으면 다른 스레드에서 계산한 것임
        // 측정을 지원하지 않으면 before가 -1
        assertThat(before).isPositive();
        assertThat(used).isLessThan(20_000_000);
        IntStream.range(0, 12)
                .mapToObj(i -> CompletableFuture.supplyAsync(() -> hasher.matches("S3cret-pass!", hash), Thread::startVirtualThread))
                .toList().forEach(CompletableFuture::join);

        Set<Thread> threads = hashThreads();
        threads.removeAll(others);
        assertThat(threads).hasSize(4).allMatch(Thread::isDaemon);
    }

    private static Set<Thread> hashThreads() {
        return Thread.getAllStackTraces().keySet().stream()
                .filter(thread -> thread.getName().startsWith("password-hash")).collect(Collectors.toSet());
    }

    @Test
    void 서버가_종료되면_계산_스레드도_종료() {
        Set<Thread> others = hashThreads();
        Set<Thread> threads = new HashSet<>();
        new ApplicationContextRunner().withBean(PasswordHasher.class).run(context -> {
            context.getBean(PasswordHasher.class).hash("S3cret-pass!");
            threads.addAll(hashThreads());
        });
        threads.removeAll(others);

        assertThat(threads).isNotEmpty().allSatisfy(thread -> assertThat(thread.join(Duration.ofSeconds(2))).isTrue());
    }
}
