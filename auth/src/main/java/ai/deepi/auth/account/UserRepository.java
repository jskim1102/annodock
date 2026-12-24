package ai.deepi.auth.account;

import java.util.Optional;
import org.springframework.data.jpa.repository.JpaRepository;

public interface UserRepository extends JpaRepository<User, Integer> {

    boolean existsByEmailOrUsername(String email, String username);

    <T> Optional<T> findByEmail(String email, Class<T> type);

    <T> Optional<T> findByUsername(String username, Class<T> type);

    /** 로그인과 재설정에서 입력한 값으로 조회. 아이디에는 '@'를 쓸 수 없으므로 '@'가 있으면 이메일 */
    default <T> Optional<T> findByIdentifier(String identifier, Class<T> type) {
        // NUL이 든 값으로 조회하면 DB 오류가 발생하므로 계정이 없는 것으로 처리
        if (identifier.indexOf('\0') >= 0) {
            return Optional.empty();
        }
        return identifier.contains("@") ? findByEmail(identifier, type) : findByUsername(identifier, type);
    }
}
