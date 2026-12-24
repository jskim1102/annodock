package ai.deepi.auth.jwt;

import ai.deepi.auth.common.config.InvalidSettingsException;
import com.nimbusds.jose.JOSEException;
import com.nimbusds.jose.jwk.RSAKey;
import java.io.IOException;
import java.io.Reader;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.interfaces.RSAPrivateKey;
import java.security.interfaces.RSAPublicKey;
import java.security.spec.PKCS8EncodedKeySpec;
import java.security.spec.X509EncodedKeySpec;
import org.bouncycastle.asn1.ASN1Primitive;
import org.bouncycastle.asn1.DERNull;
import org.bouncycastle.asn1.pkcs.PKCSObjectIdentifiers;
import org.bouncycastle.asn1.pkcs.PrivateKeyInfo;
import org.bouncycastle.asn1.x509.AlgorithmIdentifier;
import org.bouncycastle.asn1.x509.SubjectPublicKeyInfo;
import org.bouncycastle.util.io.pem.PemObject;
import org.bouncycastle.util.io.pem.PemReader;

/** access token의 서명 키와 검증 키 */
public final class SigningKeys {

    private static final AlgorithmIdentifier RSA =
            new AlgorithmIdentifier(PKCSObjectIdentifiers.rsaEncryption, DERNull.INSTANCE);

    private final RSAPrivateKey privateKey;
    private final RSAPublicKey publicKey;
    private final String keyId;

    private SigningKeys(RSAPrivateKey privateKey, RSAPublicKey publicKey) {
        this.privateKey = privateKey;
        this.publicKey = publicKey;
        this.keyId = keyId(publicKey);
    }

    public static SigningKeys load(Path privateKeyPath, Path publicKeyPath) {
        RSAPrivateKey privateKey = read("JWT_PRIVATE_KEY_PATH", privateKeyPath, SigningKeys::privateKey);
        RSAPublicKey publicKey = read("JWT_PUBLIC_KEY_PATH", publicKeyPath, SigningKeys::publicKey);
        if (!privateKey.getModulus().equals(publicKey.getModulus())) {
            throw new InvalidSettingsException("JWT_PRIVATE_KEY_PATH, JWT_PUBLIC_KEY_PATH: 서로 짝이 아닌 키");
        }
        return new SigningKeys(privateKey, publicKey);
    }

    RSAPrivateKey privateKey() {
        return privateKey;
    }

    RSAPublicKey publicKey() {
        return publicKey;
    }

    String keyId() {
        return keyId;
    }

    /** RFC 7638 thumbprint. 같은 키면 항상 같은 값이므로 이관 후에도 기존 토큰의 kid가 유효함 */
    static String keyId(RSAPublicKey key) {
        try {
            return new RSAKey.Builder(key).build().computeThumbprint().toString();
        } catch (JOSEException e) {
            throw new IllegalStateException(e);
        }
    }

    private interface KeyParser<K> {
        K parse(PemObject pem) throws IOException, GeneralSecurityException;
    }

    private static <K> K read(String variable, Path path, KeyParser<K> parser) {
        try (Reader file = Files.newBufferedReader(path); PemReader reader = new PemReader(file)) {
            PemObject pem = reader.readPemObject();
            if (pem == null) {
                throw new IOException("PEM 형식이 아님");
            }
            return parser.parse(pem);
        } catch (IOException | GeneralSecurityException | IllegalArgumentException e) {
            // 예외 메시지에 키 내용이 들어 있을 수 있으므로 종류만 표시
            throw new InvalidSettingsException(variable + ": RSA 키를 읽을 수 없음, " + e.getClass().getSimpleName());
        }
    }

    private static RSAPrivateKey privateKey(PemObject pem) throws IOException, GeneralSecurityException {
        byte[] pkcs8 = switch (pem.getType()) {
            case "PRIVATE KEY" -> pem.getContent();
            case "RSA PRIVATE KEY" -> new PrivateKeyInfo(RSA, ASN1Primitive.fromByteArray(pem.getContent())).getEncoded();
            default -> throw new IllegalArgumentException(pem.getType());
        };
        return (RSAPrivateKey) KeyFactory.getInstance("RSA").generatePrivate(new PKCS8EncodedKeySpec(pkcs8));
    }

    private static RSAPublicKey publicKey(PemObject pem) throws IOException, GeneralSecurityException {
        byte[] spki = switch (pem.getType()) {
            case "PUBLIC KEY" -> pem.getContent();
            case "RSA PUBLIC KEY" -> new SubjectPublicKeyInfo(RSA, pem.getContent()).getEncoded();
            default -> throw new IllegalArgumentException(pem.getType());
        };
        return (RSAPublicKey) KeyFactory.getInstance("RSA").generatePublic(new X509EncodedKeySpec(spki));
    }
}
