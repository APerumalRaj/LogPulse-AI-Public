package io.logpulse;

import com.zaxxer.hikari.HikariConfig;
import com.zaxxer.hikari.HikariDataSource;
import com.zaxxer.hikari.HikariPoolMXBean;
import java.lang.management.GarbageCollectorMXBean;
import java.lang.management.ManagementFactory;
import java.lang.management.MemoryMXBean;
import java.lang.management.ThreadMXBean;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.Statement;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import javax.sql.DataSource;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.web.bind.annotation.*;

/**
 * Disposable SYNTHETIC laboratory measurements.
 * Fault ground truth is never included in these agent-visible responses.
 */
@RestController
@RequestMapping("/api/lab")
class LabDiagnosticsController {
    private final DataSource dataSource;
    private final String mode;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build();

    /** Admin-only knobs — never serialized to /api/lab responses. */
    static final AtomicBoolean useBrokenJdbc = new AtomicBoolean(false);
    static final AtomicInteger poolHolders = new AtomicInteger(0);
    static final AtomicLong sqlBlockMs = new AtomicLong(0);
    static final AtomicBoolean lockContention = new AtomicBoolean(false);
    static final AtomicBoolean resourcePressure = new AtomicBoolean(false);
    static final List<Connection> retained = new ArrayList<>();
    static final AtomicReference<HikariDataSource> brokenDs = new AtomicReference<>();
    static final AtomicReference<byte[]> pressureBlob = new AtomicReference<>();

    LabDiagnosticsController(DataSource dataSource, @Value("${logpulse.mode:HISTORICAL}") String mode) {
        this.dataSource = dataSource;
        this.mode = mode == null ? "HISTORICAL" : mode;
    }

    private void requireLabMode() {
        if (!"SYNTHETIC".equalsIgnoreCase(mode) && !"LAB".equalsIgnoreCase(mode)) {
            throw new org.springframework.web.server.ResponseStatusException(
                    org.springframework.http.HttpStatus.NOT_FOUND, "lab endpoints require SYNTHETIC/LAB mode");
        }
    }

    @GetMapping("/metrics")
    public Map<String, Object> metrics(@RequestParam(required = false) String investigationId) throws Exception {
        requireLabMode();
        Instant ts = Instant.now();
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("investigationId", investigationId == null ? "" : investigationId);
        out.put("timestamp", ts.toString());
        out.put("mode", mode);
        out.put("source", "LabDiagnosticsController");
        out.put("jdbc", jdbcValidation(investigationId, ts));
        out.put("hikari", hikariSnapshot(ts));
        out.put("jvm", jvmSnapshot(ts));
        out.put("host", hostSnapshot(ts));
        out.put("limitations", List.of(
                "Disposable H2 lab store — not customer Premia",
                "Host metrics from JVM OS MXBean when available",
                "Administrative fault labels are not included"));
        return out;
    }

    @GetMapping("/jdbc")
    public Map<String, Object> jdbc(@RequestParam(required = false) String investigationId) throws Exception {
        requireLabMode();
        return jdbcValidation(investigationId, Instant.now());
    }

    @GetMapping("/hikari")
    public Map<String, Object> hikari(@RequestParam(required = false) String investigationId) throws Exception {
        requireLabMode();
        Map<String, Object> snap = hikariSnapshot(Instant.now());
        // If pool is held, attempt a short borrow to surface waiting threads.
        if (retained.size() >= maxPool()) {
            observeAwaiting(snap);
        }
        snap.put("investigationId", investigationId == null ? "" : investigationId);
        return snap;
    }

    @GetMapping("/jvm")
    public Map<String, Object> jvm(@RequestParam(required = false) String investigationId) {
        requireLabMode();
        Map<String, Object> snap = jvmSnapshot(Instant.now());
        snap.put("investigationId", investigationId == null ? "" : investigationId);
        return snap;
    }

    @GetMapping("/host")
    public Map<String, Object> host(@RequestParam(required = false) String investigationId) {
        requireLabMode();
        Map<String, Object> snap = hostSnapshot(Instant.now());
        snap.put("investigationId", investigationId == null ? "" : investigationId);
        return snap;
    }

    @GetMapping("/dependency")
    public Map<String, Object> dependency(@RequestParam(required = false) String investigationId) throws Exception {
        requireLabMode();
        String url = LabDependencyStub.healthUrl();
        long start = System.nanoTime();
        HttpRequest req = HttpRequest.newBuilder(URI.create(url))
                .timeout(Duration.ofSeconds(25))
                .GET()
                .build();
        HttpResponse<String> res = http.send(req, HttpResponse.BodyHandlers.ofString());
        long ms = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("investigationId", investigationId == null ? "" : investigationId);
        out.put("timestamp", Instant.now().toString());
        out.put("source", "GET lab upstream dependency stub");
        out.put("target", "127.0.0.1 lab-upstream /upstream/health");
        out.put("statusCode", res.statusCode());
        out.put("latencyMs", ms);
        out.put("healthy", res.statusCode() == 200);
        out.put("limitations", List.of("Loopback lab upstream only — not a customer SaaS"));
        return out;
    }

    @GetMapping("/sql-contention")
    public Map<String, Object> sqlContention(@RequestParam(required = false) String investigationId) throws Exception {
        requireLabMode();
        Instant ts = Instant.now();
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("investigationId", investigationId == null ? "" : investigationId);
        out.put("timestamp", ts.toString());
        out.put("source", "lab H2 SELECT/UPDATE observation");
        long start = System.nanoTime();
        try {
            if (lockContention.get()) {
                out.putAll(runLockContention());
            } else {
                long block = sqlBlockMs.get();
                try (Connection c = openPrimary();
                     PreparedStatement ps = c.prepareStatement("SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLES")) {
                    if (block > 0) {
                        // Hold row-level work via sleep while connection leased (pool pressure + slow query).
                        Thread.sleep(Math.min(block, 15_000));
                    }
                    try (ResultSet rs = ps.executeQuery()) {
                        rs.next();
                        out.put("rowCount", rs.getLong(1));
                    }
                    out.put("ok", true);
                    out.put("mode", block > 0 ? "slow_query" : "baseline_select");
                }
            }
            out.put("elapsedMs", TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start));
        } catch (Exception e) {
            out.put("ok", false);
            out.put("errorClass", e.getClass().getSimpleName());
            out.put("message", sanitize(e.getMessage()));
            out.put("elapsedMs", TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start));
        }
        out.put("limitations", List.of("Lab H2 contention — not Oracle/Postgres wait-event dictionaries"));
        return out;
    }

    private Map<String, Object> runLockContention() throws Exception {
        ensureLockTable();
        Map<String, Object> out = new LinkedHashMap<>();
        CountDownLatch holderReady = new CountDownLatch(1);
        CountDownLatch contenderDone = new CountDownLatch(1);
        AtomicReference<String> contenderError = new AtomicReference<>();
        AtomicLong contenderMs = new AtomicLong();
        ExecutorService es = Executors.newFixedThreadPool(2);
        Future<?> holder = es.submit(() -> {
            try (Connection c = openPrimary()) {
                c.setAutoCommit(false);
                try (PreparedStatement ps = c.prepareStatement("UPDATE LAB_LOCK SET V=V+1 WHERE ID=1")) {
                    ps.executeUpdate();
                    holderReady.countDown();
                    Thread.sleep(800);
                    c.commit();
                }
            } catch (Exception e) {
                holderReady.countDown();
            }
        });
        Future<?> contender = es.submit(() -> {
            try {
                if (!holderReady.await(3, TimeUnit.SECONDS)) {
                    contenderError.set("holder-timeout");
                    return;
                }
                long t0 = System.nanoTime();
                try (Connection c = openPrimary()) {
                    c.setAutoCommit(false);
                    try (Statement st = c.createStatement()) {
                        st.execute("SET LOCK_TIMEOUT 2000");
                    }
                    try (PreparedStatement ps = c.prepareStatement("UPDATE LAB_LOCK SET V=V+1 WHERE ID=1")) {
                        ps.executeUpdate();
                        c.commit();
                    }
                } catch (Exception e) {
                    contenderError.set(e.getClass().getSimpleName() + ": " + sanitize(e.getMessage()));
                } finally {
                    contenderMs.set(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - t0));
                    contenderDone.countDown();
                }
            } catch (InterruptedException ie) {
                Thread.currentThread().interrupt();
            }
        });
        contenderDone.await(5, TimeUnit.SECONDS);
        holder.get(5, TimeUnit.SECONDS);
        contender.get(5, TimeUnit.SECONDS);
        es.shutdownNow();
        out.put("ok", true);
        out.put("mode", "lock_contention");
        out.put("contenderElapsedMs", contenderMs.get());
        out.put("contenderError", contenderError.get());
        out.put("contentionObserved", contenderMs.get() >= 200 || contenderError.get() != null);
        return out;
    }

    private void ensureLockTable() throws Exception {
        try (Connection c = openPrimary(); Statement st = c.createStatement()) {
            st.execute("CREATE TABLE IF NOT EXISTS LAB_LOCK (ID INT PRIMARY KEY, V INT)");
            st.execute("MERGE INTO LAB_LOCK KEY(ID) VALUES (1, 0)");
        }
    }

    private Connection openPrimary() throws Exception {
        if (useBrokenJdbc.get()) {
            HikariDataSource broken = brokenDs.get();
            if (broken == null) throw new java.sql.SQLException("Connection refused");
            return broken.getConnection();
        }
        return dataSource.getConnection();
    }

    private Map<String, Object> jdbcValidation(String investigationId, Instant ts) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("investigationId", investigationId == null ? "" : investigationId);
        out.put("timestamp", ts.toString());
        out.put("source", "DataSource.getConnection + SELECT 1");
        long start = System.nanoTime();
        try (Connection c = openPrimary();
             PreparedStatement ps = c.prepareStatement("SELECT 1");
             ResultSet rs = ps.executeQuery()) {
            rs.next();
            out.put("ok", true);
            out.put("validationQuery", "SELECT 1");
            out.put("result", rs.getInt(1));
            out.put("elapsedMs", TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start));
        } catch (Exception e) {
            out.put("ok", false);
            out.put("errorClass", e.getClass().getSimpleName());
            out.put("message", sanitize(e.getMessage()));
            out.put("elapsedMs", TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start));
        }
        return out;
    }

    private Map<String, Object> hikariSnapshot(Instant ts) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("timestamp", ts.toString());
        out.put("source", "HikariPoolMXBean");
        if (dataSource instanceof HikariDataSource hikari) {
            HikariPoolMXBean mx = hikari.getHikariPoolMXBean();
            out.put("available", mx != null);
            if (mx != null) {
                out.put("active", mx.getActiveConnections());
                out.put("idle", mx.getIdleConnections());
                out.put("total", mx.getTotalConnections());
                out.put("threadsAwaitingConnection", mx.getThreadsAwaitingConnection());
            }
            out.put("maximumPoolSize", hikari.getMaximumPoolSize());
            out.put("minimumIdle", hikari.getMinimumIdle());
        } else {
            out.put("available", false);
            out.put("limitation", "DataSource is not HikariDataSource");
        }
        return out;
    }

    private void observeAwaiting(Map<String, Object> snap) {
        ExecutorService es = Executors.newSingleThreadExecutor();
        CountDownLatch started = new CountDownLatch(1);
        Future<?> f = es.submit(() -> {
            started.countDown();
            try (Connection ignored = ((HikariDataSource) dataSource).getConnection()) {
                // may block until timeout
            } catch (Exception ignored) {
            }
        });
        try {
            started.await(1, TimeUnit.SECONDS);
            Thread.sleep(150);
            HikariPoolMXBean mx = ((HikariDataSource) dataSource).getHikariPoolMXBean();
            if (mx != null) {
                snap.put("active", mx.getActiveConnections());
                snap.put("idle", mx.getIdleConnections());
                snap.put("total", mx.getTotalConnections());
                snap.put("threadsAwaitingConnection", mx.getThreadsAwaitingConnection());
                snap.put("awaitingObserved", mx.getThreadsAwaitingConnection() > 0);
            }
        } catch (Exception ignored) {
        } finally {
            f.cancel(true);
            es.shutdownNow();
        }
    }

    private int maxPool() {
        if (dataSource instanceof HikariDataSource hikari) return hikari.getMaximumPoolSize();
        return 4;
    }

    private Map<String, Object> jvmSnapshot(Instant ts) {
        MemoryMXBean mem = ManagementFactory.getMemoryMXBean();
        ThreadMXBean threads = ManagementFactory.getThreadMXBean();
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("timestamp", ts.toString());
        out.put("source", "java.lang.management");
        out.put("heapUsedBytes", mem.getHeapMemoryUsage().getUsed());
        out.put("heapMaxBytes", mem.getHeapMemoryUsage().getMax());
        out.put("nonHeapUsedBytes", mem.getNonHeapMemoryUsage().getUsed());
        out.put("threadCount", threads.getThreadCount());
        out.put("peakThreadCount", threads.getPeakThreadCount());
        List<Map<String, Object>> gcs = new ArrayList<>();
        for (GarbageCollectorMXBean gc : ManagementFactory.getGarbageCollectorMXBeans()) {
            gcs.add(Map.of(
                    "name", gc.getName(),
                    "collectionCount", gc.getCollectionCount(),
                    "collectionTimeMs", gc.getCollectionTime()));
        }
        out.put("garbageCollectors", gcs);
        byte[] blob = pressureBlob.get();
        if (blob != null) {
            out.put("retainedPressureBytes", blob.length);
        }
        return out;
    }

    private Map<String, Object> hostSnapshot(Instant ts) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("timestamp", ts.toString());
        out.put("source", "OperatingSystemMXBean (best-effort)");
        var os = ManagementFactory.getOperatingSystemMXBean();
        out.put("availableProcessors", os.getAvailableProcessors());
        out.put("systemLoadAverage", os.getSystemLoadAverage());
        out.put("arch", os.getArch());
        out.put("name", os.getName());
        try {
            if (os instanceof com.sun.management.OperatingSystemMXBean sun) {
                out.put("cpuLoad", sun.getCpuLoad());
                out.put("processCpuLoad", sun.getProcessCpuLoad());
                out.put("totalMemorySize", sun.getTotalMemorySize());
                out.put("freeMemorySize", sun.getFreeMemorySize());
            } else {
                out.put("cpuLoad", null);
                out.put("limitation", "com.sun.management.OperatingSystemMXBean not available");
            }
        } catch (Throwable t) {
            out.put("cpuLoad", null);
            out.put("limitation", "host MXBean read failed: " + t.getClass().getSimpleName());
        }
        try {
            var root = java.nio.file.FileSystems.getDefault().getPath(".").toAbsolutePath().getRoot();
            if (root != null) {
                var store = java.nio.file.Files.getFileStore(root);
                out.put("diskTotalBytes", store.getTotalSpace());
                out.put("diskUsableBytes", store.getUsableSpace());
            }
        } catch (Exception e) {
            out.put("diskUsableBytes", null);
            out.put("diskLimitation", e.getClass().getSimpleName());
        }
        return out;
    }

    private static String sanitize(String msg) {
        if (msg == null) return "";
        return msg.replaceAll("(?i)password|secret|token|api[_-]?key|LAB_[A-Z_]+", "[redacted]");
    }

    /** Admin helpers used by LabFaultAdminController. */
    static void enableBrokenJdbc() {
        HikariConfig cfg = new HikariConfig();
        cfg.setJdbcUrl("jdbc:h2:tcp://127.0.0.1:1/lab_missing");
        cfg.setMaximumPoolSize(1);
        cfg.setConnectionTimeout(800);
        cfg.setInitializationFailTimeout(0);
        HikariDataSource ds = new HikariDataSource(cfg);
        HikariDataSource prev = brokenDs.getAndSet(ds);
        if (prev != null) prev.close();
        useBrokenJdbc.set(true);
    }

    static void clearBrokenJdbc() {
        useBrokenJdbc.set(false);
        HikariDataSource prev = brokenDs.getAndSet(null);
        if (prev != null) prev.close();
    }

    static void applyPressure(boolean on) {
        resourcePressure.set(on);
        if (on) {
            pressureBlob.set(new byte[32 * 1024 * 1024]);
        } else {
            pressureBlob.set(null);
        }
    }
}
