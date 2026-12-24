package ai.deepi.auth.account;

import static org.assertj.core.api.Assertions.assertThat;

import ai.deepi.auth.support.ApiClient.Response;
import ai.deepi.auth.support.IntegrationTest;
import ai.deepi.auth.support.TestKeys;
import ai.deepi.auth.jwt.AccessTokenService;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;

class MeApiTest extends IntegrationTest {

    @Autowired
    private AccessTokenService tokens;

    @Test
    void 계정과_연결된_로그인_수단() {
        int id = createAccount("sample", "sample@example.com");
        for (String provider : new String[] {"local", "google"}) {
            db.sql("INSERT INTO auth_identities (user_id, provider, provider_uid) VALUES (?, ?, 'uid')")
                    .params(id, provider).update();
        }

        // 토큰을 발급한 뒤 바뀐 값은 DB 기준
        Response response = me(tokens.issue(id, "old@example.com", null));

        assertThat(response.status()).isEqualTo(200);
        assertThat(response.body()).isEqualTo("{\"id\":" + id
                + ",\"email\":\"sample@example.com\",\"username\":\"sample\",\"identities\":[\"local\",\"google\"]}");
    }

    @Test
    void 없는_값은_생략하지_않고_null() {
        int id = db.sql("INSERT INTO users DEFAULT VALUES RETURNING id").query(Integer.class).single();

        assertThat(me(tokens.issue(id, null, null)).body())
                .isEqualTo("{\"id\":" + id + ",\"email\":null,\"username\":null,\"identities\":[]}");
    }

    @Test
    void 삭제된_계정() {
        Response response = me(tokens.issue(2_000_000_000, null, null));

        assertThat(response.status()).isEqualTo(401);
        assertThat(response.body()).isEqualTo("{\"detail\":\"user not found\"}");
    }

    @ParameterizedTest
    @ValueSource(strings = {"{}", "{\"sub\":\"\"}", "{\"sub\":\"abc\"}", "{\"sub\":\"1.5\"}", "{\"sub\":\"2147483648\"}"})
    void 사용자_번호를_해석할_수_없는_토큰(String payload) {
        Response response = me(TestKeys.sign("{\"alg\":\"RS256\"}", payload));

        assertThat(response.status()).isEqualTo(401);
        assertThat(response.body()).isEqualTo("{\"detail\":\"invalid token\"}");
    }

    private Response me(String token) {
        return api.get("/auth/me", "Authorization", "Bearer " + token);
    }
}
