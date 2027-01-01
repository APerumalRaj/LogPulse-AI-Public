package io.logpulse;

import static io.logpulse.Domain.*;
import static org.awaitility.Awaitility.await;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.file.Path;
import java.time.Duration;
import java.time.LocalDateTime;
import java.util.List;
import java.util.stream.Stream;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;

/** Real file-backed H2, collector, investigation store and executor. No real provider, credentials or Oracle driver. */
final class InvestigationLab implements AutoCloseable {
    static final ObjectMapper JSON = new ObjectMapper().findAndRegisterModules();
    static final LocalDateTime AT = LocalDateTime.parse("2026-01-01T00:00");
    static final String PREMIUM = "ORA-06502 01-20048214 01-20039015 Premium details not found";
    final TestStore db;
    final LogSource source;
    final Domain.Scope scope;
    final EvidencePolicy policy;
    final CaseEvidence evidence;
    final InvestigationStore history;
    final InvestigationJobs jobs;
    final Collector collector;
    final DashboardController dashboard;

    InvestigationLab(Path directory, LogSource source, GeminiClient.Transport transport) {
        this(directory, source, transport, true);
    }

    InvestigationLab(Path directory, LogSource source, GeminiClient.Transport transport, boolean approved) {
        this.source = source;
        this.scope = source.scope();
        db = new TestStore(directory);
        var packages = new PackageReview(source, db.clock, directory, true, "FIXTURE", "R1", "EDITION", "BUILD1");
        policy = new EvidencePolicy(db.jdbc, directory, true);
        evidence = new CaseEvidence(source, db.jdbc, db.store, policy,
                new TriageRules(db.jdbc), packages, directory, true);
        history = new InvestigationStore(source, db.jdbc, db.query, db.store, evidence, db.clock,
                new DataSourceTransactionManager(db.data), JSON);
        var client = new GeminiClient(transport);
        var model = new InvestigationModel(client, source, approved);
        jobs = new InvestigationJobs(source, history, db.query, evidence, model, db.clock, "TEST_REVIEWER");
        collector = db.collector(source);
        collector.investigations(jobs);
        dashboard = new DashboardController(source, collector, db.query, db.store, new ExplanationService(client, db.jdbc, db.clock),
                policy, new NotificationService(db.jdbc, db.query, db.clock), db.clock, jobs,
                new InvestigationView(history, jobs, evidence, db.jdbc, source));
    }

    static OracleSource connected(String alias) {
        return new OracleSource(new Scope(Mode.CONNECTED, "UAT", alias), new byte[32],
                () -> { throw new AssertionError("Unexpected JDBC access"); }, c -> AT, false);
    }

    Event event(int second, String identity, String text) {
        boolean connected = scope.mode() == Mode.CONNECTED;
        return EventParser.parse(scope, AT.plusSeconds(second), connected ? null : identity, connected ? identity : null,
                text, "MASKED_" + second);
    }

    void insert(Event... events) {
        db.store.accept(scope, Trigger.MANUAL, new Batch(AT, AT.plusMinutes(5), List.of(events),
                Quality.COMPLETE, events.length, "", "TEST_KEY"));
    }

    long premium() { return db.query.incidents(scope).get(0).id(); }
    void idle() {
        await().atMost(Duration.ofSeconds(8)).until(() ->
                Stream.concat(db.query.incidents(scope).stream(), db.query.candidates(scope).stream())
                        .noneMatch(i -> {
                            var head = history.head(i.id());
                            return head != null && jobs.pending(i.id(), head.revision());
                        }));
    }

    @Override public void close() {
        jobs.close();
        db.close();
    }
}
