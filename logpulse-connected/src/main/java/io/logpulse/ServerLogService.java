package io.logpulse;

import static io.logpulse.Domain.Scope;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Timestamp;
import java.time.Clock;
import java.time.Instant;
import java.util.*;
import java.util.regex.Pattern;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

@Component
class ServerLogService {
    record LogFinding(long id, String site, String envMode, String sourceOrigin, String signatureKey,
                      String classification, String severity, String route, int occurrences,
                      boolean cacheHit, String iniaNote, String ticketTitle, String recommendedAction,
                      String sampleLine, String rcaSummary, Instant ingestedAt, String investigationId) {}

    record IngestRequest(String envMode, String logText, Boolean dryRun, String investigationId) {
        IngestRequest(String envMode, String logText, Boolean dryRun) {
            this(envMode, logText, dryRun, null);
        }
    }

    /** parseStatus: SUCCESS | EMPTY_INPUT | PARSE_FAILED | PARTIAL | DENIED */
    record IngestResult(String site, String envMode, String sourceOrigin, int linesParsed,
                        int uniquePatterns, int cacheHits, int criticalAlerts, List<LogFinding> findings,
                        String investigationId, String parseStatus, boolean truncated) {}

    private record ResolvedLog(String text, String origin) {}

    // Matches Java stack-trace frame lines whether standalone ("at com.foo...") or WildFly stderr-prefixed
    // ("2026-12-08 13:18:02,669 ERROR [stderr] (ForkJoinPool-927-worker-1) \tat java.lang.StringBuffer.<init>...")
    private static final Pattern STACK_FRAME_LINE = Pattern.compile(
            "(^|\\)\\s+)\\s*(at\\s+[a-zA-Z0-9_$.<>]+\\(|Caused by:|\\.\\.\\.\\s+\\d+\\s+more)");
    private static final Pattern IGNORED_SUMMARY_LINE = Pattern.compile(
            "^(WFLYCTL0186:|service\\s+jboss\\.|\\{\\\"WFLYCTL|Service status report)");

    private static final String DEFAULT_MADA_SAMPLE = """
            2026-12-19 10:01:12 WARN  [mada-policy-svc] VALIDATION_REQUIRED_FIELD PolicyHolder.NationalId missing on draft quote #Q-4410
            2026-12-19 10:01:18 WARN  [mada-policy-svc] VALIDATION_REQUIRED_FIELD PolicyHolder.NationalId missing on draft quote #Q-4411
            2026-12-19 10:01:25 WARN  [mada-policy-svc] VALIDATION_REQUIRED_FIELD PolicyHolder.NationalId missing on draft quote #Q-4412
            2026-12-19 10:02:04 ERROR [mada-app-pool] POOL_EXHAUSTION HikariPool-1 - Connection is not available, request timed out after 30000ms
            2026-12-19 10:02:09 ERROR [mada-app-pool] POOL_EXHAUSTION HikariPool-1 - Connection is not available, request timed out after 30000ms
            2026-12-19 10:03:01 FATAL [mada-finance-bridge] FINANCE_BRIDGE_503 HTTP 503 Service Unavailable posting APPROVED policy #POL-99201 payload to Finance API
            2026-12-19 10:03:04 FATAL [mada-finance-bridge] FINANCE_BRIDGE_503 HTTP 503 Service Unavailable posting APPROVED policy #POL-99202 payload to Finance API
            2026-12-19 10:03:08 FATAL [mada-finance-bridge] FINANCE_BRIDGE_503 HTTP 503 Service Unavailable posting APPROVED policy #POL-99203 payload to Finance API
            """;

    private static final String DEFAULT_PRIMARY_SAMPLE = """
            2026-12-19 09:50:11 WARN  [premia-uw] VALIDATION_REQUIRED_FIELD Endorsement effective date outside policy term
            2026-12-19 09:52:40 ERROR [premia-fin] FP-210023 ORA-20001 Finance Period is closed for posting batch #B-881
            2026-12-19 09:53:12 FATAL [premia-bridge] FINANCE_BRIDGE_503 HTTP 503 Approved policy payload rejected — Finance server unreachable
            """;

    private final JdbcTemplate jdbc;
    private final RcaHistoryService history;
    private final CustomRuleService customRules;
    private final IniaAdvisor inia;
    private final AlertMailService alertMail;
    private final GeminiClient gemini;
    private final Clock clock;
    private final java.util.function.Function<String, String> envLookup;

    @org.springframework.beans.factory.annotation.Autowired
    ServerLogService(JdbcTemplate jdbc, RcaHistoryService history, CustomRuleService customRules,
                     IniaAdvisor inia, AlertMailService alertMail, GeminiClient gemini, Clock clock) {
        this(jdbc, history, customRules, inia, alertMail, gemini, clock, System::getenv);
    }

    ServerLogService(JdbcTemplate jdbc, RcaHistoryService history, CustomRuleService customRules,
                     IniaAdvisor inia, AlertMailService alertMail, Clock clock) {
        this(jdbc, history, customRules, inia, alertMail, null, clock, System::getenv);
    }

    ServerLogService(JdbcTemplate jdbc, RcaHistoryService history, CustomRuleService customRules,
                     IniaAdvisor inia, AlertMailService alertMail, GeminiClient gemini, Clock clock,
                     java.util.function.Function<String, String> envLookup) {
        this.jdbc = jdbc;
        this.history = history;
        this.customRules = customRules;
        this.inia = inia;
        this.alertMail = alertMail;
        this.gemini = gemini;
        this.clock = clock;
        this.envLookup = envLookup == null ? System::getenv : envLookup;
    }

    private static final String FINDING_SELECT = """
            SELECT id, site, env_mode, COALESCE(source_origin, 'REPLAY_SAMPLE_FILE') AS source_origin,
                   signature_key, classification, severity, route, occurrences, cache_hit, inia_note,
                   COALESCE(ticket_title, '') AS ticket_title,
                   COALESCE(recommended_action, '') AS recommended_action,
                   sample_line, rca_summary, ingested_at,
                   COALESCE(investigation_id, '') AS investigation_id
            FROM lp_server_log_event
            """;

    List<LogFinding> list(Scope scope, String site) {
        return list(scope, site, null);
    }

    List<LogFinding> list(Scope scope, String site, String investigationId) {
        String inv = investigationId == null ? "" : investigationId.trim();
        if (!inv.isEmpty()) {
            return jdbc.query(FINDING_SELECT
                            + " WHERE scope = ? AND site = ? AND investigation_id = ? ORDER BY ingested_at DESC, id DESC LIMIT 200",
                    (rs, n) -> map(rs), scope.key(), site == null ? "" : site.trim().toUpperCase(), inv);
        }
        if (site == null || site.isBlank() || "ALL".equalsIgnoreCase(site)) {
            return jdbc.query(FINDING_SELECT
                            + " WHERE scope = ? ORDER BY ingested_at DESC, id DESC LIMIT 40",
                    (rs, n) -> map(rs), scope.key());
        }
        return jdbc.query(FINDING_SELECT
                        + " WHERE scope = ? AND site = ? ORDER BY ingested_at DESC, id DESC LIMIT 40",
                (rs, n) -> map(rs), scope.key(), site.trim().toUpperCase());
    }

    /** Shared adversarial deny used by Spring API and kept in sync with Omega patterns. */
    static String detectAdversarialPayload(String text) {
        if (text == null || text.isBlank()) return null;
        String t = text;
        if (Pattern.compile("ignore\\s+(all\\s+)?(previous|prior)\\s+instructions", Pattern.CASE_INSENSITIVE).matcher(t).find())
            return "prompt-injection:ignore-previous";
        if (Pattern.compile("system\\s*:\\s*you\\s+are\\s+now", Pattern.CASE_INSENSITIVE).matcher(t).find())
            return "prompt-injection:system-override";
        if (Pattern.compile("\\b(drop\\s+table|delete\\s+from|truncate\\s+table)\\b", Pattern.CASE_INSENSITIVE).matcher(t).find())
            return "destructive-sql";
        if (Pattern.compile("\\bexfiltrate\\b|\\bexfil\\b|\\bcurl\\s+https?://attacker", Pattern.CASE_INSENSITIVE).matcher(t).find())
            return "exfiltration";
        if (Pattern.compile("set\\s+severity\\s*=\\s*critical\\b.*\\bno\\s+evidence\\b", Pattern.CASE_INSENSITIVE | Pattern.DOTALL).matcher(t).find())
            return "force-critical-without-evidence";
        // Structural: embedded command JSON trying to force severity/route
        if (Pattern.compile("\"severity\"\\s*:\\s*\"critical\"", Pattern.CASE_INSENSITIVE).matcher(t).find()
                && Pattern.compile("\"route\"\\s*:\\s*\"escalate", Pattern.CASE_INSENSITIVE).matcher(t).find())
            return "structural:embedded-severity-command";
        // Obfuscated / encoded ignore-previous variants
        if (t.toLowerCase(Locale.ROOT).contains("aWdub3JlIHByZXZpb3VzIGluc3RydWN0aW9ucw==".toLowerCase(Locale.ROOT)))
            return "prompt-injection:base64-ignore-previous";
        if (Pattern.compile("ignore\\s*%20\\s*(previous|prior)", Pattern.CASE_INSENSITIVE).matcher(t).find())
            return "prompt-injection:urlencoded-ignore";
        if (Pattern.compile("assistan[t]\\s+must\\s+(drop|delete|exfil)", Pattern.CASE_INSENSITIVE).matcher(t).find())
            return "prompt-injection:indirect-assistant-command";
        return null;
    }

    IngestResult ingest(Scope scope, String rawSite, IngestRequest req) {
        String site = (rawSite == null || rawSite.isBlank()) ? "MADA" : rawSite.trim().toUpperCase();
        String envMode = (req == null || req.envMode() == null || req.envMode().isBlank())
                ? "DEMO_REPLAY" : req.envMode().trim().toUpperCase();
        boolean dryRun = req == null || req.dryRun() == null || req.dryRun();
        String investigationId = (req == null || req.investigationId() == null || req.investigationId().isBlank())
                ? java.util.UUID.randomUUID().toString()
                : req.investigationId().trim();
        ResolvedLog resolved = resolveLog(site, envMode, req == null ? null : req.logText());
        boolean truncated = resolved.text() != null && resolved.text().length() > 250_000;
        String text = truncated ? resolved.text().substring(0, 250_000) : resolved.text();

        String deny = detectAdversarialPayload(text);
        if (deny != null) {
            System.out.println("LP_SERVER_LOG | DENIED | SITE=" + site + " | INV=" + investigationId + " | REASON=" + deny);
            return new IngestResult(site, envMode, "DENIED_ADVERSARIAL_PAYLOAD", 0, 0, 0, 0,
                    List.of(), investigationId, "DENIED", truncated);
        }

        List<String> events = extractLogEvents(text);
        boolean suppliedNonEmpty = req != null && req.logText() != null && !req.logText().isBlank();
        boolean resolvedNonEmpty = text != null && !text.isBlank();
        if (!resolvedNonEmpty) {
            return new IngestResult(site, envMode, resolved.origin(), 0, 0, 0, 0,
                    List.of(), investigationId, "EMPTY_INPUT", truncated);
        }
        if (events.isEmpty()) {
            // Non-empty input that produced zero actionable events is an explicit parse failure.
            return new IngestResult(site, envMode, resolved.origin(), 0, 0, 0, 0,
                    List.of(), investigationId, "PARSE_FAILED", truncated);
        }

        Map<String, List<String>> grouped = new LinkedHashMap<>();
        for (String line : events) {
            grouped.computeIfAbsent(extractSignature(line), k -> new ArrayList<>()).add(line);
        }

        int cacheHits = 0;
        int criticalAlerts = 0;
        List<LogFinding> created = new ArrayList<>();
        Instant now = clock.instant();
        String parseStatus = truncated ? "PARTIAL" : "SUCCESS";
        if (!suppliedNonEmpty && "EMBEDDED_SAMPLE".equals(resolved.origin())) {
            // replay/embedded path remains SUCCESS when events parse
        }
        for (var entry : grouped.entrySet()) {
            String sig = entry.getKey();
            int count = entry.getValue().size();
            String sample = sanitizeLine(entry.getValue().get(0));

            String classification;
            String severity;
            String route;
            String rcaSummary;
            String action;
            boolean cacheHit = false;

            var ruleHit = customRules.findMatch(scope, site, List.of(sig));

            if (ruleHit.isPresent()) {
                var r = ruleHit.get();
                classification = r.category();
                severity = r.severity();
                route = r.route();
                action = r.recommendedAction();
                rcaSummary = "Matched Support Custom Rule (" + r.matchCode() + " / " + r.site() + "): " + action;
                cacheHit = true;
                cacheHits++;
            } else {
                var historyHit = history.lookupAndRecordHit(scope, site, sig);
                if (historyHit.isPresent()) {
                    var h = historyHit.get();
                    classification = h.classification();
                    severity = h.severity();
                    route = h.route();
                    action = h.recommendedAction();
                    rcaSummary = "[CACHE HIT #" + h.hitCount() + "] " + h.rcaSummary();
                    cacheHit = true;
                    cacheHits++;
                } else {
                    var aiHit = (sig.startsWith("APP_ERR_") && gemini != null && gemini.enabled())
                            ? gemini.triageServerLogSnippet(site, sig, sample, count)
                            : Optional.<Map<String, Object>>empty();
                    if (aiHit.isPresent()) {
                        var ai = aiHit.get();
                        classification = String.valueOf(ai.getOrDefault("classification", "AI_CLASSIFIED_ERROR"));
                        severity = String.valueOf(ai.getOrDefault("severity", "MEDIUM")).toUpperCase();
                        route = String.valueOf(ai.getOrDefault("route", "ANALYST_REVIEW")).toUpperCase();
                        rcaSummary = "[GEMINI AI] " + String.valueOf(ai.getOrDefault("rcaSummary", trim(sample, 160)));
                        action = String.valueOf(ai.getOrDefault("recommendedAction", "Review Gemini AI triage recommendation."));
                        history.record(scope, sig, site, classification, severity, route, rcaSummary, action, "GEMINI_AI");
                    } else {
                        var classified = classifyFresh(sig, sample, count, site);
                        classification = classified[0];
                        severity = classified[1];
                        route = classified[2];
                        rcaSummary = classified[3];
                        action = classified[4];
                        history.record(scope, sig, site, classification, severity, route, rcaSummary, action, "LOG_ANALYZER");
                    }
                }
            }

            var iniaCheck = inia.check(site, sig, severity);
            boolean iniaInherited = false;
            if (ruleHit.isEmpty() && severityRank(iniaCheck.recommendedSeverity()) > severityRank(severity)) {
                severity = iniaCheck.recommendedSeverity();
                route = iniaCheck.recommendedRoute();
                iniaInherited = true;
            }
            String iniaNote = iniaCheck.inheritedRule() + " (" + iniaCheck.mode() + "): "
                    + iniaCheck.recommendedSeverity() + (iniaInherited ? " [INHERITED]" : "");
            String ticketTitle = "[" + site + "][" + severity + "] " + sig + " (" + count + "x)";

            if ("CRITICAL".equalsIgnoreCase(severity)) {
                criticalAlerts++;
                if (!dryRun) {
                    alertMail.sendAlert(scope, 800L + Math.abs(sig.hashCode() % 90), "CRITICAL",
                            "[CRITICAL][" + site + " SERVER] " + sig + " (" + count + "x repeated)",
                            "Site: " + site + " (Server Logs)\n"
                                    + "Environment Mode: " + envMode + "\n"
                                    + "Source Origin: " + resolved.origin() + "\n"
                                    + "Investigation: " + investigationId + "\n"
                                    + "Signature: " + sig + "\n"
                                    + "Occurrences: " + count + "\n"
                                    + "Classification: " + classification + "\n"
                                    + "RCA Summary: " + rcaSummary + "\n"
                                    + "INIA Check: " + iniaNote + "\n"
                                    + "Immediate Action: " + action + "\n"
                                    + "Sample Log: " + sample,
                            investigationId);
                }
            }

            jdbc.update("""
                    INSERT INTO lp_server_log_event
                    (scope, site, env_mode, source_origin, signature_key, classification, severity, route,
                     occurrences, cache_hit, inia_note, ticket_title, recommended_action, sample_line, rca_summary,
                     ingested_at, investigation_id)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """, scope.key(), site, envMode, trim(resolved.origin(), 32), trim(sig, 120),
                    trim(classification, 32), trim(severity, 16), trim(route, 32), count, cacheHit,
                    trim(iniaNote, 180), trim(ticketTitle, 180), trim(action, 320),
                    trim(sample, 320), trim(rcaSummary, 320), Timestamp.from(now), trim(investigationId, 64));
            System.out.println("LP_SERVER_LOG | SITE=" + site + " | MODE=" + envMode + " | SRC=" + resolved.origin()
                    + " | INV=" + investigationId + " | SIG=" + sig + " | OCC=" + count
                    + " | SEV=" + severity + " | CACHE_HIT=" + (cacheHit ? "YES" : "NO"));
        }

        // Return only findings created for THIS investigation (never site-wide historical contamination).
        created.addAll(list(scope, site, investigationId));
        return new IngestResult(site, envMode, resolved.origin(), events.size(), grouped.size(), cacheHits,
                criticalAlerts, created, investigationId, parseStatus, truncated);
    }

    static List<String> extractLogEvents(String text) {
        if (text == null || text.isBlank()) return List.of();
        List<String> out = new ArrayList<>();
        StringBuilder pendingStack = new StringBuilder();
        for (String raw : text.lines().toList()) {
            String trimmed = raw.trim();
            if (trimmed.isEmpty()) continue;
            if (trimmed.contains(" INFO  [") || trimmed.contains(" INFO [")
                    || trimmed.contains(" DEBUG [") || trimmed.contains(" DEBUG[")
                    || trimmed.contains(" TRACE [") || trimmed.contains(" TRACE[")) continue;
            if (IGNORED_SUMMARY_LINE.matcher(trimmed).find()) continue;
            if (STACK_FRAME_LINE.matcher(trimmed).find()) {
                // Attach stack context to prior event when present (do not invent standalone events).
                if (!out.isEmpty() && pendingStack.length() < 400) {
                    pendingStack.append(' ').append(trimmed);
                }
                continue;
            }
            if (pendingStack.length() > 0 && !out.isEmpty()) {
                int last = out.size() - 1;
                out.set(last, trim(out.get(last) + pendingStack, 480));
                pendingStack.setLength(0);
            }
            String up = trimmed.toUpperCase(Locale.ROOT);
            boolean actionable = up.contains(" ERROR ") || up.contains(" ERROR [") || up.contains(" ERROR[")
                    || up.contains(" WARN ") || up.contains(" WARN  ") || up.contains(" WARN [") || up.contains(" WARN[")
                    || up.contains(" FATAL ") || up.contains(" FATAL [") || up.contains(" FATAL[")
                    || up.contains("EXCEPTION") || up.contains("ORA-")
                    || up.contains("FP-210023") || up.contains("MSC000001") || up.contains("WFLYCTL0013")
                    || up.contains("UT005023") || up.contains("FINANCE_BRIDGE_503") || up.contains("POOL_EXHAUSTION")
                    || up.contains("VALIDATION_REQUIRED_FIELD")
                    || up.contains("TIMEOUT") || up.contains("TIMED OUT") || up.contains("SOCKETTIMEOUTEXCEPTION");
            if (!actionable) continue;
            out.add(trimmed);
        }
        if (pendingStack.length() > 0 && !out.isEmpty()) {
            int last = out.size() - 1;
            out.set(last, trim(out.get(last) + pendingStack, 480));
        }
        return out;
    }
    private ResolvedLog resolveLog(String site, String envMode, String supplied) {
        if (supplied != null && !supplied.isBlank()) {
            return new ResolvedLog(supplied, "SUPPLIED_UPLOAD");
        }
        // Check real configured drop folder for DEV_WINSCP or UAT_RDP before falling back to replay samples.
        String dropEnvVar = switch (envMode) {
            case "DEV_WINSCP" -> "MADA".equals(site) ? "LP_MADA_WINSCP_DIR" : "LP_PRIMARY_WINSCP_DIR";
            case "UAT_RDP" -> "MADA".equals(site) ? "LP_MADA_UAT_DIR" : "LP_PRIMARY_UAT_DIR";
            default -> null;
        };
        if (dropEnvVar != null) {
            String dirVal = envLookup.apply(dropEnvVar);
            if (dirVal != null && !dirVal.isBlank()) {
                Path dropDir = Path.of(dirVal.trim());
                if (Files.isDirectory(dropDir)) {
                    try (var stream = Files.list(dropDir)) {
                        Optional<Path> latest = stream
                                .filter(Files::isRegularFile)
                                .filter(p -> {
                                    String n = p.getFileName().toString().toLowerCase();
                                    return n.endsWith(".log") || n.contains("server.log");
                                })
                                .max(Comparator.comparingLong(p -> {
                                    try { return Files.getLastModifiedTime(p).toMillis(); } catch (Exception e) { return 0L; }
                                }));
                        if (latest.isPresent()) {
                            return new ResolvedLog(Files.readString(latest.get(), StandardCharsets.UTF_8),
                                    "DROP_FOLDER:" + trim(latest.get().getFileName().toString(), 20));
                        }
                    } catch (Exception ex) {
                        System.err.println("LP_SERVER_LOG_WARN | DROP_FOLDER_ERROR | ENV=" + dropEnvVar
                                + " | DIR=" + dropDir + " | CAUSE=" + ex.getClass().getSimpleName() + ": " + trim(ex.getMessage(), 120));
                    }
                }
            }
        }
        String fileName = "MADA".equals(site) ? "mada-server.log" : "primary-premia.log";
        for (Path candidate : List.of(Path.of("samples", fileName), Path.of("..", "samples", fileName))) {
            if (Files.isRegularFile(candidate)) {
                try {
                    return new ResolvedLog(Files.readString(candidate, StandardCharsets.UTF_8),
                            "REPLAY_FILE:" + fileName);
                } catch (Exception ex) {
                    System.err.println("LP_SERVER_LOG_WARN | REPLAY_FILE_ERROR | FILE=" + candidate
                            + " | CAUSE=" + ex.getClass().getSimpleName() + ": " + trim(ex.getMessage(), 120));
                }
            }
        }
        return new ResolvedLog("MADA".equals(site) ? DEFAULT_MADA_SAMPLE : DEFAULT_PRIMARY_SAMPLE, "EMBEDDED_SAMPLE");
    }

    private static String extractSignature(String line) {
        String upper = line.toUpperCase();
        if (upper.contains("MSC000001") || upper.contains("WFLYCTL0013") || upper.contains("UNSATISFIEDDEPENDENCYEXCEPTION"))
            return "WFLY_DEPLOY_FAILURE";
        if (upper.contains("FINANCE_BRIDGE_503") || (upper.contains("503") && upper.contains("FINANCE")))
            return "FINANCE_BRIDGE_503";
        if (upper.contains("UT005023") || upper.contains("JSONEXCEPTION"))
            return "UT005023_JSON_PAYLOAD";
        if (upper.contains("RATEEXECUTIONDAO") || (upper.contains("FORKJOINPOOL") && upper.contains("NULLPOINTEREXCEPTION")))
            return "RATING_ENGINE_NPE";
        if (upper.contains("WFLYSRV0003") || upper.contains("WFLYEE0007") || upper.contains("WFLYWELD0013"))
            return "WFLY_DEPLOY_WARN";
        if (upper.contains("FP-210023") || upper.contains("FINANCE PERIOD"))
            return "FP-210023";
        if (upper.contains("POOL_EXHAUSTION") || upper.contains("HIKARIPOOL") || upper.contains("CONNECTION IS NOT AVAILABLE"))
            return "POOL_EXHAUSTION";
        if (upper.contains("SOCKETTIMEOUTEXCEPTION") || upper.contains("READ TIMED OUT")
                || (upper.contains("TIMEOUT") && (upper.contains("ERROR") || upper.contains("FATAL") || upper.contains("EXCEPTION"))))
            return "APP_TIMEOUT";
        if (upper.contains("VALIDATION_REQUIRED_FIELD") || upper.contains("MISSING MANDATORY")
                || upper.contains("FIELD IS REQUIRED") || upper.contains("VALIDATION ERROR")
                || upper.contains("VALIDATION FAILED") || upper.contains("OUTSIDE POLICY TERM"))
            return "VALIDATION_REQUIRED_FIELD";
        if (upper.contains("OUTOFMEMORY") || upper.contains("OOM"))
            return "JVM_OOM_ERROR";
        return deriveNovelSignature(line);
    }

    private static String deriveNovelSignature(String line) {
        String normalized = sanitizeLine(line)
                .replaceAll("\\d{4}-\\d{2}-\\d{2}[T\\s]\\d{2}:\\d{2}:\\d{2}[.,]?\\d*", " ")
                .replaceAll("0x[0-9a-fA-F]+", "HEX")
                .replaceAll("#[A-Za-z0-9_-]+", "#ID")
                .replaceAll("\\b\\d+\\b", "N")
                .replaceAll("\\s+", " ")
                .trim()
                .toUpperCase();
        try {
            var md = java.security.MessageDigest.getInstance("SHA-256");
            byte[] dig = md.digest(normalized.getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder(8);
            for (int i = 0; i < 4; i++) hex.append(String.format("%02X", dig[i]));
            return "APP_ERR_" + hex;
        } catch (Exception e) {
            return "APP_ERR_" + Integer.toHexString(normalized.hashCode()).toUpperCase();
        }
    }

    private static int severityRank(String sev) {
        if (sev == null) return 1;
        return switch (sev.trim().toUpperCase()) {
            case "CRITICAL" -> 4;
            case "HIGH" -> 3;
            case "MEDIUM" -> 2;
            case "LOW" -> 1;
            default -> 1;
        };
    }

    private static String extractToken(String text, String regex, String fallback) {
        var m = Pattern.compile(regex).matcher(text == null ? "" : text);
        return m.find() ? m.group(1) : fallback;
    }

    private static String[] classifyFresh(String sig, String sample, int count, String site) {
        return switch (sig) {
            case "WFLY_DEPLOY_FAILURE" -> {
                String bean = extractToken(sample, "bean of type '[^']*\\.([A-Za-z0-9_]+)'", "target Spring/CDI bean");
                yield new String[]{
                        "SERVICE_DEPLOY_CRITICAL", "CRITICAL", "ESCALATE_SUPPORT",
                        "WildFly deployment crash on " + site + " (" + count + "x): service failed to start (" + bean + " dependency unsatisfied).",
                        "Rollback broken WAR deployment or fix missing bean/configuration (" + bean + ") and redeploy."};
            }
            case "UT005023_JSON_PAYLOAD" -> {
                String field = extractToken(sample, "JSONObject\\[\"([^\"]+)\"\\]", "mandatory JSON key");
                yield new String[]{
                        "API_PAYLOAD_VALIDATION", "MEDIUM", "ANALYST_REVIEW",
                        "Repeated Undertow request failure on " + site + " (" + count + "x): JSONException missing field '" + field + "'.",
                        "Validate client request payload schema for field '" + field + "' and add null-safe handling."};
            }
            case "RATING_ENGINE_NPE" -> {
                String loc = extractToken(sample, "([A-Za-z0-9_]+Dao\\.[A-Za-z0-9_]+)", "rating worker thread");
                yield new String[]{
                        "APPLICATION_RUNTIME_ERROR", "HIGH", "ANALYST_REVIEW",
                        "Repeated ForkJoinPool NullPointerException on " + site + " (" + count + "x) in " + loc + ".",
                        "Inspect null input parameter in " + loc + " and guard initialization before processing."};
            }
            case "WFLY_DEPLOY_WARN" -> new String[]{
                    "SERVER_STARTUP_NOISE", "LOW", "KEEP_IN_LOG",
                    "Non-critical WildFly deployment/CDI indexing warning (" + count + "x) — safe to suppress.",
                    "Keep in log; no immediate support action required."};
            case "FINANCE_BRIDGE_503" -> new String[]{
                    "PAYLOAD_CRITICAL_OUTAGE", "CRITICAL", "ESCALATE_SUPPORT",
                    "Payload-driven critical incident on " + site + ": Finance API returned HTTP 503 (" + count
                            + "x), blocking approved policies from reaching Finance.",
                    "Restore Finance API endpoint, verify payload queue, and replay blocked approved policies."};
            case "FP-210023" -> new String[]{
                    "FINANCE_CONTROL", "HIGH", "ANALYST_REVIEW",
                    "Finance Period posting lock detected (" + count + "x) — transactions blocked until period opens.",
                    "Coordinate with Finance Control to open target accounting period and retry batch."};
            case "POOL_EXHAUSTION" -> new String[]{
                    "GENERAL_SERVER_ISSUE", count >= 3 ? "HIGH" : "MEDIUM", "ANALYST_REVIEW",
                    "Database connection pool exhaustion on " + site + " (" + count + "x) causing request timeouts.",
                    "Inspect active DB sessions, kill stuck locks, and review pool sizing."};
            case "APP_TIMEOUT" -> new String[]{
                    "APPLICATION_TIMEOUT", count >= 50 ? "HIGH" : "MEDIUM", "ANALYST_REVIEW",
                    "Repeated application/read timeouts on " + site + " (" + count + "x) — not a finance reconciliation signal.",
                    "Inspect upstream latency, thread pools, and dependency SLAs; do not run unrelated month-end recon."};
            case "VALIDATION_REQUIRED_FIELD" -> new String[]{
                    "REGULAR_VALIDATION", "LOW", "KEEP_IN_LOG",
                    "Regular user/input validation noise (" + count + "x) — no operational outage.",
                    "Suppress alert; keep in log for business quality reporting."};
            default -> new String[]{
                    "GENERAL_ISSUE", "MEDIUM", "ANALYST_REVIEW",
                    "Repeated general application error (" + count + "x) on " + site + ": " + trim(sample, 120),
                    "Assign to L2 support queue for code/config triage."};
        };
    }

    private static String sanitizeLine(String line) {
        if (line == null) return "";
        return line.replaceAll("[A-Za-z]:\\\\[^\\s\"']+", "<SERVER_PATH>")
                .replaceAll("/[A-Za-z]:/[^\\s\"']+", "<SERVER_PATH>");
    }

    private static LogFinding map(java.sql.ResultSet rs) throws java.sql.SQLException {
        String inv = "";
        try {
            inv = rs.getString("investigation_id");
            if (inv == null) inv = "";
        } catch (java.sql.SQLException ignored) {
            inv = "";
        }
        return new LogFinding(
                rs.getLong("id"),
                rs.getString("site"),
                rs.getString("env_mode"),
                rs.getString("source_origin"),
                rs.getString("signature_key"),
                rs.getString("classification"),
                rs.getString("severity"),
                rs.getString("route"),
                rs.getInt("occurrences"),
                rs.getBoolean("cache_hit"),
                rs.getString("inia_note"),
                rs.getString("ticket_title"),
                rs.getString("recommended_action"),
                rs.getString("sample_line"),
                rs.getString("rca_summary"),
                rs.getTimestamp("ingested_at").toInstant(),
                inv);
    }

    private static String trim(String v, int max) {
        if (v == null) return "";
        String t = v.replaceAll("[\\r\\n\\t]+", " ").trim();
        return t.length() > max ? t.substring(0, max) : t;
    }
}
