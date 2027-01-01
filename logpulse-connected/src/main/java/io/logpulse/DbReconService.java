package io.logpulse;

import static io.logpulse.Domain.Scope;

import java.sql.Timestamp;
import java.time.Clock;
import java.time.Instant;
import java.util.List;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

@Component
class DbReconService {
    record ReconQuery(String checkName, String tableName, String sqlPreview, String description) {}
    record ReconRun(long id, String checkName, String tableName, String envMode, int recordsFound,
                    String severity, String alertStatus, String sqlEngine, long queryMs,
                    String summary, Instant checkedAt) {}
    record RunRequest(String checkName, String envMode, Boolean dryRun, Integer simulatedRecords, String investigationId) {
        RunRequest(String checkName, String envMode, Boolean dryRun, Integer simulatedRecords) {
            this(checkName, envMode, dryRun, simulatedRecords, null);
        }
    }

    private static final List<ReconQuery> CATALOG = List.of(
            new ReconQuery("LMRECIRSS_MONTH_END", "lmrecirss",
                    "SELECT COUNT(*) FROM lmrecirss WHERE status <> 'RECONCILED'",
                    "Month-end LIC-style reconciliation table check: executes real SELECT COUNT(*) and alerts support whenever unreconciled rows exist."),
            new ReconQuery("POLICY_FINANCE_BRIDGE", "premia_fin_outbox",
                    "SELECT COUNT(*) FROM premia_fin_outbox WHERE policy_status = 'APPROVED' AND finance_posted = 'N'",
                    "Detects approved policies stuck before Finance posting due to downstream bridge or server failure."),
            new ReconQuery("GL_UNBALANCED_BATCH", "gl_interface_err",
                    "SELECT COUNT(*) FROM gl_interface_err WHERE amount_diff <> 0",
                    "Identifies unbalanced or failed GL batch postings requiring Finance Control intervention."),
            new ReconQuery("PREMIA_ERROR_LOG_LIVE", "PREMIA_ERROR_LOG",
                    "SELECT COUNT(*) FROM PREMIA_ERROR_LOG WHERE UPPER(MSG_STACK) LIKE '%FP-210023%'",
                    "Live Oracle read-only count on PREMIA_ERROR_LOG for FP-210023 finance period locks (ORACLE_LIVE_READONLY when connected, H2_DEMO_MIRROR offline).")
    );

    private final JdbcTemplate jdbc;
    private final AlertMailService alertMail;
    private final RcaHistoryService history;
    private final IniaAdvisor inia;
    private final LogSource source;
    private final Clock clock;
    private final boolean allowSimulatedOverride;

    @org.springframework.beans.factory.annotation.Autowired
    DbReconService(JdbcTemplate jdbc, AlertMailService alertMail, RcaHistoryService history,
                   IniaAdvisor inia, LogSource source, Clock clock,
                   @org.springframework.beans.factory.annotation.Value("${logpulse.recon.allow-simulated:false}") boolean allowSimulatedOverride) {
        this.jdbc = jdbc;
        this.alertMail = alertMail;
        this.history = history;
        this.inia = inia;
        this.source = source;
        this.clock = clock;
        this.allowSimulatedOverride = allowSimulatedOverride;
    }

    DbReconService(JdbcTemplate jdbc, AlertMailService alertMail, RcaHistoryService history,
                   IniaAdvisor inia, Clock clock) {
        this(jdbc, alertMail, history, inia, null, clock, false);
    }

    List<ReconQuery> catalog() {
        return CATALOG;
    }

    List<ReconRun> recent(Scope scope) {
        return jdbc.query("""
                SELECT id, check_name, table_name, env_mode, records_found, severity, alert_status,
                       COALESCE(sql_engine, 'H2_DEMO_MIRROR') AS sql_engine,
                       COALESCE(query_ms, 0) AS query_ms, summary, checked_at
                FROM lp_db_recon_run WHERE scope = ? ORDER BY checked_at DESC, id DESC LIMIT 20
                """, (rs, n) -> new ReconRun(
                rs.getLong("id"),
                rs.getString("check_name"),
                rs.getString("table_name"),
                rs.getString("env_mode"),
                rs.getInt("records_found"),
                rs.getString("severity"),
                rs.getString("alert_status"),
                rs.getString("sql_engine"),
                rs.getLong("query_ms"),
                rs.getString("summary"),
                rs.getTimestamp("checked_at").toInstant()), scope.key());
    }

    ReconRun run(Scope scope, RunRequest req) {
        String name = (req == null || req.checkName() == null || req.checkName().isBlank())
                ? "LMRECIRSS_MONTH_END" : req.checkName().trim().toUpperCase();
        ReconQuery query = CATALOG.stream().filter(q -> q.checkName().equals(name)).findFirst().orElse(CATALOG.get(0));
        String envMode = (req == null || req.envMode() == null || req.envMode().isBlank())
                ? "DEMO_REPLAY" : req.envMode().trim().toUpperCase();
        boolean dryRun = req == null || req.dryRun() == null || req.dryRun();

        int recordsFound;
        String sqlEngine;
        long startedNs = System.nanoTime();
        if (allowSimulatedOverride && req != null && req.simulatedRecords() != null && req.simulatedRecords() >= 0) {
            recordsFound = req.simulatedRecords();
            sqlEngine = "EXPLICIT_TEST_OVERRIDE";
        } else if (source instanceof OracleSource oracle && oracle.permitted()) {
            var liveCount = oracle.queryReadOnlyCount(query.sqlPreview());
            if (liveCount.isPresent()) {
                recordsFound = liveCount.getAsInt();
                sqlEngine = "ORACLE_LIVE_READONLY";
            } else {
                Integer count = jdbc.queryForObject(query.sqlPreview(), Integer.class);
                recordsFound = count == null ? 0 : count;
                sqlEngine = "H2_DEMO_MIRROR";
            }
        } else {
            Integer count = jdbc.queryForObject(query.sqlPreview(), Integer.class);
            recordsFound = count == null ? 0 : count;
            sqlEngine = "H2_DEMO_MIRROR";
        }
        long queryMs = Math.max(1L, (System.nanoTime() - startedNs) / 1_000_000L);

        String severity = recordsFound > 0 ? "CRITICAL" : "LOW";
        var iniaDecision = inia.check("PRIMARY", query.checkName(), severity);
        String summary = recordsFound > 0
                ? "SQL [" + sqlEngine + ", " + queryMs + "ms] on " + query.tableName() + ": " + recordsFound
                  + " unreconciled record(s) found (" + envMode + "). INIA " + iniaDecision.inheritedRule()
                  + " (" + iniaDecision.mode() + "): " + iniaDecision.rationale()
                : "SQL [" + sqlEngine + ", " + queryMs + "ms] clean on " + query.tableName()
                  + ": 0 unreconciled records (" + envMode + ").";

        String alertStatus;
        if (recordsFound == 0) {
            alertStatus = "NO_ALERT_CLEAN";
        } else if (dryRun) {
            alertStatus = "DRY_RUN_CRITICAL_ALERT";
        } else {
            String inv = (req != null && req.investigationId() != null) ? req.investigationId().trim() : "";
            var mail = alertMail.sendAlert(scope, 900L + Math.abs(query.checkName().hashCode() % 90), "CRITICAL",
                    "[CRITICAL][DB RECON] " + query.tableName() + " has " + recordsFound + " unreconciled records",
                    "Check: " + query.checkName() + "\n"
                            + "Table: " + query.tableName() + "\n"
                            + "SQL Engine: " + sqlEngine + " (" + queryMs + " ms)\n"
                            + "Environment Mode: " + envMode + "\n"
                            + "Investigation: " + inv + "\n"
                            + "Records Found: " + recordsFound + "\n"
                            + "Executed SQL: " + query.sqlPreview() + "\n"
                            + "INIA Policy: " + iniaDecision.inheritedRule() + " (" + iniaDecision.mode() + ") - " + iniaDecision.rationale() + "\n"
                            + "Immediate Action: Review stuck month-end rows in " + query.tableName() + " and re-run reconciliation before ledger close.",
                    inv);
            alertStatus = "EMAIL_" + mail.status();
        }

        if (recordsFound > 0) {
            history.record(scope, query.checkName(), "PRIMARY", "DB_RECON_EXCEPTION", severity,
                    "ESCALATE_SUPPORT", summary, "Inspect " + query.tableName() + " rows and rerun month-end batch.", "DB_RECON");
        }

        Instant now = clock.instant();
        jdbc.update("""
                INSERT INTO lp_db_recon_run
                (scope, check_name, table_name, env_mode, records_found, severity, alert_status, sql_engine, query_ms, summary, checked_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """, scope.key(), query.checkName(), query.tableName(), envMode, recordsFound,
                severity, alertStatus, sqlEngine, queryMs,
                summary.length() > 320 ? summary.substring(0, 320) : summary, Timestamp.from(now));
        System.out.println("LP_RECON | CHECK=" + query.checkName() + " | TABLE=" + query.tableName()
                + " | ENGINE=" + sqlEngine + " | MS=" + queryMs
                + " | RECORDS=" + recordsFound + " | SEVERITY=" + severity + " | ALERT=" + alertStatus);
        return recent(scope).stream().findFirst().orElseThrow();
    }
}
