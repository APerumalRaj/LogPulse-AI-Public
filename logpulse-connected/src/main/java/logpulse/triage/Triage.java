package logpulse.triage;

import java.util.*;
import java.util.stream.Collectors;

/** The two bounded passes from the supplied upgrade. No raw events, delivery or database access. */
public final class Triage {
    private Triage() {}

    public enum Mode { HISTORICAL, SYNTHETIC, CONNECTED }
    public enum Operation { PREMIUM_ALLOCATION, FINANCIAL_POSTING, FAC_APPROVAL, POLICY_APPROVAL, DOCUMENT_PRINT, REPORT, MONTH_END, LOGIN, OTHER }
    public enum Signal { PREMIUM_DETAILS_MISSING, SUM_INSURED_LIMIT, REQUIRED_FIELD, INVALID_INPUT, PLACEMENT_LIMIT,
        PRINT_FAILED, TEMP_ALLOCATION_ERROR, CONNECTION_ERROR, JAVA_EXCEPTION, APPROVAL_FAILED,
        FINANCE_HEADER_FAILED, DEBIT_CREDIT_MESSAGE, INCOMPLETE_POSTING_SIGNATURE, OTHER }
    public enum Category { FINANCE_CONTROL, BUSINESS_VALIDATION, DATA, CONFIGURATION, APPLICATION, DATABASE, SERVER, INTEGRATION, UNKNOWN }
    public enum Verdict { GENUINE_ISSUE, EXPECTED_VALIDATION, TRANSIENT, NEEDS_REVIEW }
    public enum Severity { UNASSESSED, LOW, MEDIUM, HIGH, CRITICAL }
    public enum Check { GL_PACKAGE_RULE, FINANCE_RECONCILIATION, PACKAGE_RULE, ENDORSEMENT_PAIR,
        CAPACITY_AT_EVENT, SERVICE_HEALTH, TRANSACTION_IMPACT, VALIDATION_RULE, DYNAMIC_PACKAGE_SOURCE }
    public enum Finding {
        RULE_MATCHES_REVIEWED_ZERO_BRANCH, PACKAGE_CHANGED, CHECK_UNAVAILABLE,
        PAIR_CONFIRMED_BY_EXISTING_POLICY, PAIR_INCONCLUSIVE, PAIR_CONTRADICTS,
        SPACE_EXHAUSTION_AT_EVENT, NO_MATCHING_SPACE_EVIDENCE, APPLICATION_OUTAGE_CONFIRMED,
        APPLICATION_DB_CONNECTION_FAILURE_CONFIRMED, MONITOR_UNREACHABLE, SERVICE_HEALTHY,
        MULTIPLE_APPROVALS_FAILED, SINGLE_FAILURE, EXPECTED_RULE_CONFIRMED, RULE_UNCLEAR,
        GL_COMPARISON_BODY_MATCHES, GROUP_DIFFERENCE_REPRODUCED, NO_GROUP_DIFFERENCE, MONTH_END_BLOCKED, WIDER_POSTING_IMPACT,
        SOURCE_VALIDATION_CONDITION, SOURCE_EXCEPTION_PROPAGATION, SOURCE_MISSING_CONFIGURATION,
        SOURCE_INCORRECT_DATA, SOURCE_CALCULATION_FAILURE, SOURCE_APPLICATION_DEFECT,
        SOURCE_WRAPPED, SOURCE_INCONCLUSIVE,
        // Neutral: the event carries no ORA-06512 frame, so there is nothing to inspect (not a failed check).
        NO_STACK_TO_INSPECT
    }
    public enum Hypothesis { MISSING_PREMIUM_DETAIL, INPUT_RULE, CONFIGURATION_MISMATCH, CAPACITY_PRESSURE,
        SERVICE_FAILURE, APPLICATION_EXCEPTION, UPSTREAM_FAILURE, REPORTED_TOTALS_DIFFER, UNDETERMINED }
    public enum Advice { CONFIRM_ENDORSEMENT_KEYS, COMPARE_DETAIL_COUNTS, VERIFY_INPUT_AND_AUTHORITY,
        REVIEW_CONFIGURATION, VERIFY_CAPACITY_AT_EVENT, CHECK_SERVICE_HEALTH, TRACE_REQUEST,
        VERIFY_TRANSACTION_OUTCOMES, RECONCILE_FINANCE_GROUPS, ASK_SUPPORT }
    public enum Opinion { NOT_CONSULTED, AGREES, DISAGREES, NEEDS_DATA, NO_MATCH }
    public enum Route { KEEP_IN_LOG, ANALYST_REVIEW, ALERT_CANDIDATE }
    public enum Origin { GEMINI, OPENAI, GROK, TEST_DOUBLE, RULE_FALLBACK }

    public record Scope(Mode mode, String site, String localIncident, long revision, boolean simulated) {
        public Scope(Mode mode, String site, String localIncident, long revision) {
            this(mode, site, localIncident, revision, mode == Mode.SYNTHETIC);
        }
        public Scope {
            Objects.requireNonNull(mode);
            simulated |= mode == Mode.SYNTHETIC; // Includes saved synthetic reviews predating this field.
            if (site == null || site.isBlank() || localIncident == null || localIncident.isBlank() || revision < 0)
                throw new IllegalArgumentException("Missing local scope");
        }
    }

    /** Codes must also pass the host's trusted dictionary at extraction and at the outbound boundary. */
    public record Facts(Operation operation, Set<String> codes, Set<Signal> signals, int events,
                        int referenceLabels, int spanSeconds) {
        public Facts {
            Objects.requireNonNull(operation);
            codes = Set.copyOf(codes);
            signals = Set.copyOf(signals);
            if (events < 1 || referenceLabels < 0 || referenceLabels > events || spanSeconds < 0 || codes.size() > 12
                    || codes.stream().anyMatch(x -> !x.matches("ORA-[0-9]{5}|[0-9]{8}|01-30000064|FP-210023")))
                throw new IllegalArgumentException("Invalid aggregate or code");
        }
        public boolean premium() {
            return operation == Operation.PREMIUM_ALLOCATION && signals.contains(Signal.PREMIUM_DETAILS_MISSING)
                    && codes.containsAll(Set.of("20039015", "20048214"));
        }
        public boolean finance() {
            return operation == Operation.FINANCIAL_POSTING && signals.contains(Signal.FINANCE_HEADER_FAILED)
                    && signals.contains(Signal.DEBIT_CREDIT_MESSAGE) && !signals.contains(Signal.INCOMPLETE_POSTING_SIGNATURE)
                    && codes.containsAll(Set.of("01-30000064", "FP-210023"));
        }
        public boolean unmapped() { return signals.isEmpty() || signals.equals(Set.of(Signal.OTHER)); }
        boolean inputRule() {
            return signals.contains(Signal.REQUIRED_FIELD) || signals.contains(Signal.INVALID_INPUT)
                    || signals.contains(Signal.SUM_INSURED_LIMIT) || signals.contains(Signal.PLACEMENT_LIMIT);
        }
    }

    public record Context(Scope scope, Facts facts, Set<Check> enabled, Map<Check, Finding> confirmedFacts,
                          Severity siteFloor, boolean attentionRequired, boolean retainedAlert) {
        public Context(Scope scope, Facts facts, Set<Check> enabled, Map<Check, Finding> confirmedFacts,
                       Severity siteFloor, boolean attentionRequired) {
            this(scope, facts, enabled, confirmedFacts, siteFloor, attentionRequired, false);
        }
        public Context {
            Objects.requireNonNull(scope);
            Objects.requireNonNull(facts);
            Objects.requireNonNull(siteFloor);
            enabled = Set.copyOf(enabled);
            confirmedFacts = Map.copyOf(confirmedFacts);
            confirmedFacts.forEach((c, f) -> {
                if (!valid(c, f)) throw new IllegalArgumentException("Check mismatch");
            });
            if (confirmedFacts.containsKey(Check.ENDORSEMENT_PAIR)
                    && (!facts.premium() || scope.mode() == Mode.HISTORICAL)) throw new IllegalArgumentException("Case cannot bind");
            if (!facts.finance() && (confirmedFacts.containsKey(Check.GL_PACKAGE_RULE)
                    || confirmedFacts.containsKey(Check.FINANCE_RECONCILIATION))) throw new IllegalArgumentException("Unbound finance case");
        }
    }

    public record AdviceFromInaia(Scope scope, Opinion opinion, Check requested, boolean manualOnly) {
        public AdviceFromInaia(Scope scope, Opinion opinion, Check requested) {
            this(scope, opinion, requested, false);
        }
        public AdviceFromInaia {
            Objects.requireNonNull(scope);
            Objects.requireNonNull(opinion);
            if ((opinion == Opinion.NEEDS_DATA) != (requested != null || manualOnly) || (manualOnly && requested != null))
                throw new IllegalArgumentException("Choose one missing check only for NEEDS_DATA");
        }
        public static AdviceFromInaia skip(Scope scope) { return new AdviceFromInaia(scope, Opinion.NOT_CONSULTED, null); }
    }

    /** No scope, reviewer, free text, database keys or recipient fields. */
    public record ModelInput(Facts facts, Set<Check> offered, Map<Check, Finding> evidence,
                             Opinion reviewedOpinion, Check reviewedRequest, boolean finalPass) {
        public ModelInput { offered = Set.copyOf(offered); evidence = Map.copyOf(evidence); }
    }
    public record Proposal(Verdict verdict, Category category, Severity severity, Hypothesis hypothesis,
                           Advice nextCheck, List<Check> requests,
                           String rationale, String evidenceGap, String recommendedAction) {
        public Proposal(Verdict verdict, Category category, Severity severity, Hypothesis hypothesis,
                        Advice nextCheck, List<Check> requests) {
            this(verdict, category, severity, hypothesis, nextCheck, requests, "", "", "");
        }
        public Proposal {
            Objects.requireNonNull(verdict);
            Objects.requireNonNull(category);
            Objects.requireNonNull(severity);
            Objects.requireNonNull(hypothesis);
            Objects.requireNonNull(nextCheck);
            requests = requests == null ? List.of() : List.copyOf(requests);
            rationale = rationale == null ? "" : rationale.trim();
            evidenceGap = evidenceGap == null ? "" : evidenceGap.trim();
            recommendedAction = recommendedAction == null ? "" : recommendedAction.trim();
            if (requests.size() > 2 || new HashSet<>(requests).size() != requests.size())
                throw new IllegalArgumentException("Invalid check count");
        }

        /** Enum membership alone does not authorize case-specific advice or a request to collect evidence. */
        public Proposal checkedFor(Facts facts) {
            boolean premium = hypothesis == Hypothesis.MISSING_PREMIUM_DETAIL
                    || nextCheck == Advice.CONFIRM_ENDORSEMENT_KEYS || nextCheck == Advice.COMPARE_DETAIL_COUNTS;
            boolean finance = category == Category.FINANCE_CONTROL || hypothesis == Hypothesis.REPORTED_TOTALS_DIFFER
                    || nextCheck == Advice.RECONCILE_FINANCE_GROUPS;
            boolean capacity = hypothesis == Hypothesis.CAPACITY_PRESSURE || nextCheck == Advice.VERIFY_CAPACITY_AT_EVENT;
            boolean input = hypothesis == Hypothesis.INPUT_RULE || nextCheck == Advice.VERIFY_INPUT_AND_AUTHORITY;
            if (premium && !facts.premium() || finance && !facts.finance()
                    || capacity && !facts.signals.contains(Signal.TEMP_ALLOCATION_ERROR) || input && !facts.inputRule()
                    || facts.unmapped() && (verdict != Verdict.NEEDS_REVIEW || hypothesis != Hypothesis.UNDETERMINED
                            || category != Category.UNKNOWN || severity != Severity.UNASSESSED || nextCheck != Advice.ASK_SUPPORT))
                throw new IllegalArgumentException("Recommendation not supported by the case");
            return this;
        }
    }
    @FunctionalInterface public interface Model { Proposal propose(ModelInput safeFacts) throws Exception; }
    public record Observation(Scope scope, Check check, Finding finding) {}
    @FunctionalInterface public interface Reader { Observation read(Scope scope, Check check) throws Exception; }
    public record First(Context context, Proposal recommendation, Origin origin, Map<Check, Finding> findings) {
        public First { findings = Map.copyOf(findings); }
    }
    public record Drafts(String rca, String email, String jira) {}
    public record Result(Proposal before, Proposal after, Origin origin, Verdict verdict, Category category,
                         Severity severity, Route route, int level, Map<Check, Finding> findings,
                         Opinion inaia, List<String> reasons, Drafts drafts) {
        public Result { findings = Map.copyOf(findings); reasons = List.copyOf(reasons); }
    }

    private static final Proposal FALLBACK = new Proposal(Verdict.NEEDS_REVIEW, Category.UNKNOWN, Severity.UNASSESSED,
            Hypothesis.UNDETERMINED, Advice.ASK_SUPPORT, List.of());
    private static final Map<Check, Set<Finding>> ALLOWED = Map.of(
            Check.GL_PACKAGE_RULE, Set.of(Finding.GL_COMPARISON_BODY_MATCHES, Finding.PACKAGE_CHANGED),
            Check.FINANCE_RECONCILIATION, Set.of(Finding.GROUP_DIFFERENCE_REPRODUCED, Finding.NO_GROUP_DIFFERENCE),
            Check.PACKAGE_RULE, Set.of(Finding.RULE_MATCHES_REVIEWED_ZERO_BRANCH, Finding.PACKAGE_CHANGED),
            Check.ENDORSEMENT_PAIR, Set.of(Finding.PAIR_CONFIRMED_BY_EXISTING_POLICY, Finding.PAIR_INCONCLUSIVE, Finding.PAIR_CONTRADICTS),
            Check.CAPACITY_AT_EVENT, Set.of(Finding.SPACE_EXHAUSTION_AT_EVENT, Finding.NO_MATCHING_SPACE_EVIDENCE),
            Check.SERVICE_HEALTH, Set.of(Finding.APPLICATION_OUTAGE_CONFIRMED, Finding.APPLICATION_DB_CONNECTION_FAILURE_CONFIRMED,
                    Finding.MONITOR_UNREACHABLE, Finding.SERVICE_HEALTHY),
            Check.TRANSACTION_IMPACT, Set.of(Finding.MULTIPLE_APPROVALS_FAILED, Finding.SINGLE_FAILURE,
                    Finding.MONTH_END_BLOCKED, Finding.WIDER_POSTING_IMPACT),
            Check.VALIDATION_RULE, Set.of(Finding.EXPECTED_RULE_CONFIRMED, Finding.RULE_UNCLEAR),
            Check.DYNAMIC_PACKAGE_SOURCE, Set.of(Finding.SOURCE_VALIDATION_CONDITION, Finding.SOURCE_EXCEPTION_PROPAGATION,
                    Finding.SOURCE_MISSING_CONFIGURATION, Finding.SOURCE_INCORRECT_DATA,
                    Finding.SOURCE_CALCULATION_FAILURE, Finding.SOURCE_APPLICATION_DEFECT,
                    Finding.SOURCE_WRAPPED, Finding.SOURCE_INCONCLUSIVE, Finding.NO_STACK_TO_INSPECT));

    private static boolean valid(Check c, Finding f) {
        return f == Finding.CHECK_UNAVAILABLE || (c != null && f != null && ALLOWED.get(c).contains(f));
    }

    private static Set<Check> offered(Context ctx) {
        Set<Check> out = EnumSet.noneOf(Check.class);
        if (ctx.scope.mode() != Mode.HISTORICAL) out.addAll(ctx.enabled);
        if (!ctx.facts.premium()) {
            out.remove(Check.PACKAGE_RULE);
            out.remove(Check.ENDORSEMENT_PAIR);
        }
        if (!ctx.facts.finance()) {
            out.remove(Check.GL_PACKAGE_RULE);
            out.remove(Check.FINANCE_RECONCILIATION);
        }
        out.removeAll(ctx.confirmedFacts.keySet());
        return out;
    }

    private static Finding read(Context ctx, Reader reader, Check check) {
        if (!offered(ctx).contains(check)) return Finding.CHECK_UNAVAILABLE;
        try {
            Observation o = reader.read(ctx.scope, check);
            if (o != null && ctx.scope.equals(o.scope) && check == o.check && valid(check, o.finding)) return o.finding;
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
        } catch (Exception ignored) {
            // Driver errors may contain private values.
        }
        return Finding.CHECK_UNAVAILABLE;
    }

    public static First begin(Context ctx, Model model, Origin origin, Reader reader) {
        var evidence = new EnumMap<Check, Finding>(Check.class);
        evidence.putAll(ctx.confirmedFacts);
        var options = offered(ctx);
        if (ctx.scope.mode() != Mode.HISTORICAL && model != null && origin != null && origin != Origin.RULE_FALLBACK) {
            try {
                var plan = model.propose(new ModelInput(ctx.facts, options, evidence, Opinion.NOT_CONSULTED, null, false))
                        .checkedFor(ctx.facts);
                if (!options.containsAll(plan.requests)) throw new IllegalArgumentException();
                for (Check check : plan.requests) evidence.put(check, read(ctx, reader, check));
                return new First(ctx, plan, origin, evidence);
            } catch (Exception failure) {
                if (failure instanceof InterruptedException) Thread.currentThread().interrupt();
            }
        }
        return new First(ctx, FALLBACK, Origin.RULE_FALLBACK, evidence);
    }

    static String label(Object value) {
        String text = value.toString().replace('_', ' ').toLowerCase(Locale.ROOT);
        return Character.toUpperCase(text.charAt(0)) + text.substring(1);
    }
    static String list(Collection<?> values) {
        return values.stream().map(v -> v instanceof String s ? s : label(v)).sorted().collect(Collectors.joining(", "));
    }

    /** Blind second opinion: deliberately exclude both recommendations and private case scope. */
    public static String question(First pass) {
        Facts f = pass.context.facts;
        return (pass.context.scope.simulated ? "Simulation only. " : "")
                + "Please independently review this masked insurance scenario. Operation: " + label(f.operation)
                + ". Codes: " + (f.codes.isEmpty() ? "none disclosed" : list(f.codes)) + ". Symptoms: " + list(f.signals)
                + ". Events: " + f.events + ". Distinct masked labels: " + f.referenceLabels
                + " (policy and user counts unknown). Event span: " + f.spanSeconds + " seconds. Evidence: "
                + (pass.findings.isEmpty() ? "unavailable" : list(pass.findings.values()))
                + ". Is this an expected validation, genuine issue, transient event or uncertain? Suggest a category, "
                + "impact-based severity, one missing check and a relevant permitted precedent if available. "
                + "Separate a past precedent from this case. Do not include sensitive data, SQL or fixes. Do not create or change tickets.";
    }

    private static boolean urgent(Collection<Finding> values) {
        return values.contains(Finding.APPLICATION_OUTAGE_CONFIRMED)
                || values.contains(Finding.APPLICATION_DB_CONNECTION_FAILURE_CONFIRMED)
                || values.contains(Finding.SPACE_EXHAUSTION_AT_EVENT)
                || values.contains(Finding.MULTIPLE_APPROVALS_FAILED);
    }
    public static boolean immediateAlertCandidate(Context ctx) {
        return ctx.retainedAlert || urgent(ctx.confirmedFacts.values()) || ctx.siteFloor == Severity.CRITICAL;
    }

    /** Explicit analyst check, independent of the adviser. No opinion is invented to obtain package evidence. */
    public static First verifyLocal(First first, Scope current, Check check, Reader reader) {
        if (!first.context.scope.equals(current) || !offered(first.context).contains(check)
                || first.findings.containsKey(check)) throw new IllegalArgumentException("Invalid evidence request");
        var findings = new EnumMap<Check, Finding>(Check.class);
        findings.putAll(first.findings);
        findings.put(check, read(first.context, reader, check));
        return new First(first.context, first.recommendation, first.origin, findings);
    }

    public static Result finish(First first, Scope current, AdviceFromInaia review, Model model, Reader reader) {
        Context ctx = first.context;
        if (!ctx.scope.equals(current) || !current.equals(review.scope))
            throw new IllegalArgumentException("Stale or out-of-scope decision");
        var ev = new EnumMap<Check, Finding>(Check.class);
        ev.putAll(first.findings);
        if (review.requested != null && !ev.containsKey(review.requested))
            ev.put(review.requested, read(ctx, reader, review.requested));

        Proposal decision = FALLBACK;
        Origin origin = first.origin;
        if (origin != Origin.RULE_FALLBACK) {
            try {
                decision = model.propose(new ModelInput(ctx.facts, Set.of(), ev, review.opinion, review.requested, true))
                        .checkedFor(ctx.facts);
                if (!decision.requests.isEmpty()) throw new IllegalArgumentException();
            } catch (Exception failure) {
                if (failure instanceof InterruptedException) Thread.currentThread().interrupt();
                origin = Origin.RULE_FALLBACK;
                decision = FALLBACK;
            }
        }
        var reasons = new ArrayList<String>();
        var v = ev.values();
        Severity severity = decision.severity;
        Verdict verdict = decision.verdict;
        Category category = decision.category;
        boolean critical = urgent(v);
        boolean conflicting = review.opinion == Opinion.DISAGREES || v.contains(Finding.PAIR_CONTRADICTS)
                || v.contains(Finding.PACKAGE_CHANGED) || v.contains(Finding.NO_GROUP_DIFFERENCE);
        boolean missing = review.manualOnly || v.contains(Finding.CHECK_UNAVAILABLE) || v.contains(Finding.PAIR_INCONCLUSIVE)
                || v.contains(Finding.SOURCE_INCONCLUSIVE) || v.contains(Finding.SOURCE_WRAPPED)
                || v.contains(Finding.RULE_UNCLEAR) || v.contains(Finding.MONITOR_UNREACHABLE);
        if (origin == Origin.RULE_FALLBACK) reasons.add("Use the rule brief. No accepted final AI decision.");
        if (review.manualOnly) reasons.add("Unsupported request: keep an open manual investigation item. Evidence missing.");
        if (v.contains(Finding.MONITOR_UNREACHABLE)) reasons.add("Monitoring visibility is lost. Confirm application health separately.");
        if (v.contains(Finding.PACKAGE_CHANGED)) reasons.add("The package has changed. Request a new deployment review.");
        if (v.contains(Finding.PAIR_CONTRADICTS)) reasons.add("The linked failure had matching detail rows.");
        if (missing) reasons.add("A requested check is unavailable or inconclusive.");
        if (conflicting) reasons.add("Conflicting guidance or evidence requires human review.");
        boolean confirmed = ctx.facts.premium() && current.mode == Mode.CONNECTED
                && v.contains(Finding.PAIR_CONFIRMED_BY_EXISTING_POLICY) && !v.contains(Finding.PACKAGE_CHANGED);
        boolean financeConfirmed = ctx.facts.finance() && current.mode == Mode.CONNECTED
                && v.contains(Finding.GL_COMPARISON_BODY_MATCHES) && v.contains(Finding.GROUP_DIFFERENCE_REPRODUCED);
        int level = confirmed || financeConfirmed ? 3
                : (ctx.facts.finance() || ctx.facts.premium() || decision.hypothesis != Hypothesis.UNDETERMINED ? 2 : 1);
        boolean unsupportedCritical = (severity == Severity.CRITICAL || first.recommendation.severity == Severity.CRITICAL)
                && !critical && ctx.siteFloor != Severity.CRITICAL && !ctx.retainedAlert;
        if (unsupportedCritical) {
            severity = Severity.HIGH;
            reasons.add("Critical impact lacks independent support. Review urgently.");
        }
        if (ctx.siteFloor.ordinal() > severity.ordinal()) {
            severity = ctx.siteFloor;
            reasons.add("The configured minimum priority applies.");
        }
        if (critical) {
            severity = Severity.CRITICAL;
            verdict = Verdict.GENUINE_ISSUE;
            reasons.add("Independent evidence confirms critical impact.");
        }
        if (!critical && (conflicting || missing || origin == Origin.RULE_FALLBACK)) verdict = Verdict.NEEDS_REVIEW;
        if (first.origin == Origin.RULE_FALLBACK && !critical && !missing && !conflicting && !ctx.attentionRequired
                && ctx.facts.events == 1 && v.contains(Finding.EXPECTED_RULE_CONFIRMED) && severity == Severity.LOW) {
            verdict = Verdict.EXPECTED_VALIDATION;
            category = Category.BUSINESS_VALIDATION;
            reasons.add("An applicable reviewed rule confirms this isolated validation.");
        }
        if (verdict == Verdict.EXPECTED_VALIDATION && (!v.contains(Finding.EXPECTED_RULE_CONFIRMED)
                || ctx.attentionRequired || ctx.facts.events > 1 || confirmed
                || category != Category.BUSINESS_VALIDATION || severity != Severity.LOW)) {
            verdict = Verdict.NEEDS_REVIEW;
            reasons.add("Do not suppress an uncorroborated or repeated validation.");
        }
        if (!critical && v.contains(Finding.EXPECTED_RULE_CONFIRMED) && decision.verdict == Verdict.GENUINE_ISSUE) {
            verdict = Verdict.NEEDS_REVIEW;
            reasons.add("A local validation rule conflicts with the assessment.");
        }
        if (unsupportedCritical) verdict = Verdict.NEEDS_REVIEW;
        if (review.requested != null) reasons.add("INAIA requested a check: " + label(review.requested) + ".");
        if (critical && conflicting) reasons.add("Preserve the critical alert while a person reviews the cause.");
        if (!critical && verdict == Verdict.GENUINE_ISSUE && (category == Category.UNKNOWN
                || severity == Severity.UNASSESSED || decision.hypothesis == Hypothesis.UNDETERMINED)) verdict = Verdict.NEEDS_REVIEW;
        if (!critical && ctx.facts.unmapped()) {
            verdict = Verdict.NEEDS_REVIEW;
            reasons.add("An unmapped symptom needs a person to classify it.");
        }
        if (!critical && ctx.attentionRequired && verdict == Verdict.TRANSIENT) verdict = Verdict.NEEDS_REVIEW;
        if (!critical && confirmed && origin != Origin.RULE_FALLBACK && decision.hypothesis != Hypothesis.MISSING_PREMIUM_DETAIL) {
            verdict = Verdict.NEEDS_REVIEW;
            reasons.add("The proposed hypothesis differs from the verified case condition.");
        }
        if (ctx.retainedAlert && !critical && ctx.siteFloor != Severity.CRITICAL) {
            severity = Severity.CRITICAL;
            verdict = Verdict.NEEDS_REVIEW;
            reasons.add("An earlier critical alert remains open. Reconfirm impact; prior observations do not prove current conditions.");
        }
        if (ctx.facts.operation == Operation.FINANCIAL_POSTING) {
            if (!ctx.facts.finance()) {
                level = 1;
                category = Category.UNKNOWN;
                if (!critical) verdict = Verdict.NEEDS_REVIEW;
                reasons.add("Incomplete posting signature. Verify the original nested error before diagnosing it.");
            } else {
                if (category == Category.UNKNOWN || category == Category.BUSINESS_VALIDATION) category = Category.FINANCE_CONTROL;
                if (!critical && (verdict != Verdict.GENUINE_ISSUE || decision.hypothesis != Hypothesis.REPORTED_TOTALS_DIFFER
                        || conflicting || missing)) verdict = Verdict.NEEDS_REVIEW;
                if (v.contains(Finding.MONTH_END_BLOCKED) || v.contains(Finding.WIDER_POSTING_IMPACT)) {
                    if (severity.ordinal() < Severity.HIGH.ordinal()) severity = Severity.HIGH;
                    reasons.add("Independent evidence of broader posting impact warrants at least High priority.");
                }
                reasons.add("Posting was rejected. A working finance control can still require support.");
                if (v.contains(Finding.NO_GROUP_DIFFERENCE)) reasons.add("The reviewed groups do not reproduce the reported difference.");
                if (!financeConfirmed) reasons.add("The message is not an independent reconciliation.");
            }
        }
        if (critical && category == Category.BUSINESS_VALIDATION) category = Category.UNKNOWN;
        Route route = severity == Severity.CRITICAL ? Route.ALERT_CANDIDATE
                : verdict == Verdict.EXPECTED_VALIDATION ? Route.KEEP_IN_LOG
                : verdict == Verdict.GENUINE_ISSUE && severity.ordinal() >= Severity.MEDIUM.ordinal() ? Route.ALERT_CANDIDATE
                : Route.ANALYST_REVIEW;
        Drafts drafts = ReviewDrafts.compose(ctx, decision, origin, verdict, category, severity, route, level,
                ev, review, reasons, critical, conflicting, missing);
        return new Result(first.recommendation, decision, origin, verdict, category, severity, route, level, ev,
                review.opinion, reasons, drafts);
    }
}
