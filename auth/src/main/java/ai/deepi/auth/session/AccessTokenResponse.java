package ai.deepi.auth.session;

/** 로그인과 갱신의 응답. refresh token은 본문에 넣지 않고 쿠키로만 전달 */
public record AccessTokenResponse(String accessToken) {}
