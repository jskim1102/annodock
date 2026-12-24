package ai.deepi.auth.common.config;

import com.zaxxer.hikari.HikariConfig;
import com.zaxxer.hikari.HikariDataSource;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
class DataSourceConfig {

    // 연결 수와 대기 시간은 v1.4.0의 SQLAlchemy 기본값(상시 5개, 최대 15개, 30초)과 같음
    @Bean
    HikariDataSource dataSource(AuthSettings settings) {
        HikariConfig config = new HikariConfig();
        config.setJdbcUrl(settings.databaseUrl().jdbcUrl());
        config.setUsername(settings.databaseUrl().user());
        config.setPassword(settings.databaseUrl().password());
        config.setMinimumIdle(5);
        config.setMaximumPoolSize(15);
        config.setConnectionTimeout(30_000);
        return new HikariDataSource(config);
    }
}
