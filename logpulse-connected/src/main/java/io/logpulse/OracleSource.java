package io.logpulse;

import static io.logpulse.Domain.*;

import java.io.IOException;
import java.io.Reader;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.sql.Connection;
import java.sql.Driver;
import java.sql.SQLException;
import java.sql.SQLTimeoutException;
import java.sql.Timestamp;
import java.time.LocalDateTime;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.HexFormat;
import java.util.List;
import java.util.Set;
import java.util.TimeZone;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import java.util.function.LongSupplier;
import java.util.regex.Pattern;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import logpulse.triage.ReviewedPackage;
import logpulse.triage.Triage.Finding;

final class OracleSource implements LogSource {
    static final int CAP = 5_000;
    private static final int MAX_MESSAGE = 65_536;
    private static final Pattern LABEL = Pattern.compile(
            "Reference Number\\s+ERR1\\s*ERR1:\\s*(\\S+)", Pattern.CASE_INSENSITIVE);
    private static final String LOG_QUERY = """
            SELECT ERR_DT, MSG_STACK FROM PREMIA_ERROR_LOG
            WHERE ERR_DT >= ? AND ERR_DT < ? AND ROWNUM <= 5000
            """;

    @FunctionalInterface interface Opener { Connection open() throws SQLException; }
    @FunctionalInterface interface VerifiedClock { LocalDateTime read(Connection c) throws SQLException; }

    private final Scope scope;
    private final Opener opener;
    private final VerifiedClock databaseClock;
    private final LongSupplier elapsedNanos;
    private final boolean costApproved;
    private final SecretKeySpec maskingKey;
    private final OracleTarget target;
    private final Consumer<String> probeOutput;
    private volatile Runnable consentGate = () -> {};
    private volatile boolean permitted;
    private volatile String status = "DISCONNECTED";
    private volatile String reason = "Test the selected profile before reading logs.";
    private volatile Instant lastProbe;
    private volatile OracleTarget.Sample sample;

    OracleSource(Scope scope, byte[] key, Opener opener, VerifiedClock databaseClock, boolean costApproved) {
        this(scope, key, opener, databaseClock, costApproved, System::nanoTime);
    }

    OracleSource(Scope scope, byte[] key, Opener opener, VerifiedClock databaseClock, boolean costApproved,
                 LongSupplier elapsedNanos) {
        this(scope, key, opener, databaseClock, costApproved, null, elapsedNanos, System.out::println);
    }

    OracleSource(Scope scope, byte[] key, Opener opener, VerifiedClock databaseClock, boolean costApproved,
                 OracleTarget target, LongSupplier elapsedNanos, Consumer<String> probeOutput) {
        if (scope.mode() != Mode.CONNECTED || !Set.of("DEV", "UAT").contains(scope.environment()) || key.length < 32) {
            throw new IllegalArgumentException("A verified nonproduction scope and stable masking key are required");
        }
        this.scope = scope;
        this.opener = opener;
        this.databaseClock = databaseClock;
        this.elapsedNanos = elapsedNanos;
        this.costApproved = costApproved;
        this.maskingKey = new SecretKeySpec(key, "HmacSHA256");
        this.target = target;
        this.probeOutput = probeOutput == null ? System.out::println : probeOutput;
        this.permitted = target == null;
    }

    static OracleSource thin(Scope scope, byte[] key, OracleTarget profile, String password, boolean costApproved) {
        return thin(scope, key, profile, password, costApproved, System.out::println);
    }

    static OracleSource thin(Scope scope, byte[] key, OracleTarget profile, String password, boolean costApproved,
                             Consumer<String> probeOutput) {
        Driver driver = profile.driver();
        return new OracleSource(scope, key, () -> profile.open(driver, profile.user, password),
                c -> profile.verify(c, profile.user, true).wall(), costApproved, profile, System::nanoTime, probeOutput);
    }

    @Override public Scope scope() { return scope; }
    @Override public boolean scheduled() { return costApproved; }
    @Override public boolean simulated() { return target == null; }

    record Monitor(String state, boolean configured, boolean authenticated, boolean readable,
                   Instant lastProbe, String reason) {}
    Monitor monitor() {
        return new Monitor(status, true, permitted || "AUTHENTICATED".equals(status), permitted, lastProbe, reason);
    }
    boolean permitted() { return permitted; }
    // Never reuse history or a checkpoint across deployments, driver pins or masking keys.
    String profileId() { return target == null ? null : mask("bound-release", target.releaseKey()); }
    String releaseKey() { return target == null ? null : target.releaseKey(); }
    String keyTag() { return mask("continuity", scope.key()); }
    java.util.Map<String, String> fieldDigests() {
        if (target == null) return java.util.Map.of();
        var raw = target.bindingFields();
        if (raw == null || raw.isEmpty()) return java.util.Map.of();
        var out = new java.util.LinkedHashMap<String, String>();
        raw.forEach((k, v) -> out.put(k, mask("field:" + k, v).substring(0, 16)));
        return java.util.Collections.unmodifiableMap(out);
    }

    private void state(String state, String note, boolean allow) {
        status = state;
        reason = note;
        permitted = allow;
    }
    synchronized void disconnect() {
        state("DISCONNECTED", "Disconnected. Collection stopped; the last good checkpoint is preserved.", false);
    }

    void emitDiagnostic(String line) {
        probeOutput.accept(line);
    }

    void consentGate(Runnable gate) {
        this.consentGate = gate == null ? () -> {} : gate;
    }

    synchronized void probe() {
        try {
            consentGate.run();
        } catch (LiveConsentGuard.ConsentExpired expired) {
            state("UNAVAILABLE", "Time-limited live consent window expired. Renew privately before reconnecting.", false);
            return;
        }
        state("CONNECTING", "Verifying private profile.", false);
        ProbeDiagnostic.Stage stage = ProbeDiagnostic.Stage.OPEN_CONNECTION;
        ProbeDiagnostic.OpenAttempted openAttempted = ProbeDiagnostic.OpenAttempted.NO;
        String uiStage = "Login or one-row probe";
        Connection c = null;
        ProbeDiagnostic.Stage failedStage = null;
        Throwable firstFailure = null;
        try {
            openAttempted = ProbeDiagnostic.OpenAttempted.YES;
            c = opener.open();
            c.setReadOnly(true);
            c.setAutoCommit(false);
            stage = ProbeDiagnostic.Stage.PING_DUAL;
            ping(c);
            uiStage = "Target, identity or source clock";
            if (target != null) {
                stage = ProbeDiagnostic.Stage.READ_IDENTITY;
                sample = target.verify(c, target.user, true);
            } else {
                stage = ProbeDiagnostic.Stage.CHECK_CLOCK;
                databaseClock.read(c);
            }
            state("AUTHENTICATED", "Identity verified. Checking source permissions.", false);
            if (target != null) {
                stage = ProbeDiagnostic.Stage.CHECK_OWNER;
                target.verifyLog(c);
            }
            stage = ProbeDiagnostic.Stage.CLOSE_CONNECTION;
            c.rollback();
        } catch (OracleTarget.StepFailure step) {
            failedStage = ProbeDiagnostic.parseStage(step.stage());
            firstFailure = step.diagnosticCause();
        } catch (SQLException | RuntimeException failure) {
            failedStage = stage;
            firstFailure = failure;
        } finally {
            if (c != null) {
                try {
                    c.close();
                } catch (SQLException | RuntimeException closeFailure) {
                    if (failedStage == null) {
                        failedStage = ProbeDiagnostic.Stage.CLOSE_CONNECTION;
                        firstFailure = closeFailure;
                    }
                }
            }
        }
        if (failedStage == null) {
            lastProbe = Instant.now();
            state("READABLE", "Authenticated · log readable. Use Check now for a bounded read.", true);
            probeOutput.accept(ProbeDiagnostic.readable());
            return;
        }
        if (firstFailure instanceof SQLTimeoutException) {
            state("TIMED_OUT", "Probe timed out. Monitoring visibility is unknown.", false);
        } else if ("AUTHENTICATED".equals(status)) {
            state("AUTHENTICATED", "Verified login. Source mapping or read permission unavailable.", false);
        } else {
            state("UNAVAILABLE", uiStage + " verification failed. Check the private profile before retrying.", false);
        }
        probeOutput.accept(ProbeDiagnostic.failure(failedStage, null, null, firstFailure, openAttempted));
    }

    private void ping(Connection c) throws SQLException {
        try (var probe = c.prepareStatement(target == null ? "SELECT 1 FROM DUAL" : "SELECT 1 FROM SYS.DUAL")) {
            probe.setQueryTimeout(5);
            try (var row = probe.executeQuery()) {
                if (!row.next() || row.getInt(1) != 1) throw new SQLException("Probe failed");
            }
        }
        c.rollback();
    }

    void collection(Poll result) {
        switch (result.quality()) {
            case EMPTY -> state("EMPTY", "Complete read. No rows in this window.", true);
            case COMPLETE -> state("COMPLETE", "Verified log read completed.", true);
            case PARTIAL -> {
                String cause = result.note().startsWith("Message limit") ? "Message limit reached."
                        : result.note().startsWith("Row cap") ? "Row limit reached." : "Incomplete result.";
                state("PARTIAL", cause + " Checkpoint held. Review query cost.", true);
            }
            default -> state(result.note().contains("timed out") ? "TIMED_OUT" : "UNAVAILABLE", result.note(), false);
        }
    }

    // Do not check a pooled/default session or rely on an earlier successful poll. Reverify this connection.
    synchronized Finding inspectPackage(PackageReview.Baseline baseline) {
        if (!permitted || baseline == null || !scope.key().equals(baseline.scope())) return Finding.CHECK_UNAVAILABLE;
        try (Connection c = opener.open()) {
            c.setReadOnly(true);
            c.setAutoCommit(false);
            databaseClock.read(c);
            try (var check = c.prepareStatement("""
                    SELECT SYS_CONTEXT('USERENV','CURRENT_SCHEMA'), SYS_CONTEXT('USERENV','CURRENT_EDITION_NAME'),
                           (SELECT COUNT(*) FROM SYS.ALL_OBJECTS
                            WHERE owner = SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AND object_name = ?
                              AND object_type = 'PACKAGE BODY' AND status = 'VALID')
                    FROM SYS.DUAL
                    """)) {
                check.setQueryTimeout(5);
                check.setString(1, baseline.finance() ? "PGIPK_GL" : "PGIPK_INSTALLMENT_COVER");
                try (var row = check.executeQuery()) {
                    if (!row.next() || !baseline.owner().equals(row.getString(1))
                            || !baseline.edition().equals(row.getString(2)) || row.getInt(3) != 1)
                        return Finding.CHECK_UNAVAILABLE;
                }
            }
            Finding result = baseline.finance()
                    ? ReviewedPackage.inspectFinance(c, baseline.owner(), baseline.sha256())
                    : ReviewedPackage.inspectSession(c, baseline.owner(), baseline.sha256());
            c.rollback();
            return result;
        } catch (SQLException ignored) {
            return Finding.CHECK_UNAVAILABLE;
        }
    }

    // Dynamic read-only ALL_SOURCE inspection for any authorized package extracted from MSG_STACK.
    // Supports previously unseen packages and bounded fingerprint-verified recovery for pre-existing events.
    synchronized DynamicPackageInspector.Inspection inspectDynamicPackage(
            List<StackFrameParser.Frame> storedFrames,
            LocalDateTime sampleEventTime,
            String sampleFingerprint,
            Consumer<String> recoveredFramesCallback) {
        var first = inspectDynamicPackageOnce(storedFrames, sampleEventTime, sampleFingerprint, recoveredFramesCallback);
        // JDBC 17008 = closed session mid-inspection. Retry exactly once on a fresh read-only connection.
        if ("SQL_ERROR".equals(first.outcome()) && Integer.valueOf(17008).equals(first.jdbcCode())) {
            System.out.println("LP_EVIDENCE | CHECK=DYNAMIC_PACKAGE_SOURCE | RETRY=FRESH_CONNECTION | REASON=JDBC_17008");
            return inspectDynamicPackageOnce(storedFrames, sampleEventTime, sampleFingerprint, recoveredFramesCallback);
        }
        return first;
    }

    private DynamicPackageInspector.Inspection inspectDynamicPackageOnce(
            List<StackFrameParser.Frame> storedFrames,
            LocalDateTime sampleEventTime,
            String sampleFingerprint,
            Consumer<String> recoveredFramesCallback) {
        if (!permitted) return DynamicPackageInspector.Inspection.empty(Finding.CHECK_UNAVAILABLE, "NO_VISIBLE_SOURCE");
        try {
            consentGate.run();
        } catch (LiveConsentGuard.ConsentExpired expired) {
            return DynamicPackageInspector.Inspection.empty(Finding.CHECK_UNAVAILABLE, "CONSENT_EXPIRED");
        }
        var timedOut = new java.util.concurrent.atomic.AtomicBoolean();
        java.util.concurrent.ScheduledFuture<?> deadline = null;
        try (Connection c = opener.open()) {
            // Hard wall-clock bound. setQueryTimeout alone did not stop a blocked read in live DEV (cycle 2).
            deadline = INSPECTION_DEADLINES.schedule(() -> {
                timedOut.set(true);
                try { c.abort(Runnable::run); } catch (SQLException ignored) { /* already closed */ }
            }, INSPECTION_DEADLINE_SECONDS, TimeUnit.SECONDS);
            c.setReadOnly(true);
            c.setAutoCommit(false);
            databaseClock.read(c);
            String currentSchema = "";
            var authorizedOwners = new java.util.LinkedHashSet<String>();
            if (target != null) {
                authorizedOwners.add(target.schema);
                authorizedOwners.add(target.owner);
                currentSchema = target.schema;
            }
            try (var ps = c.prepareStatement("SELECT SYS_CONTEXT('USERENV','CURRENT_SCHEMA') FROM SYS.DUAL")) {
                ps.setQueryTimeout(5);
                try (var rs = ps.executeQuery()) {
                    if (rs.next() && rs.getString(1) != null && !rs.getString(1).isBlank()) {
                        currentSchema = rs.getString(1).trim().toUpperCase(java.util.Locale.ROOT);
                        authorizedOwners.add(currentSchema);
                    }
                }
            } catch (SQLException ignored) {
                // Non-Oracle synthetic test fixture fallback.
            }
            List<StackFrameParser.Frame> frames = storedFrames == null ? List.of() : storedFrames;
            if (frames.isEmpty()) {
                if (sampleEventTime == null || sampleFingerprint == null) {
                    c.rollback();
                    return DynamicPackageInspector.Inspection.empty(Finding.NO_STACK_TO_INSPECT, "NO_STACK");
                }
                Recovery rec = recoverStackFrames(c, sampleEventTime, sampleFingerprint);
                if (rec.ambiguous) {
                    c.rollback();
                    return DynamicPackageInspector.Inspection.empty(Finding.CHECK_UNAVAILABLE, "AMBIGUOUS_TRACE");
                }
                if (rec.frames.isEmpty()) {
                    c.rollback();
                    return rec.hadBacktrace
                            ? DynamicPackageInspector.Inspection.empty(Finding.CHECK_UNAVAILABLE, "NO_NAMED_FRAME")
                            : DynamicPackageInspector.Inspection.empty(Finding.NO_STACK_TO_INSPECT, "NO_STACK");
                }
                frames = rec.frames;
                if (recoveredFramesCallback != null) {
                    String encoded = StackFrameParser.encode(frames);
                    if (encoded != null) recoveredFramesCallback.accept(encoded);
                }
            }
            var inspection = DynamicPackageInspector.inspect(c, authorizedOwners, currentSchema, frames);
            c.rollback();
            return inspection;
        } catch (SQLTimeoutException timeout) {
            return DynamicPackageInspector.Inspection.empty(Finding.CHECK_UNAVAILABLE, "TIMEOUT");
        } catch (SQLException ex) {
            if (timedOut.get()) return DynamicPackageInspector.Inspection.empty(Finding.CHECK_UNAVAILABLE, "TIMEOUT");
            int code = ex.getErrorCode();
            return new DynamicPackageInspector.Inspection(Finding.CHECK_UNAVAILABLE, "SQL_ERROR", 0,
                    code > 0 && code < 100_000 ? code : null, List.of());
        } catch (IOException ignored) {
            return DynamicPackageInspector.Inspection.empty(Finding.CHECK_UNAVAILABLE, "NO_STACK");
        } finally {
            if (deadline != null) deadline.cancel(false);
        }
    }

    private static final long INSPECTION_DEADLINE_SECONDS = 20;
    private static final java.util.concurrent.ScheduledExecutorService INSPECTION_DEADLINES =
            java.util.concurrent.Executors.newSingleThreadScheduledExecutor(r -> {
                Thread t = new Thread(r, "lp-dynamic-deadline");
                t.setDaemon(true);
                return t;
            });

    private record Recovery(List<StackFrameParser.Frame> frames, boolean hadBacktrace, boolean ambiguous) {}

    // Match strictly by exact source wall time AND keyed event fingerprint (never timestamp alone).
    private Recovery recoverStackFrames(Connection c, LocalDateTime at, String expectedFingerprint)
            throws SQLException, IOException {
        String table = target == null ? "PREMIA_ERROR_LOG" : target.logTable();
        String sql = "SELECT MSG_STACK FROM " + table + " WHERE ERR_DT = ? AND ROWNUM <= 20";
        long began = elapsedNanos.getAsLong();
        List<StackFrameParser.Frame> matchedFrames = List.of();
        boolean matchedBacktrace = false;
        int exactMatches = 0;
        try (var ps = c.prepareStatement(sql)) {
            ps.setQueryTimeout(5);
            ps.setMaxRows(20);
            ps.setTimestamp(1, Timestamp.from(at.toInstant(ZoneOffset.UTC)), neutralCalendar());
            try (var rs = ps.executeQuery()) {
                while (rs.next()) {
                    try (Reader r = rs.getCharacterStream(1)) {
                        String msg = boundedMessage(r, began);
                        if (msg != null && expectedFingerprint.equals(mask("event", msg))) {
                            exactMatches++;
                            if (exactMatches > 1) return new Recovery(List.of(), false, true);
                            matchedBacktrace = StackFrameParser.hasAnyBacktrace(msg);
                            matchedFrames = StackFrameParser.extract(msg);
                        }
                    }
                }
            }
        }
        return new Recovery(matchedFrames, matchedBacktrace, false);
    }

    @Override public synchronized Batch read(LocalDateTime checkpoint) {
        if (!permitted) return Batch.unavailable("Disconnected. Test the profile first.");
        try {
            consentGate.run();
        } catch (LiveConsentGuard.ConsentExpired expired) {
            state("UNAVAILABLE", "Time-limited live consent window expired. Renew privately before reading.", false);
            return Batch.unavailable("Time-limited live consent window expired.");
        }
        String stage = "Connection";
        try (Connection connection = opener.open()) {
            connection.setReadOnly(true);
            connection.setAutoCommit(false);
            stage = "One-row probe";
            ping(connection);
            stage = "Target and clock verification";
            LocalDateTime end = databaseClock.read(connection).truncatedTo(ChronoUnit.SECONDS);
            if (target != null) target.verifyLog(connection);
            if (checkpoint != null && end.isBefore(checkpoint)) {
                return Batch.unavailable("Source clock moved behind the last checkpoint. Review the clock.");
            }
            // One controlled five-minute read first. Then overlap by one minute, bounding outage catch-up.
            LocalDateTime start = checkpoint == null ? end.minusMinutes(5) : checkpoint.minusMinutes(1);
            if (start.isBefore(end.minusMinutes(7))) start = end.minusMinutes(7);
            String note = checkpoint != null && start.isAfter(checkpoint)
                    ? "Coverage gap before the current window. Older events may be missing." : "";
            stage = "Bounded log read";
            Batch result = readWindow(connection, start, end, note);
            connection.rollback();
            return result;
        } catch (SQLTimeoutException timeout) {
            return Batch.unavailable(stage + " timed out. Visibility is unknown.");
        } catch (SQLException | IOException failure) {
            return Batch.unavailable(stage + " failed. Visibility is unknown.");
        }
    }

    private Batch readWindow(Connection connection, LocalDateTime start, LocalDateTime end, String note)
            throws SQLException, IOException {
        var events = new ArrayList<Event>();
        var calendar = neutralCalendar();
        long began = elapsedNanos.getAsLong();
        String sql = target == null ? LOG_QUERY : LOG_QUERY.replace("PREMIA_ERROR_LOG", target.logTable());
        try (var query = connection.prepareStatement(sql)) {
            query.setQueryTimeout(10);
            query.setMaxRows(CAP);
            query.setFetchSize(64);
            query.setTimestamp(1, Timestamp.from(start.toInstant(ZoneOffset.UTC)), calendar);
            query.setTimestamp(2, Timestamp.from(end.toInstant(ZoneOffset.UTC)), calendar);
            try (var rows = query.executeQuery()) {
                while (true) {
                    checkTime(began);
                    boolean next = rows.next();
                    checkTime(began);
                    if (!next) break;
                    if (events.size() + 1 >= CAP) {
                        return new Batch(start, end, List.of(), Quality.PARTIAL, CAP,
                                "Row cap reached. No events or checkpoint committed.", null);
                    }
                    LocalDateTime at = wallTime(rows.getTimestamp(1, calendar));
                    try (Reader reader = rows.getCharacterStream(2)) {
                        String message = boundedMessage(reader, began);
                        if (message == null) {
                            return new Batch(start, end, List.of(), Quality.PARTIAL, events.size() + 1,
                                    "Message limit reached. No events or checkpoint committed.", null);
                        }
                        var reference = LABEL.matcher(message);
                        String label = reference.find() ? "REF_" + mask("label", reference.group(1)).substring(0, 20) : null;
                        events.add(EventParser.parse(scope, at, null, mask("event", message), message, label));
                    }
                }
            }
        }
        Batch result = new Batch(start, end, events, events.isEmpty() ? Quality.EMPTY : Quality.COMPLETE, events.size(),
                note, mask("continuity", scope.key()));
        checkTime(began); // Includes the last row, result exhaustion and resource close.
        return result;
    }

    private void checkTime(long began) throws SQLTimeoutException {
        if (elapsedNanos.getAsLong() - began >= TimeUnit.SECONDS.toNanos(15)) throw new SQLTimeoutException();
    }

    private String boundedMessage(Reader reader, long began) throws IOException, SQLTimeoutException {
        checkTime(began);
        if (reader == null) return "";
        var text = new StringBuilder();
        char[] buffer = new char[2048];
        while (true) {
            int n = reader.read(buffer);
            checkTime(began);
            if (n == -1) break;
            if (text.length() + n > MAX_MESSAGE) return null;
            text.append(buffer, 0, n);
        }
        return text.toString();
    }

    private String mask(String purpose, String value) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(maskingKey);
            mac.update((scope.key() + ":" + purpose + ":").getBytes(StandardCharsets.UTF_8));
            return HexFormat.of().formatHex(mac.doFinal(value.getBytes(StandardCharsets.UTF_8)));
        } catch (GeneralSecurityException failure) {
            throw new IllegalStateException("Masking unavailable");
        }
    }

    /** Bounded read-only SELECT COUNT(*) helper for reconciliation checks on connected Oracle schemas. */
    java.util.OptionalInt queryReadOnlyCount(String sql) {
        if (!permitted || sql == null) return java.util.OptionalInt.empty();
        String trimmed = sql.trim();
        String upper = trimmed.toUpperCase();
        if (!upper.startsWith("SELECT COUNT(*) FROM ") || trimmed.contains(";")) {
            return java.util.OptionalInt.empty();
        }
        try {
            consentGate.run();
            try (Connection c = opener.open()) {
                try { c.setReadOnly(true); } catch (SQLException ignored) {}
                try (var st = c.prepareStatement(trimmed)) {
                    st.setQueryTimeout(10);
                    try (var rs = st.executeQuery()) {
                        if (rs.next()) return java.util.OptionalInt.of(rs.getInt(1));
                    }
                }
            }
        } catch (Exception ex) {
            String msg = ex.getMessage() == null ? "" : ex.getMessage().replaceAll("[\\r\\n]+", " ");
            if (msg.length() > 140) msg = msg.substring(0, 140);
            probeOutput.accept("LP_RECON_ORACLE_FALLBACK | REASON=" + ex.getClass().getSimpleName() + " | DETAIL=" + msg);
        }
        return java.util.OptionalInt.empty();
    }

    // Oracle DATE is a wall clock, not an instant. Use the same neutral JDBC calendar in both directions.
    private static Calendar neutralCalendar() { return Calendar.getInstance(TimeZone.getTimeZone("UTC")); }
    private static LocalDateTime wallTime(Timestamp timestamp) {
        return LocalDateTime.ofInstant(timestamp.toInstant(), ZoneOffset.UTC);
    }
}
