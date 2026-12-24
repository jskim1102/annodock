package ai.deepi.auth.common.config;

import java.math.BigInteger;
import java.net.InetAddress;
import java.util.Arrays;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/** IP 하나 또는 CIDR 대역. 호스트 이름은 해석하지 않으므로 DNS 조회 없음 */
public record IpNetwork(String text, BigInteger prefix, int hostBits, int addressBits) {

    // InetAddress는 127.1 같은 축약 표기도 허용하므로 네 자리 십진수만 통과시킴
    private static final Pattern IPV4 =
            Pattern.compile("(?:(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)(?:\\.(?!$)|$)){4}");

    static IpNetwork parse(String text) {
        String[] parts = text.split("/", -1);
        byte[] address = parseAddress(parts[0]);
        if (address == null || parts.length > 2) {
            throw new IllegalArgumentException("invalid IP or CIDR");
        }
        int addressBits = address.length * 8;
        int hostBits = addressBits - (parts.length == 1 ? addressBits : prefixLength(parts[1], addressBits));
        BigInteger value = new BigInteger(1, address);
        BigInteger prefix = value.shiftRight(hostBits);
        if (!prefix.shiftLeft(hostBits).equals(value)) {
            throw new IllegalArgumentException("host bits are set");
        }
        return new IpNetwork(text, prefix, hostBits, addressBits);
    }

    private static int prefixLength(String text, int addressBits) {
        if (text.matches("[0-9]{1,3}") && Integer.parseInt(text) <= addressBits) {
            return Integer.parseInt(text);
        }
        // 255.0.0.0 형식의 netmask와 0.255.255.255 형식의 hostmask
        byte[] mask = addressBits == 32 && text.indexOf(':') < 0 ? parseAddress(text) : null;
        if (mask != null) {
            int bits = new BigInteger(mask).intValue();
            for (int candidate : new int[] {bits, ~bits}) {
                int length = Integer.numberOfLeadingZeros(~candidate);
                if (Integer.bitCount(candidate) == length) {
                    return length;
                }
            }
        }
        throw new IllegalArgumentException("invalid prefix length");
    }

    public boolean contains(String address) {
        byte[] bytes = parseAddress(address);
        return bytes != null && bytes.length * 8 == addressBits
                && new BigInteger(1, bytes).shiftRight(hostBits).equals(prefix);
    }

    boolean coversEveryAddress() {
        return hostBits == addressBits;
    }

    private static byte @Nullable [] parseAddress(String text) {
        if (text.indexOf(':') < 0 ? !IPV4.matcher(text).matches() : text.startsWith("[")) {
            return null;
        }
        try {
            byte[] bytes = InetAddress.ofLiteral(text).getAddress();
            if (text.indexOf(':') < 0 || bytes.length == 16) {
                return bytes;
            }
            // Java는 ::ffff:10.0.0.1을 IPv4로 바꾸므로 IPv6 형태로 되돌림
            byte[] mapped = new byte[16];
            Arrays.fill(mapped, 10, 12, (byte) 0xff);
            System.arraycopy(bytes, 0, mapped, 12, 4);
            return mapped;
        } catch (IllegalArgumentException e) {
            return null;
        }
    }
}
