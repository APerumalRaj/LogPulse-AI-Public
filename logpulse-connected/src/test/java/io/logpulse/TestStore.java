package io.logpulse;

import com.zaxxer.hikari.HikariDataSource;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;

final class TestStore implements AutoCloseable {
    final HikariDataSource data;
    final JdbcTemplate jdbc;
    final IncidentStore store;
    final IncidentQuery query;
    final TestClock clock = new TestClock();

    TestStore(Path state) {
        data = new LogPulseApplication().localStore(state);
        new ResourceDatabasePopulator(new ClassPathResource("schema.sql")).execute(data);
        jdbc = new JdbcTemplate(data);
        query = new IncidentQuery(jdbc);
        store = new IncidentStore(jdbc, query, new DataSourceTransactionManager(data), clock);
    }

    Collector collector(LogSource source) { return new Collector(source, store, query); }
    @Override public void close() { data.close(); }

    static class TestClock extends Clock {
        Instant now = Instant.parse("2026-01-01T00:00:00Z");
        void advance(Duration duration) { now = now.plus(duration); }
        @Override public Instant instant() { return now; }
        @Override public ZoneId getZone() { return ZoneOffset.UTC; }
        @Override public Clock withZone(ZoneId zone) { return Clock.fixed(now, zone); }
    }
}
