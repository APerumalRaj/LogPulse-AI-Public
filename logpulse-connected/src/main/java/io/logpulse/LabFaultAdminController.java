package io.logpulse;

import com.zaxxer.hikari.HikariDataSource;
import java.sql.Connection;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;
import javax.sql.DataSource;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

/**
 * Fault injection for the disposable lab. Requires LP_LAB_ADMIN_TOKEN.
 * Ground truth never appears on /api/lab measurement endpoints.
 */
@RestController
@RequestMapping("/lab-admin")
class LabFaultAdminController {
    private final DataSource dataSource;
    private final String mode;
    private final String adminToken;

    LabFaultAdminController(
            DataSource dataSource,
            @Value("${logpulse.mode:HISTORICAL}") String mode,
            @Value("${logpulse.lab-admin-token:}") String adminToken) {
        this.dataSource = dataSource;
        this.mode = mode == null ? "HISTORICAL" : mode;
        this.adminToken = adminToken == null ? "" : adminToken;
    }

    private void authorize(String token) {
        if (!"SYNTHETIC".equalsIgnoreCase(mode) && !"LAB".equalsIgnoreCase(mode)) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        }
        String expected = adminToken.isBlank() ? System.getenv().getOrDefault("LP_LAB_ADMIN_TOKEN", "") : adminToken;
        if (expected.isBlank() || token == null || !expected.equals(token)) {
            throw new ResponseStatusException(HttpStatus.UNAUTHORIZED, "lab admin token required");
        }
    }

    public record FaultRequest(
            Boolean dbUnavailable,
            Integer holdConnections,
            Long sqlBlockMs,
            Long dependencyDelayMs,
            Boolean lockContention,
            Boolean resourcePressure,
            Boolean clear) {}

    @PostMapping("/fault")
    public Map<String, Object> fault(
            @RequestHeader(value = "X-Lab-Admin-Token", required = false) String token,
            @RequestBody(required = false) FaultRequest body) throws Exception {
        authorize(token);
        if (body == null) body = new FaultRequest(null, null, null, null, null, null, null);

        if (Boolean.TRUE.equals(body.clear())) {
            clearFaults();
        }
        if (body.dbUnavailable() != null) {
            if (body.dbUnavailable()) LabDiagnosticsController.enableBrokenJdbc();
            else LabDiagnosticsController.clearBrokenJdbc();
        }
        if (body.sqlBlockMs() != null) {
            LabDiagnosticsController.sqlBlockMs.set(Math.max(0, body.sqlBlockMs()));
        }
        if (body.lockContention() != null) {
            LabDiagnosticsController.lockContention.set(body.lockContention());
        }
        if (body.dependencyDelayMs() != null) {
            LabDependencyStub.ensureStarted();
            LabDependencyStub.setDelayMs(Math.max(0, body.dependencyDelayMs()));
        }
        if (body.resourcePressure() != null) {
            LabDiagnosticsController.applyPressure(body.resourcePressure());
        }
        if (body.holdConnections() != null && body.holdConnections() > 0) {
            holdPool(body.holdConnections());
        }

        return groundTruth();
    }

    @GetMapping("/ground-truth")
    public Map<String, Object> groundTruthEndpoint(
            @RequestHeader(value = "X-Lab-Admin-Token", required = false) String token) throws Exception {
        authorize(token);
        return groundTruth();
    }

    @PostMapping("/reset")
    public Map<String, Object> reset(@RequestHeader(value = "X-Lab-Admin-Token", required = false) String token)
            throws Exception {
        authorize(token);
        clearFaults();
        return groundTruth();
    }

    private void holdPool(int n) throws Exception {
        if (!(dataSource instanceof HikariDataSource hikari)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Hikari required");
        }
        int max = hikari.getMaximumPoolSize();
        int target = Math.min(n, max);
        for (int i = 0; i < target; i++) {
            Connection c = hikari.getConnection();
            synchronized (LabDiagnosticsController.retained) {
                LabDiagnosticsController.retained.add(c);
            }
            LabDiagnosticsController.poolHolders.incrementAndGet();
        }
    }

    private void clearFaults() throws Exception {
        LabDiagnosticsController.clearBrokenJdbc();
        LabDiagnosticsController.sqlBlockMs.set(0);
        LabDiagnosticsController.lockContention.set(false);
        LabDiagnosticsController.applyPressure(false);
        LabDiagnosticsController.poolHolders.set(0);
        LabDependencyStub.setDelayMs(0);
        synchronized (LabDiagnosticsController.retained) {
            for (Connection c : LabDiagnosticsController.retained) {
                try {
                    c.close();
                } catch (Exception ignored) {
                }
            }
            LabDiagnosticsController.retained.clear();
        }
    }

    private Map<String, Object> groundTruth() throws Exception {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("timestamp", Instant.now().toString());
        out.put("dbUnavailable", LabDiagnosticsController.useBrokenJdbc.get());
        out.put("heldConnections", LabDiagnosticsController.retained.size());
        out.put("sqlBlockMs", LabDiagnosticsController.sqlBlockMs.get());
        out.put("lockContention", LabDiagnosticsController.lockContention.get());
        out.put("dependencyDelayMs", LabDependencyStub.getDelayMs());
        out.put("dependencyUrl", LabDependencyStub.healthUrl());
        out.put("resourcePressure", LabDiagnosticsController.resourcePressure.get());
        out.put("note", "Ground truth for evaluators only — not exposed to investigation agent");
        return out;
    }
}
