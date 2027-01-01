package io.logpulse;

import static logpulse.triage.Triage.*;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.logpulse.CaseEvidence.Snapshot;
import io.logpulse.InvestigationModel.Stage;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Clock;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.util.*;
import logpulse.triage.Triage;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/** One mutable pointer per scoped episode. Only inserts are allowed into the immutable review history. */
@Component
final class InvestigationStore {
    enum Kind { INITIAL, RETRY, PACKAGE, INAIA, EDIT }
    enum Part { RCA, EMAIL, JIRA }
    enum Edit {
        NONE(""),
        REPRODUCE("Please reproduce the operation with approved test data and document the result."),
        CHECK_TIMING("Please compare evidence from the incident window with a known good outcome."),
        BUSINESS_REVIEW("Please verify the applicable business rule with the product owner."),
        IMPACT_REVIEW("Please confirm the extent of business impact independently."),
        SECOND_REVIEW("Please obtain a second analyst review before making a change.");

        final String text;
        Edit(String text) { this.text = text; }
    }
    record Record(First first, Result result, Stage plan, Stage decision, AdviceFromInaia advice,
                  String analyst, Instant reviewedAt, Map<Part, Edit> edits, Instant packageValidUntil) {
        Record { edits = Map.copyOf(edits); }

        Record edit(Part part, Edit edit) {
            if (edits.getOrDefault(part, Edit.NONE) == edit) throw new Conflict();
            var changed = new EnumMap<Part, Edit>(Part.class);
            changed.putAll(edits);
            if (edit == Edit.NONE) changed.remove(part); else changed.put(part, edit);
            return new Record(first, result, plan, decision, advice, analyst, reviewedAt, changed, packageValidUntil);
        }
        private String edited(String text, Part part) {
            Edit selection = edits.getOrDefault(part, Edit.NONE);
            return selection == Edit.NONE ? text : text + "\nAnalyst note: " + selection.text;
        }
        Drafts drafts() {
            var drafts = result.drafts();
            return new Drafts(edited(drafts.rca(), Part.RCA), edited(drafts.email(), Part.EMAIL), edited(drafts.jira(), Part.JIRA));
        }
    }
    record Head(long revision, int version, String stamp, String rule, boolean urgent, Severity priority, Route route) {}
    record Entry(long revision, int version, String rule, Kind kind, Instant at, String reviewer) {}
    record Active(Snapshot snapshot, Head head, Record previous) {
        long id() { return snapshot.incident().id(); }
        Context context() { return snapshot.context(head.revision, head.urgent); }
        boolean resolved() { return snapshot.incident().status() == Domain.Status.RESOLVED; }
    }
    static final class Conflict extends RuntimeException {}
    static final class Missing extends RuntimeException {}

    private final Domain.Scope scope;
    private final JdbcTemplate jdbc;
    private final IncidentQuery query;
    private final IncidentStore incidents;
    private final CaseEvidence evidence;
    private final Clock clock;
    private final TransactionTemplate tx;
    private final ObjectMapper json;

    InvestigationStore(LogSource source, JdbcTemplate jdbc, IncidentQuery query, IncidentStore incidents,
                       CaseEvidence evidence, Clock clock, PlatformTransactionManager transactions, ObjectMapper json) {
        this.scope = source.scope();
        this.jdbc = jdbc;
        this.query = query;
        this.incidents = incidents;
        this.evidence = evidence;
        this.clock = clock;
        this.tx = new TransactionTemplate(transactions);
        this.json = json;
    }

    private Domain.Incident lock(long id) {
        if (jdbc.queryForList("SELECT id FROM lp_incident WHERE scope=? AND id=? FOR UPDATE",
                Long.class, scope.key(), id).isEmpty()) throw new Missing();
        return query.incident(scope, id).orElseThrow(Missing::new);
    }

    private Head head(long id, boolean lock) {
        return jdbc.query("SELECT * FROM lp_triage_head WHERE scope=? AND incident_id=?" + (lock ? " FOR UPDATE" : ""),
                (rs, n) -> new Head(rs.getLong("evidence_revision"), rs.getInt("review_version"),
                        rs.getString("fact_stamp"), rs.getString("rule_version"), rs.getBoolean("urgent"),
                        Severity.valueOf(rs.getString("priority")), Route.valueOf(rs.getString("route"))),
                scope.key(), id).stream().findFirst().orElse(null);
    }

    Head head(long id) { return head(id, false); }

    /** This transaction is finished, including urgent routing, before a model or package read can start. */
    Active prepare(long id) {
        return tx.execute(ignored -> {
            Domain.Incident incident = lock(id);
            if (incident.status() == Domain.Status.RESOLVED) throw new Conflict();
            Head head = head(id, true);
            Snapshot snapshot = evidence.snapshot(incident);
            if (head == null || !head.stamp.equals(snapshot.stamp())) {
                long revision = head == null ? 1 : head.revision + 1;
                Context ctx = snapshot.context(revision);
                boolean urgent = Triage.immediateAlertCandidate(ctx) || (head != null && head.urgent);
                Severity priority = urgent ? Severity.CRITICAL : ctx.siteFloor();
                Route route = urgent ? Route.ALERT_CANDIDATE : Route.ANALYST_REVIEW;
                jdbc.update("""
                        MERGE INTO lp_triage_head(incident_id,scope,evidence_revision,rule_version,fact_stamp,
                            review_version,urgent,priority,route) KEY(incident_id) VALUES(?,?,?,?,?,0,?,?,?)
                        """, id, scope.key(), revision, snapshot.ruleVersion(), snapshot.stamp(), urgent, priority.name(), route.name());
                head = new Head(revision, 0, snapshot.stamp(), snapshot.ruleVersion(), urgent, priority, route);
                if (urgent) incidents.ensureAlert(scope, id);
            }
            Record previous = head.version == 0 ? null : read(id, head.revision, head.version);
            return new Active(snapshot, head, previous);
        });
    }

    // Never hold this lock across external work. Rebuild the effective host policy under the same lock as the insert.
    void save(Active started, Record data, Kind kind, String reviewer) {
        tx.executeWithoutResult(ignored -> {
            long id = started.id();
            Domain.Incident incident = lock(id);
            Head current = head(id, true);
            if (!scope.equals(started.snapshot.scope()) || !started.head.equals(current)
                    || incident.status() == Domain.Status.RESOLVED) throw new Conflict();
            Snapshot now = evidence.snapshot(incident);
            Context context = now.context(current.revision, current.urgent);
            if (!current.stamp.equals(now.stamp()) || !current.rule.equals(now.ruleVersion())
                    || !context.equals(data.first.context()) || !context.scope().equals(data.advice.scope())
                    || data.result.level() > now.maxLevel()
                    || (current.urgent && data.result.route() != Route.ALERT_CANDIDATE)) throw new Conflict();
            int next = current.version + 1;
            jdbc.update("""
                    INSERT INTO lp_triage_review(incident_id,scope,evidence_revision,review_version,rule_version,
                        change_kind,recorded_at,reviewer,review_json) VALUES(?,?,?,?,?,?,?,?,?)
                    """, id, scope.key(), current.revision, next, current.rule, kind.name(), clock.instant(), reviewer, encode(data));
            int changed = jdbc.update("""
                    UPDATE lp_triage_head SET review_version=?,priority=?,route=?
                    WHERE scope=? AND incident_id=? AND evidence_revision=? AND review_version=? AND fact_stamp=?
                    """, next, data.result.severity().name(), data.result.route().name(), scope.key(), id,
                    current.revision, current.version, current.stamp);
            if (changed != 1) throw new Conflict();
            if (data.result.route() == Route.ALERT_CANDIDATE) incidents.ensureAlert(scope, id);
        });
    }

    List<Entry> history(long id) {
        return jdbc.query("""
                SELECT evidence_revision,review_version,rule_version,change_kind,recorded_at,reviewer
                FROM lp_triage_review WHERE scope=? AND incident_id=? ORDER BY evidence_revision DESC,review_version DESC
                """, (rs, n) -> new Entry(rs.getLong(1), rs.getInt(2), rs.getString(3), Kind.valueOf(rs.getString(4)),
                rs.getObject(5, OffsetDateTime.class).toInstant(), rs.getString(6)), scope.key(), id);
    }

    Record read(long id, long revision, int version) {
        return jdbc.query("""
                SELECT review_json FROM lp_triage_review
                WHERE scope=? AND incident_id=? AND evidence_revision=? AND review_version=?
                """, (rs, n) -> decode(rs), scope.key(), id, revision, version).stream().findFirst().orElseThrow(Missing::new);
    }

    private String encode(Record data) {
        try {
            return json.writeValueAsString(data);
        } catch (JsonProcessingException e) {
            throw new IllegalStateException("Unable to store local assessment");
        }
    }
    private Record decode(ResultSet rs) throws SQLException {
        try {
            return json.readValue(rs.getString(1), Record.class);
        } catch (JsonProcessingException e) {
            throw new IllegalStateException("Unable to read local assessment");
        }
    }
}
