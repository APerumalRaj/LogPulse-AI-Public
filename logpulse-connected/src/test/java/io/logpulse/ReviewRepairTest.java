package io.logpulse;

import static io.logpulse.Domain.*;
import static io.logpulse.InvestigationLab.*;
import static io.logpulse.TriageTransportTest.*;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

import java.nio.file.Path;
import java.sql.Driver;
import java.util.*;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.security.web.csrf.DefaultCsrfToken;
import org.springframework.web.server.ResponseStatusException;

class ReviewRepairTest {
    static final DefaultCsrfToken CSRF = new DefaultCsrfToken("test","test","fixture");
    @TempDir Path directory;

    @Test void connectedApprovalGatesBothTypedAndLegacyModelPaths() {
        var calls = new AtomicInteger();
        try (var lab = new InvestigationLab(directory, connected("LAB"), body -> {
            calls.incrementAndGet();
            return reply(ANSWER);
        }, false)) {
            lab.insert(lab.event(5,"first",PREMIUM));
            lab.jobs.afterCollection();
            lab.idle();
            long id = lab.premium();
            var page = lab.dashboard.dashboard(id,null,null,CSRF);
            assertThat(page.selected().triage().providerEnabled()).isFalse();
            assertThat(catchThrowable(() -> lab.dashboard.explain(id))).isInstanceOf(ResponseStatusException.class);
            assertThat(page.geminiEnabled()).isFalse();
            assertThat(calls).hasValue(0);
        }
    }

    @ParameterizedTest @ValueSource(ints = {0,4,5})
    void approvedExplanationRequiresTheSameSessionAtBothStagesAndCommit(int disconnectAt) {
        var calls = new AtomicInteger();
        var active = new AtomicReference<InvestigationLab>();
        try (var lab = new InvestigationLab(directory, connected("LAB"), body -> {
            int run = calls.incrementAndGet();
            if (run <= 3) return reply(ANSWER);
            if (run == disconnectAt) {
                active.get().jobs.disconnected();
                active.get().jobs.afterCollection();
            }
            return GeminiTest.response(null);
        })) {
            active.set(lab);
            lab.insert(lab.event(5,"first",PREMIUM));
            lab.jobs.afterCollection();
            lab.idle();
            long id = lab.premium();
            var page = lab.dashboard.dashboard(id,null,null,CSRF);
            assertThat(page.geminiEnabled()).isTrue();
            var decision = page.selected().triage().assessment();
            assertThat(decision.plan().preflight().status()).isEqualTo("ACCEPTED");
            assertThat(decision.plan().preflight().latencyMs()).isNotNegative();
            assertThat(decision.plan().preflight().origin()).isEqualTo(logpulse.triage.Triage.Origin.TEST_DOUBLE);
            assertThat(decision.decision().preflight().status()).isEqualTo("REUSED");
            assertThat(decision.decision().preflight().latencyMs()).isEqualTo(decision.plan().preflight().latencyMs());
            assertThat(decision.decision().preflight().origin()).isEqualTo(decision.plan().preflight().origin());
            if (disconnectAt == 0) {
                lab.dashboard.explain(id);
                assertThat(calls).hasValue(5);
                assertThat(lab.dashboard.dashboard(id,null,null,CSRF).selected().brief().origin()).isEqualTo("Simulated model");
            } else {
                assertThatThrownBy(() -> lab.dashboard.explain(id)).isInstanceOf(InvestigationStore.Conflict.class);
                assertThat(calls).hasValue(disconnectAt);
                assertThat(lab.db.jdbc.queryForObject("SELECT COUNT(*) FROM lp_generation WHERE NOT preflight",Integer.class)).isZero();
            }
        }
    }

    private static OracleSource profile(Map<String,String> settings, byte[] key) {
        var target = new OracleTarget(settings::get);
        var stub = mock(OracleTarget.class);
        when(stub.driver()).thenReturn(mock(Driver.class));
        when(stub.identity()).thenReturn(target.identity());
        when(stub.releaseKey()).thenReturn(target.releaseKey());
        return OracleSource.thin(new Scope(Mode.CONNECTED,"DEV","LAB"),key,stub,"fixture",false);
    }

    @Test void aliasRefusesDifferentReleaseEditionDeploymentOrMaskingKeyEvenAfterRestart() {
        var original = MonitorTest.settings();
        var source = profile(original, new byte[32]);
        try (var db = new TestStore(directory)) {
            assertThat(db.store.bindProfile(source.scope(), source.profileId())).isTrue();
        }
        try (var db = new TestStore(directory)) {
            assertThat(db.store.bindProfile(source.scope(), profile(original,new byte[32]).profileId())).isTrue();
            for (String name : List.of("LP_EDITION","LP_RELEASE","LP_DEPLOYMENT")) {
                var copy = new HashMap<>(original);
                copy.put(name,"ALTERED");
                assertThat(db.store.bindProfile(source.scope(),profile(copy,new byte[32]).profileId())).as(name).isFalse();
            }
            var changed = new byte[32];
            changed[0] = 1;
            assertThat(db.store.bindProfile(source.scope(),profile(original,changed).profileId())).isFalse();
        }
    }

    @ParameterizedTest @ValueSource(ints = {1,2,3})
    void disconnectAndRapidReconnectInvalidateInFlightAdvisor(int blockAt) throws Exception {
        var calls = new AtomicInteger();
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        try (var lab = new InvestigationLab(directory, connected("LAB"), body -> {
            if (calls.incrementAndGet() == blockAt) {
                entered.countDown();
                if (!release.await(8, TimeUnit.SECONDS)) throw new AssertionError("unreleased advisor");
            }
            return reply(ANSWER);
        })) {
            lab.insert(lab.event(3,"first",PREMIUM));
            lab.jobs.afterCollection();
            long id = lab.premium();
            try {
                assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
                lab.jobs.disconnected();
                lab.jobs.afterCollection();
            } finally { release.countDown(); }
            lab.idle();
            assertThat(calls).hasValue(blockAt);
            assertThat(lab.history.history(id)).isEmpty();
            assertThat(lab.db.query.notifications(lab.scope,id)).hasSize(1);
        }
    }

    private static void accept(InvestigationLab lab, int end, Event... events) {
        lab.db.store.accept(lab.scope, Trigger.MANUAL, new Batch(AT, AT.plusSeconds(end), List.of(events),
                Quality.COMPLETE, events.length, "", "TEST_KEY"));
    }

    @Test void refreshedMembershipPartialAndReconnectInvalidateClosureEvenAfterRecovery() {
        try (var lab = new InvestigationLab(directory, connected("LAB"), null)) {
            var first = lab.event(2,"A",FinanceTest.FULL);
            var next = lab.event(25,"B",FinanceTest.FULL);
            accept(lab,20,first);
            lab.jobs.afterCollection();
            long id = lab.premium();
            String old = lab.dashboard.dashboard(id,null,null,CSRF).selected().reviewToken();
            assertThat(old).isNotBlank();
            accept(lab,30,first,next);
            lab.jobs.afterCollection();
            assertThatThrownBy(() -> lab.dashboard.review(id,Status.RESOLVED,old)).isInstanceOf(InvestigationStore.Conflict.class);
            String displayed = lab.dashboard.dashboard(id,null,null,CSRF).selected().reviewToken();
            lab.db.store.accept(lab.scope, Trigger.MANUAL, new Batch(AT,AT.plusSeconds(31),List.of(),
                    Quality.PARTIAL, 1, "Partial exercise", null));
            lab.jobs.afterCollection();
            assertThat(lab.dashboard.dashboard(id,null,null,CSRF).selected().reviewToken()).isNull();
            assertThatThrownBy(() -> lab.dashboard.review(id,Status.RESOLVED,displayed)).isInstanceOf(InvestigationStore.Conflict.class);
            accept(lab,40,first,next);
            lab.jobs.afterCollection();
            assertThatThrownBy(() -> lab.dashboard.review(id,Status.RESOLVED,displayed)).isInstanceOf(InvestigationStore.Conflict.class);
            String fresh = lab.dashboard.dashboard(id,null,null,CSRF).selected().reviewToken();
            lab.dashboard.review(id,Status.RESOLVED,fresh);
            assertThat(lab.db.query.history(lab.scope,id)).extracting(History::status).containsExactly(Status.OPEN,Status.RESOLVED);
        }
    }

    @Test void lateRowsCannotMoveNewEpisodeBackwardAcrossResolution() {
        try (var lab = new InvestigationLab(directory, connected("LAB"), null)) {
            var earlier = lab.event(10,"A",FinanceTest.FULL);
            var later = lab.event(25,"B",FinanceTest.FULL);
            accept(lab,20,earlier);
            long id = lab.premium();
            assertThat(lab.db.store.review(lab.scope,id,Status.RESOLVED)).isTrue();
            accept(lab,30,earlier,later);
            long current = lab.premium();
            assertThat(current).isNotEqualTo(id);
            accept(lab,40,earlier,earlier,lab.event(15,"C",FinanceTest.FULL),later);
            var old = lab.db.query.incident(lab.scope,id).orElseThrow();
            var open = lab.db.query.incident(lab.scope,current).orElseThrow();
            assertThat(old.occurrences()).isEqualTo(3);
            assertThat(old.status()).isEqualTo(Status.RESOLVED);
            assertThat(open.firstSeen()).isEqualTo(later.at());
            assertThat(open.occurrences()).isOne();
            assertThat(lab.db.query.notifications(lab.scope, id)).hasSize(1);
            assertThat(lab.db.query.notifications(lab.scope, current)).hasSize(1);
        }
    }

    @Test void unknownSymptomsDoNotCollapseByOperationAlone() {
        try (var lab = new InvestigationLab(directory, connected("LAB"), null)) {
            lab.insert(lab.event(1,"A","Login state unknown"), lab.event(2,"B","Login unmapped"),
                    lab.event(3,"A","Login state unknown"));
            assertThat(lab.db.query.candidates(lab.scope)).extracting(Incident::occurrences)
                    .containsExactlyInAnyOrder(1,2);
        }
    }

    @Test void unknownLegacyCutoffDoesNotFabricateMembershipAndHistoryCannotBeRebound() {
        var source = connected("LAB");
        try (var lab = new InvestigationLab(directory, source, null)) {
            var first = lab.event(2,"A",FinanceTest.FULL);
            accept(lab,20,first);
            long id = lab.premium();
            lab.db.store.review(lab.scope,id,Status.RESOLVED);
            // An earlier store has no recorded cutoff. Model it only in this disposable H2.
            lab.db.jdbc.update("UPDATE lp_incident SET resolved_through=NULL WHERE id=?",id);
            accept(lab,30,first,first);
            assertThat(lab.db.query.events(lab.scope,null,0).rows()).singleElement()
                    .extracting(EventView::classification).isEqualTo(Classification.UNASSIGNED);
            assertThat(lab.db.query.incident(lab.scope,id).orElseThrow().occurrences()).isOne();
            assertThat(lab.db.query.totals(lab.scope).separate()).isOne();
            lab.db.jdbc.update("UPDATE lp_collection SET complete_through=NULL");
        }
        for (int i = 0; i < 2; i++) try (var lab = new InvestigationLab(directory,source,null)) {
            assertThat(lab.db.store.bindProfile(lab.scope,"a".repeat(64))).isFalse();
            assertThat(lab.db.query.notifications(lab.scope,lab.premium())).hasSize(1);
        }
    }
}
