package io.logpulse;

import static io.logpulse.InvestigationStore.*;
import static logpulse.triage.Triage.*;

import io.logpulse.InvestigationStore.Record;
import jakarta.annotation.PreDestroy;
import java.time.Clock;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
import java.util.stream.Stream;
import logpulse.triage.Triage;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/** A single application serves one site. Admission and urgency are local; provider work never blocks collection. */
@Component
final class InvestigationJobs {
    static final class Busy extends RuntimeException {}
    private record Key(String scope, long id, long revision) {}
    private final ThreadPoolExecutor workers = new ThreadPoolExecutor(2, 2, 0, TimeUnit.MILLISECONDS,
            new ArrayBlockingQueue<>(12), task -> {
                var thread = new Thread(task, "local-investigation");
                thread.setDaemon(true);
                return thread;
            }, new ThreadPoolExecutor.AbortPolicy());
    private final Set<Key> active = ConcurrentHashMap.newKeySet();
    private final Deque<Instant> admissions = new ArrayDeque<>();
    private final LogSource source;
    private final InvestigationStore store;
    private final IncidentQuery query;
    private final CaseEvidence evidence;
    private final InvestigationModel model;
    private final CustomRuleService customRules;
    private final AlertMailService alertMail;
    private final RcaHistoryService rcaHistory;
    private final Clock clock;
    private final String reviewer;
    private volatile UUID generation = UUID.randomUUID();
    private volatile boolean controlledRead;
    private volatile boolean deferred;

    @org.springframework.beans.factory.annotation.Autowired
    InvestigationJobs(LogSource source, InvestigationStore store, IncidentQuery query, CaseEvidence evidence,
                      InvestigationModel model, CustomRuleService customRules, AlertMailService alertMail,
                      RcaHistoryService rcaHistory,
                      Clock clock, @Value("${LP_REVIEWER_ALIAS:LOCAL_ANALYST}") String reviewer) {
        this.source = source;
        this.store = store;
        this.query = query;
        this.evidence = evidence;
        this.model = model;
        this.customRules = customRules;
        this.alertMail = alertMail;
        this.rcaHistory = rcaHistory;
        this.clock = clock;
        this.reviewer = reviewer.matches("[A-Z][A-Z_]{2,31}") ? reviewer : "LOCAL_ANALYST";
    }

    InvestigationJobs(LogSource source, InvestigationStore store, IncidentQuery query, CaseEvidence evidence,
                      InvestigationModel model, Clock clock, String reviewer) {
        this(source, store, query, evidence, model, null, null, null, clock, reviewer);
    }

    @PreDestroy public void close() { disconnected(); workers.shutdownNow(); }
    boolean pending(long id, long revision) { return active.contains(new Key(source.scope().key(), id, revision)); }
    boolean deferred() { return deferred; }
    boolean providerEnabled() { return model.origin() != Origin.RULE_FALLBACK; }
    UUID generation() { return generation; }
    synchronized void disconnected() {
        controlledRead = false;
        generation = UUID.randomUUID();
    }

    boolean current(UUID started) {
        return started.equals(generation) && available() && started.equals(generation);
    }

    // Only local commits run under this lock, never provider or package I/O.
    synchronized void commit(UUID started, Runnable action) {
        if (!current(started)) throw new Conflict();
        action.run();
    }

    boolean available() {
        if (source.scope().mode() != Domain.Mode.CONNECTED) return true;
        if (!(source instanceof OracleSource oracle) || !oracle.permitted() || !controlledRead) return false;
        var poll = query.poll(source.scope());
        return (poll.quality() == Domain.Quality.COMPLETE || poll.quality() == Domain.Quality.EMPTY)
                && poll.recent(clock.instant());
    }

    void afterCollection() {
        var scope = source.scope();
        var quality = query.poll(scope).quality();
        if (quality == Domain.Quality.COMPLETE || quality == Domain.Quality.EMPTY) controlledRead = true;
        else if (scope.mode() == Domain.Mode.CONNECTED) disconnected();
        if (!available()) return;
        deferred = false;
        // In live CONNECTED mode with a real external AI provider (not TEST_DOUBLE/RULE_FALLBACK),
        // auto-triage incidents only to protect live provider quota; otherwise triage both incidents and candidates.
        boolean liveExternalProvider = scope.mode() == Domain.Mode.CONNECTED
                && model.origin() != Origin.RULE_FALLBACK && model.origin() != Origin.TEST_DOUBLE;
        Stream<Domain.Incident> targets = liveExternalProvider
                ? query.incidents(scope).stream()
                : Stream.concat(query.incidents(scope).stream(), query.candidates(scope).stream());
        targets.filter(i -> i.status() != Domain.Status.RESOLVED).forEach(incident -> {
                    try {
                        Active item = store.prepare(incident.id());
                        if (!item.resolved() && item.previous() == null && !pending(item.id(), item.head().revision()))
                            submit(item, Kind.INITIAL, AdviceFromInaia.skip(item.context().scope()));
                    } catch (Conflict | Missing ignored) {
                        // Another review won the lock. Never overwrite it.
                    } catch (RuntimeException ignored) {
                        deferred = true; // A full queue or local failure cannot roll back the completed poll.
                    }
                });
    }

    private Active require(long id, long revision, int version) {
        if (!available()) throw new Conflict();
        Active item = store.prepare(id);
        if (item.resolved() || item.head().revision() != revision || item.head().version() != version
                || pending(id, revision)) throw new Conflict();
        return item;
    }

    private static final List<Check> EVIDENCE = List.of(
            Check.PACKAGE_RULE, Check.GL_PACKAGE_RULE, Check.FINANCE_RECONCILIATION, Check.DYNAMIC_PACKAGE_SOURCE);

    boolean expired(Record record) {
        if (record == null) return false;
        var facts = record.result().findings().values();
        boolean checked = facts.contains(Finding.RULE_MATCHES_REVIEWED_ZERO_BRANCH)
                || facts.contains(Finding.GL_COMPARISON_BODY_MATCHES) || facts.contains(Finding.PACKAGE_CHANGED);
        return checked && (record.packageValidUntil() == null || !clock.instant().isBefore(record.packageValidUntil()));
    }

    boolean evidencePending(Context context, Record record) {
        if (record == null) return false;
        var findings = record.result().findings();
        // A new finance extract changes the evidence revision. Rereading the same missing extract cannot help.
        return expired(record) || EVIDENCE.stream().anyMatch(c -> context.enabled().contains(c)
                && (!findings.containsKey(c) || c != Check.FINANCE_RECONCILIATION && findings.get(c) == Finding.CHECK_UNAVAILABLE));
    }

    boolean canRetry(Record record, boolean trusted) {
        return record != null && !expired(record) && trusted && providerEnabled()
                && record.result().origin() == Origin.RULE_FALLBACK;
    }

    void investigate(long id, long revision, int version) {
        Active item = require(id, revision, version);
        Record old = item.previous();
        if (old == null) submit(item, Kind.INITIAL, AdviceFromInaia.skip(item.context().scope()));
        else if (canRetry(old, item.snapshot().trusted())) submit(item, Kind.RETRY, old.advice());
        else checkEvidence(item);
    }

    // Re-assess keeps the prior accepted decision as history and writes a fresh version (cycle 4: forced CRITICAL re-check).
    void reassess(long id) {
        if (!available()) throw new Conflict();
        Active item = store.prepare(id);
        if (item.resolved() || pending(id, item.head().revision())) throw new Conflict();
        submit(item, Kind.INITIAL, AdviceFromInaia.skip(item.context().scope()));
    }

    void checkEvidence(long id, long revision, int version) {
        checkEvidence(require(id, revision, version));
    }

    private void checkEvidence(Active item) {
        if (!evidencePending(item.context(), item.previous())) throw new Conflict();
        submit(item, Kind.PACKAGE, item.previous().advice());
    }

    void review(long id, long revision, int version, Opinion opinion, Check requested, boolean manualOnly) {
        Active item = require(id, revision, version);
        var advice = new AdviceFromInaia(item.context().scope(), opinion, requested, manualOnly);
        if (item.previous() == null || expired(item.previous())
                || (item.previous().reviewedAt() != null && item.previous().advice().equals(advice)))
            throw new Conflict();
        submit(item, Kind.INAIA, advice);
    }

    void edit(long id, long revision, int version, Part part, Edit choice) {
        UUID started = generation;
        Active item = require(id, revision, version);
        if (item.previous() == null || expired(item.previous())) throw new Conflict();
        Key key = reserve(item);
        try {
            commit(started, () -> store.save(item, item.previous().edit(part, choice), Kind.EDIT, reviewer));
        } finally {
            active.remove(key);
        }
    }

    private Key reserve(Active item) {
        Key key = new Key(source.scope().key(), item.id(), item.head().revision());
        if (!active.add(key)) throw new Conflict();
        return key;
    }

    synchronized void admit() {
        Instant now = clock.instant();
        while (!admissions.isEmpty() && !admissions.peekFirst().plusSeconds(60).isAfter(now)) admissions.removeFirst();
        if (admissions.size() >= 12) throw new Busy();
        admissions.addLast(now);
    }

    private void submit(Active item, Kind kind, AdviceFromInaia advice) {
        UUID started = generation;
        Key key = reserve(item);
        Instant submitted = clock.instant();
        boolean external = kind == Kind.PACKAGE || (item.snapshot().trusted() && providerEnabled())
                || item.snapshot().enabled().contains(Check.DYNAMIC_PACKAGE_SOURCE)
                || ((advice.requested() == Check.PACKAGE_RULE || advice.requested() == Check.GL_PACKAGE_RULE)
                && item.snapshot().baseline() != null);
        Runnable task = () -> {
            try {
                if (!current(started) || !item.head().equals(store.head(item.id()))) throw new Conflict();
                assess(item, kind, advice, submitted, started);
            } finally {
                active.remove(key);
            }
        };
        if (!external) {
            task.run(); // Only typed local facts and H2; never a model, Oracle or a wait for a person.
            return;
        }
        try {
            admit();
            workers.execute(() -> {
                try {
                    task.run();
                } catch (Conflict | Missing ignored) {
                    // A newer revision or a resolution superseded the job.
                } catch (RuntimeException ignored) {
                    deferred = true;
                }
            });
        } catch (Busy | RejectedExecutionException busy) {
            active.remove(key);
            deferred = true;
            throw new Busy();
        }
    }

    private void assess(Active item, Kind kind, AdviceFromInaia advice, Instant submitted, UUID started) {
        Context context = item.context();
        Record previous = item.previous();
        var deadline = new AtomicReference<Instant>(previous == null ? null : previous.packageValidUntil());
        var dynamicAudit = new AtomicReference<DynamicPackageInspector.Inspection>();
        BooleanSupplier live = () -> current(started) && item.head().equals(store.head(item.id()))
                && (kind == Kind.PACKAGE || !expired(previous));
        var session = model.new Session(live);
        var reader = evidence.reader(item.snapshot(), item.head().revision(), deadline::set, dynamicAudit::set);
        Reader local = (scope, check) -> {
            if (!live.getAsBoolean()) throw new Conflict();
            return reader.read(scope, check);
        };
        Origin origin = item.snapshot().trusted() ? model.origin() : Origin.RULE_FALLBACK;
        var matchedRule = customRules == null ? Optional.<CustomRuleService.Rule>empty()
                : customRules.findMatch(source.scope(), context.facts().codes());
        String historySig = context.facts().codes().isEmpty() ? ""
                : context.facts().operation().name() + ":"
                  + String.join("+", context.facts().codes().stream().sorted().toList());
        final Optional<RcaHistoryService.Entry> cachedHistory = (matchedRule.isEmpty() && rcaHistory != null
                && kind == Kind.INITIAL && origin != Origin.RULE_FALLBACK && !historySig.isEmpty())
                ? rcaHistory.lookupAndRecordHit(source.scope(), source.scope().site(), historySig)
                : Optional.empty();
        if (matchedRule.isPresent() && kind != Kind.RETRY) {
            var r = matchedRule.get();
            System.out.println("LP_RULE | MATCH=" + r.matchCode() + " | SOURCE=" + r.source()
                    + " | SEVERITY=" + r.severity() + " | ROUTE=" + r.route() + " | SKIP_AI=YES");
            origin = Origin.RULE_FALLBACK;
        } else if (cachedHistory.isPresent()) {
            origin = Origin.RULE_FALLBACK;
        }
        boolean reuse = previous != null && (kind == Kind.INAIA || kind == Kind.PACKAGE
                || (previous.first().origin() != Origin.RULE_FALLBACK && previous.first().origin() == origin));
        First original = reuse ? previous.first() : Triage.begin(context, session, origin, local);
        if (!original.context().equals(context) || !live.getAsBoolean()) throw new Conflict();

        // Retain the original recommendation, but never resurrect superseded package readings or stale unavailable dynamic source checks.
        var findings = new EnumMap<Check, Finding>(Check.class);
        if (previous != null) findings.putAll(previous.result().findings());
        if (!reuse) findings.putAll(original.findings());
        boolean dynamicRefreshed = false;
        if (kind == Kind.PACKAGE) {
            for (Check check : EVIDENCE)
                if (check != Check.FINANCE_RECONCILIATION && context.enabled().contains(check)
                        && (expired(previous) || findings.get(check) == Finding.CHECK_UNAVAILABLE
                        || (check == Check.DYNAMIC_PACKAGE_SOURCE && findings.get(check) == Finding.SOURCE_INCONCLUSIVE))) {
                    if (check == Check.DYNAMIC_PACKAGE_SOURCE && findings.containsKey(check)) dynamicRefreshed = true;
                    findings.remove(check);
                }
        } else if (kind == Kind.RETRY && context.enabled().contains(Check.DYNAMIC_PACKAGE_SOURCE)) {
            Finding priorDyn = findings.get(Check.DYNAMIC_PACKAGE_SOURCE);
            if (priorDyn == Finding.CHECK_UNAVAILABLE || priorDyn == Finding.SOURCE_INCONCLUSIVE) {
                findings.remove(Check.DYNAMIC_PACKAGE_SOURCE);
                dynamicRefreshed = true;
            }
        }
        // Checking evidence is not consent to retry an adviser. Preserve the PLAN for an explicit later FINAL.
        Origin finalOrigin = kind != Kind.PACKAGE && original.origin() == origin ? origin : Origin.RULE_FALLBACK;
        First input = new First(context, original.recommendation(), finalOrigin, findings);
        if (kind == Kind.PACKAGE) {
            for (Check check : EVIDENCE)
                if (context.enabled().contains(check) && !input.findings().containsKey(check))
                    input = Triage.verifyLocal(input, context.scope(), check, local);
        } else if (context.enabled().contains(Check.DYNAMIC_PACKAGE_SOURCE)
                && !input.findings().containsKey(Check.DYNAMIC_PACKAGE_SOURCE)) {
            // Automatically inspect authorized ALL_SOURCE frames before FINAL so Gemini reasons over live package logic.
            input = Triage.verifyLocal(input, context.scope(), Check.DYNAMIC_PACKAGE_SOURCE, local);
        }
        boolean dynOffered = context.enabled().contains(Check.DYNAMIC_PACKAGE_SOURCE);
        if (dynOffered) {
            boolean dynRequested = original.recommendation().requests().contains(Check.DYNAMIC_PACKAGE_SOURCE)
                    || advice.requested() == Check.DYNAMIC_PACKAGE_SOURCE;
            DynamicPackageInspector.Inspection ins = dynamicAudit.get();
            Finding dynFinding = input.findings().get(Check.DYNAMIC_PACKAGE_SOURCE);
            String dynOutcome = ins != null ? ins.outcome()
                    : dynFinding != null ? dynFinding.name() : "NOT_EXECUTED";
            AiDiagnostic.evidence(true, dynRequested, ins != null,
                    ins == null ? 0 : ins.rowsFetched(), dynOutcome,
                    ins == null ? null : ins.jdbcCode(), dynamicRefreshed,
                    input.findings().containsKey(Check.DYNAMIC_PACKAGE_SOURCE));
        }
        if (!live.getAsBoolean()) throw new Conflict();
        Result computed = Triage.finish(input, context.scope(), advice, session, local);
        Result result = matchedRule.filter(r -> kind != Kind.RETRY).map(r -> {
            Severity sev = Severity.valueOf(r.severity());
            Route rt = switch (r.route()) {
                case "KEEP_IN_LOG" -> Route.KEEP_IN_LOG;
                case "ESCALATE_SUPPORT" -> Route.ALERT_CANDIDATE;
                default -> Route.ANALYST_REVIEW;
            };
            Category cat = computed.category();
            try { cat = Category.valueOf(r.category()); } catch (IllegalArgumentException ignored) {}
            var reasons = new ArrayList<>(computed.reasons());
            reasons.add("Matched custom rule " + r.matchCode() + " (" + r.source() + ": " + sev + " / " + r.route() + ")");
            return new Result(computed.before(), computed.after(), computed.origin(), computed.verdict(), cat,
                    sev, rt, computed.level(), computed.findings(), computed.inaia(), reasons, computed.drafts());
        }).or(() -> cachedHistory.filter(h -> kind != Kind.RETRY).map(h -> {
            Severity sev = computed.severity();
            try { sev = Severity.valueOf(h.severity()); } catch (IllegalArgumentException ignored) {}
            Route rt = switch (h.route()) {
                case "KEEP_IN_LOG" -> Route.KEEP_IN_LOG;
                case "ESCALATE_SUPPORT", "ALERT_CANDIDATE" -> Route.ALERT_CANDIDATE;
                default -> Route.ANALYST_REVIEW;
            };
            var reasons = new ArrayList<>(computed.reasons());
            reasons.add("Reused persisted RCA history cache (" + h.signatureKey() + ", hit #" + h.hitCount() + ", 0 AI tokens): " + h.rcaSummary());
            return new Result(computed.before(), computed.after(), computed.origin(), computed.verdict(), computed.category(),
                    sev, rt, computed.level(), computed.findings(), computed.inaia(), reasons, computed.drafts());
        })).orElse(computed);
        // An evidence re-check with no new check key and no new conclusive finding must not replace an accepted AI decision with a rule fallback (cycle 2).
        if (kind == Kind.PACKAGE && previous != null && previous.result().origin() != Origin.RULE_FALLBACK
                && result.origin() == Origin.RULE_FALLBACK
                && result.findings().keySet().equals(previous.result().findings().keySet())
                && result.findings().entrySet().stream().noneMatch(e -> e.getValue() != Finding.CHECK_UNAVAILABLE
                && !Objects.equals(e.getValue(), previous.result().findings().get(e.getKey())))) {
            System.out.println("LP_EVIDENCE | ACTION=KEEP_ACCEPTED_AI | REASON=NO_NEW_CONCLUSIVE_EVIDENCE");
            return;
        }
        var data = new Record(original, result, reuse ? previous.plan() : session.plan(), session.decision(), advice,
                kind == Kind.INAIA ? reviewer : previous == null ? null : previous.analyst(),
                kind == Kind.INAIA ? submitted : previous == null ? null : previous.reviewedAt(),
                previous == null ? Map.of() : previous.edits(), deadline.get());
        commit(started, () -> {
            if (expired(data)) throw new Conflict();
            store.save(item, data, kind, kind == Kind.INITIAL ? "AUTOMATIC" : reviewer);
        });
        if (rcaHistory != null && !historySig.isEmpty() && result.origin() != Origin.RULE_FALLBACK) {
            String rcaLine = result.reasons().isEmpty() ? result.verdict().name() : result.reasons().get(0);
            rcaHistory.record(source.scope(), historySig, source.scope().site(), result.category().name(),
                    result.severity().name(), result.route().name(), rcaLine,
                    "Reviewed in LogPulse incident LP-" + item.id(), result.origin().name());
        }
        if (result.severity() == Severity.CRITICAL && alertMail != null) {
            String email = result.drafts().email();
            String subject = email.lines().skip(1).findFirst().orElse("[CRITICAL] LogPulse LP-" + item.id())
                    .replaceFirst("^Subject: ", "");
            int split = email.indexOf("\n\n");
            String body = split >= 0 ? email.substring(split + 2) : email;
            alertMail.sendAlert(source.scope(), item.id(), result.severity().name(), subject, body);
        }
    }
}
