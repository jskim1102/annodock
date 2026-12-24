package ai.deepi.auth.support;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.GeneralSecurityException;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.PrivateKey;
import java.security.Signature;
import java.util.Base64;

/** 테스트 서버의 서명 키. 실행할 때마다 새로 만들어 저장소에 개인키를 두지 않음 */
public final class TestKeys {

    public static final KeyPair PAIR = generate();
    public static final Path PRIVATE_KEY = write("PRIVATE KEY", PAIR.getPrivate().getEncoded());
    public static final Path PUBLIC_KEY = write("PUBLIC KEY", PAIR.getPublic().getEncoded());

    private static final Base64.Encoder BASE64_URL = Base64.getUrlEncoder().withoutPadding();

    private TestKeys() {}

    public static KeyPair generate() {
        try {
            KeyPairGenerator generator = KeyPairGenerator.getInstance("RSA");
            generator.initialize(2048);
            return generator.generateKeyPair();
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException(e);
        }
    }

    public static Path write(String type, byte[] der) {
        String body = Base64.getMimeEncoder(64, "\n".getBytes(StandardCharsets.US_ASCII)).encodeToString(der);
        return writeText("-----BEGIN " + type + "-----\n" + body + "\n-----END " + type + "-----\n");
    }

    public static Path writeText(String text) {
        try {
            Path file = Files.createTempFile("auth-test-key", ".pem");
            file.toFile().deleteOnExit();
            return Files.writeString(file, text);
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
    }

    /** 구현과 무관하게 JDK만으로 서명한 토큰 */
    public static String sign(String header, String payload) {
        return sign("SHA256withRSA", PAIR.getPrivate(), header, payload);
    }

    public static String sign(String algorithm, PrivateKey key, String header, String payload) {
        String input = encode(header) + "." + encode(payload);
        try {
            Signature signature = Signature.getInstance(algorithm);
            signature.initSign(key);
            signature.update(input.getBytes(StandardCharsets.US_ASCII));
            return input + "." + BASE64_URL.encodeToString(signature.sign());
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException(e);
        }
    }

    public static String encode(String text) {
        return BASE64_URL.encodeToString(text.getBytes(StandardCharsets.UTF_8));
    }

    public static String decode(String token, int part) {
        return new String(Base64.getUrlDecoder().decode(token.split("\\.")[part]), StandardCharsets.UTF_8);
    }
}
