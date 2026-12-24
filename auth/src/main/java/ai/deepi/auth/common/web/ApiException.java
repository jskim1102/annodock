package ai.deepi.auth.common.web;

import org.springframework.http.HttpStatus;

/** 응답 본문의 detail에 담을 오류. ProblemDetail은 detail에 문자열만 담을 수 있어 사용하지 않음 */
public class ApiException extends RuntimeException {

    private record CodedDetail(String code, String message) {}

    private final HttpStatus status;
    private final transient Object detail;

    public ApiException(HttpStatus status, Object detail) {
        super(status.toString());
        this.status = status;
        this.detail = detail;
    }

    public ApiException(HttpStatus status, String code, String message) {
        this(status, new CodedDetail(code, message));
    }

    HttpStatus status() {
        return status;
    }

    Object detail() {
        return detail;
    }
}
