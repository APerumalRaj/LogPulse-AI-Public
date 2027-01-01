package io.logpulse;

import static io.logpulse.Domain.*;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.file.Path;
import java.time.LocalDateTime;
import java.util.Base64;
import java.util.function.Function;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;

@Configuration
class SourceConfiguration {
    @Bean
    GeminiClient geminiClient(LogSource source, LiveProfileReader live, LiveConsentGuard guard) {
        if (live != null && live.requested()) {
            if (!live.loaded()) return new GeminiClient(null);
            guard.activate(live.runId(), live.alias(), live.expiresUtc(), live.maxProviderCalls());
            return GeminiClient.configured(source.scope().mode(), live.settings(), guard);
        }
        return GeminiClient.configured(source.scope().mode(), System::getenv, null);
    }

    @Bean
    ModelProvider modelProvider(LogSource source, GeminiClient gemini, LiveProfileReader live) {
        if (live != null && live.requested()) {
            if (!live.loaded()) return ModelProvider.disabled();
            return ModelProvider.configured(source.scope().mode(), gemini, live.settings());
        }
        return ModelProvider.configured(source.scope().mode(), gemini, System::getenv);
    }

    @Bean
    LogSource logSource(@Value("${logpulse.mode}") Mode mode, ObjectMapper mapper, JdbcTemplate jdbc,
                        LiveProfileReader live, LiveConsentGuard guard) {
        return switch (mode) {
            case HISTORICAL -> new HistoricalSource(mapper);
            case SYNTHETIC -> {
                String site = System.getenv("LP_SYNTHETIC_SITE");
                if ("BLIND".equals(site)) {
                    String feed = System.getenv("LP_BLIND_FEED_DIR");
                    if (feed == null || feed.isBlank()) {
                        yield new Disabled(new Scope(Mode.SYNTHETIC, "TEST", "LAB_BLIND"),
                                "Synthetic feed directory is not configured.");
                    }
                    var blind = new BlindInboxSource(Path.of(feed), Boolean.parseBoolean(System.getenv("LP_BLIND_RESUME")));
                    blind.bindStore(jdbc);
                    yield blind;
                }
                yield new SyntheticSource("BETA".equals(site) || "TRIAGE".equals(site) || "GL01".equals(site) ? site : "ALPHA");
            }
            case CONNECTED -> {
                if (live != null && live.requested()) {
                    if (!live.loaded()) {
                        yield new Disabled(new Scope(Mode.CONNECTED, "DEV", live.alias().isBlank() ? "NONE" : live.alias()),
                                "Protected live profile blocked (" + live.blockedReason() + ").");
                    }
                    guard.activate(live.runId(), live.alias(), live.expiresUtc(), live.maxProviderCalls());
                    LogSource src = connected(live.settings());
                    if (src instanceof OracleSource oracle) oracle.consentGate(guard::checkConsentActive);
                    yield src;
                }
                yield connected(System::getenv);
            }
        };
    }

    record Disabled(Scope scope, String reason, String diagnostic) implements LogSource {
        Disabled(Scope scope, String reason) { this(scope, reason, null); }
        @Override public boolean scheduled() { return false; }
        @Override public Batch read(LocalDateTime checkpoint) { return Batch.unavailable(reason); }
    }

    // Read only explicitly named process settings. No application file or login discovery.
    static LogSource connected(Function<String, String> settings) {
        String configuredMode = settings.apply("LP_MODE");
        if (configuredMode != null && !configuredMode.isBlank() && !"CONNECTED".equals(configuredMode)) {
            return new Disabled(new Scope(Mode.CONNECTED, "UNVERIFIED", "NONE"),
                    "Connected monitor mode is required.",
                    ProbeDiagnostic.failure(ProbeDiagnostic.Stage.PROFILE, ProbeDiagnostic.Reason.MODE,
                            ProbeDiagnostic.Field.LP_MODE, ProbeDiagnostic.OpenAttempted.NO));
        }
        String env = settings.apply("LP_ENVIRONMENT");
        if (env == null || env.isBlank()) {
            return new Disabled(new Scope(Mode.CONNECTED, "UNVERIFIED", "NONE"),
                    "A confirmed DEV or UAT environment and masked site alias are required.",
                    ProbeDiagnostic.failure(ProbeDiagnostic.Stage.PROFILE, ProbeDiagnostic.Reason.MISSING_SETTING,
                            ProbeDiagnostic.Field.LP_ENVIRONMENT, ProbeDiagnostic.OpenAttempted.NO));
        }
        if (!("DEV".equals(env) || "UAT".equals(env))) {
            return new Disabled(new Scope(Mode.CONNECTED, "UNVERIFIED", "NONE"),
                    "A confirmed DEV or UAT environment and masked site alias are required.",
                    ProbeDiagnostic.failure(ProbeDiagnostic.Stage.PROFILE, ProbeDiagnostic.Reason.INVALID_SETTING,
                            ProbeDiagnostic.Field.LP_ENVIRONMENT, ProbeDiagnostic.OpenAttempted.NO));
        }
        String site = settings.apply("LP_SITE_ALIAS");
        if (site == null || site.isBlank()) {
            return new Disabled(new Scope(Mode.CONNECTED, "UNVERIFIED", "NONE"),
                    "A confirmed DEV or UAT environment and masked site alias are required.",
                    ProbeDiagnostic.failure(ProbeDiagnostic.Stage.PROFILE, ProbeDiagnostic.Reason.MISSING_SETTING,
                            ProbeDiagnostic.Field.LP_SITE_ALIAS, ProbeDiagnostic.OpenAttempted.NO));
        }
        if (!site.matches("[A-Z][A-Z0-9_-]{0,31}")) {
            return new Disabled(new Scope(Mode.CONNECTED, "UNVERIFIED", "NONE"),
                    "A confirmed DEV or UAT environment and masked site alias are required.",
                    ProbeDiagnostic.failure(ProbeDiagnostic.Stage.PROFILE, ProbeDiagnostic.Reason.INVALID_SETTING,
                            ProbeDiagnostic.Field.LP_SITE_ALIAS, ProbeDiagnostic.OpenAttempted.NO));
        }
        Scope scope = new Scope(Mode.CONNECTED, env, site);
        if (!Boolean.parseBoolean(settings.apply("LP_ORACLE_APPROVED"))) {
            return new Disabled(scope, "Awaiting read-only target, Oracle 12.2 driver and source clock approval.",
                    ProbeDiagnostic.failure(ProbeDiagnostic.Stage.PROFILE, ProbeDiagnostic.Reason.APPROVAL_MISSING,
                            ProbeDiagnostic.Field.LP_ORACLE_APPROVED, ProbeDiagnostic.OpenAttempted.NO));
        }
        if (!Boolean.parseBoolean(settings.apply("LP_CLOCK_CONFIRMED"))) {
            return new Disabled(scope, "Awaiting read-only target, Oracle 12.2 driver and source clock approval.",
                    ProbeDiagnostic.failure(ProbeDiagnostic.Stage.PROFILE, ProbeDiagnostic.Reason.CLOCK_UNCONFIRMED,
                            ProbeDiagnostic.Field.LP_CLOCK_CONFIRMED, ProbeDiagnostic.OpenAttempted.NO));
        }
        try {
            OracleTarget profile = new OracleTarget(settings);
            String password = settings.apply("LP_ORACLE_PASSWORD");
            if (password == null || password.isBlank())
                return new Disabled(scope, "Use the private console launcher to enter monitor credentials, then restart.",
                        ProbeDiagnostic.failure(ProbeDiagnostic.Stage.PROFILE, ProbeDiagnostic.Reason.MISSING_SETTING,
                                ProbeDiagnostic.Field.LP_ORACLE_PASSWORD, ProbeDiagnostic.OpenAttempted.NO));
            String encoded = settings.apply("LP_FINGERPRINT_KEY");
            if (encoded == null || encoded.isBlank())
                return new Disabled(scope, "The stable local masking key is unavailable.",
                        ProbeDiagnostic.failure(ProbeDiagnostic.Stage.PROFILE, ProbeDiagnostic.Reason.MISSING_SETTING,
                                ProbeDiagnostic.Field.LP_FINGERPRINT_KEY, ProbeDiagnostic.OpenAttempted.NO));
            byte[] key = Base64.getDecoder().decode(encoded);
            if (key.length < 32) return new Disabled(scope, "The stable local masking key is unavailable.",
                    ProbeDiagnostic.failure(ProbeDiagnostic.Stage.PROFILE, ProbeDiagnostic.Reason.FINGERPRINT_BINDING,
                            ProbeDiagnostic.Field.LP_FINGERPRINT_KEY, ProbeDiagnostic.OpenAttempted.NO));
            return OracleSource.thin(scope, key, profile, password,
                    Boolean.parseBoolean(settings.apply("LP_ORACLE_POLLING_APPROVED")));
        } catch (OracleTarget.Refusal refusal) {
            return new Disabled(scope, refusal.getMessage(),
                    ProbeDiagnostic.failure(ProbeDiagnostic.parseStage(refusal.stage()),
                            ProbeDiagnostic.parseReason(refusal.reason()),
                            ProbeDiagnostic.parseField(refusal.field()),
                            refusal.getCause(), ProbeDiagnostic.OpenAttempted.NO));
        } catch (IllegalArgumentException ex) {
            return new Disabled(scope, "Check the private masking key.",
                    ProbeDiagnostic.failure(ProbeDiagnostic.Stage.PROFILE, ProbeDiagnostic.Reason.FINGERPRINT_BINDING,
                            ProbeDiagnostic.Field.LP_FINGERPRINT_KEY, ProbeDiagnostic.OpenAttempted.NO));
        }
    }
}
