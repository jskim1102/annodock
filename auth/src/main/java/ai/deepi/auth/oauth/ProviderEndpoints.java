package ai.deepi.auth.oauth;

import java.net.URI;
import java.util.Map;
import org.springframework.boot.context.properties.ConfigurationProperties;

/** 제공자의 주소. 값은 application.yml에 있음 */
@ConfigurationProperties("auth")
record ProviderEndpoints(Map<Provider, Endpoint> providers) {

    record Endpoint(URI authorizeUrl, URI tokenUrl, URI userUrl) {}

    Endpoint of(Provider provider) {
        return providers.get(provider);
    }
}
