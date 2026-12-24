package ai.deepi.auth.oauth;

import org.springframework.data.jpa.repository.JpaRepository;

interface OAuthCodeRepository extends JpaRepository<OAuthCode, Integer> {}
