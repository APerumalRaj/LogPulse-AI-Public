package io.logpulse;

import java.util.List;
import java.util.Map;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/api")
class AlertMailController {
    private final Domain.Scope scope;
    private final IncidentQuery query;
    private final InvestigationView investigation;
    private final NotificationService notifications;
    private final AlertMailService mail;

    AlertMailController(LogSource source, IncidentQuery query, InvestigationView investigation,
                        NotificationService notifications, AlertMailService mail) {
        this.scope = source.scope();
        this.query = query;
        this.investigation = investigation;
        this.notifications = notifications;
        this.mail = mail;
    }

    @GetMapping("/mail/history")
    public Object history(
            @RequestParam(required = false) String investigationId,
            @RequestParam(required = false, defaultValue = "false") boolean includeHistorical) {
        if (investigationId != null && !investigationId.isBlank()) {
            var current = mail.history(scope, investigationId);
            if (!includeHistorical) return current;
            var historical = mail.history(scope).stream()
                    .filter(d -> d.investigationId() == null || d.investigationId().isBlank()
                            || !investigationId.equals(d.investigationId()))
                    .map(d -> Map.<String, Object>of(
                            "scope", "historical",
                            "id", d.id(),
                            "severity", d.severity(),
                            "subject", d.subject(),
                            "investigationId", d.investigationId() == null ? "" : d.investigationId()))
                    .toList();
            return Map.of(
                    "current", current,
                    "historical", historical,
                    "note", "Historical mail is labeled and must not be treated as evidence for the current investigation.");
        }
        return mail.history(scope);
    }

    @PostMapping("/incidents/{id}/alert-mail")
    public AlertMailService.Dispatch send(@PathVariable long id) {
        Domain.Incident incident = query.incident(scope, id)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
        InvestigationView.Panel panel = investigation.panel(incident, null, null);
        NotificationService.Preview preview = notifications.preview(scope, incident, panel);
        String severity = panel.assessment() != null && panel.assessment().result() != null
                ? panel.assessment().result().severity().name() : "UNASSESSED";
        return mail.sendAlert(scope, id, severity, preview.subject(), preview.body());
    }
}
