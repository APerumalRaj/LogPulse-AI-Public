package io.logpulse;

import static io.logpulse.Domain.*;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

import java.nio.file.Path;
import java.sql.*;
import java.time.*;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class MonitorTest {
    private static final Scope SCOPE = new Scope(Mode.CONNECTED, "DEV", "LAB");
    private static final LocalDateTime END = LocalDateTime.parse("2026-01-02T09:30");

    static Map<String,String> settings() {
        Map<String,String> s = new HashMap<>();
        for (String entry : List.of("ENVIRONMENT=DEV", "SITE_ALIAS=LAB", "ORACLE_APPROVED=true", "CLOCK_CONFIRMED=true",
                "ERR_DT_BASIS=SYSDATE", "ORACLE_URL=jdbc:oracle:thin:@//example.invalid:1521/REVIEW",
                "ORACLE_DB=LABDB", "ORACLE_SERVICE=REVIEW", "ORACLE_PDB=UNIT", "ORACLE_SCHEMA=APP",
                "ORACLE_USER=READER", "ORACLE_OWNER=LOG_OWNER", "RELEASE=ONE", "EDITION=ED", "DEPLOYMENT=BUILD",
                "ORACLE_JAR=absent.jar", "ORACLE_JAR_SHA256=" + "0".repeat(64))) {
            String[] pair = entry.split("=", 2);
            s.put("LP_" + pair[0], pair[1]);
        }
        return s;
    }

    @Test void profileRequiresIndependentClockTargetAndPinnedLocalDriver() {
        var settings = settings();
        var target = new OracleTarget(settings::get);
        assertThat(target.logTable()).isEqualTo("\"LOG_OWNER\".PREMIA_ERROR_LOG");
        assertThatThrownBy(target::driver).isInstanceOf(OracleTarget.Refusal.class);
        for (String field : List.of("LP_ERR_DT_BASIS","LP_CLOCK_CONFIRMED","LP_ORACLE_APPROVED","LP_ORACLE_SERVICE",
                "LP_ORACLE_PDB","LP_ORACLE_OWNER","LP_ORACLE_JAR_SHA256","LP_ORACLE_USER","LP_EDITION")) {
            var copy = new HashMap<>(settings);
            copy.remove(field);
            assertThatThrownBy(() -> new OracleTarget(copy::get)).as(field).isInstanceOf(OracleTarget.Refusal.class);
        }
        for (String owner : List.of("OWNER@LINK", "SYS.OWNER", "OWNER WHERE", "PROD1")) {
            settings.put("LP_ORACLE_OWNER", owner);
            assertThatThrownBy(() -> new OracleTarget(settings::get)).isInstanceOf(OracleTarget.Refusal.class);
        }
    }

    @ParameterizedTest @ValueSource(ints = {0, 1, 2, 3, 4, 5, 6})
    void exactSessionRequiredBeforeBusinessQuery(int mismatch) throws Exception {
        Connection c = mock(Connection.class);
        DatabaseMetaData meta = mock(DatabaseMetaData.class);
        when(c.getMetaData()).thenReturn(meta);
        when(meta.getDatabaseProductName()).thenReturn("Oracle");
        when(meta.getDatabaseMajorVersion()).thenReturn(12);
        when(meta.getDatabaseMinorVersion()).thenReturn(2);
        Statement tx = mock(Statement.class);
        when(c.createStatement()).thenReturn(tx);
        var ps = mock(PreparedStatement.class);
        when(c.prepareStatement(contains("SESSION_USER"))).thenReturn(ps);
        var rs = mock(ResultSet.class);
        when(ps.executeQuery()).thenReturn(rs);
        when(rs.next()).thenReturn(true);
        List<String> identity = List.of("LABDB","REVIEW","UNIT","READER","APP","ED");
        for (int i = 1; i <= 6; i++) when(rs.getString(i)).thenReturn(i == mismatch ? "OTHER" : identity.get(i-1));
        when(rs.getTimestamp(eq(7), any(Calendar.class))).thenReturn(Timestamp.from(END.toInstant(ZoneOffset.UTC)));
        when(rs.getString(8)).thenReturn("2026-01-02T09:30:00.012345+05:30");
        when(rs.getString(9)).thenReturn("-02:00");
        when(rs.getString(10)).thenReturn("3");
        var profile = new OracleTarget(settings()::get);
        if (mismatch != 0) assertThatThrownBy(() -> profile.verify(c, "READER", true)).isInstanceOf(SQLException.class);
        else {
            var sample = profile.verify(c, "READER", true);
            assertThat(sample.wall()).isEqualTo(END);
            assertThat(sample.sessionOffset()).isEqualTo("-02:00");
            assertThat(sample.serverTime().getOffset()).isEqualTo(ZoneOffset.of("+05:30"));
        }
        verify(tx).execute("SET TRANSACTION READ ONLY");
        verify(c, never()).prepareStatement(contains("PREMIA_ERROR_LOG"));
    }

    @Test void wrongTypeSynonymAndReadDenialBlockLogAccess() throws SQLException {
        var profile = new OracleTarget(settings()::get);
        for (String type : List.of("DATE","TIMESTAMP(6)","TIMESTAMP(6) WITH TIME ZONE","VARCHAR2","MISSING")) {
            var c = mock(Connection.class);
            var metadata = mock(PreparedStatement.class);
            var columns = mock(ResultSet.class);
            when(c.prepareStatement(contains("o.object_type='TABLE'"))).thenReturn(metadata);
            when(metadata.executeQuery()).thenReturn(columns);
            when(columns.next()).thenReturn(!type.equals("MISSING"), true, false);
            when(columns.getString(1)).thenReturn("ERR_DT", "MSG_STACK");
            when(columns.getString(2)).thenReturn(type, "CLOB");
            when(c.prepareStatement(contains("WHERE 1=0"))).thenThrow(new SQLException("not granted"));
            assertThatThrownBy(() -> profile.verifyLog(c)).isInstanceOf(SQLException.class);
            verify(metadata).setString(1, "LOG_OWNER");
            verify(c, times(type.equals("DATE") || type.equals("TIMESTAMP(6)") ? 1 : 0)).prepareStatement(contains("WHERE 1=0"));
        }
    }

    @Test void probeDoesNotCollectDisconnectStopsCollectionAndReconnectRetainsCheckpoint(@TempDir Path state) throws Exception {
        String url = "jdbc:h2:mem:" + UUID.randomUUID() + ";MODE=Oracle";
        AtomicInteger opens = new AtomicInteger();
        try (var db = new TestStore(state); var fixture = DriverManager.getConnection(url); var stmt = fixture.createStatement()) {
            stmt.execute("CREATE TABLE PREMIA_ERROR_LOG(ERR_DT TIMESTAMP, MSG_STACK CLOB)");
            OracleSource source = new OracleSource(SCOPE, new byte[32], () -> {
                opens.incrementAndGet();
                return DriverManager.getConnection(url);
            }, c -> END, true);
            Collector collector = db.collector(source);
            assertThat(collector.connection(true)).isTrue();
            assertThat(collector.monitor().state()).isEqualTo("READABLE");
            assertThat(collector.monitor().lastProbe()).isNotNull();
            assertThat(db.query.poll(SCOPE).quality()).isEqualTo(Quality.NOT_CHECKED);
            assertThat(collector.scheduleEnabled()).isFalse();
            assertThat(collector.poll(Trigger.MANUAL)).isTrue();
            assertThat(collector.monitor().state()).isEqualTo("EMPTY");
            assertThat(collector.scheduleEnabled()).isTrue();
            assertThat(collector.connection(false)).isTrue();
            assertThat(collector.monitor().state()).isEqualTo("DISCONNECTED");
            collector.scheduled();
            assertThat(collector.poll(Trigger.MANUAL)).isFalse();
            assertThat(opens).hasValue(2);
            assertThat(db.query.poll(SCOPE).checkpoint()).isEqualTo(END);
            collector.connection(true);
            assertThat(collector.scheduleEnabled()).isFalse();
            assertThat(opens).hasValue(3);
        }
    }

    @Test void failedProbeDoesNotRetryAndReusedAliasCannotReadAnotherProfile(@TempDir Path state) {
        AtomicInteger attempts = new AtomicInteger();
        try (var db = new TestStore(state)) {
            var monitor = db.collector(new OracleSource(SCOPE, new byte[32], () -> {
                attempts.incrementAndGet();
                throw new SQLTimeoutException("untrusted");
            }, c -> END, true));
            monitor.connection(true);
            monitor.scheduled();
            assertThat(monitor.poll(Trigger.MANUAL)).isFalse();
            assertThat(attempts).hasValue(1);
            assertThat(monitor.monitor().state()).isEqualTo("TIMED_OUT");
            assertThat(monitor.monitor().reason()).doesNotContain("untrusted");
            assertThat(db.store.bindProfile(SCOPE, "a".repeat(64))).isTrue();
            assertThat(db.store.bindProfile(SCOPE, "a".repeat(64))).isTrue();
            assertThat(db.store.bindProfile(SCOPE, "b".repeat(64))).isFalse();
        }
    }
}
