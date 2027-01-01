package io.logpulse;

import static org.assertj.core.api.Assertions.assertThat;

import io.logpulse.Domain.Mode;
import io.logpulse.Domain.Scope;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import javax.sql.DataSource;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;

class CustomRuleAndAlertMailTest {
    private static final Clock FIXED = Clock.fixed(Instant.parse("2026-12-19T08:00:00Z"), ZoneOffset.UTC);
    private static final Scope SCOPE = new SyntheticSource("TEST").scope();

    private JdbcTemplate newDb(@TempDir Path dir, String name) {
        JdbcDataSource ds = new JdbcDataSource();
        ds.setURL("jdbc:h2:file:" + dir.resolve(name).toAbsolutePath() + ";MODE=PostgreSQL");
        ds.setUser("sa");
        ds.setPassword("");
        new ResourceDatabasePopulator(new ClassPathResource("schema.sql")).execute((DataSource) ds);
        return new JdbcTemplate(ds);
    }

    @Test
    void customRuleUpsertMatchUpdateAndDelete(@TempDir Path dir) {
        JdbcTemplate jdbc = newDb(dir, "rules");
        CustomRuleService svc = new CustomRuleService(jdbc, FIXED);

        var created = svc.upsert(SCOPE, new CustomRuleService.RuleRequest(
                "FP-210023", "FINANCE_CONTROL", "CRITICAL", "ESCALATE_SUPPORT",
                "Open Finance Period immediately", "SUPPORT_CUSTOM"));
        assertThat(created.matchCode()).isEqualTo("FP-210023");
        assertThat(created.severity()).isEqualTo("CRITICAL");
        assertThat(svc.findMatch(SCOPE, List.of("ORA-00001", "FP-210023"))).isPresent();

        // Rollback severity back to HIGH via upsert
        var rolledBack = svc.upsert(SCOPE, new CustomRuleService.RuleRequest(
                "FP-210023", "FINANCE_CONTROL", "HIGH", "ANALYST_REVIEW",
                "Review with Finance Control", "SUPPORT_CUSTOM"));
        assertThat(rolledBack.severity()).isEqualTo("HIGH");
        assertThat(svc.list(SCOPE)).hasSize(1);

        assertThat(svc.delete(SCOPE, rolledBack.id())).isTrue();
        assertThat(svc.list(SCOPE)).isEmpty();
    }

    @Test
    void alertMailMultiRecipientOutboxAndDispatchHistory(@TempDir Path dir) throws Exception {
        JdbcTemplate jdbc = newDb(dir, "mail");
        Path outbox = dir.resolve("outbox");
        Path cfg = dir.resolve("mail.properties");
        Files.writeString(cfg, "mail.from=alerts@example.com\nmail.to=a@example.com, b@example.com, judge@example.com\n");

        AlertMailService mail = new AlertMailService(
                jdbc, FIXED, "", "", 587, "", "", true,
                "noreply@localhost", "fallback@localhost", outbox.toString(), cfg.toString());

        var d = mail.sendAlert(SCOPE, 6L, "CRITICAL", "[CRITICAL] LP-6 Finance Period",
                "Incident: LP-6\nSeverity: CRITICAL\nAction: Open Finance Period");

        assertThat(d.mode()).isEqualTo("LOCAL_OUTBOX");
        assertThat(d.status()).isEqualTo("QUEUED_EML");
        assertThat(d.recipient()).contains("a@example.com", "b@example.com", "judge@example.com");
        assertThat(mail.history(SCOPE)).hasSize(1);
        assertThat(Files.list(outbox).count()).isEqualTo(1);
    }
}
