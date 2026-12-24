package ai.deepi.auth.oauth;

/** 제공자와 통신하지 못했거나 응답이 비정상. 메시지는 API 응답에 표시됨 */
class ProviderException extends RuntimeException {

    ProviderException(String message) {
        super(message);
    }
}
