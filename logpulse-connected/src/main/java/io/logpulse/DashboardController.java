package io.logpulse;

import static io.logpulse.Domain.*;

import java.time.Clock;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import java.util.stream.Stream;
import logpulse.triage.Triage;
import org.springframework.http.HttpStatus;
import org.springframework.security.web.csrf.CsrfToken;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.method.annotation.MethodArgumentTypeMismatchException;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/api")
class DashboardController {
    record Detail(Incident incident, EvidencePolicy.Assessment evidence, SupportBrief brief,
                  List<History> history, List<Notification> notifications, NotificationService.Preview preview,
                  InvestigationView.Panel triage, String reviewToken) {}
    record Lifecycle(UUID generation, boolean visible, Instant now, Instant freshSince, long localRevision) {}
    record Dashboard(Scope scope, String source, Poll poll, boolean stale, boolean scheduled, long pollIntervalSeconds,
                     Totals totals, List<Incident> incidents, List<Incident> candidates, List<InvestigationView.Marker> markers,
                     boolean deferred, Detail selected, boolean geminiEnabled, String csrf, OracleSource.Monitor monitor,
                     FinanceEvidence.Observation runner, UUID generation, long localRevision, boolean simulated) {}

    private final LogSource source;
    private final Scope scope;
    private final Collector collector;
    private final IncidentQuery query;
    private final IncidentStore store;
    private final ExplanationService explanations;
    private final EvidencePolicy evidence;
    private final NotificationService notifications;
    private final InvestigationJobs jobs;
    private final InvestigationView investigation;
    private final Clock clock;

    DashboardController(LogSource source, Collector collector, IncidentQuery query, IncidentStore store,
                        ExplanationService explanations, EvidencePolicy evidence, NotificationService notifications,
                        Clock clock, InvestigationJobs jobs, InvestigationView investigation) {
        this.source = source;
        this.scope = source.scope();
        this.collector = collector;
        this.query = query;
        this.store = store;
        this.explanations = explanations;
        this.evidence = evidence;
        this.notifications = notifications;
        this.clock = clock;
        this.jobs = jobs;
        this.investigation = investigation;
    }

    // No JDBC, log query, profile material or case data. A focused editor can still observe revocation.
    @GetMapping("/monitor/lifecycle")
    public Lifecycle lifecycle() {
        Instant now = clock.instant();
        return new Lifecycle(jobs.generation(), collector.visible(), now, Poll.freshSince(now), collector.localRevision());
    }

    @GetMapping("/dashboard")
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public Dashboard dashboard(@RequestParam(required = false) Long incidentId, @RequestParam(required = false) Long revision,
                               @RequestParam(required = false) Integer version, CsrfToken csrf) {
        UUID generation = jobs.generation();
        long localRevision = collector.localRevision();
        var monitor = collector.monitor();
        if (!collector.visible()) {
            if (incidentId != null) throw new InvestigationStore.Missing();
            Poll blocked = new Poll(Quality.UNAVAILABLE, null, null, null, null, null, null, 0, 0, 0, false, monitor.reason());
            return new Dashboard(scope, scope.source(), blocked, true, false, collector.pollIntervalSeconds(), new Totals(0,0,0,0,0),
                    List.of(), List.of(), List.of(), false, null, false, csrf.getToken(), monitor, null, generation, localRevision, source.simulated());
        }
        List<Incident> incidents = query.incidents(scope).stream().map(this::effectiveRule).toList();
        List<Incident> candidates = query.candidates(scope);
        var markers = investigation.markers();
        var urgent = markers.stream().filter(InvestigationView.Marker::urgent).map(InvestigationView.Marker::id)
                .collect(java.util.stream.Collectors.toSet());
        var all = Stream.concat(incidents.stream(), candidates.stream()).toList();
        if (incidentId == null && (version != null || revision != null)) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        Incident current = incidentId == null
                ? all.stream().filter(i -> i.status() != Status.RESOLVED && urgent.contains(i.id()))
                        .findFirst().orElse(all.isEmpty() ? null : all.get(0))
                : all.stream().filter(i -> i.id() == incidentId).findFirst()
                        .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
        Detail selected = null;
        boolean generationAllowed = false;
        if (current != null) {
            var assessment = evidence.assess(scope, current);
            var panel = investigation.panel(current, revision, version);
            var latest = panel.archived() ? investigation.panel(current, null, null) : panel;
            var history = query.history(scope, current.id());
            SupportBrief brief = null;
            if (FAMILY.equals(current.family())) {
                if (packageChanged(latest)) assessment = new EvidencePolicy.Assessment(2,
                        "The active package differs from the reviewed body.", "A new deployment review is required.",
                        false, null, true);
                generationAllowed = canExplain(current, assessment, panel);
                if (assessment.contradictory()) brief = SupportBrief.withdrawn();
                else if (latest.assessment() == null) brief = SupportBrief.pending();
                else if (!generationAllowed) brief = SupportBrief.deterministic(current, assessment.level(), "DISABLED", null);
                else brief = explanations.current(current, assessment.level(), binding(latest));
            }
            selected = new Detail(current, assessment, brief, history, query.notifications(scope, current.id()),
                    notifications.preview(scope, current, latest), panel, reviewToken(current, panel, history.size(), generation));
        }
        Poll poll = query.poll(scope);
        boolean stale = scope.mode() == Mode.CONNECTED && ("READABLE".equals(monitor.state()) || !poll.recent(clock.instant()));
        var runner = evidence.runner(source);
        return new Dashboard(scope, scope.source(), poll, stale, collector.scheduleEnabled(), collector.pollIntervalSeconds(),
                query.totals(scope), incidents, candidates, markers, jobs.deferred(), selected, generationAllowed, csrf.getToken(),
                monitor, runner == null ? null : runner.view(), generation, localRevision, source.simulated());
    }

    @GetMapping("/events")
    public EventPage events(@RequestParam(required = false) Long incidentId,
                            @RequestParam(defaultValue = "0") int offset) {
        if (offset < 0) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        if (!collector.visible()) {
            if (incidentId != null) throw new InvestigationStore.Missing();
            return new EventPage(0, offset, List.of());
        }
        if (incidentId != null) incident(incidentId);
        return query.events(scope, incidentId, offset);
    }

    @PostMapping("/check")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void check() {
        if (!collector.visible() || !collector.poll(Trigger.MANUAL)) throw new ResponseStatusException(HttpStatus.CONFLICT);
    }

    @PostMapping("/monitor/connect")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void connect() {
        if (!collector.connection(true)) throw new InvestigationStore.Conflict();
    }

    @PostMapping("/monitor/disconnect")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void disconnect() {
        if (!collector.connection(false)) throw new InvestigationStore.Conflict();
    }

    @PostMapping("/incidents/{id}/review/{action}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void review(@PathVariable long id, @PathVariable Status action,
                       @RequestHeader(name = "X-Review-Version", required = false) String token) {
        if (token == null || !collector.visible()) throw new InvestigationStore.Conflict();
        UUID generation = jobs.generation();
        jobs.commit(generation, () -> {
            if (!store.review(scope, id, action, current -> collector.visible() &&
                    token.equals(reviewToken(current, investigation.panel(current, null, null),
                            query.history(scope, id).size(), generation)))) throw new InvestigationStore.Conflict();
        });
    }

    private String reviewToken(Incident item, InvestigationView.Panel panel, int transitions, UUID generation) {
        if (!panel.writable() || panel.assessment() == null) return null;
        return generation + ":" + item.id() + ":" + item.status() + ":" + transitions + ":" + item.occurrences()
                + ":" + panel.revision() + ":" + panel.version() + ":" + panel.urgent();
    }

    private static boolean packageChanged(InvestigationView.Panel panel) {
        return panel.assessment() != null && panel.assessment().result().findings().containsValue(Triage.Finding.PACKAGE_CHANGED);
    }

    private boolean canExplain(Incident item, EvidencePolicy.Assessment assessment, InvestigationView.Panel panel) {
        return FAMILY.equals(item.family()) && panel.writable() && panel.assessment() != null
                && explanations.enabled() && panel.providerEnabled() && !assessment.contradictory() && !packageChanged(panel);
    }

    private static String binding(InvestigationView.Panel panel) {
        return panel.revision() + ":" + panel.version() + ":" + panel.rule();
    }

    @PostMapping("/incidents/{id}/explain")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void explain(@PathVariable long id) {
        UUID generation = jobs.generation();
        if (!collector.visible() || !jobs.providerEnabled() || !jobs.current(generation))
            throw new ResponseStatusException(HttpStatus.CONFLICT);
        Incident selected = incident(id);
        var assessment = evidence.assess(scope, selected);
        var panel = investigation.panel(selected, null, null);
        if (!canExplain(selected, assessment, panel)) throw new ResponseStatusException(HttpStatus.CONFLICT);
        jobs.admit();
        explanations.explain(selected, assessment.level(), binding(panel), operation -> jobs.commit(generation, () -> {
            var now = incident(id);
            var latest = investigation.panel(now, null, null);
            if (!selected.equals(now) || !canExplain(now, evidence.assess(scope, now), latest)
                    || !binding(panel).equals(binding(latest))) throw new InvestigationStore.Conflict();
            operation.run();
        }));
    }

    @PostMapping("/incidents/{id}/reassess")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void reassess(@PathVariable long id) {
        jobs.reassess(id);
    }

    @PostMapping("/triage/{id}/{revision}/{version}/investigate")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void investigate(@PathVariable long id, @PathVariable long revision, @PathVariable int version) {
        jobs.investigate(id, revision, version);
    }

    @PostMapping("/triage/{id}/{revision}/{version}/evidence")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void checkEvidence(@PathVariable long id, @PathVariable long revision, @PathVariable int version) {
        jobs.checkEvidence(id, revision, version);
    }

    @PostMapping("/triage/{id}/{revision}/{version}/inaia/{opinion}/{request}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void opinion(@PathVariable long id, @PathVariable long revision, @PathVariable int version,
                        @PathVariable Triage.Opinion opinion, @PathVariable String request) {
        boolean manual = "MANUAL".equals(request);
        Triage.Check requested = manual || "NONE".equals(request) ? null : Triage.Check.valueOf(request);
        jobs.review(id, revision, version, opinion, requested, manual);
    }

    @PostMapping("/triage/{id}/{revision}/{version}/draft/{part}/{edit}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void edit(@PathVariable long id, @PathVariable long revision, @PathVariable int version,
                     @PathVariable InvestigationStore.Part part, @PathVariable InvestigationStore.Edit edit) {
        jobs.edit(id, revision, version, part, edit);
    }

    private Incident incident(long id) {
        return query.incident(scope, id).map(this::effectiveRule)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
    }

    // Briefs and evidence use the same rule, including the version frozen on resolution.
    private Incident effectiveRule(Incident incident) {
        return FAMILY.equals(incident.family()) ? incident.withRule(store.premiumRule(scope, incident)) : incident;
    }

    @ExceptionHandler(InvestigationStore.Missing.class)
    @ResponseStatus(HttpStatus.NOT_FOUND)
    public void missing() {}

    @ExceptionHandler(InvestigationStore.Conflict.class)
    @ResponseStatus(HttpStatus.CONFLICT)
    public void stale() {}

    @ExceptionHandler(InvestigationJobs.Busy.class)
    @ResponseStatus(HttpStatus.TOO_MANY_REQUESTS)
    public void busy() {}

    @ExceptionHandler({MethodArgumentTypeMismatchException.class, IllegalArgumentException.class})
    @ResponseStatus(HttpStatus.BAD_REQUEST)
    public void invalidArgument() {
        // Keep rejected route values out of diagnostic messages and responses.
    }
}
