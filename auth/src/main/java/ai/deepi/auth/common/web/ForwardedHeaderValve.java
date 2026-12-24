package ai.deepi.auth.common.web;

import ai.deepi.auth.common.config.IpNetwork;
import jakarta.servlet.ServletException;
import java.io.IOException;
import java.util.Collections;
import java.util.List;
import org.apache.catalina.connector.Request;
import org.apache.catalina.connector.Response;
import org.apache.catalina.valves.ValveBase;
import org.jspecify.annotations.Nullable;

/**
 * 신뢰하는 프록시가 전달한 클라이언트 IP와 scheme 적용. 규칙은 uvicorn과 같음.
 * Tomcat의 RemoteIpValve는 호스트 이름을 DNS로 조회하고 127.1 같은 축약 표기를 신뢰하므로 사용하지 않음
 */
class ForwardedHeaderValve extends ValveBase {

    private final List<IpNetwork> trustedProxies;

    ForwardedHeaderValve(List<IpNetwork> trustedProxies) {
        super(true);
        this.trustedProxies = trustedProxies;
    }

    @Override
    public void invoke(Request request, Response response) throws IOException, ServletException {
        if (isTrusted(request.getRemoteAddr())) {
            String proto = lastHeader(request, "X-Forwarded-Proto");
            if (proto != null && (proto.strip().equals("http") || proto.strip().equals("https"))) {
                request.getCoyoteRequest().scheme().setString(proto.strip());
            }
            String forwardedFor = lastHeader(request, "X-Forwarded-For");
            String client = forwardedFor == null ? "" : clientAddress(forwardedFor);
            if (!client.isEmpty()) {
                request.setRemoteAddr(client);
                request.setRemoteHost(client);
            }
        }
        getNext().invoke(request, response);
    }

    // 프록시는 오른쪽에 주소를 덧붙이므로 오른쪽부터 신뢰하지 않는 첫 주소를 선택
    private String clientAddress(String forwardedFor) {
        List<String> addresses = List.of(forwardedFor.split(",", -1));
        return addresses.reversed().stream()
                .map(String::strip)
                .filter(address -> !isTrusted(address))
                .findFirst()
                .orElseGet(() -> addresses.getFirst().strip());
    }

    private boolean isTrusted(String address) {
        return trustedProxies.stream().anyMatch(network -> network.contains(address));
    }

    private static @Nullable String lastHeader(Request request, String name) {
        List<String> values = Collections.list(request.getHeaders(name));
        return values.isEmpty() ? null : values.getLast();
    }
}
