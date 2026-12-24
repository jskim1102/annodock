package ai.deepi.auth.jwt;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import ai.deepi.auth.common.config.InvalidSettingsException;
import ai.deepi.auth.support.TestKeys;
import java.math.BigInteger;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyFactory;
import java.security.interfaces.RSAPublicKey;
import java.security.spec.RSAPublicKeySpec;
import java.util.Base64;
import org.bouncycastle.asn1.pkcs.PrivateKeyInfo;
import org.bouncycastle.asn1.x509.SubjectPublicKeyInfo;
import org.junit.jupiter.api.Test;

class SigningKeysTest {

    private static final byte[] PKCS8 = TestKeys.PAIR.getPrivate().getEncoded();
    private static final byte[] SPKI = TestKeys.PAIR.getPublic().getEncoded();

    @Test
    void PKCS1과_PKCS8_형식을_모두_인식() throws Exception {
        Path pkcs1Private = TestKeys.write("RSA PRIVATE KEY",
                PrivateKeyInfo.getInstance(PKCS8).parsePrivateKey().toASN1Primitive().getEncoded());
        Path pkcs1Public = TestKeys.write("RSA PUBLIC KEY",
                SubjectPublicKeyInfo.getInstance(SPKI).parsePublicKey().getEncoded());

        SigningKeys expected = SigningKeys.load(TestKeys.PRIVATE_KEY, TestKeys.PUBLIC_KEY);
        SigningKeys actual = SigningKeys.load(pkcs1Private, pkcs1Public);

        assertThat(actual.privateKey()).isEqualTo(expected.privateKey());
        assertThat(actual.publicKey()).isEqualTo(expected.publicKey());
        assertThat(actual.keyId()).isEqualTo(expected.keyId());
    }

    @Test
    void kid는_RFC_7638_thumbprint() throws Exception {
        // RFC 7638 3.1의 예제
        String n = "0vx7agoebGcQSuuPiLJXZptN9nndrQmbXEps2aiAFbWhM78LhWx4cbbfAAtVT86zwu1RK7aPFFxuhDR1L6tSoc_BJECPebWKRXjBZCiFV4n3oknjhMstn64tZ_2W-5JsGY4Hc5n9yBXArwl93lqt7_RN5w6Cf0h4QyQ5v-65YGjQR0_FDW2QvzqY368QQMicAtaSqzs8KJZgnYb9c7d0zgdAZHzu6qMQvRL5hajrn1n91CbOpbISD08qNLyrdkt-bFTWhAI4vMQFh6WeZu0fM4lFd2NcRwr3XPksINHaQ-G_xBniIqbw0Ls1jF44-csFCur-kEgU8awapJzKnqDKgw";
        RSAPublicKey key = (RSAPublicKey) KeyFactory.getInstance("RSA").generatePublic(
                new RSAPublicKeySpec(new BigInteger(1, Base64.getUrlDecoder().decode(n)), BigInteger.valueOf(65537)));

        assertThat(SigningKeys.keyId(key)).isEqualTo("NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs");
    }

    @Test
    void 읽을_수_없는_키는_변수_이름을_알리고_중단() {
        Path missing = Path.of("no-such-key.pem");
        Path garbage = TestKeys.writeText("key-secret");
        Path broken = TestKeys.write("PRIVATE KEY", "key-secret".getBytes());
        Path encrypted = TestKeys.write("ENCRYPTED PRIVATE KEY", PKCS8);

        for (Path file : new Path[] {missing, garbage, broken, encrypted, TestKeys.PUBLIC_KEY}) {
            assertThatThrownBy(() -> SigningKeys.load(file, TestKeys.PUBLIC_KEY))
                    .isInstanceOf(InvalidSettingsException.class)
                    .hasMessageContaining("JWT_PRIVATE_KEY_PATH")
                    .hasMessageNotContaining("key-secret");
        }
        for (Path file : new Path[] {missing, garbage, TestKeys.PRIVATE_KEY}) {
            assertThatThrownBy(() -> SigningKeys.load(TestKeys.PRIVATE_KEY, file))
                    .isInstanceOf(InvalidSettingsException.class)
                    .hasMessageContaining("JWT_PUBLIC_KEY_PATH");
        }
        assertThat(Files.exists(missing)).isFalse();
    }

    @Test
    void 짝이_맞지_않는_키는_시작_중단() {
        Path otherPublic = TestKeys.write("PUBLIC KEY", TestKeys.generate().getPublic().getEncoded());

        assertThatThrownBy(() -> SigningKeys.load(TestKeys.PRIVATE_KEY, otherPublic))
                .isInstanceOf(InvalidSettingsException.class)
                .hasMessageContaining("JWT_PRIVATE_KEY_PATH")
                .hasMessageContaining("JWT_PUBLIC_KEY_PATH");
    }
}
