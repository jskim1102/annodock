package ai.deepi.auth.common.web;

import ai.deepi.auth.common.db.DatabaseErrors;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.util.Map;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.web.HttpMediaTypeNotSupportedException;
import org.springframework.web.HttpRequestMethodNotSupportedException;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.method.HandlerMethod;
import org.springframework.web.servlet.NoHandlerFoundException;
import org.springframework.web.servlet.resource.NoResourceFoundException;

/** 예외를 {"detail": ...} 응답으로 변환 */
@RestControllerAdvice
class ApiExceptionHandler {

    private static final Logger log = LoggerFactory.getLogger(ApiExceptionHandler.class);

    private final ValidationErrors validationErrors;

    ApiExceptionHandler(ValidationErrors validationErrors) {
        this.validationErrors = validationErrors;
    }

    static ResponseEntity<Object> detail(HttpStatus status, Object detail) {
        return ResponseEntity.status(status).body(Map.of("detail", detail));
    }

    static ResponseEntity<Object> internalServerError() {
        return ResponseEntity.internalServerError()
                .contentType(MediaType.parseMediaType("text/plain;charset=utf-8"))
                .body("Internal Server Error");
    }

    @ExceptionHandler
    ResponseEntity<Object> api(ApiException e) {
        return detail(e.status(), e.detail());
    }

    @ExceptionHandler({
        HttpMessageNotReadableException.class,
        MethodArgumentNotValidException.class,
        HttpMediaTypeNotSupportedException.class,
    })
    ResponseEntity<Object> invalidBody(HttpServletRequest request, HandlerMethod handler) {
        try {
            return detail(HttpStatus.UNPROCESSABLE_CONTENT, validationErrors.collect(request, handler));
        } catch (ApiException e) {
            return api(e);
        }
    }

    @ExceptionHandler
    ResponseEntity<Object> methodNotAllowed(HttpRequestMethodNotSupportedException e) {
        return ResponseEntity.status(HttpStatus.METHOD_NOT_ALLOWED)
                .allow(e.getSupportedHttpMethods().toArray(HttpMethod[]::new))
                .body(Map.of("detail", "Method Not Allowed"));
    }

    @ExceptionHandler({NoHandlerFoundException.class, NoResourceFoundException.class})
    ResponseEntity<Object> notFound() {
        return detail(HttpStatus.NOT_FOUND, "Not Found");
    }

    @ExceptionHandler
    ResponseEntity<Object> unhandled(Exception e, HttpServletResponse response) {
        log.error("Unhandled exception\n{}", describe(e));
        // v1.4.0은 처리되지 않은 500에 CORS 헤더와 쿠키를 붙이지 않음
        if (!response.isCommitted()) {
            response.reset();
        }
        return internalServerError();
    }

    private static String describe(Throwable error) {
        StringWriter text = new StringWriter();
        new RedactedException(error).printStackTrace(new PrintWriter(text));
        return text.toString();
    }

    /** 예외 메시지에는 입력값이 들어 있을 수 있으므로 종류, DB 오류 코드, 제약 이름, 호출 위치만 남긴 사본 */
    private static final class RedactedException extends Exception {

        private final String description;

        RedactedException(Throwable source) {
            super(null, source.getCause() == null ? null : new RedactedException(source.getCause()));
            setStackTrace(source.getStackTrace());
            String sqlState = DatabaseErrors.sqlState(source);
            description = source.getClass().getName()
                    + (sqlState == null ? "" : " [SQLState " + sqlState + ", constraint " + DatabaseErrors.constraint(source) + "]");
        }

        @Override
        public String toString() {
            return description;
        }
    }
}
