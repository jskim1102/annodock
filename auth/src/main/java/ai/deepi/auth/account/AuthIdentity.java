package ai.deepi.auth.account;

import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import org.jspecify.annotations.Nullable;

/** 계정에 연결된 로그인 수단. provider는 local, naver, kakao, google, github */
@Entity
@Table(name = "auth_identities")
public class AuthIdentity {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Integer id;

    private Integer userId;

    private String provider;

    private String providerUid;

    // 제공자가 전달한 값. 소유 확인 여부와 무관하므로 참고용으로만 저장
    private String email;

    protected AuthIdentity() {}

    public Integer getUserId() {
        return userId;
    }

    String getProvider() {
        return provider;
    }

    /** 이메일과 비밀번호로 가입한 계정의 로그인 수단 */
    public static AuthIdentity local(int userId, String email) {
        AuthIdentity identity = new AuthIdentity();
        identity.userId = userId;
        identity.provider = "local";
        identity.providerUid = email;
        return identity;
    }

    public static AuthIdentity sns(int userId, String provider, String providerUid, @Nullable String email) {
        AuthIdentity identity = new AuthIdentity();
        identity.userId = userId;
        identity.provider = provider;
        identity.providerUid = providerUid;
        identity.email = email;
        return identity;
    }
}
