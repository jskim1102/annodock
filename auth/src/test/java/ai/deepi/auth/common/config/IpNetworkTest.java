package ai.deepi.auth.common.config;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;

class IpNetworkTest {

    @ParameterizedTest
    @CsvSource({
        "10.0.0.2, 10.0.0.2, true",
        "10.0.0.2, 10.0.0.3, false",
        "172.18.0.0/16, 172.18.255.1, true",
        "172.18.0.0/16, 172.19.0.1, false",
        "10.0.0.0/255.0.0.0, 10.9.9.9, true",
        "10.0.0.0/0.255.255.255, 10.9.9.9, true",
        "192.168.1.128/25, 192.168.1.127, false",
        "::1, 0:0:0:0:0:0:0:1, true",
        "fd00::/8, fd12::1, true",
        "fd00::/8, fe80::1, false",
        "10.0.0.0/8, ::ffff:10.0.0.1, false",
        "::ffff:10.0.0.1, ::ffff:10.0.0.1, true",
        "10.0.0.0/8, nginx, false",
        "127.0.0.0/8, 127.1, false",
        "10.0.0.0/8, 010.0.0.1, false",
        "10.0.0.0/8, '', false",
    })
    void 주소_포함_여부(String network, String address, boolean expected) {
        assertThat(IpNetwork.parse(network).contains(address)).isEqualTo(expected);
    }

    @ParameterizedTest
    @ValueSource(strings = {
        "", "*", "nginx", "bad", "127.1", "10.0.0", "010.0.0.1", "256.0.0.1", "[::1]",
        "127.0.0.1/8", "10.0.0.0/33", "10.0.0.0/-1", "10.0.0.0/+8", "10.0.0.0/", "10.0.0.0/8/8", "10.0.0.0/255.0.255.0", "fd00::1/8",
        "127.0.0.0/::ffff:ff00", "10.0.0.0/::ff00:0:0",
    })
    void 형식_오류와_호스트_비트_거부(String value) {
        assertThatThrownBy(() -> IpNetwork.parse(value)).isInstanceOf(IllegalArgumentException.class);
    }

    @ParameterizedTest
    @CsvSource({"0.0.0.0/0, true", "::/0, true", "0.0.0.0/1, false", "10.0.0.2, false"})
    void 모든_주소를_포함하는_대역_판별(String network, boolean expected) {
        assertThat(IpNetwork.parse(network).coversEveryAddress()).isEqualTo(expected);
    }
}
