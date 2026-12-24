package ai.deepi.auth.oauth;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import tools.jackson.databind.json.JsonMapper;

class ProfileParserTest {

    private static SnsProfile parse(Provider provider, String json) {
        return ProfileParser.parse(provider, new JsonMapper().readTree(json));
    }

    // 기대값은 v1.4.0의 _normalize_userinfo의 실행 결과
    @ParameterizedTest
    @CsvSource(delimiter = '|', quoteCharacter = '`', nullValues = "-", textBlock = """
            GOOGLE | {"sub":"g-1","email":"a@e.com","email_verified":true,"name":"이름"}               | g-1 | a@e.com | a@e.com | -
            GOOGLE | {"sub":5,"email_verified":true}                                                  | 5   | -       | -       | -
            GOOGLE | {"sub":"g-1","email":"","email_verified":true}                                   | g-1 | ``      | -       | -
            KAKAO  | {"id":12345678901,"kakao_account":{"email":"k@e.com","is_email_valid":true,"is_email_verified":true}} | 12345678901 | k@e.com | k@e.com | -
            KAKAO  | {"id":1,"kakao_account":{"email":"k@e.com","is_email_valid":false,"is_email_verified":true}} | 1 | k@e.com | - | -
            KAKAO  | {"id":1,"kakao_account":{"email":"k@e.com","is_email_valid":true,"is_email_verified":false}} | 1 | k@e.com | - | -
            KAKAO  | {"id":1,"kakao_account":{"email":"k@e.com","is_email_verified":true}}             | 1   | k@e.com | -       | -
            KAKAO  | {"id":1,"kakao_account":{"email":"k@e.com","is_email_valid":true}}                | 1   | k@e.com | -       | -
            KAKAO  | {"id":1,"kakao_account":{"profile":{"nickname":" 길동 "}}}                         | 1   | -       | -       | 길동
            KAKAO  | {"id":1,"kakao_account":{"profile":{"nickname":" "}}}                             | 1   | -       | -       | -
            KAKAO  | {"id":1,"kakao_account":{"profile":{"nickname":5}}}                               | 1   | -       | -       | -
            KAKAO  | {"id":1,"kakao_account":{"profile":null}}                                         | 1   | -       | -       | -
            KAKAO  | {"id":"x","kakao_account":null}                                                   | x   | -       | -       | -
            KAKAO  | {"id":1}                                                                          | 1   | -       | -       | -
            NAVER  | {"resultcode":"00","response":{"id":"n","email":"user@naver.com","nickname":"별명","name":"이름"}} | n | user@naver.com | - | user
            NAVER  | {"resultcode":null,"response":{"id":"n","email":" ab@NAVER.com "}}                | n   | ` ab@NAVER.com ` | - | ab
            NAVER  | {"response":{"id":"n","email":"a@b@naver.com"}}                                   | n   | a@b@naver.com | - | a@b
            NAVER  | {"response":{"id":"n","email":"@naver.com","nickname":" \\u00a0별명 ","name":"이름"}} | n | @naver.com | -    | 별명
            NAVER  | {"response":{"id":"n","email":"user@e.com","nickname":" ","name":" 이름 "}}        | n   | user@e.com | -    | 이름
            NAVER  | {"response":{"id":"n","email":"user@xnaver.com","nickname":1}}                    | n   | user@xnaver.com | - | -
            GITHUB | {"id":583231,"login":"octocat","email":"public@e.com","emails":[]}                | 583231 | -    | -       | octocat
            GITHUB | {"id":1,"login":" ","emails":[1,{"email":"x@e.com"},{"primary":true,"email":"p@e.com","verified":true},{"primary":true,"email":"q@e.com"}]} | 1 | p@e.com | p@e.com | -
            GITHUB | {"id":1,"emails":[{"primary":true,"email":"p@e.com","verified":false}]}           | 1   | p@e.com | -       | -
            GITHUB | {"id":1,"emails":[{"primary":false,"email":"p@e.com","verified":true}]}           | 1   | -       | -       | -
            """)
    void 제공자별_프로필_변환(Provider provider, String json, String uid, String email, String verifiedEmail, String hint) {
        SnsProfile profile = parse(provider, json);

        assertThat(profile.providerUid()).isEqualTo(uid);
        assertThat(profile.email()).isEqualTo(email);
        assertThat(profile.verifiedEmail()).isEqualTo(verifiedEmail);
        assertThat(profile.usernameHint()).isEqualTo(hint);
    }

    // 문자열 "false"를 참으로 판정하면 남의 이메일로 계정이 연결됨
    @ParameterizedTest
    @CsvSource(quoteCharacter = '`', value = {
        "true, true", "1, true", "1.0, true", "\"true\", true", "\"True\", true", "\"TRUE\", true", "\"1\", true",
        "false, false", "0, false", "2, false", "null, false", "\"false\", false", "\"yes\", false", "\"tRUE\", false",
        "\"\", false"})
    void 이메일이_확인되었다는_명시적인_값만_인정(String value, boolean verified) {
        SnsProfile profile = parse(Provider.GOOGLE, "{\"sub\":\"g\",\"email\":\"a@e.com\",\"email_verified\":" + value + "}");

        assertThat(profile.verifiedEmail()).isEqualTo(verified ? "a@e.com" : null);
    }

    @ParameterizedTest
    @CsvSource(delimiter = '|', quoteCharacter = '`', textBlock = """
            GOOGLE | {}                                                   | google userinfo missing sub
            GOOGLE | {"sub":""}                                           | google userinfo missing sub
            GOOGLE | {"sub":null}                                         | google userinfo missing sub
            KAKAO  | {"id":0}                                             | kakao userinfo missing id
            NAVER  | {"resultcode":"00"}                                  | naver userinfo missing response.id
            NAVER  | {"response":{}}                                      | naver userinfo missing response.id
            NAVER  | {"resultcode":"024","message":"user cancelled"}      | naver auth failed: user cancelled
            NAVER  | {"resultcode":"024","message":"","response":{"id":"n"}} | naver auth failed: 024
            NAVER  | {"resultcode":24}                                    | naver auth failed: 24
            GITHUB | {"login":"octocat"}                                  | github userinfo missing id
            """)
    void 사용자_번호가_없거나_제공자가_오류를_알리면_거부(Provider provider, String json, String message) {
        assertRejected(provider, json, message);
    }

    // v1.4.0은 500
    @ParameterizedTest
    @CsvSource(delimiter = '|', quoteCharacter = '`', textBlock = """
            GOOGLE | []
            GOOGLE | "text"
            GOOGLE | null
            GOOGLE | {"sub":{"a":1}}
            GOOGLE | {"sub":true}
            GOOGLE | {"sub":1.5}
            GOOGLE | {"sub":"g","email":5}
            GOOGLE | {"sub":"g\\u0000"}
            GOOGLE | {"sub":"g","email":"a@e.com","email_verified":["true"]}
            GOOGLE | {"sub":"g","email":"a\\ud800@e.com"}
            KAKAO  | {"id":1,"kakao_account":"text"}
            KAKAO  | {"id":1,"kakao_account":{"profile":["x"]}}
            KAKAO  | {"id":1,"kakao_account":{"profile":{"nickname":"길\\u0000동"}}}
            NAVER  | {"response":["x"]}
            GITHUB | {"id":1,"emails":[{"primary":true,"email":["x"]}]}
            """)
    void 자료형이_예상과_다르거나_저장할_수_없는_문자가_있으면_거부(Provider provider, String json) {
        assertRejected(provider, json, provider.key() + " userinfo has unexpected format");
    }

    @ParameterizedTest
    @ValueSource(strings = {"naver", "kakao", "google", "github"})
    void 제공자_이름(String name) {
        assertThat(Provider.find(name).orElseThrow().key()).isEqualTo(name);
        assertThat(Provider.find(name.toUpperCase())).isEmpty();
    }

    private static void assertRejected(Provider provider, String json, String message) {
        assertThatThrownBy(() -> parse(provider, json)).isInstanceOf(ProviderException.class).hasMessage(message);
    }
}
