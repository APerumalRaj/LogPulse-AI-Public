package io.logpulse;

import static io.logpulse.Domain.*;
import static java.nio.file.LinkOption.NOFOLLOW_LINKS;

import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.DirectoryStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneOffset;
import java.time.temporal.ChronoUnit;
import java.util.*;
import org.springframework.jdbc.core.JdbcTemplate;

/**
 * Isolated lab-only synthetic inbox source adapting lab/BlindInbox.java.
 * Uses the exact same Collector, EventParser, Policy, Investigation, UI and Deduplication path.
 * Never enabled in CONNECTED or HISTORICAL mode. Never reads private inputs or executes payloads.
 */
final class BlindInboxSource implements LogSource {
    record InboxEvent(UUID sourceRecord, Instant recordedAt, String message) {
        @Override public String toString() { return "InboxEvent[SIMULATED]"; }
    }

    private final Scope scope;
    private final Path folder;
    private final boolean resume;
    private volatile JdbcTemplate jdbc;
    private final Set<UUID> memoryBaseline = new HashSet<>();
    private volatile boolean baselineEstablished;

    BlindInboxSource(Path folder, boolean resume) {
        this.scope = new Scope(Mode.SYNTHETIC, "TEST", "LAB_BLIND");
        this.folder = Objects.requireNonNull(folder).toAbsolutePath().normalize();
        this.resume = resume;
    }

    void bindStore(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Override public Scope scope() { return scope; }
    @Override public boolean simulated() { return true; }

    /**
     * Establish baseline synchronously before ApplicationReadyEvent ("LogPulse ready") is emitted.
     * On a fresh start (resume == false and no prior events/baseline), pre-existing .evt files are
     * recorded in lp_blind_baseline so the workspace starts empty with zero race conditions.
     */
    synchronized void establishBaseline() throws IOException {
        if (baselineEstablished) return;
        List<InboxEvent> existing = snapshot(folder);
        if (!resume) {
            boolean hasPrior = jdbc != null && Boolean.TRUE.equals(jdbc.queryForObject("""
                    SELECT EXISTS(SELECT 1 FROM lp_event WHERE scope=?)
                        OR EXISTS(SELECT 1 FROM lp_blind_baseline WHERE scope=?)
                    """, Boolean.class, scope.key(), scope.key()));
            if (!hasPrior) {
                for (InboxEvent item : existing) {
                    memoryBaseline.add(item.sourceRecord());
                    if (jdbc != null) {
                        jdbc.update("MERGE INTO lp_blind_baseline(scope, source_key) KEY(scope, source_key) VALUES (?, ?)",
                                scope.key(), item.sourceRecord().toString());
                    }
                }
            }
        }
        baselineEstablished = true;
    }

    private Set<UUID> ignoredIds() {
        var ignored = new HashSet<>(memoryBaseline);
        if (jdbc != null) {
            jdbc.query("SELECT source_key FROM lp_blind_baseline WHERE scope=?",
                    (rs, n) -> rs.getString(1), scope.key())
                    .forEach(s -> {
                        try { ignored.add(UUID.fromString(s)); } catch (IllegalArgumentException ignoredId) {}
                    });
        }
        return ignored;
    }

    @Override public synchronized Batch read(LocalDateTime checkpoint) throws IOException {
        if (!baselineEstablished) establishBaseline();
        Set<UUID> ignored = ignoredIds();
        List<InboxEvent> incoming = snapshot(folder).stream()
                .filter(e -> !ignored.contains(e.sourceRecord()))
                .toList();
        LocalDateTime now = LocalDateTime.now(ZoneOffset.UTC).truncatedTo(ChronoUnit.SECONDS);
        if (incoming.isEmpty()) {
            LocalDateTime end = checkpoint != null && checkpoint.isAfter(now) ? checkpoint : now;
            return Batch.complete(end.minusMinutes(5), end, List.of());
        }
        var events = new ArrayList<Event>(incoming.size());
        LocalDateTime min = null, max = null;
        for (InboxEvent item : incoming) {
            LocalDateTime at = LocalDateTime.ofInstant(item.recordedAt(), ZoneOffset.UTC).truncatedTo(ChronoUnit.SECONDS);
            if (min == null || at.isBefore(min)) min = at;
            if (max == null || at.isAfter(max)) max = at;
            String identity = "blind:" + item.sourceRecord() + ":" + digest16(item.message());
            events.add(EventParser.parse(scope, at, identity, null, item.message(), null));
        }
        LocalDateTime start = min.minusSeconds(1);
        LocalDateTime end = max.plusSeconds(1);
        if (checkpoint != null && checkpoint.isAfter(end)) end = checkpoint;
        return Batch.complete(start, end, events);
    }

    static List<InboxEvent> snapshot(Path folder) throws IOException {
        Path base = folder.toAbsolutePath().normalize();
        if (!Files.isDirectory(base, NOFOLLOW_LINKS) || !base.toRealPath().equals(base)) {
            throw new IOException("Synthetic inbox unavailable or redirected");
        }
        List<InboxEvent> result = new ArrayList<>();
        try (DirectoryStream<Path> files = Files.newDirectoryStream(base, "*.evt")) {
            for (Path file : files) {
                String name = file.getFileName().toString();
                if (result.size() >= 500
                        || !name.matches("[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.evt")
                        || !Files.isRegularFile(file, NOFOLLOW_LINKS)) {
                    throw new IOException("Invalid or oversized synthetic inbox");
                }
                try (InputStream in = Files.newInputStream(file, StandardOpenOption.READ, NOFOLLOW_LINKS)) {
                    byte[] bytes = in.readNBytes(6001);
                    String[] p = new String(bytes, StandardCharsets.US_ASCII).split("\n", -1);
                    if (bytes.length > 6000 || p.length != 3 || !p[2].isEmpty() || !p[0].endsWith("Z")) {
                        throw new IllegalArgumentException();
                    }
                    Instant stamp = Instant.parse(p[0]);
                    byte[] raw = Base64.getDecoder().decode(p[1]);
                    String text = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(raw)).toString();
                    if (raw.length > 4000 || text.isBlank() || text.indexOf(0) >= 0
                            || !Base64.getEncoder().encodeToString(raw).equals(p[1])) {
                        throw new IllegalArgumentException();
                    }
                    result.add(new InboxEvent(UUID.fromString(name.substring(0, 36)), stamp, text));
                } catch (RuntimeException | IOException e) {
                    throw new IOException("Unreadable synthetic event");
                }
            }
        }
        result.sort(Comparator.comparing(InboxEvent::recordedAt).thenComparing(InboxEvent::sourceRecord));
        return List.copyOf(result);
    }

    private static String digest16(String text) {
        try {
            byte[] hash = MessageDigest.getInstance("SHA-256").digest(text.getBytes(StandardCharsets.UTF_8));
            return HexFormat.of().formatHex(hash).substring(0, 16);
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException("Digest unavailable");
        }
    }
}
