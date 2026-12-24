package ai.deepi.auth.common.web;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ReadListener;
import jakarta.servlet.ServletException;
import jakarta.servlet.ServletInputStream;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;
import jakarta.servlet.http.HttpServletResponse;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.Enumeration;
import java.util.List;
import java.util.Locale;
import org.springframework.core.annotation.Order;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

/** POST 본문을 보관하여 오류 수집과 한도 판정에서 다시 읽을 수 있게 하고, Content-Type을 FastAPI와 같게 해석 */
@Component
@Order(JsonBodyFilter.ORDER)
public class JsonBodyFilter extends OncePerRequestFilter {

    static final int ORDER = AuthCorsFilter.ORDER + 50;

    // 요청 한도보다 먼저 본문을 읽으므로 크기를 제한하지 않으면 로그인 없이도 메모리를 소진시킬 수 있음
    private static final int MAX_BODY_BYTES = 64 * 1024;
    private static final byte[] TOO_LARGE = "{\"detail\":\"Request body too large\"}".getBytes(StandardCharsets.UTF_8);

    private static final String BODY = JsonBodyFilter.class.getName() + ".BODY";
    private static final String IS_JSON = JsonBodyFilter.class.getName() + ".IS_JSON";

    public static byte[] body(HttpServletRequest request) {
        return (byte[]) request.getAttribute(BODY);
    }

    public static boolean isJson(HttpServletRequest request) {
        return (boolean) request.getAttribute(IS_JSON);
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        return !request.getMethod().equals("POST");
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        byte[] body = request.getContentLengthLong() > MAX_BODY_BYTES
                ? null
                : request.getInputStream().readNBytes(MAX_BODY_BYTES + 1);
        if (body == null || body.length > MAX_BODY_BYTES) {
            response.setStatus(HttpStatus.CONTENT_TOO_LARGE.value());
            response.setContentType(MediaType.APPLICATION_JSON_VALUE);
            response.getOutputStream().write(TOO_LARGE);
            return;
        }
        boolean isJson = isJson(request.getContentType());
        request.setAttribute(BODY, body);
        request.setAttribute(IS_JSON, isJson);
        // 본문이 비어 있으면 Content-Type을 보지 않음. 본문이 선택인 API가 정상 처리됨
        chain.doFilter(new BufferedRequest(request, body, isJson || body.length == 0), response);
    }

    private static boolean isJson(String contentType) {
        return contentType == null || contentType.isEmpty()
                || contentType.split(";", 2)[0].strip().toLowerCase(Locale.ROOT).matches("application/([^/]*\\+)?json");
    }

    private static final class BufferedRequest extends HttpServletRequestWrapper {

        private final byte[] body;
        private final boolean json;

        BufferedRequest(HttpServletRequest request, byte[] body, boolean json) {
            super(request);
            this.body = body;
            this.json = json;
        }

        @Override
        public ServletInputStream getInputStream() {
            ByteArrayInputStream input = new ByteArrayInputStream(body);
            return new ServletInputStream() {
                @Override
                public int read() {
                    return input.read();
                }

                @Override
                public int read(byte[] target, int offset, int length) {
                    return input.read(target, offset, length);
                }

                @Override
                public boolean isFinished() {
                    return input.available() == 0;
                }

                @Override
                public boolean isReady() {
                    return true;
                }

                @Override
                public void setReadListener(ReadListener listener) {
                    throw new UnsupportedOperationException();
                }
            };
        }

        @Override
        public String getContentType() {
            return json ? MediaType.APPLICATION_JSON_VALUE : super.getContentType();
        }

        // Spring은 getContentType()이 아니라 헤더에서 Content-Type을 읽음
        @Override
        public String getHeader(String name) {
            return HttpHeaders.CONTENT_TYPE.equalsIgnoreCase(name) ? getContentType() : super.getHeader(name);
        }

        @Override
        public Enumeration<String> getHeaders(String name) {
            return json && HttpHeaders.CONTENT_TYPE.equalsIgnoreCase(name)
                    ? Collections.enumeration(List.of(MediaType.APPLICATION_JSON_VALUE))
                    : super.getHeaders(name);
        }
    }
}
