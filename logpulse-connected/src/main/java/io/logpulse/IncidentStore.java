package io.logpulse;

import static io.logpulse.Domain.*;

import io.logpulse.Reconciliation.Addition;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.function.Predicate;
import java.util.stream.Collectors;
import logpulse.triage.Triage.Operation;
import logpulse.triage.Triage.Signal;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

@Component
class IncidentStore {
    private final JdbcTemplate jdbc;
    private final IncidentQuery query;
    private final TransactionTemplate tx;
    private final Clock clock;

    IncidentStore(JdbcTemplate jdbc, IncidentQuery query, PlatformTransactionManager transactions, Clock clock) {
        this.jdbc = jdbc;
        this.query = query;
        this.tx = new TransactionTemplate(transactions);
        this.clock = clock;
    }

    enum BindOutcome { BOUND, TARGET_BINDING, FINGERPRINT_BINDING, WRONG_STATE_DIR }
    record BindingCheck(BindOutcome outcome, List<String> mismatchFields) {}

    synchronized boolean bindProfile(Scope scope, String identity) {
        return bindProfileDetailed(scope, identity, null, null) == BindOutcome.BOUND;
    }

    synchronized BindOutcome bindProfileDetailed(Scope scope, String identity, String releaseHash, String keyTag) {
        return commitProfileBinding(scope, identity, releaseHash, keyTag, java.util.Map.of()).outcome();
    }

    // Read-only pre-probe binding check: rejects mismatched bound stores and unbound stores with history,
    // without locking a fresh empty store before Oracle connectivity has been verified.
    synchronized BindingCheck verifyProfileBinding(Scope scope, String identity, String releaseHash, String keyTag,
                                                   java.util.Map<String, String> fieldDigests) {
        return tx.execute(ignored -> checkBinding(scope, identity, releaseHash, keyTag, fieldDigests, false));
    }

    // Persist verified profile binding only after a successful READABLE probe (or explicit bind call).
    synchronized BindingCheck commitProfileBinding(Scope scope, String identity, String releaseHash, String keyTag,
                                                   java.util.Map<String, String> fieldDigests) {
        return tx.execute(ignored -> checkBinding(scope, identity, releaseHash, keyTag, fieldDigests, true));
    }

    private BindingCheck checkBinding(Scope scope, String identity, String releaseHash, String keyTag,
                                      java.util.Map<String, String> fieldDigests, boolean persistIfAbsent) {
        String encodedDigests = encodeFieldDigests(fieldDigests);
        var rows = jdbc.query("""
                SELECT identity_hash, release_hash, key_tag, field_digests FROM lp_monitor_profile WHERE scope=?
                """, (rs, n) -> new String[]{rs.getString(1), rs.getString(2), rs.getString(3), rs.getString(4)}, scope.key());
        if (!rows.isEmpty()) {
            String oldIdentity = rows.get(0)[0];
            String oldRelease = rows.get(0)[1];
            String oldKeyTag = rows.get(0)[2];
            String oldDigests = rows.get(0)[3];
            if (oldIdentity != null && oldIdentity.equals(identity)) {
                if ((oldRelease == null && releaseHash != null) || (oldKeyTag == null && keyTag != null)
                        || (oldDigests == null && encodedDigests != null)) {
                    jdbc.update("""
                            UPDATE lp_monitor_profile
                            SET release_hash=COALESCE(release_hash,?), key_tag=COALESCE(key_tag,?),
                                field_digests=COALESCE(field_digests,?)
                            WHERE scope=?
                            """, releaseHash, keyTag, encodedDigests, scope.key());
                }
                return new BindingCheck(BindOutcome.BOUND, List.of());
            }
            if (keyTag != null) {
                String priorCollectionTag = jdbc.queryForObject("SELECT MAX(key_tag) FROM lp_collection WHERE scope=?",
                        String.class, scope.key());
                if (priorCollectionTag != null && !priorCollectionTag.equals(keyTag)) {
                    return new BindingCheck(BindOutcome.FINGERPRINT_BINDING, List.of("LP_FINGERPRINT_KEY"));
                }
                if (oldKeyTag != null && !oldKeyTag.equals(keyTag)
                        && (oldRelease == null || releaseHash == null || oldRelease.equals(releaseHash))) {
                    return new BindingCheck(BindOutcome.FINGERPRINT_BINDING, List.of("LP_FINGERPRINT_KEY"));
                }
            }
            List<String> mismatched = diffFieldDigests(oldDigests, fieldDigests);
            if (keyTag != null && oldKeyTag != null && !oldKeyTag.equals(keyTag) && !mismatched.contains("LP_FINGERPRINT_KEY")) {
                var withKey = new ArrayList<>(mismatched);
                withKey.add("LP_FINGERPRINT_KEY");
                mismatched = List.copyOf(withKey);
            }
            return new BindingCheck(BindOutcome.TARGET_BINDING, mismatched);
        }
        // Do not silently attach a previously unbound connected store to a new target.
        if (query.poll(scope).checkpoint() != null
                || Boolean.TRUE.equals(jdbc.queryForObject("""
                SELECT EXISTS(SELECT 1 FROM lp_event WHERE scope=?) OR EXISTS(SELECT 1 FROM lp_incident WHERE scope=?)
                """, Boolean.class, scope.key(), scope.key()))) {
            return new BindingCheck(BindOutcome.WRONG_STATE_DIR, List.of());
        }
        if (persistIfAbsent) {
            jdbc.update("INSERT INTO lp_monitor_profile(scope,identity_hash,release_hash,key_tag,field_digests) VALUES (?,?,?,?,?)",
                    scope.key(), identity, releaseHash, keyTag, encodedDigests);
        }
        return new BindingCheck(BindOutcome.BOUND, List.of());
    }

    private static String encodeFieldDigests(java.util.Map<String, String> digests) {
        if (digests == null || digests.isEmpty()) return null;
        var sb = new StringBuilder();
        digests.forEach((k, v) -> {
            if (sb.length() > 0) sb.append(';');
            sb.append(k).append('=').append(v);
        });
        return sb.toString();
    }

    private static List<String> diffFieldDigests(String stored, java.util.Map<String, String> current) {
        if (stored == null || stored.isBlank() || current == null || current.isEmpty()) return List.of();
        var saved = new LinkedHashMap<String, String>();
        for (String pair : stored.split(";")) {
            int eq = pair.indexOf('=');
            if (eq > 0) saved.put(pair.substring(0, eq), pair.substring(eq + 1));
        }
        var mismatched = new ArrayList<String>();
        current.forEach((k, v) -> {
            String prev = saved.get(k);
            if (prev != null && !prev.equals(v)) mismatched.add(k);
        });
        return List.copyOf(mismatched);
    }

    // H2 has one owning service process. Serialize review and ingestion through the transaction commit.
    synchronized void accept(Scope scope, Trigger trigger, Batch input) {
        tx.executeWithoutResult(ignored -> {
            Poll prior = query.poll(scope);
            Instant now = clock.instant();
            String tag = jdbc.queryForObject("SELECT MAX(key_tag) FROM lp_collection WHERE scope=?", String.class, scope.key());
            boolean wrongKey = scope.mode() == Mode.CONNECTED && input.complete()
                    && (input.keyTag() == null || (tag != null && !tag.equals(input.keyTag())));
            Batch batch = wrongKey ? Batch.unavailable("Masking key changed. Reconcile the existing scope first.") : input;
            var delta = batch.complete() ? Reconciliation.compare(jdbc, scope, batch, prior)
                    : new Reconciliation(List.of(), false);
            if (batch.complete()) {
                if (!delta.additions().isEmpty()) storeEvents(scope, delta.additions(), trigger, now);
                var groups = new LinkedHashMap<String, List<Addition>>();
                for (Addition a : unassignedLegacy(scope))
                    groups.computeIfAbsent(family(a.event()), k -> new ArrayList<>()).add(a);
                for (Addition a : delta.additions())
                    groups.computeIfAbsent(family(a.event()), k -> new ArrayList<>()).add(a);
                groups.forEach((family, events) -> group(scope, family, events, prior, batch, delta.ambiguous(), now));
            }
            LocalDateTime through = prior.checkpoint();
            if (batch.complete() && (through == null || batch.end().isAfter(through))) through = batch.end();
            jdbc.update("""
                    MERGE INTO lp_collection (scope,quality,poll_path,checked_at,completed_at,window_start,window_end,
                        complete_through,rows_read,added,late,ambiguous,note,key_tag)
                    KEY(scope) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                    """, scope.key(), batch.quality().name(), trigger.name(), now,
                    batch.complete() ? now : prior.completedAt(), batch.start(), batch.end(), through, batch.rowsRead(),
                    delta.additions().size(), delta.additions().stream().filter(Addition::late).count(),
                    delta.ambiguous(), batch.note(), batch.complete() ? batch.keyTag() : tag);
        });
    }

    private void storeEvents(Scope scope, List<Addition> additions, Trigger trigger, Instant observed) {
        jdbc.batchUpdate("""
                INSERT INTO lp_event(scope,source_key,event_time,fingerprint,leading_code,app_codes,
                    category,classification,masked_label,late,operation_code,signal_tags,first_observed_at,observed_via,stack_frames)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                """, additions, 250, (ps, a) -> {
            Event event = a.event();
            ps.setString(1, scope.key());
            ps.setString(2, a.key());
            ps.setObject(3, event.at());
            ps.setString(4, event.fingerprint());
            ps.setString(5, event.leading());
            ps.setString(6, String.join(",", event.codes()));
            ps.setString(7, event.category().name());
            ps.setString(8, event.classification().name());
            ps.setString(9, event.label());
            ps.setBoolean(10, a.late());
            ps.setString(11, event.operation().name());
            ps.setString(12, tags(event));
            ps.setObject(13, observed);
            ps.setString(14, trigger.name());
            ps.setString(15, event.stackFrames());
        });
    }

    private static String tags(Event event) {
        return event.signals().stream().map(Enum::name).sorted().collect(Collectors.joining(","));
    }

    // Unknown rows need an exact keyed local fingerprint (or the original isolated fixture identity).
    // Neither a generic ORA wrapper nor proximity nor a label is a grouping key.
    private static String family(Event event) {
        if (event.classification() == Classification.MATCH) return FAMILY;
        if (event.classification() == Classification.GL_MATCH) return GL_FAMILY;
        String key = event.operation() + ":" + tags(event) + ":" + event.category() + ":" + event.leading() + ":" + event.codes();
        if (event.signals().equals(Set.of(Signal.OTHER)) || event.operation() == Operation.FINANCIAL_POSTING) {
            String discriminator = event.fingerprint();
            if (discriminator == null) {
                String id = event.identity();
                if (id != null && id.startsWith("blind:") && id.lastIndexOf(':') > 5) {
                    discriminator = "blind:" + id.substring(id.lastIndexOf(':') + 1);
                } else {
                    discriminator = id;
                }
            }
            key += ":" + discriminator;
        }
        return "Review:" + UUID.nameUUIDFromBytes(key.getBytes(StandardCharsets.UTF_8));
    }

    // Pre-upgrade separate events have no membership. Retain them, but do not elevate old untrusted codes.
    private List<Addition> unassignedLegacy(Scope scope) {
        return jdbc.query("""
                SELECT e.* FROM lp_event e LEFT JOIN lp_member m ON m.scope=e.scope AND m.source_key=e.source_key
                WHERE e.scope=? AND e.operation_code IS NULL AND e.classification<>'MATCH' AND m.incident_id IS NULL
                ORDER BY e.event_time, e.source_key
                """, (rs, n) -> {
            String key = rs.getString("source_key");
            String fingerprint = rs.getString("fingerprint");
            Event event = new Event(scope, rs.getObject("event_time", LocalDateTime.class),
                    fingerprint == null ? key : null, fingerprint, rs.getString("leading_code"), List.of(),
                    Category.valueOf(rs.getString("category")), rs.getString("masked_label"), Operation.OTHER, Set.of(Signal.OTHER));
            return new Addition(event, key, true);
        }, scope.key());
    }

    Rule rule(Scope scope) {
        return jdbc.queryForObject("""
                SELECT rule_layer, next_check FROM lp_rule WHERE family=? AND reviewed AND (
                    (rule_layer='SITE' AND owner_key=?) OR (rule_layer='PROJECT' AND owner_key=?) OR
                    (rule_layer='PRODUCT' AND owner_key=?) OR (rule_layer='GLOBAL' AND owner_key='*'))
                ORDER BY CASE rule_layer WHEN 'SITE' THEN 1 WHEN 'PROJECT' THEN 2 WHEN 'PRODUCT' THEN 3 ELSE 4 END
                FETCH FIRST 1 ROW ONLY
                """, (rs, n) -> new Rule(rs.getString(1), Check.valueOf(rs.getString(2))),
                FAMILY, scope.key(), PROJECT, PRODUCT);
    }

    // Open episodes follow reviewed overrides. Closed episodes retain the rule accepted at resolution.
    Rule premiumRule(Scope scope, Incident incident) {
        return incident.status() == Status.RESOLVED
                ? new Rule(incident.ruleOrigin(), incident.nextCheck()) : rule(scope);
    }

    private record Episode(long id, int number, Status state, LocalDateTime last, LocalDateTime reminder) {}
    private record Boundary(long id, LocalDateTime through) {}

    // Source windows are half-open. A late occurrence belongs to the first closure beyond
    // its source time, not necessarily the latest incident. A legacy unknown cut leaves
    // the row unassigned and visible under Separate events, without a new alert.
    private List<Addition> partitionLate(Scope scope, String family, List<Addition> matches) {
        var closed = jdbc.query("""
                SELECT id,resolved_through FROM lp_incident WHERE scope=? AND family=?
                AND review_state='RESOLVED' ORDER BY episode DESC
                """, (rs, n) -> new Boundary(rs.getLong(1), rs.getObject(2, LocalDateTime.class)), scope.key(), family);
        var delayed = new LinkedHashMap<Long, List<Addition>>();
        var current = new ArrayList<Addition>();
        for (Addition a : matches) {
            if (!a.late()) {
                current.add(a);
                continue;
            }
            Boundary owner = null;
            for (Boundary boundary : closed) {
                if (boundary.through() != null && !a.event().at().isBefore(boundary.through())) break;
                owner = boundary;
                if (boundary.through() == null) break;
            }
            if (owner == null) {
                // Late relative to the latest poll, but at or beyond the last known
                // closure. This can be the very first occurrence in the next episode.
                current.add(a);
            } else if (owner.through() != null) {
                delayed.computeIfAbsent(owner.id(), ignored -> new ArrayList<>()).add(a);
            }
        }
        delayed.forEach((id, rows) -> attach(scope, id, rows));
        return current;
    }

    private Episode latest(Scope scope, String family) {
        return jdbc.query("""
                SELECT * FROM lp_incident WHERE scope=? AND family=? ORDER BY episode DESC FETCH FIRST 1 ROW ONLY
                """, (rs, n) -> new Episode(rs.getLong("id"), rs.getInt("episode"),
                Status.valueOf(rs.getString("review_state")), rs.getObject("last_seen", LocalDateTime.class),
                rs.getObject("next_reminder", LocalDateTime.class)), scope.key(), family).stream().findFirst().orElse(null);
    }

    private void group(Scope scope, String family, List<Addition> matches, Poll prior, Batch batch, boolean ambiguous, Instant now) {
        Episode previous = latest(scope, family);
        if (previous != null && (previous.state() == Status.RESOLVED || previous.number() > 1)
                && matches.stream().anyMatch(Addition::late)) {
            matches = partitionLate(scope, family, matches);
            if (matches.isEmpty()) return;
        }
        LocalDateTime first = matches.get(0).event().at();
        if (previous == null || previous.state() == Status.RESOLVED) {
            int number = previous == null ? 1 : previous.number() + 1;
            Rule rule = FAMILY.equals(family) ? rule(scope) : new Rule("REVIEW", Check.KEYS);
            jdbc.update("""
                    INSERT INTO lp_incident(scope,family,episode,review_state,first_seen,last_seen,next_reminder,
                        rule_origin,next_check) VALUES (?,?,?,'OPEN',?,?,?,?,?)
                    """, scope.key(), family, number, first, first, first.plusHours(2), rule.layer(), rule.nextCheck().name());
            long id = latest(scope, family).id();
            attach(scope, id, matches);
            history(id, Status.OPEN, now);
            if (FAMILY.equals(family) || GL_FAMILY.equals(family)) draft(id, 0, now);
        } else {
            attach(scope, previous.id(), matches);
            if (FAMILY.equals(family) || !query.notifications(scope, previous.id()).isEmpty())
                remind(previous, matches, prior, batch, ambiguous, now);
        }
    }

    private void attach(Scope scope, long id, List<Addition> matches) {
        jdbc.batchUpdate("INSERT INTO lp_member(scope,source_key,incident_id) VALUES (?,?,?)", matches, 250, (ps, a) -> {
            ps.setString(1, scope.key());
            ps.setString(2, a.key());
            ps.setLong(3, id);
        });
        jdbc.update("UPDATE lp_incident SET first_seen=LEAST(first_seen,?),last_seen=GREATEST(last_seen,?) WHERE id=?",
                matches.get(0).event().at(), matches.get(matches.size() - 1).event().at(), id);
    }

    private void remind(Episode episode, List<Addition> matches, Poll prior, Batch batch, boolean ambiguous, Instant now) {
        LocalDateTime next = episode.reminder();
        LocalDateTime last = episode.last();
        boolean interrupted = ambiguous || !batch.note().isEmpty() || prior.quality() != Quality.COMPLETE || prior.ambiguous()
                || prior.completedAt() == null || prior.completedAt().plus(10, ChronoUnit.MINUTES).isBefore(now);
        for (Addition addition : matches) {
            LocalDateTime at = addition.event().at();
            if (addition.late() || !at.isAfter(last)) continue;
            if (interrupted || window(at).isAfter(window(last).plusMinutes(5))) next = at.plusHours(2);
            interrupted = false;
            last = at;
        }
        if (!ambiguous && last.isAfter(episode.last()) && !last.isBefore(batch.end().minusMinutes(5))
                && !last.isBefore(next)) {
            int slot = jdbc.queryForObject("SELECT COUNT(*) FROM lp_outbox WHERE incident_id=?", Integer.class, episode.id());
            draft(episode.id(), slot, now);
            next = last.plusHours(2);
        }
        jdbc.update("UPDATE lp_incident SET next_reminder=? WHERE id=?", next, episode.id());
    }

    private static LocalDateTime window(LocalDateTime time) {
        return time.truncatedTo(ChronoUnit.MINUTES).minusMinutes(time.getMinute() % 5);
    }

    private void draft(long id, int slot, Instant now) {
        jdbc.update("INSERT INTO lp_outbox(incident_id,reminder_slot,delivery_state,updated_at) VALUES (?,?,'DRAFTED',?)",
                id, slot, now);
    }

    // Caller holds the scoped incident lock. An urgent flag or later review never adds a second slot zero.
    void ensureAlert(Scope scope, long id) {
        jdbc.update("""
                INSERT INTO lp_outbox(incident_id,reminder_slot,delivery_state,updated_at)
                SELECT id,0,'DRAFTED',? FROM lp_incident WHERE id=? AND scope=? AND review_state<>'RESOLVED'
                AND NOT EXISTS(SELECT 1 FROM lp_outbox WHERE incident_id=? AND reminder_slot=0)
                """, clock.instant(), id, scope.key(), id);
    }

    boolean review(Scope scope, long id, Status action) {
        return review(scope, id, action, current -> true);
    }

    // Same row lock as InvestigationStore.save: a draft, priority change or newer poll cannot
    // slip between checking the version displayed in the browser and recording the transition.
    synchronized boolean review(Scope scope, long id, Status action, Predicate<Incident> displayed) {
        return Boolean.TRUE.equals(tx.execute(ignored -> {
            if (jdbc.queryForList("SELECT id FROM lp_incident WHERE scope=? AND id=? FOR UPDATE",
                    Long.class, scope.key(), id).isEmpty()) return false;
            Incident current = query.incident(scope, id).filter(displayed).orElse(null);
            if (current == null) return false;
            LocalDateTime through = action == Status.RESOLVED ? query.poll(scope).checkpoint() : null;
            Rule closing = action == Status.RESOLVED && FAMILY.equals(current.family()) ? premiumRule(scope, current) : null;
            // Freeze only the local episode summary, in the same transaction as the cut. Saved reviews never change.
            int updated = jdbc.update("""
                    UPDATE lp_incident SET review_state=?,resolved_through=?,
                        rule_origin=COALESCE(?,rule_origin),next_check=COALESCE(?,next_check) WHERE scope=? AND id=?
                    AND review_state <> 'RESOLVED' AND review_state <> ?
                    """, action.name(), through, closing == null ? null : closing.layer(),
                    closing == null ? null : closing.nextCheck().name(), scope.key(), id, action.name());
            if (updated == 1) history(id, action, clock.instant());
            return updated == 1;
        }));
    }

    private void history(long id, Status status, Instant now) {
        jdbc.update("INSERT INTO lp_history(incident_id,review_state,changed_at) VALUES (?,?,?)", id, status.name(), now);
    }
}
