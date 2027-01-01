package io.logpulse;

import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.time.LocalDateTime;
import java.util.*;
import logpulse.triage.Triage.Finding;
import org.springframework.jdbc.core.JdbcTemplate;

/** Only the projection and typed result may leave the private evidence boundary. No GL executor dependency. */
final class FinanceEvidence {
    private FinanceEvidence() {}

    enum Outcome { EXPECTED_EXCEPTION, UNEXPECTED_EXCEPTION, NORMAL_RETURN, UNKNOWN }
    enum Rollback { SUCCEEDED, FAILED, UNKNOWN }
    enum PostState { UNCHANGED, CHANGED, UNKNOWN }
    record Observation(String alias, Outcome outcome, Rollback rollback, PostState postState, int candidates) {}
    record Run(UUID id, LocalDateTime start, LocalDateTime end, Observation view) {}

    // Separate runner evidence, never a source event. Refuse added keys, partial writes and other releases.
    static Run observation(Path directory, String releaseKey) {
        if (releaseKey == null || !Files.isDirectory(directory, LinkOption.NOFOLLOW_LINKS)) return null;
        Path file = directory.resolve("gl01-observation.properties");
        if (!Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS)) return null;
        try (var stream = Files.newInputStream(file, LinkOption.NOFOLLOW_LINKS)) {
            byte[] bytes = stream.readNBytes(1025);
            if (bytes.length > 1024 || bytes.length == 0 || bytes[bytes.length - 1] != '\n') return null;
            var values = new HashMap<String, String>();
            for (String line : new String(bytes, StandardCharsets.US_ASCII).lines().toList()) {
                String[] pair = line.split("=", -1);
                if (pair.length != 2 || values.putIfAbsent(pair[0], pair[1]) != null) return null;
            }
            if (values.size() != 8 || !releaseKey.equals(values.get("releaseKey"))) return null;
            UUID id = UUID.fromString(values.get("runId"));
            LocalDateTime start = LocalDateTime.parse(values.get("start")), end = LocalDateTime.parse(values.get("end"));
            int count = Integer.parseInt(values.get("candidates"));
            if (!id.toString().equals(values.get("runId")) || !end.isAfter(start) || end.isAfter(start.plusMinutes(5))
                    || count < 0 || count >= OracleSource.CAP) return null;
            return new Run(id, start, end, new Observation("GL-" + id.toString().substring(0, 8),
                    Outcome.valueOf(values.get("outcome")), Rollback.valueOf(values.get("rollback")),
                    PostState.valueOf(values.get("postState")), count));
        } catch (java.io.IOException | RuntimeException unavailable) {
            return null;
        }
    }

    enum Impact { UNKNOWN, ISOLATED, MONTH_END_BLOCKED, WIDER_POSTING_IMPACT }
    enum Convention { POSITIVE_SIDES, NEGATIVE_CREDITS }
    record Group(String partition, String currency, int expectedDebits, int expectedCredits,
                 List<String> debits, List<String> credits, String tolerance) {}
    // The partition is an opaque group token for the reviewed ledger/company/period/basis/posting group.
    // Components must already use the owner's reviewed conversion, rounding order and null treatment.
    record Breakdown(boolean reviewedSelection, boolean exactLocalBinds, boolean completeAtEvent,
                     boolean conversionRoundingAndNullsVerified, Convention convention, int expectedGroups,
                     List<Group> groups) {}
    record Report(String scope, long incidentId, int episode, int events, String eventTime, String fingerprint,
                  String packageSha256, String release, String deployment, String edition, String runId,
                  boolean independentTransactionAndDocumentLink, boolean reviewed, Impact impact, Breakdown breakdown) {}
    record Link(String runAlias, int confirmedAttempts, int confirmedDocuments) {}
    record Assessment(Link link, Finding comparison, Finding impact) {}

    static Assessment assess(Path file, JdbcTemplate jdbc, Domain.Scope scope, Domain.Incident incident,
                             PackageReview.Baseline baseline, Run run) {
        if (scope.mode() != Domain.Mode.CONNECTED || !Domain.GL_FAMILY.equals(incident.family())
                || baseline == null || !baseline.finance() || !baseline.signedOff() || !scope.key().equals(baseline.scope())) return null;
        Report r = ReviewedInput.read(file, Report.class);
        if (r == null || !r.reviewed || !r.independentTransactionAndDocumentLink || !scope.key().equals(r.scope)
                || incident.id() != r.incidentId || incident.episode() != r.episode || incident.occurrences() != r.events
                || !baseline.sha256().equals(r.packageSha256) || !baseline.release().equals(r.release)
                || !baseline.edition().equals(r.edition) || !baseline.deployment().equals(r.deployment)
                || r.fingerprint == null || !r.fingerprint.matches("[a-f0-9]{64}") || r.impact == null) return null;
        LocalDateTime time;
        try { time = LocalDateTime.parse(r.eventTime); } catch (RuntimeException invalid) { return null; }
        // Same-second duplicates remain ambiguous, even if another field on the report asserts a match.
        Integer links = jdbc.queryForObject("""
                SELECT COUNT(*) FROM lp_member m JOIN lp_event e ON m.scope=e.scope AND m.source_key=e.source_key
                WHERE m.scope=? AND m.incident_id=? AND e.classification='GL_MATCH' AND e.event_time=? AND e.fingerprint=?
                """, Integer.class, scope.key(), incident.id(), time, r.fingerprint);
        if (!Integer.valueOf(1).equals(links)) return null;
        String alias = null;
        if (r.runId != null) {
            if (run == null || !run.id.toString().equals(r.runId) || time.isBefore(run.start) || !time.isBefore(run.end)
                    || run.view.outcome != Outcome.EXPECTED_EXCEPTION || run.view.candidates < 1
                    || run.view.rollback != Rollback.SUCCEEDED || run.view.postState != PostState.UNCHANGED) return null;
            alias = run.view.alias;
        }
        Finding impact = switch (r.impact) {
            case MONTH_END_BLOCKED -> Finding.MONTH_END_BLOCKED;
            case WIDER_POSTING_IMPACT -> Finding.WIDER_POSTING_IMPACT;
            case ISOLATED -> Finding.SINGLE_FAILURE;
            case UNKNOWN -> null;
        };
        // One reviewed link, never extrapolated across an episode.
        return new Assessment(new Link(alias, 1, 1), compare(r.breakdown), impact);
    }

    static Finding compare(Breakdown data) {
        if (data == null || !data.reviewedSelection || !data.exactLocalBinds || !data.completeAtEvent
                || !data.conversionRoundingAndNullsVerified || data.convention == null
                || data.groups == null || data.groups.isEmpty() || data.expectedGroups != data.groups.size())
            return Finding.CHECK_UNAVAILABLE;
        var seen = new HashSet<String>();
        boolean different = false;
        try {
            for (Group g : data.groups) {
                if (g == null || g.partition == null || !g.partition.matches("[A-Z0-9_]{1,32}")
                        || g.currency == null || !g.currency.matches("[A-Z0-9_]{1,12}")
                        || !seen.add(g.partition + ":" + g.currency) || g.debits == null || g.credits == null
                        || g.debits.size() != g.expectedDebits || g.credits.size() != g.expectedCredits
                        || (g.debits.isEmpty() && g.credits.isEmpty())) return Finding.CHECK_UNAVAILABLE;
                BigDecimal debit = total(g.debits, false);
                BigDecimal credit = total(g.credits, data.convention == Convention.NEGATIVE_CREDITS);
                BigDecimal tolerance = amount(g.tolerance);
                if (tolerance.signum() < 0) return Finding.CHECK_UNAVAILABLE;
                BigDecimal signedDifference = debit.subtract(credit);
                if (signedDifference.abs().compareTo(tolerance) > 0) different = true;
            }
        } catch (IllegalArgumentException invalid) { return Finding.CHECK_UNAVAILABLE; }
        return different ? Finding.GROUP_DIFFERENCE_REPRODUCED : Finding.NO_GROUP_DIFFERENCE;
    }

    private static BigDecimal total(List<String> entries, boolean negative) {
        BigDecimal sum = BigDecimal.ZERO;
        for (String entry : entries) {
            BigDecimal value = amount(entry);
            if (negative) value = value.negate();
            if (value.signum() < 0) throw new IllegalArgumentException();
            sum = sum.add(value);
        }
        return sum;
    }

    private static BigDecimal amount(String token) {
        if (token == null || !token.matches("-?[0-9]{1,38}(?:\\.[0-9]{1,38})?")) throw new IllegalArgumentException();
        BigDecimal value = new BigDecimal(token);
        if (value.precision() > 38) throw new IllegalArgumentException();
        return value;
    }
}
