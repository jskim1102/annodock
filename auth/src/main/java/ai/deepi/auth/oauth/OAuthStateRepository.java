package ai.deepi.auth.oauth;

import org.springframework.data.jpa.repository.JpaRepository;

interface OAuthStateRepository extends JpaRepository<OAuthState, Integer> {}
