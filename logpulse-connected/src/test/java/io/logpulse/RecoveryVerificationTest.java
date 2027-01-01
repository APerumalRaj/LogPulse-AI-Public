package io.logpulse;

import static io.logpulse.Domain.*;
import static io.logpulse.InvestigationLab.*;
import static org.assertj.core.api.Assertions.assertThat;

import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Instant;
import java.util.List;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.core.io.ByteArrayResource;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;

class RecoveryVerificationTest {
    @TempDir Path directory;

    @Test void upgradePreTriageFileTwiceWithoutRebindingDisclosingOrRealerting() throws Exception {
        var source = connected("LEGACY_TEST");
        String scope = source.scope().key();
        String schema = new ClassPathResource("schema.sql").getContentAsString(StandardCharsets.UTF_8);
        String original = schema.substring(0, schema.indexOf("-- Additive, local H2 migration."));
        long id;
        // Exercise the real additive startup scripts against an older shape, entirely in a fresh H2 folder.
        try (var data = new LogPulseApplication().localStore(directory)) {
            new ResourceDatabasePopulator(new ByteArrayResource(original.getBytes(StandardCharsets.UTF_8))).execute(data);
            var jdbc = new JdbcTemplate(data);
            jdbc.update("""
                    INSERT INTO lp_event(scope,source_key,event_time,fingerprint,app_codes,category,classification,late)
                    VALUES (?,'legacy',?,'old','20039015,20048214','PREMIUM_DETAILS','MATCH',FALSE)
                    """,scope,AT);
            jdbc.update("""
                    INSERT INTO lp_incident(scope,family,episode,review_state,first_seen,last_seen,next_reminder,rule_origin,next_check)
                    VALUES (?,?,1,'OPEN',?,?,?,'GLOBAL','KEYS')
                    """,scope,FAMILY,AT,AT,AT.plusHours(2));
            id = jdbc.queryForObject("SELECT id FROM lp_incident",Long.class);
            jdbc.update("INSERT INTO lp_member VALUES (?,'legacy',?)",scope,id);
            jdbc.update("INSERT INTO lp_history(incident_id,review_state,changed_at) VALUES (?,'OPEN',?)",id,Instant.EPOCH);
            jdbc.update("INSERT INTO lp_outbox(incident_id,reminder_slot,delivery_state,updated_at) VALUES (?,0,'DRAFTED',?)",id,Instant.EPOCH);
            jdbc.update("""
                    INSERT INTO lp_generation(incident_id,recorded_at,preflight,occurrences,labels,evidence_level,outcome,latency_ms,summary)
                    VALUES (?,?,FALSE,1,0,2,'OK',1,'UNBOUND_OLD_BRIEF')
                    """,id,Instant.EPOCH);
        }
        for (int pass = 0; pass < 2; pass++) {
            try (var lab = new InvestigationLab(directory,source,request -> { throw new AssertionError("Legacy disclosure"); })) {
                assertThat(lab.db.store.bindProfile(lab.scope,"a".repeat(64))).isFalse();
                lab.insert();
                lab.jobs.afterCollection();
                lab.idle();
                var page = lab.dashboard.dashboard(id,null,null,ReviewRepairTest.CSRF);
                assertThat(page.selected().notifications()).hasSize(1);
                assertThat(page.selected().history()).hasSize(1);
                assertThat(page.selected().triage().history()).hasSize(1);
                assertThat(page.selected().brief().origin()).isEqualTo("Rule");
                assertThat(page.selected().brief().content().summary()).doesNotContain("UNBOUND_OLD_BRIEF");
                assertThat(page.geminiEnabled()).isFalse();
                assertThat(lab.db.jdbc.queryForObject("SELECT COUNT(*) FROM lp_generation WHERE evidence_binding IS NULL",
                        Integer.class)).isOne();
            }
        }
    }

    @Test void halfOpenCutoffsSeparateLateArrivalsAcrossTwoClosedEpisodes() {
        try (var lab = new InvestigationLab(directory,connected("CUT_TEST"),null)) {
            var first = lab.event(1,"one",FinanceTest.FULL);
            var second = lab.event(21,"two",FinanceTest.FULL);
            var onBoundary = lab.event(20,"boundary",FinanceTest.FULL);
            lab.db.store.accept(lab.scope, Trigger.MANUAL, new Batch(AT,AT.plusSeconds(20), List.of(first),
                    Quality.COMPLETE,1,"","TEST_KEY"));
            long one = lab.premium();
            lab.db.store.review(lab.scope,one,Status.RESOLVED);
            lab.db.store.accept(lab.scope, Trigger.MANUAL, new Batch(AT,AT.plusSeconds(30), List.of(first,second),
                    Quality.COMPLETE,2,"","TEST_KEY"));
            long two = lab.premium();
            lab.db.store.review(lab.scope,two,Status.RESOLVED);
            lab.insert(first, first, onBoundary, second);
            lab.insert(first, first, onBoundary, second);
            assertThat(lab.db.query.events(lab.scope,one,0).rows()).extracting(EventView::at).containsExactly(first.at(),first.at());
            assertThat(lab.db.query.events(lab.scope,two,0).rows()).extracting(EventView::at).containsExactly(onBoundary.at(),second.at());
            assertThat(lab.db.query.incidents(lab.scope)).extracting(Incident::status).containsExactly(Status.RESOLVED,Status.RESOLVED);
            for (long id : List.of(one,two)) assertThat(lab.db.query.notifications(lab.scope,id)).hasSize(1);
            assertThat(lab.db.query.poll(lab.scope).added()).isZero();
        }
    }

    @Test void delayedFirstRecurrenceAfterAClosedCutSurvivesAnInterveningPoll() {
        try (var lab = new InvestigationLab(directory, connected("OVERLAP_TEST"), null)) {
            var first = lab.event(1, "one", FinanceTest.FULL);
            var before = lab.event(19, "previous", FinanceTest.FULL);
            var after = lab.event(25, "recurrence", FinanceTest.FULL);
            lab.db.store.accept(lab.scope, Trigger.MANUAL, new Batch(AT, AT.plusSeconds(20), List.of(first),
                    Quality.COMPLETE, 1, "", "TEST_KEY"));
            lab.jobs.afterCollection();
            long closed = lab.premium();
            assertThat(lab.db.store.review(lab.scope, closed, Status.RESOLVED)).isTrue();
            lab.db.store.accept(lab.scope, Trigger.MANUAL, new Batch(AT, AT.plusSeconds(30), List.of(first),
                    Quality.COMPLETE, 1, "", "TEST_KEY"));
            // Both delayed rows are new to the collector. Only one belongs to the original episode.
            for (int pass = 0; pass < 2; pass++) {
                lab.db.store.accept(lab.scope, Trigger.SCHEDULED, new Batch(AT, AT.plusSeconds(40), List.of(after, first, before),
                        Quality.COMPLETE, 3, "", "TEST_KEY"));
                lab.jobs.afterCollection();
                assertThat(lab.db.query.poll(lab.scope).late()).isEqualTo(pass == 0 ? 2 : 0);
                var episodes = lab.db.query.incidents(lab.scope);
                assertThat(episodes).extracting(Incident::status).containsExactly(Status.OPEN, Status.RESOLVED);
                long active = episodes.get(0).id();
                assertThat(episodes.get(0).episode()).isEqualTo(2);
                assertThat(lab.db.query.events(lab.scope, active, 0).rows()).singleElement().satisfies(event -> {
                    assertThat(event.at()).isEqualTo(after.at());
                    assertThat(event.late()).isTrue();
                    assertThat(event.path()).isEqualTo("SCHEDULED");
                });
                assertThat(lab.db.query.events(lab.scope, closed, 0).rows()).extracting(EventView::at)
                        .containsExactly(first.at(), before.at());
                for (long id : List.of(active, closed)) {
                    assertThat(lab.db.query.notifications(lab.scope, id)).hasSize(1);
                    assertThat(lab.history.history(id)).hasSize(1);
                }
                assertThat(lab.db.query.totals(lab.scope).separate()).isZero();
            }
        }
    }

    @Test void sixtyFourDistinctUnknownGroupsStayAddressableOnRepeatWithoutAlerts() {
        try (var lab = new InvestigationLab(directory,connected("QUEUE_TEST"),null)) {
            var rows = IntStream.range(0,64).mapToObj(n -> lab.event(n, "key"+n, "Login unmapped "+n)).toArray(Event[]::new);
            for (int pass = 0; pass < 2; pass++) {
                lab.insert(rows);
                lab.jobs.afterCollection();
                var page = lab.dashboard.dashboard(null,null,null,ReviewRepairTest.CSRF);
                assertThat(page.candidates()).hasSize(64).extracting(Incident::id).doesNotHaveDuplicates();
                assertThat(page.markers()).hasSize(64);
                var oldest = page.candidates().get(63);
                var item = lab.dashboard.dashboard(oldest.id(),null,null,ReviewRepairTest.CSRF).selected();
                assertThat(item.incident().firstSeen()).isEqualTo(AT);
                assertThat(item.triage().history()).hasSize(1);
                assertThat(page.poll().added()).isEqualTo(pass == 0 ? 64 : 0);
                assertThat(lab.db.jdbc.queryForObject("SELECT COUNT(*) FROM lp_outbox", Integer.class)).isZero();
            }
        }
    }
}
