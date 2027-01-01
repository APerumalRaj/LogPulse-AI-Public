package io.logpulse;

import static io.logpulse.Domain.*;

import java.util.List;
import java.util.Map;

record SupportBrief(Content content, String origin, String outcome, Long latencyMs) {
    record Content(String summary, String hypothesis, String missingEvidence, String suggestedCheck) {}
    record Facts(int events, int labels, int level) {
        Facts {
            if (events < 1 || labels < 0 || labels > events || (level != 2 && level != 3)) {
                throw new IllegalArgumentException("Invalid support facts");
            }
        }
        Map<String, Object> allowedInput() {
            return Map.of("operation", "cover premium apportionment",
                    "observations", Map.of("events", events, "reference_labels", labels, "matched_signature", true),
                    "known_rule", "The validation checks for zero matching premium details.",
                    "evidence_level", level, "case_counts_available", level == 3,
                    "allowed_checks", List.of(Check.KEYS.text, Check.COUNTS.text));
        }
    }

    // A finite vocabulary makes unsupported facts, instructions, severity or invented fixes unrepresentable.
    static Map<String, List<String>> choices(int level) {
        return Map.of(
                "summary", List.of("Cover premium apportionment may be blocked.",
                        "The matched attempts point to a problem apportioning cover premium."),
                "hypothesis", level == 3
                        ? List.of("Only the linked failure had zero matching details in the comparison.",
                                  "The linked failure had no matching premium details; the control had matches.")
                        : List.of("The lookup may have found no premium details for the endorsement keys.",
                                  "Missing matching premium details are a likely condition, not a verified cause."),
                "missing_evidence", level == 3
                        ? List.of("Why the detail was missing is unknown.",
                                  "The comparison does not establish the underlying cause.")
                        : List.of("The exact keys and transaction-time counts need independent confirmation.",
                                  "The failure and a comparable success still need a time-aligned comparison."),
                "suggested_check", List.of(Check.KEYS.text, Check.COUNTS.text));
    }

    static SupportBrief deterministic(Incident incident, int level, String outcome, Long latency) {
        var text = choices(level);
        return new SupportBrief(new Content(text.get("summary").get(0), text.get("hypothesis").get(0),
                text.get("missing_evidence").get(0), incident.nextCheck().text), "Rule", outcome, latency);
    }

    static SupportBrief withdrawn() {
        return new SupportBrief(new Content("Premium apportionment needs review.",
                "The earlier hypothesis is withdrawn because the evidence conflicts.",
                "The immediate condition and underlying cause are unverified.",
                "Reconcile the linked comparison with the active package before proposing a fix."),
                "Rule", "WITHDRAWN", null);
    }

    static SupportBrief pending() {
        return new SupportBrief(new Content("Premium apportionment needs review.",
                "No current assessment is available.", "The evidence must be rechecked.",
                "Refresh the case and complete the enabled checks."), "Rule", "PENDING", null);
    }
}
