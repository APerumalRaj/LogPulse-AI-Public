package io.logpulse;

import static io.logpulse.Domain.*;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.OffsetDateTime;
import java.util.List;
import java.util.Optional;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Component;

@Component
class IncidentQuery {
    private final JdbcTemplate jdbc;

    IncidentQuery(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    Poll poll(Scope scope) {
        return jdbc.query("SELECT * FROM lp_collection WHERE scope=?", (rs, n) ->
                new Poll(Quality.valueOf(rs.getString("quality")), Trigger.valueOf(rs.getString("poll_path")),
                        instant(rs, "checked_at"), instant(rs, "completed_at"),
                        time(rs, "window_start"), time(rs, "window_end"), time(rs, "complete_through"),
                        rs.getInt("rows_read"), rs.getInt("added"), rs.getInt("late"), rs.getBoolean("ambiguous"),
                        rs.getString("note")), scope.key()).stream().findFirst()
                .orElse(new Poll(Quality.NOT_CHECKED, null, null, null, null, null, null, 0, 0, 0, false, ""));
    }

    Totals totals(Scope scope) {
        return jdbc.queryForObject("""
                SELECT COUNT(*), COUNT(CASE WHEN leading_code='ORA-06502' THEN 1 END),
                       COUNT(CASE WHEN m.incident_id IS NOT NULL AND classification='MATCH' THEN 1 END),
                       COUNT(DISTINCT CASE WHEN m.incident_id IS NOT NULL AND classification='MATCH' THEN masked_label END),
                       COUNT(CASE WHEN m.incident_id IS NULL OR classification NOT IN ('MATCH','GL_MATCH') THEN 1 END)
                FROM lp_event e LEFT JOIN lp_member m ON m.scope=e.scope AND m.source_key=e.source_key WHERE e.scope=?
                """, (rs, n) -> new Totals(rs.getInt(1), rs.getInt(2), rs.getInt(3), rs.getInt(4), rs.getInt(5)),
                scope.key());
    }

    private static final String INCIDENTS = """
            SELECT i.*, COUNT(*) AS occurrences, COUNT(DISTINCT e.masked_label) AS labels
            FROM lp_incident i JOIN lp_member m ON m.incident_id=i.id
            JOIN lp_event e ON e.scope=m.scope AND e.source_key=m.source_key
            WHERE i.scope=?
            """;
    private static final RowMapper<Incident> INCIDENT = (rs, n) ->
            new Incident(rs.getLong("id"), rs.getInt("episode"),
                    FAMILY.equals(rs.getString("family")) ? FAMILY
                            : GL_FAMILY.equals(rs.getString("family")) ? GL_FAMILY : "Candidate review",
                    Status.valueOf(rs.getString("review_state")), time(rs, "first_seen"), time(rs, "last_seen"),
                    rs.getInt("occurrences"), rs.getInt("labels"), rs.getString("rule_origin"),
                    FAMILY.equals(rs.getString("family")) ? Check.valueOf(rs.getString("next_check")) : null);

    List<Incident> incidents(Scope scope) {
        return jdbc.query(INCIDENTS + " AND i.family IN (?,?) GROUP BY i.id ORDER BY i.last_seen DESC,i.episode DESC",
                INCIDENT, scope.key(), FAMILY, GL_FAMILY);
    }

    List<Incident> candidates(Scope scope) {
        return jdbc.query(INCIDENTS + " AND i.family NOT IN (?,?) GROUP BY i.id ORDER BY i.last_seen DESC, i.id DESC",
                INCIDENT, scope.key(), FAMILY, GL_FAMILY);
    }

    Optional<Incident> incident(Scope scope, long id) {
        return jdbc.query(INCIDENTS + " AND i.id=? GROUP BY i.id", INCIDENT, scope.key(), id).stream().findFirst();
    }

    EventPage events(Scope scope, Long incidentId, int offset) {
        if (offset < 0) throw new IllegalArgumentException("Invalid page");
        String from = """
                FROM lp_event e LEFT JOIN lp_member m ON m.scope=e.scope AND m.source_key=e.source_key
                WHERE e.scope=? AND
                """ + (incidentId == null ? "(m.incident_id IS NULL OR e.classification NOT IN ('MATCH','GL_MATCH'))" : "m.incident_id=?");
        Object[] args = incidentId == null ? new Object[]{scope.key()} : new Object[]{scope.key(), incidentId};
        int total = jdbc.queryForObject("SELECT COUNT(*) " + from, Integer.class, args);
        Object[] pageArgs = java.util.Arrays.copyOf(args, args.length + 1);
        pageArgs[args.length] = offset;
        var rows = jdbc.query("SELECT e.*, m.incident_id " + from + " ORDER BY e.event_time, e.source_key LIMIT 50 OFFSET ?",
                (rs, n) -> {
                    String codes = rs.getString("app_codes");
                    return new EventView(time(rs, "event_time"), rs.getString("leading_code"),
                            codes.isEmpty() ? List.of() : List.of(codes.split(",")),
                            Category.valueOf(rs.getString("category")),
                            rs.getObject("incident_id") == null ? Classification.UNASSIGNED
                                    : Classification.valueOf(rs.getString("classification")), rs.getString("masked_label"),
                            rs.getBoolean("late"), instant(rs, "first_observed_at"), rs.getString("observed_via"));
                }, pageArgs);
        return new EventPage(total, offset, rows);
    }

    List<History> history(Scope scope, long id) {
        return jdbc.query("""
                SELECT h.* FROM lp_history h JOIN lp_incident i ON i.id=h.incident_id
                WHERE i.scope=? AND i.id=? ORDER BY h.id
                """, (rs, n) -> new History(Status.valueOf(rs.getString("review_state")), instant(rs, "changed_at")),
                scope.key(), id);
    }

    List<Notification> notifications(Scope scope, long id) {
        return jdbc.query("""
                SELECT o.* FROM lp_outbox o JOIN lp_incident i ON i.id=o.incident_id
                WHERE i.scope=? AND i.id=? ORDER BY o.reminder_slot
                """, (rs, n) -> new Notification(rs.getLong("id"), rs.getInt("reminder_slot"),
                MailState.valueOf(rs.getString("delivery_state")), instant(rs, "updated_at")), scope.key(), id);
    }

    private static Instant instant(ResultSet rs, String name) throws SQLException {
        OffsetDateTime value = rs.getObject(name, OffsetDateTime.class);
        return value == null ? null : value.toInstant();
    }

    private static LocalDateTime time(ResultSet rs, String name) throws SQLException {
        return rs.getObject(name, LocalDateTime.class);
    }
}
