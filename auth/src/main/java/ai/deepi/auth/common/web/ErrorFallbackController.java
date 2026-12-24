package ai.deepi.auth.common.web;

import jakarta.servlet.RequestDispatcher;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.boot.webmvc.error.ErrorController;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/** 컨트롤러에 도달하기 전에 발생한 오류의 응답. 직접 호출하면 없는 경로로 처리 */
@RestController
class ErrorFallbackController implements ErrorController {

    @RequestMapping("/error")
    ResponseEntity<Object> error(HttpServletRequest request) {
        HttpStatus status = request.getAttribute(RequestDispatcher.ERROR_STATUS_CODE) instanceof Integer code
                ? HttpStatus.valueOf(code)
                : HttpStatus.NOT_FOUND;
        return status == HttpStatus.INTERNAL_SERVER_ERROR
                ? ApiExceptionHandler.internalServerError()
                : ApiExceptionHandler.detail(status, status.getReasonPhrase());
    }
}
