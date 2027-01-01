package io.logpulse;

import static io.logpulse.InvestigationStore.*;
import static logpulse.triage.Triage.*;

import io.logpulse.InvestigationStore.Record;
import java.time.Instant;
import java.util.*;
import logpulse.triage.Triage;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

/** Browser projections intentionally exclude the local evidence stamp, baseline, scope bindings and source keys. */
@Component
final class InvestigationView {
    record Marker(long id, String operation, String signals, String priority, String route, boolean urgent) {}
    record Decision(Origin firstOrigin, InvestigationModel.Stage plan, InvestigationModel.Stage decision,
                    Result result, Check request, boolean manualOnly, String reviewer, Instant reviewedAt,
                    String question, Map<Part, Edit> edits) {}
    record Panel(long revision, int version, String rule, String basis, boolean archived, boolean stale, boolean expired, boolean pending,
                 boolean writable, boolean canInvestigate, boolean canRetry, boolean canCheckEvidence,
                 boolean providerEnabled, boolean urgent,
                 Severity floor, Facts facts, Map<Check, Finding> confirmed, Set<Check> enabled,
                 Decision assessment, List<Entry> history, Map<Edit, String> editOptions, FinanceEvidence.Link link,
                 Instant packageValidUntil) {}

    private final InvestigationStore store;
    private final InvestigationJobs jobs;
    private final CaseEvidence evidence;
    private final JdbcTemplate jdbc;
    private final Domain.Scope scope;

    InvestigationView(InvestigationStore store, InvestigationJobs jobs, CaseEvidence evidence, JdbcTemplate jdbc,
                      LogSource source) {
        this.store = store;
        this.jobs = jobs;
        this.evidence = evidence;
        this.jdbc = jdbc;
        this.scope = source.scope();
    }

    List<Marker> markers() {
        return jdbc.query("""
                SELECT i.id, MIN(e.operation_code), MIN(e.signal_tags), h.priority, h.route, h.urgent
                FROM lp_incident i JOIN lp_member m ON m.incident_id=i.id AND m.scope=i.scope
                JOIN lp_event e ON e.scope=m.scope AND e.source_key=m.source_key
                LEFT JOIN lp_triage_head h ON h.scope=i.scope AND h.incident_id=i.id
                WHERE i.scope=? GROUP BY i.id,h.priority,h.route,h.urgent
                """, (rs, n) -> new Marker(rs.getLong(1), rs.getString(2), rs.getString(3),
                rs.getString(4), rs.getString(5), rs.getBoolean(6)), scope.key());
    }

    Panel panel(Domain.Incident incident, Long revision, Integer version) {
        long id = incident.id();
        Head head = store.head(id);
        var snapshot = evidence.snapshot(incident);
        boolean stale = head == null || !head.stamp().equals(snapshot.stamp());
        boolean archived = revision != null || version != null;
        if (archived && (revision == null || version == null || version < 1 || revision < 1)) throw new Missing();
        long selectedRevision = archived ? revision : head == null ? 0 : head.revision();
        int selectedVersion = archived ? version : head == null ? 0 : head.version();
        boolean pending = !archived && jobs.pending(id, selectedRevision);
        Record record = selectedVersion == 0 || (stale && !archived) ? null : store.read(id, selectedRevision, selectedVersion);
        Context ctx = record == null ? snapshot.context(selectedRevision, head != null && head.urgent()) : record.first().context();
        var history = store.history(id);
        String rule = archived ? history.stream().filter(e -> e.revision() == selectedRevision && e.version() == selectedVersion)
                .findFirst().orElseThrow(Missing::new).rule() : snapshot.ruleVersion();
        boolean writable = !archived && !pending && !stale && jobs.available() && incident.status() != Domain.Status.RESOLVED;
        boolean provider = jobs.providerEnabled() && snapshot.trusted();
        boolean expired = !archived && jobs.expired(record);
        boolean retry = writable && jobs.canRetry(record, snapshot.trusted());
        boolean checkEvidence = writable && jobs.evidencePending(ctx, record);
        var options = new EnumMap<Edit, String>(Edit.class);
        for (Edit choice : Edit.values()) options.put(choice, choice == Edit.NONE ? "No analyst note" : choice.text);
        String basis = (ctx.facts().premium() || ctx.facts().finance()) ? "KNOWN_SIGNATURE"
                : ctx.facts().unmapped() ? "UNMAPPED" : "GENERIC_PARSING";
        return new Panel(selectedRevision, selectedVersion, rule, basis, archived, stale, expired, pending, writable && !expired,
                writable && (record == null || retry || checkEvidence), retry, checkEvidence,
                provider, Triage.immediateAlertCandidate(ctx), ctx.siteFloor(), ctx.facts(), ctx.confirmedFacts(), ctx.enabled(),
                record == null || expired ? null : decision(record), history, options,
                archived || stale || snapshot.finance() == null ? null : snapshot.finance().link(),
                archived || expired || record == null || record.result().findings().get(Check.PACKAGE_RULE) == Finding.CHECK_UNAVAILABLE
                        || record.result().findings().get(Check.GL_PACKAGE_RULE) == Finding.CHECK_UNAVAILABLE
                        ? null : record.packageValidUntil());
    }

    private Decision decision(Record saved) {
        Result r = saved.result();
        Result visible = new Result(r.before(), r.after(), r.origin(), r.verdict(), r.category(), r.severity(),
                r.route(), r.level(), r.findings(), r.inaia(), r.reasons(), saved.drafts());
        return new Decision(saved.first().origin(), saved.plan(), saved.decision(), visible,
                saved.advice().requested(), saved.advice().manualOnly(), saved.analyst(), saved.reviewedAt(),
                Triage.question(new First(saved.first().context(), saved.first().recommendation(),
                        saved.first().origin(), r.findings())), saved.edits());
    }
}
