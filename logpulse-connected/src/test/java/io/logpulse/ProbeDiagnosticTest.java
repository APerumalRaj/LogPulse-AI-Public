package io.logpulse;

import static io.logpulse.Domain.*;
import static io.logpulse.ProbeDiagnostic.*;
import static io.logpulse.ProbeDiagnostic.Field.*;
import static io.logpulse.ProbeDiagnostic.OpenAttempted.*;
import static io.logpulse.ProbeDiagnostic.Reason.*;
import static io.logpulse.ProbeDiagnostic.Stage.*;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import java.net.ConnectException;
import java.net.SocketTimeoutException;
import java.net.UnknownHostException;
import java.nio.file.Path;
import java.sql.*;
import java.time.*;
import java.util.*;
import java.util.concurrent.CompletionException;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

class ProbeDiagnosticTest {
    private static final Scope SCOPE = new Scope(Mode.CONNECTED, "DEV", "LAB");
    private static final LocalDateTime END = LocalDateTime.parse("2026-01-02T09:30:00");
    private static final String SECRET = "SECRET jdbc:oracle:thin:@//example.invalid:9999/NONE user=SECRET password=SECRET SELECT SECRET";

    @Test void formatterHandlesAllStagesReasonsFieldsNestedCausesCyclesAndNeverAccessesMessages() {
        for (Stage s : Stage.values()) {
            assertThat(failure(s, null)).isEqualTo("LP_PROBE | " + s.name() + " | CHECK_FAILED | OPEN_ATTEMPTED=UNKNOWN");
        }
        assertThat(readable()).isEqualTo("LP_PROBE | READABLE");
        assertThat(failure(PROFILE, MISSING_SETTING, LP_ORACLE_DB, NO))
                .isEqualTo("LP_PROBE | PROFILE | MISSING_SETTING | FIELD=LP_ORACLE_DB | OPEN_ATTEMPTED=NO");
        assertThat(failure(null, new RuntimeException(SECRET)))
                .isEqualTo("LP_PROBE | OTHER | UNCLASSIFIED | OPEN_ATTEMPTED=UNKNOWN");
        assertThat(failure(DRIVER_LOAD, null, LP_ORACLE_JAR, new ClassNotFoundException(SECRET), NO))
                .isEqualTo("LP_PROBE | DRIVER_LOAD | CLASS_MISSING | FIELD=LP_ORACLE_JAR | OPEN_ATTEMPTED=NO");
        assertThat(failure(DRIVER_LOAD, null, LP_ORACLE_JAR, new NoClassDefFoundError(SECRET), NO))
                .isEqualTo("LP_PROBE | DRIVER_LOAD | CLASS_MISSING | FIELD=LP_ORACLE_JAR | OPEN_ATTEMPTED=NO");
        assertThat(failure(DRIVER_LOAD, null, LP_ORACLE_JAR, new UnsatisfiedLinkError(SECRET), NO))
                .isEqualTo("LP_PROBE | DRIVER_LOAD | CLASS_LINK | FIELD=LP_ORACLE_JAR | OPEN_ATTEMPTED=NO");
        assertThat(failure(OPEN_CONNECTION, null, null, new CompletionException(new SQLException(SECRET, "SECRT", 1017)), YES))
                .isEqualTo("LP_PROBE | OPEN_CONNECTION | SQL_ERROR | JDBC_CODE=1017 | OPEN_ATTEMPTED=YES");
        assertThat(failure(READ_LOG_PROBE, null, null, new SQLException(SECRET, "SECRT", 942), YES))
                .isEqualTo("LP_PROBE | READ_LOG_PROBE | SQL_ERROR | JDBC_CODE=942 | OPEN_ATTEMPTED=YES");
        assertThat(failure(PING_DUAL, null, null, new SQLTimeoutException(SECRET), YES))
                .isEqualTo("LP_PROBE | PING_DUAL | TIMEOUT | OPEN_ATTEMPTED=YES");
        assertThat(failure(OPEN_CONNECTION, null, null, new SQLException(SECRET, "SECRT", 17002, new UnknownHostException(SECRET)), YES))
                .isEqualTo("LP_PROBE | OPEN_CONNECTION | HOST_LOOKUP | JDBC_CODE=17002 | OPEN_ATTEMPTED=YES");
        assertThat(failure(OPEN_CONNECTION, null, null, new SQLException(SECRET, "SECRT", 17002, new ConnectException(SECRET)), YES))
                .isEqualTo("LP_PROBE | OPEN_CONNECTION | CONNECT_FAILED | JDBC_CODE=17002 | OPEN_ATTEMPTED=YES");
        assertThat(failure(OPEN_CONNECTION, null, null, new SQLException(SECRET, "SECRT", 17002, new SocketTimeoutException(SECRET)), YES))
                .isEqualTo("LP_PROBE | OPEN_CONNECTION | TIMEOUT | JDBC_CODE=17002 | OPEN_ATTEMPTED=YES");

        SQLException outer = new SQLException(SECRET, "SECRT", 0);
        outer.setNextException(new SQLException(SECRET, "SECRET", 1031));
        assertThat(failure(READ_LOG_PROBE, null, null, outer, YES))
                .isEqualTo("LP_PROBE | READ_LOG_PROBE | SQL_ERROR | JDBC_CODE=1031 | OPEN_ATTEMPTED=YES");
        assertThat(failure(READ_IDENTITY, null, null, new SQLException(SECRET, "SECRET", -1), YES))
                .isEqualTo("LP_PROBE | READ_IDENTITY | SQL_ERROR | OPEN_ATTEMPTED=YES");
        assertThat(failure(READ_IDENTITY, null, null, new SQLException(SECRET, "SECRET", 100000), YES))
                .isEqualTo("LP_PROBE | READ_IDENTITY | SQL_ERROR | OPEN_ATTEMPTED=YES");

        SQLException guarded = new SQLException(SECRET, "SECRET", 942) {
            @Override public String getMessage() { throw new AssertionError("message accessed"); }
            @Override public String toString() { throw new AssertionError("rendering attempted"); }
            @Override public String getSQLState() { throw new AssertionError("state accessed"); }
        };
        assertThat(failure(READ_IDENTITY, null, null, guarded, YES))
                .isEqualTo("LP_PROBE | READ_IDENTITY | SQL_ERROR | JDBC_CODE=942 | OPEN_ATTEMPTED=YES");

        Throwable one = new RuntimeException(SECRET);
        Throwable two = new IllegalStateException(SECRET);
        one.initCause(two);
        two.initCause(one);
        assertThat(failure(CHECK_LOGIN, null, null, one, YES))
                .isEqualTo("LP_PROBE | CHECK_LOGIN | UNCLASSIFIED | OPEN_ATTEMPTED=YES");

        SQLException loop = new SQLException(SECRET);
        loop.setNextException(loop);
        assertThat(failure(OPEN_CONNECTION, null, null, loop, YES))
                .isEqualTo("LP_PROBE | OPEN_CONNECTION | SQL_ERROR | OPEN_ATTEMPTED=YES");
    }

    @Test void everyProfileRejectionEmitsAllowlistedReasonFieldAndOpenAttemptedNo() {
        var base = MonitorTest.settings();
        base.put("LP_MODE", "CONNECTED");
        base.put("LP_ORACLE_PASSWORD", "SECRET_PASS");
        base.put("LP_FINGERPRINT_KEY", Base64.getEncoder().encodeToString(new byte[32]));

        // Wrong mode
        var badMode = new HashMap<>(base);
        badMode.put("LP_MODE", "SYNTHETIC");
        assertDisabledDiagnostic(badMode, "LP_PROBE | PROFILE | MODE | FIELD=LP_MODE | OPEN_ATTEMPTED=NO");

        // Missing settings report exact field name
        for (String field : List.of("LP_ENVIRONMENT", "LP_SITE_ALIAS", "LP_ERR_DT_BASIS", "LP_ORACLE_URL",
                "LP_ORACLE_DB", "LP_ORACLE_SERVICE", "LP_ORACLE_PDB", "LP_ORACLE_SCHEMA", "LP_ORACLE_USER",
                "LP_ORACLE_OWNER", "LP_RELEASE", "LP_EDITION", "LP_DEPLOYMENT", "LP_ORACLE_JAR",
                "LP_ORACLE_JAR_SHA256", "LP_ORACLE_PASSWORD", "LP_FINGERPRINT_KEY")) {
            var copy = new HashMap<>(base);
            copy.remove(field);
            assertDisabledDiagnostic(copy, "LP_PROBE | PROFILE | MISSING_SETTING | FIELD=" + field + " | OPEN_ATTEMPTED=NO");
        }

        // Approvals & clock
        var noApproval = new HashMap<>(base);
        noApproval.put("LP_ORACLE_APPROVED", "false");
        assertDisabledDiagnostic(noApproval, "LP_PROBE | PROFILE | APPROVAL_MISSING | FIELD=LP_ORACLE_APPROVED | OPEN_ATTEMPTED=NO");

        var noClock = new HashMap<>(base);
        noClock.put("LP_CLOCK_CONFIRMED", "false");
        assertDisabledDiagnostic(noClock, "LP_PROBE | PROFILE | CLOCK_UNCONFIRMED | FIELD=LP_CLOCK_CONFIRMED | OPEN_ATTEMPTED=NO");

        // Lowercase user, root/seed PDB, bad digest, short/bad fingerprint
        var lowerUser = new HashMap<>(base);
        lowerUser.put("LP_ORACLE_USER", "reader");
        assertDisabledDiagnostic(lowerUser, "LP_PROBE | PROFILE | INVALID_SETTING | FIELD=LP_ORACLE_USER | OPEN_ATTEMPTED=NO");

        var rootPdb = new HashMap<>(base);
        rootPdb.put("LP_ORACLE_PDB", "CDB$ROOT");
        assertDisabledDiagnostic(rootPdb, "LP_PROBE | PROFILE | INVALID_SETTING | FIELD=LP_ORACLE_PDB | OPEN_ATTEMPTED=NO");

        var badDigest = new HashMap<>(base);
        badDigest.put("LP_ORACLE_JAR_SHA256", "not-a-digest");
        assertDisabledDiagnostic(badDigest, "LP_PROBE | PROFILE | DRIVER_PIN | FIELD=LP_ORACLE_JAR_SHA256 | OPEN_ATTEMPTED=NO");

        var shortKey = new HashMap<>(base);
        shortKey.put("LP_FINGERPRINT_KEY", Base64.getEncoder().encodeToString(new byte[16]));
        assertDisabledDiagnostic(shortKey, "LP_PROBE | PROFILE | FINGERPRINT_BINDING | FIELD=LP_FINGERPRINT_KEY | OPEN_ATTEMPTED=NO");

        var badKey = new HashMap<>(base);
        badKey.put("LP_FINGERPRINT_KEY", "not@base64!!!");
        assertDisabledDiagnostic(badKey, "LP_PROBE | PROFILE | FINGERPRINT_BINDING | FIELD=LP_FINGERPRINT_KEY | OPEN_ATTEMPTED=NO");

        // Dollar signs in ORA$BASE and NON$CDB pass profile validation and reach DRIVER_LOAD
        var dollars = new HashMap<>(base);
        dollars.put("LP_EDITION", "ORA$BASE");
        dollars.put("LP_ORACLE_PDB", "NON$CDB");
        assertDisabledDiagnostic(dollars, "LP_PROBE | DRIVER_LOAD | DRIVER_PIN | FIELD=LP_ORACLE_JAR | OPEN_ATTEMPTED=NO");
    }

    private static void assertDisabledDiagnostic(Map<String, String> settings, String expected) {
        var source = SourceConfiguration.connected(settings::get);
        assertThat(source).isInstanceOf(SourceConfiguration.Disabled.class);
        var disabled = (SourceConfiguration.Disabled) source;
        assertThat(disabled.diagnostic()).isEqualTo(expected);
        assertThat(disabled.diagnostic()).doesNotContain("SECRET");
        assertThat(disabled.reason()).doesNotContain("SECRET");
    }

    @Test void driverMissingLoadAndRegistrationFailuresProduceDriverLoadDiagnostics(@TempDir Path state) {
        var settings = MonitorTest.settings();
        settings.put("LP_ORACLE_PASSWORD", "SECRET_PASSWORD");
        settings.put("LP_FINGERPRINT_KEY", Base64.getEncoder().encodeToString(new byte[32]));
        var disabled = SourceConfiguration.connected(settings::get);
        assertThat(disabled).isInstanceOf(SourceConfiguration.Disabled.class);
        var d = (SourceConfiguration.Disabled) disabled;
        assertThat(d.diagnostic()).isEqualTo("LP_PROBE | DRIVER_LOAD | DRIVER_PIN | FIELD=LP_ORACLE_JAR | OPEN_ATTEMPTED=NO");
        assertThat(d.reason()).doesNotContain("SECRET");

        // Missing class / linkage errors caught in Refusal preserve exact DRIVER_LOAD kind
        var missingClass = new OracleTarget.Refusal("missing", "DRIVER_LOAD", "DRIVER_PIN", "LP_ORACLE_JAR",
                new ClassNotFoundException(SECRET));
        assertThat(failure(parseStage(missingClass.stage()), parseReason(missingClass.reason()),
                parseField(missingClass.field()), missingClass.getCause(), NO))
                .isEqualTo("LP_PROBE | DRIVER_LOAD | CLASS_MISSING | FIELD=LP_ORACLE_JAR | OPEN_ATTEMPTED=NO");
        var linkage = new OracleTarget.Refusal("link", "DRIVER_LOAD", "DRIVER_PIN", "LP_ORACLE_JAR",
                new UnsatisfiedLinkError(SECRET));
        assertThat(failure(parseStage(linkage.stage()), parseReason(linkage.reason()),
                parseField(linkage.field()), linkage.getCause(), NO))
                .isEqualTo("LP_PROBE | DRIVER_LOAD | CLASS_LINK | FIELD=LP_ORACLE_JAR | OPEN_ATTEMPTED=NO");

        // Disabled source cannot enable collection or advance checkpoint
        try (var db = new TestStore(state)) {
            var collector = db.collector(disabled);
            assertThat(collector.connection(true)).isFalse();
            assertThat(collector.visible()).isFalse();
            assertThat(collector.scheduleEnabled()).isFalse();
            collector.poll(Trigger.MANUAL);
            assertThat(db.query.poll(SCOPE).quality()).isEqualTo(Quality.UNAVAILABLE);
            assertThat(db.query.poll(SCOPE).checkpoint()).isNull();
            assertThat(db.query.totals(SCOPE).total()).isZero();
        }
    }

    @Test void connectErrorsChainedJdbcTimeoutsAndNoRetryPreserveSecretsAndCheckpoint(@TempDir Path state) throws Exception {
        for (var scenario : List.<Object[]>of(
                new Object[]{new SQLException(SECRET, "72000", 1017), "LP_PROBE | OPEN_CONNECTION | SQL_ERROR | JDBC_CODE=1017 | OPEN_ATTEMPTED=YES", "UNAVAILABLE"},
                new Object[]{new SQLException(SECRET, "08006", 17002, new ConnectException(SECRET)), "LP_PROBE | OPEN_CONNECTION | CONNECT_FAILED | JDBC_CODE=17002 | OPEN_ATTEMPTED=YES", "UNAVAILABLE"},
                new Object[]{new SQLException(SECRET, "08006", 17002, new UnknownHostException(SECRET)), "LP_PROBE | OPEN_CONNECTION | HOST_LOOKUP | JDBC_CODE=17002 | OPEN_ATTEMPTED=YES", "UNAVAILABLE"},
                new Object[]{new SQLException(SECRET, "08006", 17002, new SocketTimeoutException(SECRET)), "LP_PROBE | OPEN_CONNECTION | TIMEOUT | JDBC_CODE=17002 | OPEN_ATTEMPTED=YES", "UNAVAILABLE"},
                new Object[]{new SQLTimeoutException(SECRET, "HYT00", 1013), "LP_PROBE | OPEN_CONNECTION | TIMEOUT | JDBC_CODE=1013 | OPEN_ATTEMPTED=YES", "TIMED_OUT"}
        )) {
            SQLException thrown = (SQLException) scenario[0];
            String expectedLine = (String) scenario[1];
            String expectedState = (String) scenario[2];
            var lines = new ArrayList<String>();
            var attempts = new AtomicInteger();
            var profile = new OracleTarget(MonitorTest.settings()::get);
            var source = new OracleSource(SCOPE, new byte[32], () -> {
                attempts.incrementAndGet();
                throw thrown;
            }, c -> END, true, profile, System::nanoTime, lines::add);

            try (var db = new TestStore(state.resolve(UUID.randomUUID().toString()))) {
                var collector = db.collector(source);
                assertThat(collector.connection(true)).isTrue();
                assertThat(attempts).hasValue(1);
                assertThat(lines).containsExactly(expectedLine);
                assertThat(collector.monitor().state()).isEqualTo(expectedState);
                assertThat(collector.monitor().reason()).doesNotContain("SECRET", "example.invalid", "password");
                assertThat(collector.monitor().readable()).isFalse();
                assertThat(collector.poll(Trigger.MANUAL)).isFalse();
                assertThat(collector.scheduleEnabled()).isFalse();
                assertThat(db.query.poll(SCOPE).checkpoint()).isNull();
            }
        }
    }

    @Test void dualPingSplitFromLogReadAndFirstFailureWinsOverCloseFailure(@TempDir Path state) throws Exception {
        SQLException chained = new SQLException(SECRET, "72000", 0);
        chained.setNextException(new SQLException(SECRET, "72000", 942));

        Connection c = mock(Connection.class);
        PreparedStatement ping = mock(PreparedStatement.class);
        when(c.prepareStatement("SELECT 1 FROM SYS.DUAL")).thenReturn(ping);
        when(ping.executeQuery()).thenThrow(chained);
        doThrow(new SQLException(SECRET, "08006", 17008)).when(c).close();

        var lines = new ArrayList<String>();
        var profile = new OracleTarget(MonitorTest.settings()::get);
        var source = new OracleSource(SCOPE, new byte[32], () -> c, x -> END, true, profile, System::nanoTime, lines::add);
        try (var db = new TestStore(state)) {
            var collector = db.collector(source);
            assertThat(collector.connection(true)).isTrue();
            assertThat(lines).containsExactly("LP_PROBE | PING_DUAL | SQL_ERROR | JDBC_CODE=942 | OPEN_ATTEMPTED=YES");
            assertThat(collector.monitor().state()).isEqualTo("UNAVAILABLE");
            assertThat(collector.monitor().reason()).doesNotContain("SECRET");
            verify(c).close();
        }
    }

    @Test void closeFailureAloneBlocksReadableAndReportsCloseConnection(@TempDir Path state) throws Exception {
        Connection c = happyOracleConnection("LABDB", "REVIEW", "UNIT", "READER", "APP", "ED", "3",
                END, "2026-01-02T09:30:00.000000+00:00", "+00:00", "DATE", "CLOB");
        doThrow(new SQLException(SECRET, "08006", 17008)).when(c).close();

        var lines = new ArrayList<String>();
        var profile = new OracleTarget(MonitorTest.settings()::get);
        var source = new OracleSource(SCOPE, new byte[32], () -> c, x -> END, true, profile, System::nanoTime, lines::add);
        try (var db = new TestStore(state)) {
            var collector = db.collector(source);
            assertThat(collector.connection(true)).isTrue();
            assertThat(lines).containsExactly("LP_PROBE | CLOSE_CONNECTION | SQL_ERROR | JDBC_CODE=17008 | OPEN_ATTEMPTED=YES");
            assertThat(collector.monitor().readable()).isFalse();
            assertThat(collector.poll(Trigger.MANUAL)).isFalse();
        }
    }

    @ParameterizedTest
    @CsvSource({
            "DB,      CHECK_DB_UNIQUE_NAME",
            "SERVICE, CHECK_SERVICE",
            "PDB,     CHECK_CONTAINER",
            "CON_ID0, CHECK_CONTAINER",
            "CON_ID1, CHECK_CONTAINER",
            "CON_ID2, CHECK_CONTAINER",
            "USER,    CHECK_LOGIN",
            "SCHEMA,  CHECK_SCHEMA",
            "EDITION, CHECK_EDITION",
            "CLOCK,   CHECK_CLOCK"
    })
    void eachIdentityAndClockMismatchReportsExactStage(String field, String expectedStage, @TempDir Path state) throws Exception {
        String conId = field.equals("CON_ID0") ? "0" : field.equals("CON_ID1") ? "1" : field.equals("CON_ID2") ? "2" : "3";
        Connection c = happyOracleConnection(
                field.equals("DB") ? "WRONGDB" : "LABDB",
                field.equals("SERVICE") ? "WRONGSVC" : "REVIEW",
                field.equals("PDB") ? "WRONGPDB" : "UNIT",
                field.equals("USER") ? "WRONGUSER" : "READER",
                field.equals("SCHEMA") ? "WRONGSCHEMA" : "APP",
                field.equals("EDITION") ? "WRONGED" : "ED",
                conId,
                END,
                field.equals("CLOCK") ? "2026-01-02T09:30:10.000000+00:00" : "2026-01-02T09:30:00.000000+00:00",
                "+00:00", "DATE", "CLOB");

        var lines = new ArrayList<String>();
        var profile = new OracleTarget(MonitorTest.settings()::get);
        var source = new OracleSource(SCOPE, new byte[32], () -> c, x -> END, true, profile, System::nanoTime, lines::add);
        try (var db = new TestStore(state)) {
            var collector = db.collector(source);
            assertThat(collector.connection(true)).isTrue();
            assertThat(lines).containsExactly("LP_PROBE | " + expectedStage + " | CHECK_FAILED | OPEN_ATTEMPTED=YES");
            assertThat(collector.monitor().state()).isEqualTo("UNAVAILABLE");
            assertThat(collector.monitor().readable()).isFalse();
            verify(c).close();
        }
    }

    @Test void nonCdbContainerChecksConIdAndAllowsDbNameOrNoncdbInConName(@TempDir Path state) throws Exception {
        var settings = MonitorTest.settings();
        settings.put("LP_ORACLE_PDB", "NON$CDB");
        settings.put("LP_EDITION", "ORA$BASE");
        var profile = new OracleTarget(settings::get);

        // True non-CDB returning DB name in CON_NAME with CON_ID=0 passes full probe
        Connection validDbName = happyOracleConnection("LABDB", "REVIEW", "LABDB", "READER", "APP", "ORA$BASE", "0",
                END, "2026-01-02T09:30:00.000000+00:00", "+00:00", "DATE", "CLOB");
        var dbNameLines = new ArrayList<String>();
        var okDbName = new OracleSource(SCOPE, new byte[32], () -> validDbName, x -> END, true, profile, System::nanoTime, dbNameLines::add);
        try (var db = new TestStore(state.resolve("ok-dbname"))) {
            var collector = db.collector(okDbName);
            assertThat(collector.connection(true)).isTrue();
            assertThat(dbNameLines).containsExactly("LP_PROBE | READABLE");
            assertThat(collector.monitor().state()).isEqualTo("READABLE");
        }

        // True non-CDB returning Noncdb in CON_NAME with CON_ID=0 also passes
        Connection validNonCdb = happyOracleConnection("LABDB", "REVIEW", "Noncdb", "READER", "APP", "ORA$BASE", "0",
                END, "2026-01-02T09:30:00.000000+00:00", "+00:00", "DATE", "CLOB");
        var passLines = new ArrayList<String>();
        var okSource = new OracleSource(SCOPE, new byte[32], () -> validNonCdb, x -> END, true, profile, System::nanoTime, passLines::add);
        try (var db = new TestStore(state.resolve("ok"))) {
            var collector = db.collector(okSource);
            assertThat(collector.connection(true)).isTrue();
            assertThat(passLines).containsExactly("LP_PROBE | READABLE");
            assertThat(collector.monitor().state()).isEqualTo("READABLE");
        }

        // PDB pretending to be Noncdb (CON_ID=3) MUST fail CHECK_CONTAINER
        Connection fakeNonCdb = happyOracleConnection("LABDB", "REVIEW", "Noncdb", "READER", "APP", "ORA$BASE", "3",
                END, "2026-01-02T09:30:00.000000+00:00", "+00:00", "DATE", "CLOB");
        var failLines = new ArrayList<String>();
        var badSource = new OracleSource(SCOPE, new byte[32], () -> fakeNonCdb, x -> END, true, profile, System::nanoTime, failLines::add);
        try (var db = new TestStore(state.resolve("bad"))) {
            var collector = db.collector(badSource);
            assertThat(collector.connection(true)).isTrue();
            assertThat(failLines).containsExactly("LP_PROBE | CHECK_CONTAINER | CHECK_FAILED | OPEN_ATTEMPTED=YES");
            assertThat(collector.monitor().readable()).isFalse();
        }
    }

    @Test void ownerColumnAndPermissionFailuresReportDistinctStages(@TempDir Path state) throws Exception {
        var profile = new OracleTarget(MonitorTest.settings()::get);

        // 1. Missing owner/table (0 metadata rows) -> CHECK_OWNER
        Connection noOwner = happyOracleConnection("LABDB", "REVIEW", "UNIT", "READER", "APP", "ED", "3",
                END, "2026-01-02T09:30:00.000000+00:00", "+00:00", null, null);
        var ownerLines = new ArrayList<String>();
        var s1 = new OracleSource(SCOPE, new byte[32], () -> noOwner, x -> END, true, profile, System::nanoTime, ownerLines::add);
        try (var db = new TestStore(state.resolve("owner"))) {
            var collector = db.collector(s1);
            assertThat(collector.connection(true)).isTrue();
            assertThat(ownerLines).containsExactly("LP_PROBE | CHECK_OWNER | CHECK_FAILED | OPEN_ATTEMPTED=YES");
            assertThat(collector.monitor().state()).isEqualTo("AUTHENTICATED");
            assertThat(collector.monitor().readable()).isFalse();
        }

        // 2. Wrong ERR_DT column type -> CHECK_LOG_COLUMNS
        Connection badCols = happyOracleConnection("LABDB", "REVIEW", "UNIT", "READER", "APP", "ED", "3",
                END, "2026-01-02T09:30:00.000000+00:00", "+00:00", "VARCHAR2", "CLOB");
        var colLines = new ArrayList<String>();
        var s2 = new OracleSource(SCOPE, new byte[32], () -> badCols, x -> END, true, profile, System::nanoTime, colLines::add);
        try (var db = new TestStore(state.resolve("cols"))) {
            var collector = db.collector(s2);
            assertThat(collector.connection(true)).isTrue();
            assertThat(colLines).containsExactly("LP_PROBE | CHECK_LOG_COLUMNS | CHECK_FAILED | OPEN_ATTEMPTED=YES");
            assertThat(collector.monitor().state()).isEqualTo("AUTHENTICATED");
        }

        // 3. Metadata visible, SELECT probe denied with ORA-01031 -> READ_LOG_PROBE | SQL_ERROR | JDBC_CODE=1031
        Connection noPriv = happyOracleConnection("LABDB", "REVIEW", "UNIT", "READER", "APP", "ED", "3",
                END, "2026-01-02T09:30:00.000000+00:00", "+00:00", "DATE", "CLOB");
        when(noPriv.prepareStatement(contains("WHERE 1=0"))).thenThrow(new SQLException(SECRET, "42000", 1031));
        var privLines = new ArrayList<String>();
        var s3 = new OracleSource(SCOPE, new byte[32], () -> noPriv, x -> END, true, profile, System::nanoTime, privLines::add);
        try (var db = new TestStore(state.resolve("priv"))) {
            var collector = db.collector(s3);
            assertThat(collector.connection(true)).isTrue();
            assertThat(privLines).containsExactly("LP_PROBE | READ_LOG_PROBE | SQL_ERROR | JDBC_CODE=1031 | OPEN_ATTEMPTED=YES");
            assertThat(collector.monitor().state()).isEqualTo("AUTHENTICATED");
            assertThat(collector.monitor().reason()).doesNotContain("SECRET");
        }
    }

    @Test void emptyReadableLogAndOneReadableRowWorkAfterReadableProbe(@TempDir Path state) throws Exception {
        String url = "jdbc:h2:mem:" + UUID.randomUUID() + ";MODE=Oracle";
        var lines = new ArrayList<String>();
        try (var db = new TestStore(state); var fixture = DriverManager.getConnection(url); var stmt = fixture.createStatement()) {
            stmt.execute("CREATE TABLE PREMIA_ERROR_LOG(ERR_DT TIMESTAMP, MSG_STACK CLOB)");
            var source = new OracleSource(SCOPE, new byte[32], () -> DriverManager.getConnection(url),
                    c -> END, true, null, System::nanoTime, lines::add);
            var collector = db.collector(source);
            assertThat(collector.connection(true)).isTrue();
            assertThat(lines).containsExactly("LP_PROBE | READABLE");
            assertThat(collector.monitor().state()).isEqualTo("READABLE");

            // Empty readable log is EMPTY (distinct from error) with 0 events
            assertThat(collector.poll(Trigger.MANUAL)).isTrue();
            assertThat(db.query.poll(SCOPE).quality()).isEqualTo(Quality.EMPTY);
            assertThat(db.query.totals(SCOPE).total()).isZero();

            // Insert one readable row -> COMPLETE with 1 event
            try (var ins = fixture.prepareStatement("INSERT INTO PREMIA_ERROR_LOG VALUES (?, ?)")) {
                ins.setObject(1, END.minusSeconds(10));
                ins.setString(2, "ORA-20001: Synthetic report check failed");
                ins.executeUpdate();
            }
            assertThat(collector.poll(Trigger.MANUAL)).isTrue();
            assertThat(db.query.poll(SCOPE).quality()).isEqualTo(Quality.COMPLETE);
            assertThat(db.query.totals(SCOPE).total()).isOne();
        }
    }

    @Test void profileBindingDistinguishesTargetFingerprintAndWrongStateDir(@TempDir Path state) {
        var target = new OracleTarget(MonitorTest.settings()::get);
        var stub = mock(OracleTarget.class);
        when(stub.driver()).thenReturn(mock(Driver.class));
        when(stub.identity()).thenReturn(target.identity());
        when(stub.releaseKey()).thenReturn(target.releaseKey());
        when(stub.bindingFields()).thenReturn(target.bindingFields());

        // 1. Different target/release hash -> TARGET_BINDING | OPEN_ATTEMPTED=NO
        var targetLines = new ArrayList<String>();
        var s1 = OracleSource.thin(SCOPE, new byte[32], stub, "fixture", false, targetLines::add);
        try (var db = new TestStore(state.resolve("target"))) {
            assertThat(db.store.bindProfileDetailed(SCOPE, "a".repeat(64), "b".repeat(64), s1.keyTag()))
                    .isEqualTo(IncidentStore.BindOutcome.BOUND);
            var collector = db.collector(s1);
            assertThat(collector.connection(true)).isTrue();
            assertThat(targetLines).containsExactly("LP_PROBE | PROFILE | TARGET_BINDING | OPEN_ATTEMPTED=NO");
            assertThat(collector.visible()).isFalse();
        }

        // 2. Same release hash, different fingerprint key -> FINGERPRINT_BINDING | FIELD=LP_FINGERPRINT_KEY | OPEN_ATTEMPTED=NO
        var keyLines = new ArrayList<String>();
        byte[] keyA = new byte[32];
        byte[] keyB = new byte[32];
        Arrays.fill(keyB, (byte) 7);
        var first = OracleSource.thin(SCOPE, keyA, stub, "fixture", false, keyLines::add);
        var second = OracleSource.thin(SCOPE, keyB, stub, "fixture", false, keyLines::add);
        try (var db = new TestStore(state.resolve("key"))) {
            assertThat(db.store.bindProfileDetailed(SCOPE, first.profileId(), first.releaseKey(), first.keyTag()))
                    .isEqualTo(IncidentStore.BindOutcome.BOUND);
            var collector = db.collector(second);
            assertThat(collector.connection(true)).isTrue();
            assertThat(keyLines).containsExactly("LP_PROBE | PROFILE | FINGERPRINT_BINDING | FIELD=LP_FINGERPRINT_KEY | OPEN_ATTEMPTED=NO");
            assertThat(collector.visible()).isFalse();
        }

        // 3. Pre-existing unbound checkpoint/history in state dir -> WRONG_STATE_DIR | OPEN_ATTEMPTED=NO
        var dirLines = new ArrayList<String>();
        var s3 = OracleSource.thin(SCOPE, new byte[32], stub, "fixture", false, dirLines::add);
        try (var db = new TestStore(state.resolve("dir"))) {
            db.store.accept(SCOPE, Trigger.MANUAL, new Batch(END.minusMinutes(5), END, List.of(), Quality.EMPTY, 0, "", "prior-key-tag"));
            var collector = db.collector(s3);
            assertThat(collector.connection(true)).isTrue();
            assertThat(dirLines).containsExactly("LP_PROBE | PROFILE | WRONG_STATE_DIR | OPEN_ATTEMPTED=NO");
            assertThat(collector.visible()).isFalse();
        }
    }

    @Test void bindingCommitsOnlyAfterReadableAndReportsExactMismatchFieldNames(@TempDir Path state) throws Exception {
        byte[] keyA = new byte[32];
        byte[] keyB = new byte[32];
        Arrays.fill(keyB, (byte) 9);

        var badSettings = MonitorTest.settings();
        badSettings.put("LP_RELEASE", "2026.01");
        var badTarget = new OracleTarget(badSettings::get);

        var goodSettings = MonitorTest.settings();
        var goodTarget = new OracleTarget(goodSettings::get);

        var changedOneSettings = MonitorTest.settings();
        changedOneSettings.put("LP_RELEASE", "2026.09");
        var changedOneTarget = new OracleTarget(changedOneSettings::get);

        var changedTwoSettings = MonitorTest.settings();
        changedTwoSettings.put("LP_RELEASE", "2026.09");
        changedTwoSettings.put("LP_DEPLOYMENT", "OTHER-DEPLOY");
        var changedTwoTarget = new OracleTarget(changedTwoSettings::get);

        try (var db = new TestStore(state)) {
            // 1. Initial failed probe on a fresh store must NOT lock lp_monitor_profile
            var failLines = new ArrayList<String>();
            var failingSource = new OracleSource(SCOPE, keyA, () -> {
                throw new SQLException(SECRET, "72000", 1017);
            }, x -> END, true, badTarget, System::nanoTime, failLines::add);
            var cFail = db.collector(failingSource);
            assertThat(cFail.connection(true)).isTrue();
            assertThat(failLines).containsExactly("LP_PROBE | OPEN_CONNECTION | SQL_ERROR | JDBC_CODE=1017 | OPEN_ATTEMPTED=YES");

            // 2. Corrected configuration on the SAME fresh store succeeds and commits binding + per-field digests
            Connection conn1 = happyOracleConnection("LABDB", "REVIEW", "UNIT", "READER", "APP", "ED", "3",
                    END, "2026-01-02T09:30:00.000000+00:00", "+00:00", "DATE", "CLOB");
            var okLines1 = new ArrayList<String>();
            var goodSource1 = new OracleSource(SCOPE, keyA, () -> conn1, x -> END, true, goodTarget, System::nanoTime, okLines1::add);
            assertThat(db.collector(goodSource1).connection(true)).isTrue();
            assertThat(okLines1).containsExactly("LP_PROBE | READABLE");

            // 3. Identical restart succeeds against the bound store
            Connection conn2 = happyOracleConnection("LABDB", "REVIEW", "UNIT", "READER", "APP", "ED", "3",
                    END, "2026-01-02T09:30:00.000000+00:00", "+00:00", "DATE", "CLOB");
            var okLines2 = new ArrayList<String>();
            var goodSource2 = new OracleSource(SCOPE, keyA, () -> conn2, x -> END, true, goodTarget, System::nanoTime, okLines2::add);
            assertThat(db.collector(goodSource2).connection(true)).isTrue();
            assertThat(okLines2).containsExactly("LP_PROBE | READABLE");

            // 4. Single changed field -> exact FIELD=LP_RELEASE and zero JDBC open attempt
            var opens = new AtomicInteger();
            var oneLines = new ArrayList<String>();
            var oneChanged = new OracleSource(SCOPE, keyA, () -> {
                opens.incrementAndGet();
                throw new AssertionError("JDBC must not be opened on binding mismatch");
            }, x -> END, true, changedOneTarget, System::nanoTime, oneLines::add);
            assertThat(db.collector(oneChanged).connection(true)).isTrue();
            assertThat(opens).hasValue(0);
            assertThat(oneLines).containsExactly("LP_PROBE | PROFILE | TARGET_BINDING | FIELD=LP_RELEASE | OPEN_ATTEMPTED=NO");

            // 5. Multiple changed fields -> exact FIELDS=LP_RELEASE,LP_DEPLOYMENT and zero JDBC open attempt
            var twoLines = new ArrayList<String>();
            var twoChanged = new OracleSource(SCOPE, keyA, () -> {
                opens.incrementAndGet();
                throw new AssertionError("JDBC must not be opened on binding mismatch");
            }, x -> END, true, changedTwoTarget, System::nanoTime, twoLines::add);
            assertThat(db.collector(twoChanged).connection(true)).isTrue();
            assertThat(opens).hasValue(0);
            assertThat(twoLines).containsExactly("LP_PROBE | PROFILE | TARGET_BINDING | FIELDS=LP_RELEASE,LP_DEPLOYMENT | OPEN_ATTEMPTED=NO");

            // 6. Changed fingerprint key -> FINGERPRINT_BINDING | FIELD=LP_FINGERPRINT_KEY and zero JDBC open attempt
            var fpLines = new ArrayList<String>();
            var fpChanged = new OracleSource(SCOPE, keyB, () -> {
                opens.incrementAndGet();
                throw new AssertionError("JDBC must not be opened on fingerprint mismatch");
            }, x -> END, true, goodTarget, System::nanoTime, fpLines::add);
            assertThat(db.collector(fpChanged).connection(true)).isTrue();
            assertThat(opens).hasValue(0);
            assertThat(fpLines).containsExactly("LP_PROBE | PROFILE | FINGERPRINT_BINDING | FIELD=LP_FINGERPRINT_KEY | OPEN_ATTEMPTED=NO");
        }
    }

    @Test void geminiProviderFailuresClassifyQuotaPermissionModelSchemaAndNetworkDistinctly() {
        assertThat(GeminiClient.classifyHttpStatus(429).status()).isEqualTo("QUOTA_EXCEEDED");
        assertThat(GeminiClient.classifyHttpStatus(401).status()).isEqualTo("API_PERMISSION");
        assertThat(GeminiClient.classifyHttpStatus(403).status()).isEqualTo("API_PERMISSION");
        assertThat(GeminiClient.classifyHttpStatus(404).status()).isEqualTo("UNSUPPORTED_MODEL");
        assertThat(GeminiClient.classifyHttpStatus(400).status()).isEqualTo("SCHEMA_REJECTED");
        assertThat(GeminiClient.classifyHttpStatus(503).status()).isEqualTo("UNAVAILABLE");

        for (String code : List.of("QUOTA_EXCEEDED", "API_PERMISSION", "UNSUPPORTED_MODEL", "SCHEMA_REJECTED", "NETWORK_ERROR")) {
            var client = new GeminiClient(req -> { throw new GeminiClient.ProviderFailure(code); });
            var model = new InvestigationModel(client, new SyntheticSource("ALPHA"), true);
            var session = model.new Session();
            assertThatThrownBy(() -> session.propose(TriageTransportTest.PLAN))
                    .isInstanceOf(GeminiClient.ProviderFailure.class);
            assertThat(session.plan().status()).isEqualTo("PREFLIGHT_" + code);
            assertThat(session.plan().preflight().status()).isEqualTo(code);
        }
    }

    private static Connection happyOracleConnection(String dbName, String svc, String conName, String user,
                                                    String schema, String edition, String conId, LocalDateTime wall,
                                                    String serverIso, String sessionOffset, String errDtType,
                                                    String msgStackType) throws SQLException {
        Connection c = mock(Connection.class);
        DatabaseMetaData md = mock(DatabaseMetaData.class);
        when(c.getMetaData()).thenReturn(md);
        when(md.getDatabaseProductName()).thenReturn("Oracle");
        when(md.getDatabaseMajorVersion()).thenReturn(12);
        when(md.getDatabaseMinorVersion()).thenReturn(2);
        when(c.getAutoCommit()).thenReturn(false);

        Statement tx = mock(Statement.class);
        when(c.createStatement()).thenReturn(tx);

        PreparedStatement pingPs = mock(PreparedStatement.class);
        ResultSet pingRs = mock(ResultSet.class);
        when(c.prepareStatement("SELECT 1 FROM SYS.DUAL")).thenReturn(pingPs);
        when(pingPs.executeQuery()).thenReturn(pingRs);
        when(pingRs.next()).thenReturn(true);
        when(pingRs.getInt(1)).thenReturn(1);

        PreparedStatement idPs = mock(PreparedStatement.class);
        ResultSet idRs = mock(ResultSet.class);
        when(c.prepareStatement(contains("DB_UNIQUE_NAME"))).thenReturn(idPs);
        when(idPs.executeQuery()).thenReturn(idRs);
        when(idRs.next()).thenReturn(true);
        when(idRs.getString(1)).thenReturn(dbName);
        when(idRs.getString(2)).thenReturn(svc);
        when(idRs.getString(3)).thenReturn(conName);
        when(idRs.getString(4)).thenReturn(user);
        when(idRs.getString(5)).thenReturn(schema);
        when(idRs.getString(6)).thenReturn(edition);
        when(idRs.getTimestamp(eq(7), any(Calendar.class))).thenReturn(Timestamp.from(wall.toInstant(ZoneOffset.UTC)));
        when(idRs.getString(8)).thenReturn(serverIso);
        when(idRs.getString(9)).thenReturn(sessionOffset);
        when(idRs.getString(10)).thenReturn(conId);

        PreparedStatement colPs = mock(PreparedStatement.class);
        ResultSet colRs = mock(ResultSet.class);
        when(c.prepareStatement(contains("ALL_TAB_COLUMNS"))).thenReturn(colPs);
        when(colPs.executeQuery()).thenReturn(colRs);
        if (errDtType == null) {
            when(colRs.next()).thenReturn(false);
        } else {
            when(colRs.next()).thenReturn(true, true, false);
            when(colRs.getString(1)).thenReturn("ERR_DT", "MSG_STACK");
            when(colRs.getString(2)).thenReturn(errDtType, msgStackType);
        }

        PreparedStatement probePs = mock(PreparedStatement.class);
        ResultSet probeRs = mock(ResultSet.class);
        when(c.prepareStatement(contains("WHERE 1=0"))).thenReturn(probePs);
        when(probePs.executeQuery()).thenReturn(probeRs);
        when(probeRs.next()).thenReturn(false);

        return c;
    }
}
