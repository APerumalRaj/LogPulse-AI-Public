package io.logpulse;

import static io.logpulse.Domain.*;
import static org.assertj.core.api.Assertions.*;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Collections;
import java.util.ArrayList;
import java.util.Random;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class HistoricalFlowTest {
    @TempDir Path state;
    private final HistoricalSource source = new HistoricalSource(new ObjectMapper());
    private final Scope scope = source.scope();

    @Test
    void maskedWindowSurvivesReplayResolutionAndARealFileRestart() throws Exception {
        long id;
        try (TestStore db = new TestStore(state)) {
            Collector collector = db.collector(source);
            assertThat(collector.poll(Trigger.STARTUP)).isTrue();
            assertThat(db.query.totals(scope)).isEqualTo(new Totals(8, 7, 5, 5, 3));
            var incidents = db.query.incidents(scope);
            assertThat(incidents).hasSize(1);
            Incident incident = incidents.get(0);
            id = incident.id();
            assertThat(incident.occurrences()).isEqualTo(5);
            assertThat(incident.labels()).isEqualTo(5);
            assertThat(Duration.between(incident.firstSeen(), incident.lastSeen())).isEqualTo(Duration.ofSeconds(79));
            assertThat(db.query.events(scope, id, 0).rows()).extracting(EventView::label)
                    .containsExactly("REF_A", "REF_B", "REF_C", "REF_D", "REF_E");
            assertThat(db.query.events(scope, null, 0).rows()).extracting(EventView::category)
                    .containsExactly(Category.USER_LIMIT, Category.SAVEPOINT, Category.DIVISION);
            assertThat(db.query.notifications(scope, id)).extracting(Notification::state)
                    .containsExactly(MailState.DRAFTED);
            assertThat(db.store.review(scope, id, Status.ACKNOWLEDGED)).isTrue();
            assertThat(db.store.review(scope, id, Status.RESOLVED)).isTrue();
            assertThat(db.store.review(scope, id, Status.OPEN)).isFalse();
            collector.poll(Trigger.MANUAL);
            assertThat(db.query.poll(scope).added()).isZero();
        }
        try (TestStore db = new TestStore(state)) {
            Batch original = source.read(null);
            var rows = new ArrayList<>(original.events());
            Collections.shuffle(rows, new Random(42));
            db.store.accept(scope, Trigger.STARTUP, Batch.complete(original.start(), original.end(), rows));
            assertThat(db.query.totals(scope)).isEqualTo(new Totals(8, 7, 5, 5, 3));
            assertThat(db.query.incidents(scope)).singleElement().extracting(Incident::status).isEqualTo(Status.RESOLVED);
            assertThat(db.query.history(scope, id)).extracting(History::status)
                    .containsExactly(Status.OPEN, Status.ACKNOWLEDGED, Status.RESOLVED);
            assertThat(db.query.notifications(scope, id)).hasSize(1);
        }
    }
}
