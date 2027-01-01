package io.logpulse;

import static io.logpulse.Domain.*;
import static org.junit.jupiter.api.Assertions.*;

import com.zaxxer.hikari.HikariConfig;
import com.zaxxer.hikari.HikariDataSource;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.time.Clock;
import java.time.Instant;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;

class BlindInboxSourceTest {
    private static void publish(Path feed, Instant at, String message) throws IOException {
        UUID id = UUID.randomUUID();
        String b64 = Base64.getEncoder().encodeToString(message.getBytes(StandardCharsets.UTF_8));
        String content = at.toString() + "\n" + b64 + "\n";
        Path tmp = feed.resolve(id + ".tmp");
        Path dst = feed.resolve(id + ".evt");
        Files.writeString(tmp, content, StandardCharsets.US_ASCII);
        Files.move(tmp, dst, StandardCopyOption.ATOMIC_MOVE);
    }

    private static HikariDataSource openH2(Path dir) {
        HikariConfig cfg = new HikariConfig();
        cfg.setJdbcUrl("jdbc:h2:file:" + dir.resolve("incidents").toAbsolutePath().toString().replace('\\', '/')
                + ";DB_CLOSE_ON_EXIT=FALSE;TRACE_LEVEL_FILE=0;WRITE_DELAY=0");
        var ds = new HikariDataSource(cfg);
        new ResourceDatabasePopulator(new ClassPathResource("schema.sql")).execute(ds);
        return ds;
    }

    @Test
    void freshBaselineIgnoresPreExistingAndIngestsNewWithoutDuplicatesAndSurvivesRestart(@TempDir Path tmp) throws Exception {
        Path feed = Files.createDirectory(tmp.resolve("feed"));
        Path h2Dir = Files.createDirectory(tmp.resolve("state"));

        // Pre-existing file before startup must be ignored on fresh start
        publish(feed, Instant.parse("2026-12-18T10:00:00Z"), "ORA-20001: pre-existing stale event " + UUID.randomUUID());
        // Atomic temporary file must never be consumed
        Files.writeString(feed.resolve("in-progress.tmp"), "partial", StandardCharsets.US_ASCII);

        try (var ds = openH2(h2Dir)) {
            var jdbc = new JdbcTemplate(ds);
            var query = new IncidentQuery(jdbc);
            var store = new IncidentStore(jdbc, query, new DataSourceTransactionManager(ds), Clock.systemUTC());
            var source = new BlindInboxSource(feed, false);
            source.bindStore(jdbc);
            var collector = new Collector(source, store, query, 2000);
            assertEquals(2L, collector.pollIntervalSeconds());

            // Startup establishes baseline before ready
            collector.run(null);
            assertEquals(0, query.totals(source.scope()).total());
            assertTrue(query.incidents(source.scope()).isEmpty());
            assertTrue(query.candidates(source.scope()).isEmpty());

            // Publish fresh randomized unknown messages:
            // 1) Two identical same-second occurrences
            Instant t1 = Instant.parse("2026-12-18T10:05:10Z");
            String msgA = "ORA-20001: Synthetic alpha fault " + UUID.randomUUID();
            publish(feed, t1, msgA);
            publish(feed, t1, msgA);
            // 2) Different message with equal leading Oracle code
            String msgB = "ORA-20001: Synthetic beta fault " + UUID.randomUUID();
            publish(feed, Instant.parse("2026-12-18T10:05:15Z"), msgB);

            assertTrue(collector.poll(Trigger.SCHEDULED));
            assertEquals(3, query.totals(source.scope()).total());
            var candidates = query.candidates(source.scope());
            assertEquals(2, candidates.size(), "Identical unknown messages group; different messages with equal ORA-20001 stay separate");
            assertEquals(Set.of(1, 2), Set.of(candidates.get(0).occurrences(), candidates.get(1).occurrences()));

            // Two further polls with no new input must create zero duplicates
            assertTrue(collector.poll(Trigger.SCHEDULED));
            assertEquals(0, query.poll(source.scope()).added());
            assertTrue(collector.poll(Trigger.SCHEDULED));
            assertEquals(0, query.poll(source.scope()).added());
            assertEquals(3, query.totals(source.scope()).total());
        }

        // Safe restart with explicit resume preserves record identity and baseline
        try (var ds = openH2(h2Dir)) {
            var jdbc = new JdbcTemplate(ds);
            var query = new IncidentQuery(jdbc);
            var store = new IncidentStore(jdbc, query, new DataSourceTransactionManager(ds), Clock.systemUTC());
            var resumed = new BlindInboxSource(feed, true);
            resumed.bindStore(jdbc);
            var collector = new Collector(resumed, store, query, 2000);
            collector.run(null);
            assertEquals(0, query.poll(resumed.scope()).added());
            assertEquals(3, query.totals(resumed.scope()).total());

            // New event after restart is captured once
            publish(feed, Instant.parse("2026-12-18T10:06:00Z"), "Unfamiliar bare message " + UUID.randomUUID());
            assertTrue(collector.poll(Trigger.SCHEDULED));
            assertEquals(1, query.poll(resumed.scope()).added());
            assertEquals(4, query.totals(resumed.scope()).total());
            assertEquals(3, query.candidates(resumed.scope()).size());
        }
    }

    @Test
    void rejectsMalformedOversizedAndBadFilenameEvents(@TempDir Path tmp) throws Exception {
        Path badName = Files.createDirectory(tmp.resolve("badname"));
        Files.writeString(badName.resolve("not-a-uuid.evt"), "2026-12-18T10:00:00Z\naGVsbG8=\n");
        assertThrows(IOException.class, () -> BlindInboxSource.snapshot(badName));

        Path oversized = Files.createDirectory(tmp.resolve("oversized"));
        Files.writeString(oversized.resolve(UUID.randomUUID() + ".evt"),
                "2026-12-18T10:00:00Z\n" + "A".repeat(6100) + "\n");
        assertThrows(IOException.class, () -> BlindInboxSource.snapshot(oversized));

        Path badB64 = Files.createDirectory(tmp.resolve("badb64"));
        Files.writeString(badB64.resolve(UUID.randomUUID() + ".evt"),
                "2026-12-18T10:00:00Z\nnot!valid!base64\n");
        assertThrows(IOException.class, () -> BlindInboxSource.snapshot(badB64));
    }

    @Test
    void connectedModeNeverInheritsShortLabPollInterval(@TempDir Path tmp) {
        try (var ds = openH2(tmp)) {
            var jdbc = new JdbcTemplate(ds);
            var query = new IncidentQuery(jdbc);
            var store = new IncidentStore(jdbc, query, new DataSourceTransactionManager(ds), Clock.systemUTC());
            LogSource connected = SourceConfiguration.connected(Map.<String, String>of()::get);
            var collector = new Collector(connected, store, query, 2000);
            assertEquals(300L, collector.pollIntervalSeconds(), "CONNECTED mode must enforce >= 300s poll floor");
        }
    }
}
