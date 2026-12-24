package ai.deepi.auth.local;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpResponse.BodyHandlers;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/** 유출 비밀번호 목록(Have I Been Pwned) 조회 */
@Component
class BreachedPasswordClient {

    private static final Logger log = LoggerFactory.getLogger(BreachedPasswordClient.class);

    private static final int TIMEOUT_SECONDS = 2;
    private static final int PREFIX_LENGTH = 5;

    private final HttpClient client = HttpClient.newHttpClient();
    private final URI baseUrl;

    BreachedPasswordClient(@Value("${auth.breached-password-url}") URI baseUrl) {
        this.baseUrl = baseUrl;
    }

    /** 조회하지 못하면 가입과 재설정이 막히지 않도록 false */
    boolean isBreached(String password) {
        // 비밀번호는 보내지 않고 SHA-1 앞 5자리만 보냄. 나머지는 응답에서 직접 찾음
        String digest = sha1Hex(password);
        HttpRequest request = HttpRequest.newBuilder(baseUrl.resolve(digest.substring(0, PREFIX_LENGTH)))
                .header("User-Agent", "auth-service")
                // 응답 크기로 조회한 앞자리를 추측하지 못하게 횟수가 0인 항목을 섞음
                .header("Add-Padding", "true")
                .build();
        CompletableFuture<HttpResponse<String>> response = client.sendAsync(request, BodyHandlers.ofString());
        try {
            // 연결과 읽기의 제한을 따로 두면 합계가 2초를 넘을 수 있음
            return breachCount(response.get(TIMEOUT_SECONDS, TimeUnit.SECONDS), digest.substring(PREFIX_LENGTH)) > 0;
        } catch (ExecutionException e) {
            return allowAfterFailure(e.getCause());
        } catch (TimeoutException | IOException | NumberFormatException e) {
            response.cancel(true);
            return allowAfterFailure(e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return allowAfterFailure(e);
        }
    }

    private static long breachCount(HttpResponse<String> response, String suffix) throws IOException {
        if (response.statusCode() / 100 != 2) {
            throw new IOException("status " + response.statusCode());
        }
        long count = 0;
        for (String line : response.body().lines().toList()) {
            String[] entry = line.split(":", -1);
            if (entry.length != 2) {
                throw new IOException("unexpected format");
            }
            if (entry[0].equals(suffix)) {
                count = Long.parseLong(entry[1].strip());
            }
        }
        return count;
    }

    // 예외 메시지에 해시 앞자리가 들어 있을 수 있으므로 종류만 기록
    private static boolean allowAfterFailure(Throwable error) {
        log.warn("Breached password lookup failed ({})", error.getClass().getSimpleName());
        return false;
    }

    private static String sha1Hex(String password) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-1").digest(password.getBytes(StandardCharsets.UTF_8));
            return HexFormat.of().withUpperCase().formatHex(digest);
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }
}
