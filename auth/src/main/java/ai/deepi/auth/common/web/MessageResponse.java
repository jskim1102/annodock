package ai.deepi.auth.common.web;

/** 계정이 있는지 알리지 않기 위해 결과와 관계없이 같은 문구를 보내는 응답 */
public record MessageResponse(String message) {}
