package ai.deepi.auth.support;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.UncheckedIOException;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;

/** 지정한 확장만 지원한다고 응답하고 받은 줄을 기록하는 SMTP 서버. GreenMail은 지원 확장을 바꿀 수 없음 */
public final class RecordingSmtpServer implements AutoCloseable {

    private final ServerSocket server;
    private final List<String> lines = new CopyOnWriteArrayList<>();

    public RecordingSmtpServer(String extension) {
        try {
            server = new ServerSocket(0, 10, InetAddress.getLoopbackAddress());
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
        Thread.startVirtualThread(() -> {
            while (!server.isClosed()) {
                try (Socket client = server.accept()) {
                    serve(client, extension);
                } catch (IOException e) {
                    // 연결이 끊기면 다음 연결을 기다림
                }
            }
        });
    }

    public int port() {
        return server.getLocalPort();
    }

    public List<String> lines() {
        return List.copyOf(lines);
    }

    private void serve(Socket client, String extension) throws IOException {
        BufferedReader in = new BufferedReader(new InputStreamReader(client.getInputStream(), StandardCharsets.UTF_8));
        reply(client, "220 test");
        boolean data = false;
        for (String line = in.readLine(); line != null; line = in.readLine()) {
            lines.add(line);
            if (data) {
                if (line.equals(".")) {
                    data = false;
                    reply(client, "250 OK");
                }
            } else if (line.startsWith("EHLO")) {
                reply(client, "250-test\r\n250 " + extension);
            } else if (line.equals("DATA")) {
                data = true;
                reply(client, "354 go");
            } else {
                reply(client, "250 OK");
            }
        }
    }

    private static void reply(Socket client, String text) throws IOException {
        client.getOutputStream().write((text + "\r\n").getBytes(StandardCharsets.UTF_8));
    }

    @Override
    public void close() throws IOException {
        server.close();
    }
}
