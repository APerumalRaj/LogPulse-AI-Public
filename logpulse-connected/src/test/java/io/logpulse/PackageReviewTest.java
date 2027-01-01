package io.logpulse;

import static io.logpulse.InvestigationLab.*;
import static io.logpulse.TriageTransportTest.*;
import static logpulse.triage.Triage.*;
import static org.assertj.core.api.Assertions.*;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.sql.*;
import java.time.Duration;
import java.util.HexFormat;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class PackageReviewTest {
    @TempDir Path directory;
    private final Domain.Scope scope = new Domain.Scope(Domain.Mode.CONNECTED, "DEV", "PACKAGE_TEST");
    private final TestStore.TestClock clock = new TestStore.TestClock();
    private final AtomicInteger sessions = new AtomicInteger();
    private final AtomicInteger reads = new AtomicInteger();
    private String body = "fictional reviewed line \u20ac\n";
    private String actualEdition = "EDITION";
    private boolean verified, readOnly, transaction, finance;
    private boolean validBody = true;
    private final OracleSource source = new OracleSource(scope, new byte[32], this::open, c -> {
        assertThat(readOnly && transaction).isTrue();
        verified = true;
        return AT;
    }, false);

    private static <T> T proxy(Class<T> type, InvocationHandler handler) {
        return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[]{type}, handler));
    }

    private Connection open() {
        sessions.incrementAndGet();
        verified = readOnly = transaction = false;
        return proxy(Connection.class, (obj, method, args) -> switch (method.getName()) {
            case "setReadOnly" -> { readOnly = (boolean) args[0]; yield null; }
            case "setAutoCommit" -> { transaction = !(boolean) args[0]; yield null; }
            case "prepareStatement" -> {
                assertThat(verified && readOnly && transaction).isTrue();
                String sql = (String) args[0];
                boolean sourceQuery = sql.contains("FROM SYS.ALL_SOURCE");
                if (sourceQuery) {
                    assertThat(sql).contains("owner = ?", finance ? "'PGIPK_GL'" : "PGIPK_INSTALLMENT_COVER",
                            "PACKAGE BODY", "ORDER BY line");
                    reads.incrementAndGet();
                } else assertThat(sql).contains("SELECT SYS_CONTEXT", "CURRENT_EDITION_NAME", "CURRENT_SCHEMA",
                        "FROM SYS.ALL_OBJECTS", "object_name = ?", "object_type = 'PACKAGE BODY'", "status = 'VALID'");
                yield statement(sourceQuery);
            }
            case "rollback", "close" -> null;
            default -> throw new AssertionError("Unexpected session operation");
        });
    }

    private PreparedStatement statement(boolean packageBody) {
        var row = new AtomicInteger();
        return proxy(PreparedStatement.class, (o, method, args) -> switch (method.getName()) {
            case "setQueryTimeout" -> { assertThat(args[0]).isEqualTo(5); yield null; }
            case "setMaxRows" -> { assertThat(args[0]).isEqualTo(10001); yield null; }
            case "setFetchSize", "close" -> null;
            case "setString" -> {
                assertThat(args[1]).isEqualTo(packageBody ? "FIXTURE" : finance ? "PGIPK_GL" : "PGIPK_INSTALLMENT_COVER");
                yield null;
            }
            case "executeQuery" -> proxy(ResultSet.class, (rs, call, input) -> switch (call.getName()) {
                case "next" -> row.incrementAndGet() == 1;
                case "getInt" -> packageBody || validBody ? 1 : 0;
                case "getString" -> packageBody ? body : input[0].equals(1) ? "FIXTURE" : actualEdition;
                case "close" -> null;
                default -> throw new AssertionError("Unexpected row operation");
            });
            default -> throw new AssertionError("Unexpected statement operation");
        });
    }

    private PackageReview.Baseline baseline() throws Exception {
        int bytes = body.getBytes(StandardCharsets.UTF_8).length;
        String hash = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                .digest(("1:" + bytes + ":" + body).getBytes(StandardCharsets.UTF_8)));
        return new PackageReview.Baseline(scope.key(), "FIXTURE", "R1", "EDITION", "BUILD1", hash,
                "20039015_ZERO_MATCHING_PREMIUM_DETAILS", true);
    }

    private PackageReview reviews() {
        return new PackageReview(source, clock, directory, true, "FIXTURE", "R1", "EDITION", "BUILD1");
    }

    @Test void invalidObjectIsNotAuthorityAndUnavailableCheckCanRecover() throws Exception {
        JSON.writeValue(directory.resolve("package-baseline.json").toFile(),baseline());
        try (var lab = new InvestigationLab(directory,source,null)) {
            lab.insert(lab.event(1,"A",PREMIUM));
            lab.jobs.afterCollection();
            long id = lab.premium();
            validBody = false;
            lab.jobs.investigate(id,1,1);
            lab.idle();
            assertThat(lab.history.read(id,1,2).result().findings()).containsEntry(Check.PACKAGE_RULE,Finding.CHECK_UNAVAILABLE);
            assertThat(reads).hasValue(0);
            validBody = true;
            lab.jobs.investigate(id,1,2);
            lab.idle();
            assertThat(lab.history.read(id,1,3).result().findings()).containsEntry(Check.PACKAGE_RULE,
                    Finding.RULE_MATCHES_REVIEWED_ZERO_BRANCH);
        }
    }

    @Test void expireSavedAuthorityAndRecheckSameEventWithoutAlertOrHistoryLoss() throws Exception {
        finance = true;
        var gl = FinanceEvidenceTest.baseline(scope,baseline().sha256());
        JSON.writeValue(directory.resolve("gl-package-baseline.json").toFile(),gl);
        try (var lab = new InvestigationLab(directory,source,null)) {
            lab.policy.financeReviewed = true;
            var event = lab.event(1,"a".repeat(64),FinanceTest.FULL);
            lab.insert(event);
            long id = lab.premium();
            JSON.writeValue(directory.resolve("verified-finance.json").toFile(),FinanceEvidenceTest.report(gl,id,1,null));
            lab.jobs.afterCollection();
            lab.jobs.investigate(id,1,1);
            lab.idle();
            assertThat(lab.history.read(id,1,2).result().level()).isEqualTo(3);
            body = "different";
            lab.db.clock.advance(Duration.ofMinutes(11));
            lab.insert(event);
            lab.jobs.afterCollection();
            var panel = lab.dashboard.dashboard(id,null,null,ReviewRepairTest.CSRF).selected().triage();
            assertThat(panel.assessment()).isNull();
            assertThat(panel.expired()).isTrue();
            assertThat(panel.writable()).isFalse();
            assertThat(panel.canInvestigate()).isTrue();
            assertThat(lab.dashboard.dashboard(id,1L,2,ReviewRepairTest.CSRF).selected().triage()
                    .assessment().result().level()).isEqualTo(3);
            assertThatThrownBy(() -> lab.jobs.edit(id,1,2,InvestigationStore.Part.EMAIL,InvestigationStore.Edit.CHECK_TIMING))
                    .isInstanceOf(InvestigationStore.Conflict.class);
            lab.jobs.investigate(id,1,2);
            lab.idle();
            var fresh = lab.history.read(id,1,3);
            assertThat(fresh.result().findings()).containsEntry(Check.GL_PACKAGE_RULE,Finding.PACKAGE_CHANGED);
            assertThat(fresh.result().level()).isEqualTo(2);
            assertThat(lab.dashboard.dashboard(id,null,null,ReviewRepairTest.CSRF).selected().triage().assessment().question())
                    .containsIgnoringCase("package changed");
            lab.jobs.review(id,1,3,Opinion.DISAGREES,null,false);
            lab.idle();
            assertThat(lab.history.read(id,1,4).result().findings()).containsEntry(Check.GL_PACKAGE_RULE, Finding.PACKAGE_CHANGED);
            assertThat(lab.history.read(id,1,2).result().level()).isEqualTo(3);
            assertThat(lab.db.query.notifications(scope,id)).hasSize(1);
        }
    }

    @Test void financialPackageAloneIsNotReconciliationAndNeverUsesPremiumCache() throws Exception {
        var premium = baseline();
        var gl = FinanceEvidenceTest.baseline(scope, premium.sha256());
        var review = reviews();
        JSON.writeValue(directory.resolve("package-baseline.json").toFile(), premium);
        JSON.writeValue(directory.resolve("gl-package-baseline.json").toFile(), premium);
        assertThat(review.inspect(premium)).isEqualTo(Finding.RULE_MATCHES_REVIEWED_ZERO_BRANCH);
        assertThat(review.baseline(true)).isNull();
        JSON.writeValue(directory.resolve("gl-package-baseline.json").toFile(), gl);
        finance = true;
        assertThat(review.inspect(gl)).isEqualTo(Finding.GL_COMPARISON_BODY_MATCHES);
        assertThat(reads).hasValue(2);
        try (var lab = new InvestigationLab(directory, source, null)) {
            lab.insert(lab.event(1, "a".repeat(64), FinanceTest.FULL));
            lab.jobs.afterCollection();
            long id = lab.premium();
            lab.jobs.investigate(id, 1, 1);
            lab.idle();
            var result = lab.history.read(id, 1, 2).result();
            assertThat(result.findings()).containsOnly(entry(Check.GL_PACKAGE_RULE, Finding.GL_COMPARISON_BODY_MATCHES));
            assertThat(result.level()).isEqualTo(2);
        }
        body = "unreviewed";
        assertThat(review.inspect(gl)).isEqualTo(Finding.PACKAGE_CHANGED);
    }

    @Test void linkedEventTimeAndActualBodyAreRequiredTogetherAndOnlyTypedFindingsLeaveTheProcess() throws Exception {
        finance = true;
        var gl = FinanceEvidenceTest.baseline(scope, baseline().sha256());
        JSON.writeValue(directory.resolve("gl-package-baseline.json").toFile(), gl);
        try (var lab = new InvestigationLab(directory, source, request -> {
            assertThat(request).doesNotContain("FIXTURE", "PACKAGE_TEST", "PGIPK_GL", "101.123", "USD", "2026-", gl.sha256());
            if (request.contains("Phase=PLAN") && request.contains("FP-210023"))
                return reply(FinanceTest.ANSWER.replace("[]", "[\"GL_PACKAGE_RULE\",\"FINANCE_RECONCILIATION\"]"));
            if (request.contains("Phase=FINAL")) assertThat(request).contains("GROUP_DIFFERENCE_REPRODUCED");
            return reply(FinanceTest.ANSWER);
        })) {
            lab.policy.financeReviewed = true;
            lab.insert(lab.event(1, "a".repeat(64), FinanceTest.FULL));
            long id = lab.premium();
            var file = directory.resolve("verified-finance.json").toFile();
            JSON.writeValue(file, FinanceEvidenceTest.report(gl, id, 1, null));
            lab.jobs.afterCollection();
            lab.idle();
            var result = lab.history.read(id, 1, 1).result();
            assertThat(result.origin()).isEqualTo(Origin.TEST_DOUBLE);
            assertThat(result.level()).isEqualTo(3);
            assertThat(result.drafts().rca()).contains("Underlying cause unverified").doesNotContain("101.123", "USD", "zero matching");
            body = "different";
            lab.insert(lab.event(1, "a".repeat(64), FinanceTest.FULL), lab.event(2, "b".repeat(64), FinanceTest.FULL));
            JSON.writeValue(file, FinanceEvidenceTest.report(gl, id, 2, null));
            lab.jobs.afterCollection();
            lab.idle();
            var drift = lab.history.read(id, 2, 1).result();
            assertThat(drift.level()).isEqualTo(2);
            assertThat(drift.findings()).containsEntry(Check.GL_PACKAGE_RULE, Finding.PACKAGE_CHANGED);
            assertThat(drift.verdict()).isEqualTo(Verdict.NEEDS_REVIEW);
            assertThat(lab.db.query.notifications(scope, id)).hasSize(1);
        }
    }

    @Test void baselineAndActualEditionMustBeVerifiedBeforeReadingBody() throws Exception {
        var review = reviews();
        var file = directory.resolve("package-baseline.json").toFile();
        var signed = baseline();
        assertThat(review.baseline()).isNull();
        assertThat(review.inspect(signed)).isEqualTo(Finding.CHECK_UNAVAILABLE);
        for (String field : new String[]{"scope", "owner", "release", "edition", "deployment", "meaning", "sha256", "extra"}) {
            var json = JSON.valueToTree(signed);
            ((com.fasterxml.jackson.databind.node.ObjectNode) json).put(field, "NOT_APPROVED");
            JSON.writeValue(file, json);
            assertThat(review.baseline()).as(field).isNull();
        }
        assertThat(sessions).hasValue(0);
        JSON.writeValue(file, signed);
        actualEdition = "NEW_EDITION";
        assertThat(review.inspect(signed)).isEqualTo(Finding.CHECK_UNAVAILABLE);
        assertThat(sessions).hasValue(1);
        assertThat(reads).hasValue(0);
    }

    @Test void exactUtf8DigestIsCachedOnlyUntilExpiryAndDriftIsNeverAdopted() throws Exception {
        var review = reviews();
        var signed = baseline();
        JSON.writeValue(directory.resolve("package-baseline.json").toFile(), signed);
        assertThat(review.inspect(signed)).isEqualTo(Finding.RULE_MATCHES_REVIEWED_ZERO_BRANCH);
        assertThat(review.inspect(signed)).isEqualTo(Finding.RULE_MATCHES_REVIEWED_ZERO_BRANCH);
        assertThat(reads).hasValue(1);
        body = "changed body";
        clock.advance(Duration.ofMinutes(10));
        assertThat(review.inspect(signed)).isEqualTo(Finding.PACKAGE_CHANGED);
        assertThat(review.inspect(signed)).isEqualTo(Finding.PACKAGE_CHANGED);
        assertThat(reads).hasValue(3);
        assertThat(review.baseline()).isEqualTo(signed);
    }

    @Test void manualPackageInvestigationWorksWithoutEitherAdviserAndDoesNotInventAnOpinion() throws Exception {
        JSON.writeValue(directory.resolve("package-baseline.json").toFile(), baseline());
        try (var lab = new InvestigationLab(directory, source, null)) {
            lab.insert(lab.event(1, "one", PREMIUM));
            lab.jobs.afterCollection();
            long id = lab.premium();
            assertThat(reads).hasValue(0);
            lab.jobs.investigate(id, 1, 1);
            lab.idle();
            var saved = lab.history.read(id, 1, 2);
            assertThat(saved.result().findings()).containsEntry(Check.PACKAGE_RULE, Finding.RULE_MATCHES_REVIEWED_ZERO_BRANCH);
            assertThat(saved.result().origin()).isEqualTo(Origin.RULE_FALLBACK);
            assertThat(saved.result().inaia()).isEqualTo(Opinion.NOT_CONSULTED);
            assertThat(saved.reviewedAt()).isNull();
            assertThatThrownBy(() -> lab.jobs.investigate(id, 1, 2)).isInstanceOf(InvestigationStore.Conflict.class);
            assertThat(reads).hasValue(1);
            assertThat(lab.db.query.notifications(scope, id)).hasSize(1);
        }
    }

    @Test void modelRequestUsesVerifiedSessionOnceAndOnlySendsTypedFinding() throws Exception {
        var signed = baseline();
        var file = directory.resolve("package-baseline.json").toFile();
        JSON.writeValue(file, signed);
        try (var lab = new InvestigationLab(directory, source, request -> {
            assertThat(request).doesNotContain("PACKAGE_TEST", "FICTIONAL", "fictional", "FIXTURE", "PGIPK_", signed.sha256());
            boolean requestPackage = request.contains("Phase=PLAN") && request.contains("20039015");
            return reply(requestPackage ? ANSWER.replace("[]", "[\"PACKAGE_RULE\"]") : ANSWER);
        })) {
            lab.insert(lab.event(1, "one", PREMIUM));
            lab.jobs.afterCollection();
            lab.idle();
            long id = lab.premium();
            var result = lab.history.read(id, 1, 1).result();
            assertThat(result.findings()).containsEntry(Check.PACKAGE_RULE, Finding.RULE_MATCHES_REVIEWED_ZERO_BRANCH);
            assertThat(result.level()).isEqualTo(2);
            assertThat(result.drafts().rca()).contains("cannot prove branch execution").doesNotContain(body, signed.sha256());
            lab.jobs.review(id, 1, 1, Opinion.NEEDS_DATA, Check.PACKAGE_RULE, false);
            lab.idle();
            assertThat(reads).hasValue(1);
            assertThat(lab.history.read(id, 1, 2).result().level()).isEqualTo(2);
            body = "approved alternate body";
            JSON.writeValue(file, baseline());
            body = "unexpected deployment";
            lab.jobs.afterCollection();
            lab.idle();
            var changed = lab.history.read(id, 2, 1).result();
            assertThat(changed.findings()).containsEntry(Check.PACKAGE_RULE, Finding.PACKAGE_CHANGED);
            assertThat(changed.route()).isEqualTo(Route.ANALYST_REVIEW);
            assertThat(changed.drafts().rca()).contains("new deployment review","withdrawn")
                    .doesNotContain("may have found no matching detail rows");
            var page = lab.dashboard.dashboard(id,null,null,ReviewRepairTest.CSRF);
            assertThat(page.geminiEnabled()).isFalse();
            assertThat(page.selected().brief().content().hypothesis()).contains("withdrawn");
            assertThatThrownBy(() -> lab.dashboard.explain(id))
                    .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
            assertThat(lab.db.query.notifications(scope, id)).hasSize(1);
        }
    }
}
