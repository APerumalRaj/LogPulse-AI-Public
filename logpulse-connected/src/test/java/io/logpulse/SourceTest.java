package io.logpulse;

import static io.logpulse.Domain.*;
import static org.assertj.core.api.Assertions.*;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.sql.SQLTimeoutException;
import java.time.LocalDateTime;
import java.util.HashMap;
import java.util.UUID;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class SourceTest {
    private static final Scope SCOPE = new Scope(Mode.CONNECTED, "UAT", "TEST_ONLY");
    private static final LocalDateTime END = LocalDateTime.of(2026, 2, 1, 0, 0);
    private static final String MESSAGE = "ORA-06502 01-20039015 01-20048214 Premium details not found "
            + "Reference Number ERR1 ERR1: FICTIONAL_REFERENCE";
    private final String database = "jdbc:h2:mem:" + UUID.randomUUID() + ";MODE=Oracle";
    private final byte[] key = new byte[32];
    private TestStore db;
    private Connection fixture;
    private LocalDateTime sourceNow = END;

    @BeforeEach void setup(@TempDir Path state) throws SQLException {
        db = new TestStore(state);
        fixture = DriverManager.getConnection(database);
        try (var statement = fixture.createStatement()) {
            statement.execute("CREATE TABLE PREMIA_ERROR_LOG(ERR_DT TIMESTAMP(9), MSG_STACK CLOB)");
        }
    }

    @AfterEach void close() throws SQLException {
        fixture.close();
        db.close();
    }

    private OracleSource simulatedReader(boolean costApproved) {
        return new OracleSource(SCOPE, key, () -> DriverManager.getConnection(database), c -> sourceNow, costApproved);
    }

    private void row(LocalDateTime at, String message) throws SQLException {
        try (var statement = fixture.prepareStatement("INSERT INTO PREMIA_ERROR_LOG VALUES (?,?)")) {
            statement.setObject(1, at);
            statement.setString(2, message);
            statement.executeUpdate();
        }
    }

    @Test
    void syntheticSiteOverrideDoesNotChangeTheConnectedRuleOrShareAnEpisode() {
        var alpha = new SyntheticSource("ALPHA");
        var beta = new SyntheticSource("BETA");
        db.collector(alpha).run(null);
        db.collector(beta).run(null);
        var first = db.query.incidents(alpha.scope()).get(0);
        var second = db.query.incidents(beta.scope()).get(0);
        assertThat(first.id()).isNotEqualTo(second.id());
        assertThat(first.nextCheck()).isEqualTo(Check.KEYS);
        assertThat(second.nextCheck()).isEqualTo(Check.COUNTS);
        assertThat(second.ruleOrigin()).isEqualTo("SITE");
        assertThat(db.query.notifications(beta.scope(), second.id())).hasSize(1);
        assertThat(db.store.rule(new Scope(Mode.CONNECTED, "UAT", beta.scope().site())).layer()).isEqualTo("GLOBAL");
    }

    @Test
    void controlSyntheticAndUnconfiguredConnectedViewsNeverMix() throws Exception {
        var historical = new HistoricalSource(new ObjectMapper());
        var synthetic = new SyntheticSource("ALPHA");
        db.collector(historical).run(null);
        db.collector(synthetic).run(null);
        db.collector(synthetic).poll(Trigger.MANUAL);
        assertThat(db.query.totals(synthetic.scope())).isEqualTo(new Totals(5, 4, 3, 2, 2));
        assertThat(db.query.totals(historical.scope()).matches()).isEqualTo(5);
        assertThat(db.query.events(synthetic.scope(), null, 0).rows()).extracting(EventView::classification)
                .containsExactly(Classification.CANDIDATE, Classification.UNRELATED);
        var settings = new HashMap<String, String>();
        settings.put("LP_ENVIRONMENT", "PROD");
        settings.put("LP_SITE_ALIAS", "TEST_ONLY");
        var refused = SourceConfiguration.connected(settings::get);
        db.collector(refused).run(null);
        assertThat(db.query.poll(refused.scope()).quality()).isEqualTo(Quality.UNAVAILABLE);
        assertThat(db.query.incidents(refused.scope())).isEmpty();
        settings.put("LP_ENVIRONMENT", "UAT");
        var missing = SourceConfiguration.connected(settings::get);
        assertThat(missing.scheduled()).isFalse();
        assertThat(missing.read(null).quality()).isEqualTo(Quality.UNAVAILABLE);
        assertThatThrownBy(() -> new Scope(Mode.CONNECTED, "PROD", "TEST")).isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void probeWindowBoundaryAndCostGate() throws SQLException {
        row(END.minusMinutes(5).minusSeconds(1), MESSAGE);
        row(END.minusMinutes(5), MESSAGE);
        row(END, MESSAGE);
        var collector = db.collector(simulatedReader(true));
        collector.run(null);
        collector.scheduled();
        assertThat(db.query.poll(SCOPE).quality()).isEqualTo(Quality.NOT_CHECKED);
        collector.poll(Trigger.MANUAL);
        Poll first = db.query.poll(SCOPE);
        assertThat(first.quality()).as(first.note()).isEqualTo(Quality.COMPLETE);
        assertThat(first.rowsRead()).isEqualTo(1);
        assertThat(first.start()).isEqualTo(END.minusMinutes(5));
        assertThat(first.checkpoint()).isEqualTo(END);
        assertThat(collector.scheduleEnabled()).isTrue();
        sourceNow = END.plusMinutes(5);
        collector.scheduled();
        assertThat(db.query.poll(SCOPE).trigger()).isEqualTo(Trigger.SCHEDULED);
        assertThat(db.query.poll(SCOPE).start()).isEqualTo(END.minusMinutes(1));
        assertThat(db.query.totals(SCOPE).matches()).isEqualTo(2);
        var unapproved = db.collector(simulatedReader(false));
        unapproved.poll(Trigger.MANUAL);
        assertThat(unapproved.scheduleEnabled()).isFalse();
        sourceNow = END;
        collector.poll(Trigger.MANUAL);
        assertThat(db.query.poll(SCOPE).quality()).isEqualTo(Quality.UNAVAILABLE);
        assertThat(db.query.poll(SCOPE).checkpoint()).isEqualTo(END.plusMinutes(5));
        assertThat(collector.scheduleEnabled()).isFalse();
    }

    @Test
    void identicalAttemptsOverlapLateArrivalPurgeAndMaskingKeyRotation() throws SQLException {
        LocalDateTime at = END.minusSeconds(10);
        row(at, MESSAGE);
        row(at, MESSAGE);
        var collector = db.collector(simulatedReader(false));
        collector.poll(Trigger.MANUAL);
        collector.poll(Trigger.MANUAL);
        assertThat(db.query.totals(SCOPE)).isEqualTo(new Totals(2, 2, 2, 1, 0));
        long id = db.query.incidents(SCOPE).get(0).id();
        assertThat(db.query.events(SCOPE, id, 0).rows().toString()).doesNotContain("FICTIONAL_REFERENCE", "Reference Number");
        db.store.review(SCOPE, id, Status.RESOLVED);
        row(at, MESSAGE);
        row(at.plusNanos(1), MESSAGE);
        collector.poll(Trigger.MANUAL);
        assertThat(db.query.poll(SCOPE).late()).isEqualTo(2);
        assertThat(db.query.totals(SCOPE).matches()).isEqualTo(4);
        assertThat(db.query.incidents(SCOPE)).singleElement().extracting(Incident::status).isEqualTo(Status.RESOLVED);
        try (var statement = fixture.createStatement()) {
            statement.executeUpdate("DELETE FROM PREMIA_ERROR_LOG");
        }
        collector.poll(Trigger.MANUAL);
        assertThat(db.query.poll(SCOPE).quality()).isEqualTo(Quality.EMPTY);
        assertThat(db.query.poll(SCOPE).ambiguous()).isTrue();
        row(at, MESSAGE);
        collector.poll(Trigger.MANUAL);
        assertThat(db.query.poll(SCOPE).added()).isZero();
        key[0] = 7;
        db.collector(simulatedReader(false)).poll(Trigger.MANUAL);
        assertThat(db.query.poll(SCOPE).quality()).isEqualTo(Quality.UNAVAILABLE);
        assertThat(db.query.totals(SCOPE).matches()).isEqualTo(4);
    }

    @Test
    void emptyIsCompleteButCapAndTimeoutNeverMoveTheCheckpoint() throws SQLException {
        var collector = db.collector(simulatedReader(true));
        collector.poll(Trigger.MANUAL);
        assertThat(db.query.poll(SCOPE).quality()).isEqualTo(Quality.EMPTY);
        try (var statement = fixture.prepareStatement(
                "INSERT INTO PREMIA_ERROR_LOG SELECT ?, 'test' FROM SYSTEM_RANGE(1,5000)")) {
            statement.setObject(1, END);
            statement.executeUpdate();
        }
        sourceNow = END.plusMinutes(5);
        collector.poll(Trigger.MANUAL);
        assertThat(db.query.poll(SCOPE).quality()).isEqualTo(Quality.PARTIAL);
        assertThat(db.query.poll(SCOPE).rowsRead()).isEqualTo(5000);
        assertThat(db.query.poll(SCOPE).checkpoint()).isEqualTo(END);
        assertThat(db.query.totals(SCOPE).total()).isZero();
        var timeout = new OracleSource(SCOPE, key, () -> { throw new SQLTimeoutException("private"); },
                c -> END, false);
        db.collector(timeout).poll(Trigger.MANUAL);
        Poll result = db.query.poll(SCOPE);
        assertThat(result.quality()).isEqualTo(Quality.UNAVAILABLE);
        assertThat(result.note()).contains("timed out").doesNotContain("private", "downtime");
        assertThat(result.checkpoint()).isEqualTo(END);
    }

    @Test
    void unconfirmedTargetAndOversizedMessagesFailClosed() throws SQLException {
        row(END.minusSeconds(25), "x".repeat(65_537));
        var denied = new OracleSource(SCOPE, key, () -> DriverManager.getConnection(database),
                c -> { throw new SQLException("unverified"); }, true);
        assertThat(denied.read(null).note()).startsWith("Target and clock verification");
        assertThat(simulatedReader(false).read(null).quality()).isEqualTo(Quality.PARTIAL);
        assertThat(simulatedReader(false).read(END.minusMinutes(40)).start()).isEqualTo(END.minusMinutes(7));
    }
}
