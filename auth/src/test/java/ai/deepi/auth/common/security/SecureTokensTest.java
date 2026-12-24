package ai.deepi.auth.common.security;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;

class SecureTokensTest {

    @Test
    void 난수는_padding_없는_URL_안전_문자열() {
        assertThat(SecureTokens.random(32)).matches("[A-Za-z0-9_-]{43}").isNotEqualTo(SecureTokens.random(32));
    }

    @Test
    void 해시는_v1_4_0과_같은_소문자_SHA_256() {
        assertThat(SecureTokens.sha256Hex("abc")).isEqualTo("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        assertThat(SecureTokens.sha256Hex("토큰")).isEqualTo("eb540501fb3127bf2a14e8872361b25a6b1efba30b2fdacdb8f3dbbb3c6b3ce9");
    }
}
