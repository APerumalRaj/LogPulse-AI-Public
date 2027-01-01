package logpulse.triage;

import static logpulse.triage.Triage.*;

import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;

/** Only typed values and reviewed prose enter the drafts. No destination, project or delivery command. */
final class ReviewDrafts {
    private ReviewDrafts() {}

    static Drafts compose(Context ctx, Proposal suggestion, Origin origin, Verdict verdict, Category category,
                          Severity priority, Route route, int level, Map<Check, Finding> findings,
                          AdviceFromInaia opinion, List<String> reasons, boolean critical, boolean conflict, boolean missing) {
        Facts f = ctx.facts();
        boolean simulated = ctx.scope().simulated();
        boolean historical = ctx.scope().mode() == Mode.HISTORICAL;
        String mode = simulated ? "Simulated case" : historical ? "Historical replay" : "DEV/UAT review";
        String source = switch (origin) {
            case GEMINI -> "Gemini";
            case OPENAI -> "OpenAI";
            case GROK -> "Grok";
            case TEST_DOUBLE -> "Simulated model";
            case RULE_FALLBACK -> "Local rule, no accepted final AI decision";
        };
        String subject = "[" + mode + "] [" + label(priority) + "] " + label(f.operation()) + " - " + label(category);
        String facts = f.events() + (f.events() == 1 ? " event, " : " events, ")
                + f.referenceLabels() + (f.referenceLabels() == 1 ? " distinct masked label, " : " distinct masked labels, ")
                + f.spanSeconds() + (f.spanSeconds() == 1 ? " second" : " seconds") + " from first to last. Symptoms: " + list(f.signals())
                + ". Codes: " + (f.codes().isEmpty() ? "none disclosed" : list(f.codes())) + ".";
        String evidence = findings.isEmpty() ? "No independent checks returned." :
                findings.entrySet().stream().sorted(Map.Entry.comparingByKey())
                        .map(e -> label(e.getKey()) + ": " + label(e.getValue())).collect(Collectors.joining("; ")) + ".";
        String impact = critical ? "Independent evidence confirms critical impact. Verify the extent immediately."
                : "Business scope is not confirmed. Masked labels are not counts of customers or policies.";
        String condition = level == 3
                ? "The linked failure had zero matching details and the independent control had matches. This covers only that case."
                : f.premium() && origin == Origin.RULE_FALLBACK
                ? "The premium signature suggests a missing endorsement detail match."
                : verdict == Verdict.EXPECTED_VALIDATION
                ? "The isolated validation is consistent with the effective reviewed business rule."
                : hypothesis(suggestion.hypothesis());
        if (critical && level != 3 && suggestion.verdict() != Verdict.GENUINE_ISSUE)
            condition = "The impact is verified independently of the proposed explanation.";
        if (f.premium() && (findings.containsValue(Finding.PAIR_CONTRADICTS)
                || findings.containsValue(Finding.PACKAGE_CHANGED)))
            condition = "The earlier premium hypothesis is withdrawn because the evidence conflicts.";
        String uncertainty = "Underlying cause unconfirmed."
                + (findings.containsValue(Finding.RULE_MATCHES_REVIEWED_ZERO_BRANCH)
                ? " A matching package body cannot prove branch execution." : "")
                + (ctx.scope().mode() == Mode.HISTORICAL ? " Replay does not establish transaction-time state." : "");
        String next = conflict ? "Reconcile the conflicting findings with support before proposing a fix."
                : missing && opinion.requested() != null ? followUp(opinion.requested())
                : f.premium() && origin == Origin.RULE_FALLBACK
                ? "Confirm endorsement keys privately and compare time-aligned detail counts."
                : advice(suggestion.nextCheck());
        if (f.operation() == Operation.FINANCIAL_POSTING) {
            if (f.finance()) {
                condition = (simulated ? "The simulated log" : historical ? "The historical log" : "The monitored log")
                        + " reports finance-header rejection: debit and credit did not tally. The validation prevented normal completion.";
                uncertainty = (level == 3 ? "A linked event-time group exceeded the reviewed tolerance. "
                        : "Missing proof: the event-time group breakdown and applicable finance comparison. ")
                        + "Underlying cause unverified. No example of successful delivery or correction.";
                next = "Ask the finance owner to reconcile debit and credit at event time by ledger, period, posting group "
                        + "and currency using the reviewed sign, rounding, conversion and tolerance rules. "
                        + "Trace the first divergence; use only an approved correction after verification. "
                        + "Supervised retest: balanced groups, one intended outcome and no duplicate. Do not re-post automatically.";
            } else {
                condition = "A partial posting signal is present. The immediate condition is unknown.";
                uncertainty = "The full nested error and transaction link are missing. No cause is established.";
                next = "Verify the complete nested posting error and affected operation with the finance owner.";
            }
            if (!critical) impact = "Logged occurrences are not independently verified attempts or document counts.";
        }
        if (critical || priority == Severity.CRITICAL) next = "Preserve the urgent escalation. " + next;
        String assessment = "Assessment: " + label(verdict) + ". Decision source: " + source + ". Evidence level " + level
                + ".\nRecommended urgency: " + (origin == Origin.RULE_FALLBACK
                ? f.finance() ? "Medium (isolated posting review baseline)" : "unavailable" : label(suggestion.severity()))
                + ". Policy priority: " + label(priority) + ". Notification recommendation: " + label(route) + ".";
        String aiNotes = "";
        if (origin != Origin.RULE_FALLBACK) {
            var notes = new StringBuilder();
            if (!suggestion.rationale().isEmpty()) notes.append("\nAI probable cause rationale: ").append(suggestion.rationale());
            if (!suggestion.evidenceGap().isEmpty()) notes.append("\nAI missing information: ").append(suggestion.evidenceGap());
            if (!suggestion.recommendedAction().isEmpty()) notes.append("\nAI recommended resolution: ").append(suggestion.recommendedAction());
            aiNotes = notes.toString();
        }
        String review = "INAIA: " + label(opinion.opinion()) + ". " + String.join(" ", reasons);
        String common = facts + "\nImpact: " + impact + "\n" + condition + " " + uncertainty
                + "\n" + assessment + aiNotes + "\n" + review.stripTrailing() + "\nNext verification: " + next;
        String rca = "RCA FOR REVIEW\n" + subject + "\n" + common + "\nEvidence: " + evidence;
        String email = "UNSENT EMAIL\nSubject: " + subject + "\n\nSupport team,\n" + common + "\nEvidence: " + evidence;
        String reproduction = simulated ? "Local synthetic workflow only. No business transaction verified."
                : historical ? "Masked historical replay only. No live reproduction."
                : "No verified reproduction steps supplied. Confirm privately with the tester.";
        String jira = "UNSUBMITTED JIRA / JSM DRAFT\nSummary: " + subject + "\nOperation: " + label(f.operation())
                + "\n" + common + "\nEvidence: " + evidence + "\nReproduction: " + reproduction
                + "\nMissing evidence: " + (missing ? "Resolve unavailable or inconclusive checks. " : "") + uncertainty
                + "\nSuggested ticket priority: " + label(priority) + ". Reviewer to choose the project, routing and required fields."
                + "\nAcceptance: document the verified outcome, reconcile conflicting evidence and recheck the operation on approved test data.";
        return new Drafts(rca, email, jira);
    }

    private static String followUp(Check check) {
        return switch (check) {
            case GL_PACKAGE_RULE -> "Verify the active finance comparison and deployment with its owner.";
            case FINANCE_RECONCILIATION -> "Request a linked event-time reconciliation by posting group and currency.";
            case PACKAGE_RULE -> "Request a developer review of the deployed package and release.";
            case ENDORSEMENT_PAIR -> "Confirm complete keys privately and compare time-aligned failure and control counts.";
            case CAPACITY_AT_EVENT -> "Obtain capacity evidence for the affected database at the event time.";
            case SERVICE_HEALTH -> "Obtain independent evidence of application health.";
            case TRANSACTION_IMPACT -> "Confirm which distinct transactions actually failed.";
            case VALIDATION_RULE -> "Verify the effective business rule for this site.";
            case DYNAMIC_PACKAGE_SOURCE -> "Review the inspected PL/SQL package source branch with the application owner.";
        };
    }

    private static String advice(Advice advice) {
        return switch (advice) {
            case RECONCILE_FINANCE_GROUPS -> "Review the event-time posting groups with finance.";
            case CONFIRM_ENDORSEMENT_KEYS -> "Confirm the policy system ID, endorsement index and serial privately.";
            case COMPARE_DETAIL_COUNTS -> "Compare detail counts for a linked failure and independent success.";
            case VERIFY_INPUT_AND_AUTHORITY -> "Verify input and authority against the applicable rule.";
            case REVIEW_CONFIGURATION -> "Review the applicable configuration with the product owner.";
            case VERIFY_CAPACITY_AT_EVENT -> "Check allocation and free space at the event time.";
            case CHECK_SERVICE_HEALTH -> "Verify service health independently of the collector.";
            case TRACE_REQUEST -> "Review the request in an approved diagnostic tool.";
            case VERIFY_TRANSACTION_OUTCOMES -> "Verify affected operations and independent transaction outcomes.";
            case ASK_SUPPORT -> "Request a support review.";
        };
    }

    private static String hypothesis(Hypothesis hypothesis) {
        return switch (hypothesis) {
            case REPORTED_TOTALS_DIFFER -> "The operation reported differing totals. Independent evidence is required.";
            case MISSING_PREMIUM_DETAIL -> "The endorsement lookup may have found no matching detail rows.";
            case INPUT_RULE -> "An input or authority rule may have prevented the operation.";
            case CONFIGURATION_MISMATCH -> "The active configuration may differ from the expected setup.";
            case CAPACITY_PRESSURE -> "The database may have been unable to allocate space.";
            case SERVICE_FAILURE -> "The service or its connection may have been unavailable.";
            case APPLICATION_EXCEPTION -> "The application may have failed while processing the request.";
            case UPSTREAM_FAILURE -> "An upstream dependency may have failed.";
            case UNDETERMINED -> "The available signals do not identify a cause.";
        };
    }
}
