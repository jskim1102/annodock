package ai.deepi.auth.common.config;

/** 환경변수나 키, DB 구조가 잘못되어 시작할 수 없음을 알리는 예외 */
public class InvalidSettingsException extends RuntimeException {

    public InvalidSettingsException(String message) {
        super(message);
    }
}
