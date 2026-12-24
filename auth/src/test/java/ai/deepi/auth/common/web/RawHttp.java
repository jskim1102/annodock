package ai.deepi.auth.common.web;

import java.io.IOException;
import java.net.Socket;
import java.nio.charset.StandardCharsets;

/** 표준 클라이언트가 거부하는 요청을 소켓으로 직접 전송 */
final class RawHttp {

    private RawHttp() {}

    static String send(int port, String... lines) throws IOException {
        try (Socket socket = new Socket("127.0.0.1", port)) {
            String request = String.join("\r\n", lines) + "\r\nHost: localhost\r\nConnection: close\r\n\r\n";
            socket.getOutputStream().write(request.getBytes(StandardCharsets.UTF_8));
            return new String(socket.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
        }
    }
}
