package io.logpulse;

import static io.logpulse.Domain.*;

import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowCallbackHandler;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;

record Reconciliation(List<Addition> additions, boolean ambiguous) {
    record Addition(Event event, String key, boolean late) {}
    private record Bucket(LocalDateTime at, String digest) {}

    static Reconciliation compare(JdbcTemplate jdbc, Scope scope, Batch batch, Poll prior) {
        if (batch.events().stream().anyMatch(e -> !e.scope().equals(scope))) {
            throw new IllegalArgumentException("Unexpected event scope");
        }
        if (scope.mode() == Mode.CONNECTED) return keyless(jdbc, scope, batch, prior.checkpoint());
        if (batch.events().isEmpty()) return new Reconciliation(List.of(), false);
        var keys = batch.events().stream().map(Event::identity).toList();
        var known = new HashSet<>(new NamedParameterJdbcTemplate(jdbc).queryForList(
                "SELECT source_key FROM lp_event WHERE scope=:scope AND source_key IN (:keys)",
                Map.of("scope", scope.key(), "keys", keys), String.class));
        var added = new ArrayList<Addition>();
        for (Event event : batch.events()) {
            if (known.add(event.identity())) added.add(new Addition(event, event.identity(), false));
        }
        added.sort(Comparator.comparing(a -> a.event().at()));
        return new Reconciliation(added, false);
    }

    private static Reconciliation keyless(JdbcTemplate jdbc, Scope scope, Batch batch, LocalDateTime checkpoint) {
        // The committed occurrences are a per-timestamp multiplicity high-water mark. Never delete
        // evidence on a decrease: a purge followed by a return to the old count is ambiguous.
        Map<Bucket, Integer> prior = new HashMap<>();
        jdbc.query("""
                SELECT event_time, fingerprint, COUNT(*) FROM lp_event
                WHERE scope=? AND event_time>=? AND event_time<? GROUP BY event_time, fingerprint
                """, (RowCallbackHandler) rs -> prior.put(
                new Bucket(rs.getObject(1, LocalDateTime.class), rs.getString(2)), rs.getInt(3)),
                scope.key(), batch.start(), batch.end());
        Map<Bucket, Integer> current = new HashMap<>();
        var added = new ArrayList<Addition>();
        for (Event event : batch.events()) {
            if (event.fingerprint() == null) throw new IllegalArgumentException("Unkeyed event missing fingerprint");
            var bucket = new Bucket(event.at(), event.fingerprint());
            int ordinal = current.merge(bucket, 1, Integer::sum);
            if (ordinal > prior.getOrDefault(bucket, 0)) {
                String key = bucket.at() + ":" + bucket.digest() + ":" + ordinal;
                added.add(new Addition(event, key, checkpoint != null && event.at().isBefore(checkpoint)));
            }
        }
        boolean ambiguous = prior.entrySet().stream()
                .anyMatch(entry -> current.getOrDefault(entry.getKey(), 0) < entry.getValue());
        added.sort(Comparator.comparing(a -> a.event().at()));
        return new Reconciliation(added, ambiguous);
    }
}
