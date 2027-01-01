package logpulse.triage;

import static logpulse.triage.Triage.*;
import static logpulse.triage.Triage.Advice.*;
import static logpulse.triage.Triage.Category.*;
import static logpulse.triage.Triage.Check.*;
import static logpulse.triage.Triage.Finding.*;
import static logpulse.triage.Triage.Hypothesis.*;
import static logpulse.triage.Triage.Severity.*;
import static logpulse.triage.Triage.Verdict.*;
import static org.junit.jupiter.api.Assertions.assertEquals;

import java.io.IOException;
import java.lang.reflect.*;
import java.security.*;
import java.sql.*;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import javax.sql.DataSource;
import org.junit.jupiter.api.Test;

/** JUnit port of the supplied WorkflowCheck.main. All 33 checks use local doubles. */
class WorkflowCheckTest {
    private final Scope s = new Scope(Mode.SYNTHETIC, "X_PRIVATE_SITE", "PRIVATE_LOCAL_ID", 7);
    private final Facts f = new Facts(Operation.PREMIUM_ALLOCATION, Set.of("ORA-06502", "20039015", "20048214"),
            Set.of(Signal.PREMIUM_DETAILS_MISSING), 5, 5, 79);
    private final Context ctx = new Context(s, f, Set.of(PACKAGE_RULE, ENDORSEMENT_PAIR), Map.of(), UNASSESSED, false);
    private final Proposal tentative = new Proposal(NEEDS_REVIEW, DATA, MEDIUM, MISSING_PREMIUM_DETAIL,
            CONFIRM_ENDORSEMENT_KEYS, List.of(PACKAGE_RULE));
    private final Proposal likely = new Proposal(GENUINE_ISSUE, DATA, HIGH, MISSING_PREMIUM_DETAIL, COMPARE_DETAIL_COUNTS, List.of());
    private final Model model = in -> in.finalPass() ? likely : tentative;
    private final Reader reader = (sc, c) -> new Observation(sc, c,
            c == PACKAGE_RULE ? RULE_MATCHES_REVIEWED_ZERO_BRANCH : PAIR_INCONCLUSIVE);
    private int n;

    private void check(boolean ok, String purpose) {
        if (!ok) throw new AssertionError(purpose);
        n++;
    }
    private Result resolve(Context x, Model m, AdviceFromInaia a, Reader r) {
        return finish(begin(x, m, Origin.TEST_DOUBLE, r), x.scope(), a, m, r);
    }
    private Result resolve(Context x, Model m) { return resolve(x, m, AdviceFromInaia.skip(x.scope()), reader); }
    private Context evidence(Check c, Finding fact) { return new Context(s, f, ctx.enabled(), Map.of(c, fact), UNASSESSED, false); }
    private Proposal proposal(Verdict v, Category c, Severity sev) {
        return new Proposal(v, c, sev, MISSING_PREMIUM_DETAIL, COMPARE_DETAIL_COUNTS, List.of());
    }
    private Map<String, Object> response() {
        var x = new HashMap<String, Object>();
        x.put("category", "DATA");
        x.put("severity", "HIGH");
        x.put("verdict", "GENUINE_ISSUE");
        x.put("hypothesis", "MISSING_PREMIUM_DETAIL");
        x.put("nextCheck", "COMPARE_DETAIL_COUNTS");
        x.put("requests", List.of());
        return x;
    }
    private static <T> T proxy(Class<T> type, InvocationHandler h) {
        return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[]{type}, h));
    }
    private DataSource fakeDb(String line) {
        var count = new AtomicInteger();
        ResultSet rs = proxy(ResultSet.class, (o, m, a) -> switch (m.getName()) {
            case "next" -> count.incrementAndGet() == 1;
            case "getString" -> line;
            case "getInt" -> 1;
            case "close" -> null;
            default -> throw new AssertionError("unexpected result operation");
        });
        PreparedStatement ps = proxy(PreparedStatement.class, (o, m, a) -> switch (m.getName()) {
            case "executeQuery" -> rs;
            case "close", "setQueryTimeout", "setMaxRows", "setFetchSize", "setString" -> null;
            default -> throw new AssertionError("unexpected SQL operation");
        });
        Connection cn = proxy(Connection.class, (o, m, a) -> switch (m.getName()) {
            case "prepareStatement" -> {
                String sql = (String) a[0];
                if (!sql.contains("FROM SYS.ALL_SOURCE") || !sql.contains("owner = ?") || !sql.contains("PGIPK_INSTALLMENT_COVER"))
                    throw new AssertionError("unexpected SQL");
                yield ps;
            }
            case "close" -> null;
            default -> throw new AssertionError("unexpected database call");
        });
        return proxy(DataSource.class, (o, m, a) -> cn);
    }

    @Test void suppliedWorkflow() throws Exception {
        var pass = begin(ctx, model, Origin.TEST_DOUBLE, reader);
        check(pass.findings().get(PACKAGE_RULE) == RULE_MATCHES_REVIEWED_ZERO_BRANCH, "requested package check");
        check(!question(pass).contains("PRIVATE") && !question(pass).contains("GENUINE_ISSUE"), "masked independent question");
        var normal = resolve(ctx, model);
        check(normal.before().severity() == MEDIUM && normal.after().severity() == HIGH && normal.level() == 2, "proposal can change after evidence");
        check(normal.drafts().email().contains("UNSENT") && normal.drafts().jira().contains("UNSUBMITTED")
                && normal.drafts().rca().contains("Evidence"), "three local drafts");
        check(resolve(ctx, model, new AdviceFromInaia(s, Opinion.AGREES, null), reader).level() == 2, "AI agreement never confirms a case");
        var diff = resolve(ctx, model, new AdviceFromInaia(s, Opinion.DISAGREES, null), reader);
        check(diff.verdict() == NEEDS_REVIEW && diff.route() == Route.ANALYST_REVIEW, "disagreement escalates for review");
        var more = resolve(ctx, model, new AdviceFromInaia(s, Opinion.NEEDS_DATA, ENDORSEMENT_PAIR), reader);
        check(more.findings().get(ENDORSEMENT_PAIR) == PAIR_INCONCLUSIVE && more.verdict() == NEEDS_REVIEW, "one extra data check");
        var deny = resolve(ctx, model, new AdviceFromInaia(s, Opinion.NEEDS_DATA, SERVICE_HEALTH), reader);
        check(deny.findings().get(SERVICE_HEALTH) == CHECK_UNAVAILABLE, "unsupported INAIA request denied");
        var wrong = new Scope(Mode.SYNTHETIC, s.site(), s.localIncident(), 8);
        try { finish(pass, wrong, AdviceFromInaia.skip(s), model, reader); throw new AssertionError(); }
        catch (IllegalArgumentException e) { check(true, "stale revision rejected"); }
        var mismatched = resolve(ctx, model, AdviceFromInaia.skip(s),
                (sc, c) -> new Observation(wrong, c, RULE_MATCHES_REVIEWED_ZERO_BRANCH));
        check(mismatched.findings().get(PACKAGE_RULE) == CHECK_UNAVAILABLE, "evidence must bind to same incident revision");
        var fabricated = resolve(ctx, model, AdviceFromInaia.skip(s), (sc, c) -> new Observation(sc, c, SPACE_EXHAUSTION_AT_EVENT));
        check(fabricated.findings().get(PACKAGE_RULE) == CHECK_UNAVAILABLE, "unrelated findings rejected");
        check(resolve(ctx, in -> proposal(GENUINE_ISSUE, DATA, CRITICAL)).severity() == HIGH, "five labels cannot prove critical impact");
        check(resolve(ctx, in -> proposal(EXPECTED_VALIDATION, BUSINESS_VALIDATION, LOW)).route() == Route.ANALYST_REVIEW, "unconfirmed validation never silenced");
        var validationFacts = new Facts(Operation.POLICY_APPROVAL, Set.of("ORA-06502"), Set.of(Signal.REQUIRED_FIELD), 1, 1, 0);
        var validation = new Context(s, validationFacts, Set.of(), Map.of(VALIDATION_RULE, EXPECTED_RULE_CONFIRMED), UNASSESSED, false);
        Model expected = in -> new Proposal(EXPECTED_VALIDATION, BUSINESS_VALIDATION, LOW, INPUT_RULE, VERIFY_INPUT_AND_AUTHORITY, List.of());
        check(resolve(validation, expected).route() == Route.KEEP_IN_LOG, "confirmed isolated validation");
        check(resolve(new Context(s, validationFacts, Set.of(), validation.confirmedFacts(), LOW, true), expected).route() == Route.ANALYST_REVIEW, "widespread validation requires inspection");
        check(resolve(new Context(s, f, ctx.enabled(), Map.of(), HIGH, false), in -> proposal(GENUINE_ISSUE, DATA, LOW)).severity() == HIGH, "site floor preserved");
        var outage = evidence(SERVICE_HEALTH, APPLICATION_OUTAGE_CONFIRMED);
        var urgent = resolve(outage, in -> { throw new IOException("timeout"); });
        check(immediateAlertCandidate(outage) && urgent.severity() == CRITICAL && urgent.route() == Route.ALERT_CANDIDATE, "confirmed outage survives AI failure");
        check(resolve(evidence(SERVICE_HEALTH, MONITOR_UNREACHABLE), model).verdict() == NEEDS_REVIEW, "monitor loss alone cannot prove outage");
        check(resolve(evidence(TRANSACTION_IMPACT, MULTIPLE_APPROVALS_FAILED), expected).severity() == CRITICAL, "verified multiple approval failures");
        check(resolve(evidence(CAPACITY_AT_EVENT, SPACE_EXHAUSTION_AT_EVENT), expected).severity() == CRITICAL, "verified space exhaustion");
        check(resolve(evidence(ENDORSEMENT_PAIR, PAIR_CONFIRMED_BY_EXISTING_POLICY), model).level() == 2, "synthetic evidence cannot elevate a real claim");
        var uat = new Context(new Scope(Mode.CONNECTED, "test", "demo", 1), f, Set.of(), Map.of(ENDORSEMENT_PAIR, PAIR_CONFIRMED_BY_EXISTING_POLICY), LOW, false);
        check(resolve(uat, in -> likely).level() == 3, "mock of trusted host policy permits case-specific L3");
        check(resolve(evidence(ENDORSEMENT_PAIR, PAIR_CONTRADICTS), model).verdict() == NEEDS_REVIEW, "contradiction held for human review");
        var historical = new Context(new Scope(Mode.HISTORICAL, "masked", "example", 1), f, ctx.enabled(), Map.of(), UNASSESSED, false);
        Result r = resolve(historical, in -> { throw new AssertionError("historical model call"); });
        check(r.origin() == Origin.RULE_FALLBACK && r.level() == 2, "historical mode stays offline");
        var other = new Context(s, validationFacts, Set.of(PACKAGE_RULE), Map.of(), UNASSESSED, false);
        check(resolve(other, model).origin() == Origin.RULE_FALLBACK, "inapplicable proposal refused");
        var valid = new GeminiTriage(payload -> {
            if (payload.toString().contains("PRIVATE") || !payload.toString().contains("20039015")) throw new AssertionError();
            return response();
        });
        check(resolve(ctx, valid).severity() == HIGH, "structured request and typed response");
        var unsafe = new GeminiTriage(payload -> { var x = response(); x.put("query", "UNTRUSTED"); return x; });
        check(resolve(ctx, unsafe).origin() == Origin.RULE_FALLBACK, "extra fields rejected");
        var unknown = new GeminiTriage(payload -> { var x = response(); x.put("category", "NOT_VALID"); return x; });
        check(resolve(ctx, unknown).origin() == Origin.RULE_FALLBACK, "unknown classes rejected");
        var chain = new GeminiTriage(payload -> { var x = response(); x.put("requests", List.of("PACKAGE_RULE")); return x; });
        check(resolve(ctx, chain).origin() == Origin.RULE_FALLBACK, "no recursive tools on final pass");
        var digest = MessageDigest.getInstance("SHA-256");
        ReviewedPackage.addLine(digest, 1, "fictional reviewed line");
        String hash = HexFormat.of().formatHex(digest.digest());
        check(ReviewedPackage.inspect(fakeDb("fictional reviewed line"), "TEST", hash) == RULE_MATCHES_REVIEWED_ZERO_BRANCH, "package digest equals reviewed fake source");
        check(ReviewedPackage.inspect(fakeDb("changed"), "TEST", hash) == PACKAGE_CHANGED, "package drift");
        check(ReviewedPackage.inspect(fakeDb("not read"), "TEST", null) == CHECK_UNAVAILABLE, "missing local review baseline");
        try { new Facts(Operation.OTHER, Set.of("an email or a raw stack"), Set.of(), 1, 0, 0); throw new AssertionError(); }
        catch (IllegalArgumentException e) { check(true, "unstructured code input rejected"); }
        assertEquals(33, n);
    }
}
