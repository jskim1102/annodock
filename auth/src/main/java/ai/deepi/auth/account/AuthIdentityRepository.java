package ai.deepi.auth.account;

import java.util.List;
import java.util.Optional;
import org.springframework.data.jpa.repository.JpaRepository;

public interface AuthIdentityRepository extends JpaRepository<AuthIdentity, Integer> {

    List<AuthIdentity> findByUserIdOrderById(int userId);

    Optional<AuthIdentity> findByProviderAndProviderUid(String provider, String providerUid);
}
