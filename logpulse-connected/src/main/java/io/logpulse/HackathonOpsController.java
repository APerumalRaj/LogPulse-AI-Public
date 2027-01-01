package io.logpulse;

import io.logpulse.Domain.Scope;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api")
class HackathonOpsController {
    record HealthView(String status, String scope, String mode, String site,
                      boolean iniaLiveConfigured, String iniaMode,
                      int customRules, int historyEntries, int reconRuns,
                      int madaFindings, int mailDispatches, Instant checkedAt) {}

    record ReconView(List<DbReconService.ReconQuery> catalog, List<DbReconService.ReconRun> runs) {}
    record IniaCheckRequest(String site, String signature, String currentSeverity) {}

    private final Scope scope;
    private final RcaHistoryService history;
    private final DbReconService recon;
    private final ServerLogService serverLogs;
    private final IniaAdvisor inia;
    private final CustomRuleService rules;
    private final AlertMailService mail;

    HackathonOpsController(LogSource source, RcaHistoryService history, DbReconService recon,
                           ServerLogService serverLogs, IniaAdvisor inia,
                           CustomRuleService rules, AlertMailService mail) {
        this.scope = source.scope();
        this.history = history;
        this.recon = recon;
        this.serverLogs = serverLogs;
        this.inia = inia;
        this.rules = rules;
        this.mail = mail;
    }

    @GetMapping("/health")
    public HealthView health() {
        var iniaStatus = inia.status();
        return new HealthView(
                "UP",
                scope.key(),
                scope.mode().name(),
                scope.site(),
                iniaStatus.liveConfigured(),
                iniaStatus.mode(),
                rules.list(scope).size(),
                history.list(scope).size(),
                recon.recent(scope).size(),
                serverLogs.list(scope, "MADA").size(),
                mail.history(scope).size(),
                Instant.now());
    }

    @GetMapping("/history")
    public List<RcaHistoryService.Entry> history() {
        return history.list(scope);
    }

    @GetMapping("/recon")
    public ReconView recon() {
        return new ReconView(recon.catalog(), recon.recent(scope));
    }

    @PostMapping("/recon/run")
    public DbReconService.ReconRun runRecon(@RequestBody(required = false) DbReconService.RunRequest req) {
        return recon.run(scope, req);
    }

    @GetMapping("/sites/{site}/logs")
    public Object siteLogs(
            @PathVariable String site,
            @RequestParam(required = false) String investigationId,
            @RequestParam(required = false, defaultValue = "false") boolean includeHistorical) {
        if (investigationId != null && !investigationId.isBlank()) {
            var current = serverLogs.list(scope, site, investigationId);
            if (!includeHistorical) return current;
            var historical = serverLogs.list(scope, site).stream()
                    .filter(f -> f.investigationId() == null || f.investigationId().isBlank()
                            || !investigationId.equals(f.investigationId()))
                    .map(f -> Map.<String, Object>of(
                            "scope", "historical",
                            "id", f.id(),
                            "signatureKey", f.signatureKey(),
                            "severity", f.severity(),
                            "investigationId", f.investigationId() == null ? "" : f.investigationId(),
                            "ticketTitle", f.ticketTitle() == null ? "" : f.ticketTitle()))
                    .toList();
            return Map.of(
                    "current", current,
                    "historical", historical,
                    "note", "Historical findings are labeled and must not be treated as newly discovered evidence.");
        }
        return serverLogs.list(scope, site);
    }

    @PostMapping("/sites/{site}/ingest")
    public ServerLogService.IngestResult ingestSite(
            @PathVariable String site,
            @RequestBody(required = false) ServerLogService.IngestRequest req) {
        return serverLogs.ingest(scope, site, req);
    }

    @GetMapping("/inia/status")
    public IniaAdvisor.Status iniaStatus() {
        return inia.status();
    }

    @PostMapping("/inia/check")
    public IniaAdvisor.Decision iniaCheck(@RequestBody(required = false) IniaCheckRequest req) {
        if (req == null) return inia.check("PRIMARY", "FP-210023", "HIGH");
        return inia.check(req.site(), req.signature(), req.currentSeverity());
    }

    @GetMapping("/sites/summary")
    public Map<String, Object> sitesSummary() {
        var mada = serverLogs.list(scope, "MADA");
        var primary = serverLogs.list(scope, "PRIMARY");
        long lowAndMed = mada.stream().filter(f -> !"CRITICAL".equals(f.severity()) && !"HIGH".equals(f.severity())).count()
                + primary.stream().filter(f -> !"CRITICAL".equals(f.severity()) && !"HIGH".equals(f.severity())).count();
        long critical = mada.stream().filter(f -> "CRITICAL".equals(f.severity())).count()
                + primary.stream().filter(f -> "CRITICAL".equals(f.severity())).count();
        long cacheHits = mada.stream().filter(ServerLogService.LogFinding::cacheHit).count()
                + primary.stream().filter(ServerLogService.LogFinding::cacheHit).count();
        return Map.of(
                "primarySite", Map.of("name", "PRIMARY (PREMIA DB + App Logs)", "mode", scope.mode().name(), "findings", primary.size()),
                "secondSite", Map.of("name", "MADA (Server Logs Only)", "envModes", List.of("DEV_WINSCP", "UAT_RDP", "DEMO_REPLAY"), "findings", mada.size()),
                "routingSummary", Map.of("uiQueueUnderHigh", lowAndMed, "criticalEmailAlerts", critical, "historyCacheHits", cacheHits),
                "reconRuns", recon.recent(scope).size(),
                "inia", inia.status());
    }
}
