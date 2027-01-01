package io.logpulse;

import static logpulse.triage.Triage.*;

import java.util.Set;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

@Component
final class TriageRules {
    private static final Set<Signal> VALIDATIONS = Set.of(Signal.REQUIRED_FIELD, Signal.INVALID_INPUT,
            Signal.SUM_INSURED_LIMIT, Signal.PLACEMENT_LIMIT);
    record Policy(String version, Severity floor, boolean attention, boolean validation) {}
    private record Rule(String layer, String signal, int version, Severity floor, boolean expected, boolean attention) {}
    private final JdbcTemplate jdbc;

    TriageRules(JdbcTemplate jdbc) { this.jdbc = jdbc; }

    Policy effective(Domain.Scope scope, Facts facts) {
        boolean placement = facts.operation() == Operation.FAC_APPROVAL || facts.signals().contains(Signal.PLACEMENT_LIMIT);
        Rule rule = jdbc.query("""
                SELECT rule_layer,signal_tag,rule_version,min_priority,expected_validation,attention_required
                FROM lp_triage_rule WHERE reviewed AND operation_code=? AND (
                    (rule_layer='SITE' AND owner_key=?) OR (rule_layer='PROJECT' AND owner_key=?) OR
                    (rule_layer='PRODUCT' AND owner_key=?) OR (rule_layer='GLOBAL' AND owner_key='*'))
                ORDER BY CASE rule_layer WHEN 'SITE' THEN 1 WHEN 'PROJECT' THEN 2 WHEN 'PRODUCT' THEN 3 ELSE 4 END,
                         CASE WHEN signal_tag='*' THEN 1 ELSE 0 END,
                         CASE min_priority WHEN 'CRITICAL' THEN 1 WHEN 'HIGH' THEN 2 WHEN 'MEDIUM' THEN 3 ELSE 4 END,
                         signal_tag
                """, (rs, n) -> new Rule(rs.getString(1), rs.getString(2), rs.getInt(3), Severity.valueOf(rs.getString(4)),
                rs.getBoolean(5), rs.getBoolean(6)), facts.operation().name(), scope.key(),
                facts.operation() == Operation.FINANCIAL_POSTING ? "FINANCE" : Domain.PROJECT, Domain.PRODUCT)
                .stream().filter(r -> !placement || "SITE".equals(r.layer))
                .filter(r -> "*".equals(r.signal) || facts.signals().stream().anyMatch(s -> s.name().equals(r.signal)))
                .findFirst().orElse(null);

        boolean high = switch (facts.operation()) {
            case DOCUMENT_PRINT, REPORT, MONTH_END -> true;
            default -> facts.events() > 1 && facts.signals().contains(Signal.JAVA_EXCEPTION);
        };
        Severity floor = rule == null ? Severity.UNASSESSED : rule.floor;
        if (high && floor.ordinal() < Severity.HIGH.ordinal()) floor = Severity.HIGH;
        if (facts.finance() && floor == Severity.UNASSESSED) floor = Severity.MEDIUM;
        boolean validation = rule != null && rule.expected && facts.operation() != Operation.OTHER
                && facts.signals().size() == 1 && VALIDATIONS.containsAll(facts.signals()) && !"*".equals(rule.signal);
        boolean attention = facts.events() > 1 || high || facts.operation() == Operation.FINANCIAL_POSTING
                || (rule != null && rule.attention);
        // V3 tightens unmapped advice only. Do not re-run unrelated V2 investigations on upgrade.
        String version = (facts.unmapped() ? "V3:" : "V2:")
                + (rule == null ? "DEFAULT" : rule.layer + ":" + rule.signal + ":" + rule.version);
        return new Policy(version, floor, attention, validation);
    }
}
