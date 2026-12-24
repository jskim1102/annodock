package ai.deepi.auth.common.security;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.HexFormat;

/** 링크, 쿠키, refresh token에 쓰는 난수와 DB에 저장하는 해시 */
public final class SecureTokens {

    private static final SecureRandom RANDOM = new SecureRandom();

    private SecureTokens() {}

    public static String random(int bytes) {
        byte[] value = new byte[bytes];
        RANDOM.nextBytes(value);
        return Base64.getUrlEncoder().withoutPadding().encodeToString(value);
    }

    // 원문이 충분히 긴 난수이므로 salt 없이 저장. 해시로 바로 조회해야 함
    public static String sha256Hex(String raw) {
        return HexFormat.of().formatHex(sha256(raw));
    }

    /** PKCE의 S256 challenge */
    public static String sha256Base64Url(String raw) {
        return Base64.getUrlEncoder().withoutPadding().encodeToString(sha256(raw));
    }

    private static byte[] sha256(String raw) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(raw.getBytes(StandardCharsets.UTF_8));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }
}
