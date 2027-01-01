package io.logpulse;

import com.zaxxer.hikari.HikariConfig;
import com.zaxxer.hikari.HikariDataSource;
import java.nio.file.Path;
import java.time.Clock;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.autoconfigure.security.servlet.UserDetailsServiceAutoConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.scheduling.annotation.EnableScheduling;

@EnableScheduling
@SpringBootApplication(exclude = UserDetailsServiceAutoConfiguration.class)
public class LogPulseApplication {
    public static void main(String[] args) {
        SpringApplication.run(LogPulseApplication.class, args);
    }

    @Bean
    Clock clock() {
        return Clock.systemUTC();
    }

    // Never let Spring's schema initializer target a configured Premia connection.
    @Bean(destroyMethod = "close")
    HikariDataSource localStore(@Value("${logpulse.state-dir:./private}") Path directory) {
        String file = directory.toAbsolutePath().normalize().resolve("incidents").toString();
        if (file.contains(";") || file.startsWith("\\\\")) {
            throw new IllegalArgumentException("A local state directory is required");
        }
        HikariConfig pool = new HikariConfig();
        // Flush the checkpoint and the outbox claim on commit, before a sender can be invoked.
        pool.setJdbcUrl("jdbc:h2:file:" + file.replace('\\', '/')
                + ";DB_CLOSE_ON_EXIT=FALSE;TRACE_LEVEL_FILE=0;WRITE_DELAY=0");
        pool.setMaximumPoolSize(4);
        pool.setMinimumIdle(1);
        return new HikariDataSource(pool);
    }
}
