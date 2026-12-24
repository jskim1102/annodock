package ai.deepi.auth.common.config;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;

class DatabaseUrlTest {

    @Test
    void v1_4_0_주소를_JDBC_주소로_변환() {
        DatabaseUrl url = DatabaseUrl.parse("postgresql+asyncpg://postgres:secret@postgres:5432/auth");

        assertThat(url.jdbcUrl()).isEqualTo("jdbc:postgresql://postgres:5432/auth?logServerErrorDetail=false");
        assertThat(url.user()).isEqualTo("postgres");
        assertThat(url.password()).isEqualTo("secret");
    }

    @Test
    void 포트_생략시_5432() {
        assertThat(DatabaseUrl.parse("postgresql+asyncpg://u:p@db/auth").jdbcUrl())
                .startsWith("jdbc:postgresql://db:5432/auth?");
    }

    @Test
    void IPv6_주소는_대괄호_유지() {
        assertThat(DatabaseUrl.parse("postgresql+asyncpg://u:p@[::1]:5435/auth").jdbcUrl())
                .startsWith("jdbc:postgresql://[::1]:5435/auth?");
    }

    @ParameterizedTest
    @CsvSource({
        "p%40ss%2Fword, p@ss/word",
        "a+b, a+b",
        "100%sure, 100%sure",
        "${HOME}, ${HOME}",
        "a:b, a:b",
        "a/b, a/b",
        "%ED%95%9C, 한",
        "'', ''",
    })
    void 비밀번호_해석은_v1_4_0과_같음(String raw, String expected) {
        assertThat(DatabaseUrl.parse("postgresql+asyncpg://u:" + raw + "@db/auth").password()).isEqualTo(expected);
    }

    @Test
    void 비밀번호_없는_주소_허용() {
        assertThat(DatabaseUrl.parse("postgresql+asyncpg://u@db/auth").password()).isEmpty();
    }

    @ParameterizedTest
    @CsvSource({
        "disable, disable",
        "allow, allow",
        "prefer, prefer",
        "require, require",
        "verify-ca, verify-ca",
        "verify_ca, verify-ca",
        "verify-full, verify-full",
        "verify_full, verify-full",
        "verify%2Dfull, verify-full",
    })
    void ssl_옵션을_sslmode로_변환(String ssl, String sslmode) {
        assertThat(DatabaseUrl.parse("postgresql+asyncpg://u:p@db/auth?ssl=" + ssl).jdbcUrl())
                .endsWith("&sslmode=" + sslmode);
    }

    @Test
    void 옵션_이름도_디코딩() {
        assertThat(DatabaseUrl.parse("postgresql+asyncpg://u:p@db/auth?%73sl=require").jdbcUrl()).endsWith("&sslmode=require");
    }

    @ParameterizedTest
    @ValueSource(strings = {"0", "1_0"})
    void 드라이버_캐시_크기는_무시(String size) {
        assertThat(DatabaseUrl.parse("postgresql+asyncpg://u:p@db/auth?prepared_statement_cache_size=" + size).jdbcUrl())
                .isEqualTo("jdbc:postgresql://db:5432/auth?logServerErrorDetail=false");
    }

    @ParameterizedTest
    @ValueSource(strings = {
        "ssl=true",
        "ssl=REQUIRE",
        "sslmode=require",
        "prepared_statement_cache_size=many",
        "target_session_attrs=read-write",
        "ssl=verify-full&ssl=disable",
        "ssl=verify-full&%73sl=disable",
    })
    void 지원하지_않는_옵션은_이름을_알리고_거부(String query) {
        assertThatThrownBy(() -> DatabaseUrl.parse("postgresql+asyncpg://u:db-secret@db/auth?" + query))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining(query.substring(0, query.indexOf('=')))
                .hasMessageNotContaining("db-secret");
    }

    @ParameterizedTest
    @ValueSource(strings = {
        "",
        "db-secret",
        "postgresql://u:db-secret@db/auth",
        "mysql+asyncpg://u:db-secret@db/auth",
        "postgresql+asyncpg://u:db-secret@/auth",
        "postgresql+asyncpg://u:db-secret@db",
        "postgresql+asyncpg://db:5432/auth",
        "postgresql+asyncpg://u:db-secret@db:port/auth",
        "postgresql+asyncpg://u:db-secret@db:/auth",
    })
    void 형식_오류는_값을_노출하지_않고_거부(String value) {
        assertThatThrownBy(() -> DatabaseUrl.parse(value))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageNotContaining("db-secret");
    }

    @Test
    void 문자열_표현에_비밀번호_미포함() {
        assertThat(DatabaseUrl.parse("postgresql+asyncpg://u:db-secret@db/auth").toString()).doesNotContain("db-secret");
    }
}
