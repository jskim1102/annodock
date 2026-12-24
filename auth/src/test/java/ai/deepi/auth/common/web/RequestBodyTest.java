package ai.deepi.auth.common.web;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.support.ApiClient.Response;
import ai.deepi.auth.support.IntegrationTest;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.net.Socket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpRequest.BodyPublishers;
import java.net.http.HttpResponse.BodyHandlers;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import org.hibernate.validator.constraints.CodePointLength;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.context.annotation.Import;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

@Import(RequestBodyTest.ProbeController.class)
class RequestBodyTest extends IntegrationTest {

    record Required(
            @NotNull @CodePointLength(min = 3, max = 6) @Pattern(regexp = "^[^@]+$") String userName,
            @NotNull @CodePointLength(min = 1) String secret,
            String note) {}

    record Optional(String refreshToken) {}

    @RestController
    static class ProbeController {

        @PostMapping("/probe/required")
        Object required(@Valid @RequestBody Required body) {
            return body;
        }

        @PostMapping("/probe/optional")
        Object optional(@Valid @RequestBody(required = false) Optional body) {
            return Map.of("body", body == null ? "none" : String.valueOf(body.refreshToken()));
        }
    }

    @Test
    void 필드_이름은_snake_case이며_null도_출력() {
        Response response = api.post("/probe/required", Map.of("user_name", "alice", "secret", "s", "unknown", 1));

        assertThat(response.status()).isEqualTo(200);
        assertThat(response.body()).isEqualTo("{\"user_name\":\"alice\",\"secret\":\"s\",\"note\":null}");
    }

    @Test
    void 모든_필드의_오류를_선언_순서대로_반환() {
        assertErrors("/probe/required", "{}",
                "missing|body.user_name|Field required",
                "missing|body.secret|Field required");
        assertErrors("/probe/required", "{\"note\":1,\"secret\":null,\"user_name\":12345}",
                "string_type|body.user_name|Input should be a valid string",
                "string_type|body.secret|Input should be a valid string",
                "string_type|body.note|Input should be a valid string");
    }

    @Test
    void 길이와_형식_오류() {
        assertErrors("/probe/required", "{\"user_name\":\"ab\",\"secret\":\"\"}",
                "string_too_short|body.user_name|String should have at least 3 characters",
                "string_too_short|body.secret|String should have at least 1 character");
        assertErrors("/probe/required", "{\"user_name\":\"a@bcdefg\",\"secret\":\"s\"}",
                "string_too_long|body.user_name|String should have at most 6 characters");
        assertErrors("/probe/required", "{\"user_name\":\"a@bc\",\"secret\":\"s\"}",
                "string_pattern_mismatch|body.user_name|String should match pattern '^[^@]+$'");
    }

    @Test
    void 이모지는_한_글자로_계산() {
        assertErrors("/probe/required", "{\"user_name\":\"😀😀\",\"secret\":\"s\"}",
                "string_too_short|body.user_name|String should have at least 3 characters");
        assertThat(api.post("/probe/required", "{\"user_name\":\"😀😀😀😀😀😀\",\"secret\":\"s\"}").status()).isEqualTo(200);
    }

    @Test
    void 같은_키가_반복되면_마지막_값만_사용() {
        Response response = api.post("/probe/required", "{\"user_name\":1,\"secret\":\"s\",\"user_name\":\"alice\"}");

        assertThat(response.status()).isEqualTo(200);
        assertThat(response.body()).contains("\"user_name\":\"alice\"");
        assertErrors("/probe/required", "{\"user_name\":\"alice\",\"secret\":\"s\",\"user_name\":1}",
                "string_type|body.user_name|Input should be a valid string");
    }

    @ParameterizedTest
    @ValueSource(strings = {"true", "1.5", "[]", "{}", "12"})
    void 문자열이_아닌_값은_변환하지_않고_거부(String value) {
        assertErrors("/probe/required", "{\"user_name\":\"alice\",\"secret\":" + value + "}",
                "string_type|body.secret|Input should be a valid string");
    }

    @Test
    void 짝이_없는_서로게이트_거부() {
        String message = "Input should be a valid string, unable to parse raw data as a unicode string";
        assertErrors("/probe/required", "{\"user_name\":\"abc\\ud800\",\"secret\":\"\\udc00\"}",
                "string_unicode|body.user_name|" + message, "string_unicode|body.secret|" + message);
        assertErrors("/probe/optional", "{\"refresh_token\":\"\\ud83d\"}", "string_unicode|body.refresh_token|" + message);
        assertThat(api.post("/probe/optional", "{\"refresh_token\":\"\\ud83d\\ude00\"}").json().get("body").stringValue())
                .isEqualTo("😀");
    }

    @ParameterizedTest
    @ValueSource(strings = {" ", "{\"user_name\":}", "{\"a\":1} x", "{'a':1}", "{\"a\":\"b\",}", "{\"a\":\"\t\"}", "{\"a\":NaN}", "{"})
    void JSON_문법_오류(String body) {
        for (String path : List.of("/probe/required", "/probe/optional")) {
            JsonNode error = errors(api.post(path, body)).get(0);
            assertThat(error.get("type").stringValue()).isEqualTo("json_invalid");
            assertThat(error.at("/loc/0").stringValue()).isEqualTo("body");
            assertThat(error.at("/loc/1").isInt()).isTrue();
            assertThat(error.get("msg").stringValue()).isEqualTo("JSON decode error");
        }
    }

    // 한도는 v1.4.0(Python)의 정수 4300자리와 중첩 약 1000단계
    @Test
    void 사용하지_않는_필드의_큰_값은_무시() {
        for (String value : List.of("1".repeat(4300), "0." + "1".repeat(9000), "1e" + "9".repeat(9000), "[".repeat(900) + "]".repeat(900))) {
            assertThat(api.post("/probe/optional", "{\"extra\":" + value + ",\"refresh_token\":\"a\"}").body())
                    .isEqualTo("{\"body\":\"a\"}");
        }
        assertThat(api.post("/probe/optional", "{\"" + "a".repeat(60_000) + "\":1,\"refresh_token\":\"a\"}").body())
                .isEqualTo("{\"body\":\"a\"}");
    }

    @Test
    void 해석할_수_없을_만큼_큰_값은_400() {
        for (String value : List.of("1".repeat(4301), "[".repeat(1100) + "]".repeat(1100))) {
            Response response = api.post("/probe/optional", "{\"extra\":" + value + "}");

            assertThat(response.status()).isEqualTo(400);
            assertThat(response.body()).isEqualTo("{\"detail\":\"There was an error parsing the body\"}");
        }
    }

    @Test
    void 본문은_64KB까지_허용하고_넘으면_413() {
        String largest = "{\"refresh_token\":\"a\",\"extra\":\"" + "x".repeat(64 * 1024 - 32) + "\"}";
        assertThat(largest).hasSize(64 * 1024);
        assertThat(api.post("/probe/optional", largest).body()).isEqualTo("{\"body\":\"a\"}");

        Response response = api.post("/probe/optional", largest + " ", "Origin", "http://localhost:5176");
        assertThat(response.status()).isEqualTo(413);
        assertThat(response.body()).isEqualTo("{\"detail\":\"Request body too large\"}");
        assertThat(response.header("Content-Type")).isEqualTo("application/json");
        assertThat(response.header("Access-Control-Allow-Origin")).isEqualTo("http://localhost:5176");
    }

    // 8MB는 annodock의 nginx가 허용하는 크기. 다 보내기 전에 서버가 연결을 끊으면 413을 받지 못함
    @Test
    void 본문_8MB를_모두_보낸_뒤에_413을_받음() throws IOException {
        try (Socket socket = new Socket("127.0.0.1", api.port())) {
            socket.setSoTimeout(5000);
            socket.getOutputStream().write(("POST /probe/optional HTTP/1.1\r\nHost: localhost\r\nContent-Length: 8388608\r\n\r\n"
                    + " ".repeat(8 * 1024 * 1024)).getBytes(StandardCharsets.UTF_8));

            assertThat(new String(socket.getInputStream().readNBytes(12), StandardCharsets.UTF_8)).isEqualTo("HTTP/1.1 413");
        }
    }

    // 본문을 모두 읽은 뒤에 크기를 확인하면 큰 요청 몇 건으로 메모리가 부족해짐
    @ParameterizedTest
    @ValueSource(strings = {"Content-Length: 8388608", "Transfer-Encoding: chunked"})
    void 큰_본문은_다_받기_전에_413(String length) throws IOException {
        try (Socket socket = new Socket("127.0.0.1", api.port())) {
            socket.setSoTimeout(5000);
            String part = "10001\r\n" + " ".repeat(0x10001) + "\r\n";
            socket.getOutputStream().write(("POST /probe/optional HTTP/1.1\r\nHost: localhost\r\n" + length + "\r\n\r\n"
                    + (length.endsWith("chunked") ? part : "")).getBytes(StandardCharsets.UTF_8));

            assertThat(new String(socket.getInputStream().readNBytes(12), StandardCharsets.UTF_8)).isEqualTo("HTTP/1.1 413");
        }
    }

    // POST가 아닌 요청의 본문은 사용하지 않으므로 읽지 않아야 함
    @ParameterizedTest
    @CsvSource({"PUT, application/x-www-form-urlencoded", "PATCH, application/x-www-form-urlencoded",
        "DELETE, application/x-www-form-urlencoded", "PUT, multipart/form-data; boundary=b"})
    void POST가_아니면_본문을_읽지_않고_405(String method, String contentType) throws IOException {
        try (Socket socket = new Socket("127.0.0.1", api.port())) {
            socket.setSoTimeout(5000);
            socket.getOutputStream().write((method + " /probe/optional HTTP/1.1\r\nHost: localhost\r\nContent-Type: "
                    + contentType + "\r\nContent-Length: 8388608\r\n\r\n").getBytes(StandardCharsets.UTF_8));

            assertThat(new String(socket.getInputStream().readNBytes(12), StandardCharsets.UTF_8)).isEqualTo("HTTP/1.1 405");
        }
    }

    @Test
    void 길이를_알리지_않은_본문도_64KB를_넘으면_413() throws Exception {
        for (int size : List.of(64 * 1024 + 1, 8 * 1024 * 1024)) {
            byte[] body = " ".repeat(size).getBytes(StandardCharsets.UTF_8);
            // 길이를 모르는 본문은 chunked로 전송됨
            HttpRequest request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + api.port() + "/probe/optional"))
                    .POST(BodyPublishers.ofInputStream(() -> new ByteArrayInputStream(body)))
                    .build();
            try (HttpClient client = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).build()) {
                assertThat(client.send(request, BodyHandlers.ofString()).statusCode()).isEqualTo(413);
            }
        }
    }

    @Test
    void 잘못된_UTF8은_JSON_문법_오류() {
        byte[] body = "{\"user_name\":\"abc\u00ff\",\"secret\":\"s\"}".getBytes(StandardCharsets.ISO_8859_1);

        Response response = api.send("POST", "/probe/required", body, "Content-Type", "application/json");

        assertThat(errors(response).get(0).get("type").stringValue()).isEqualTo("json_invalid");
    }

    @Test
    void 본문이_없거나_null이면_필수_여부에_따라_처리() {
        for (String body : List.of("", "null")) {
            assertErrors("/probe/required", body, "missing|body|Field required");
            assertThat(api.post("/probe/optional", body).json().get("body").stringValue()).isEqualTo("none");
        }
        assertThat(api.send("POST", "/probe/optional", null).json().get("body").stringValue()).isEqualTo("none");
        assertThat(api.post("/probe/optional", "", "Content-Type", "text/plain").status()).isEqualTo(200);
    }

    @Test
    void 객체가_아닌_본문() {
        for (String body : List.of("[]", "\"text\"", "1")) {
            for (String path : List.of("/probe/required", "/probe/optional")) {
                assertErrors(path, body,
                        "model_attributes_type|body|Input should be a valid dictionary or object to extract fields from");
            }
        }
    }

    @ParameterizedTest
    @CsvSource(nullValues = "none", value = {
        "none, 200",
        "application/json, 200",
        "APPLICATION/JSON, 200",
        "application/json; charset=utf-8, 200",
        "application/json; charset=bogus, 200",
        "application/vnd.api+json, 200",
        "text/plain, 422",
        "application/x-www-form-urlencoded, 422",
        "application/octet-stream, 422",
        "bad, 422",
    })
    void Content_Type별_처리(String contentType, int status) {
        byte[] body = "{\"user_name\":\"alice\",\"secret\":\"s\"}".getBytes(StandardCharsets.UTF_8);

        Response response = contentType == null
                ? api.send("POST", "/probe/required", body)
                : api.send("POST", "/probe/required", body, "Content-Type", contentType);

        assertThat(response.status()).isEqualTo(status);
        if (status == 422) {
            assertThat(errors(response).get(0).get("type").stringValue()).isEqualTo("model_attributes_type");
        }
    }

    @Test
    void 바이트_순서_표시와_중복_필드_허용() {
        assertThat(api.post("/probe/optional", "\ufeff{\"refresh_token\":\"a\",\"refresh_token\":\"b\"}").json().get("body").stringValue())
                .isEqualTo("b");
    }

    private void assertErrors(String path, String body, String... expected) {
        assertThat(errors(api.post(path, body)).valueStream().map(error -> {
            assertThat(error.properties()).extracting(Map.Entry::getKey).containsExactly("type", "loc", "msg");
            return error.get("type").stringValue()
                    + "|" + String.join(".", error.get("loc").valueStream().map(JsonNode::stringValue).toList())
                    + "|" + error.get("msg").stringValue();
        })).containsExactly(expected);
    }

    private static JsonNode errors(Response response) {
        assertThat(response.status()).isEqualTo(422);
        return response.json().get("detail");
    }
}
