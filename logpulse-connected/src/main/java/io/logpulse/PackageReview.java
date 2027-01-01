package io.logpulse;

import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.function.Consumer;
import logpulse.triage.Triage.Finding;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

@Component
final class PackageReview {
    record Baseline(String scope, String owner, String release, String edition, String deployment,
                    String sha256, String meaning, boolean signedOff) {
        boolean finance() { return "FP-210023_REVIEWED_GROUP_COMPARISON".equals(meaning); }
    }

    private static final Duration TTL = Duration.ofMinutes(10);
    private final LogSource source;
    private final Path file;
    private final Clock clock;
    private final boolean approved;
    private final String owner, release, edition, deployment;
    private Baseline cached;
    private Instant expires;

    PackageReview(LogSource source, Clock clock, @Value("${logpulse.state-dir:./private}") Path state,
                  @Value("${LP_PACKAGE_REVIEWED:false}") boolean approved,
                  @Value("${LP_ORACLE_SCHEMA:}") String owner, @Value("${LP_RELEASE:}") String release,
                  @Value("${LP_EDITION:}") String edition, @Value("${LP_DEPLOYMENT:}") String deployment) {
        this.source = source;
        this.clock = clock;
        file = state.resolve("package-baseline.json");
        this.approved = approved;
        this.owner = owner;
        this.release = release;
        this.edition = edition;
        this.deployment = deployment;
    }

    Baseline baseline() {
        return baseline(false);
    }

    Baseline baseline(boolean finance) {
        if (!approved || !(source instanceof OracleSource) || owner.isBlank() || release.isBlank()
                || edition.isBlank() || deployment.isBlank()) return null;
        Baseline b = ReviewedInput.read(finance ? file.resolveSibling("gl-package-baseline.json") : file, Baseline.class);
        if (b == null || !b.signedOff || !source.scope().key().equals(b.scope) || !owner.equals(b.owner)
                || !release.equals(b.release) || !edition.equals(b.edition) || !deployment.equals(b.deployment)
                || !(finance ? b.finance() : "20039015_ZERO_MATCHING_PREMIUM_DETAILS".equals(b.meaning))
                || b.sha256 == null || !b.sha256.matches("[0-9a-fA-F]{64}")) return null;
        return b;
    }

    Finding inspect(Baseline expected) { return inspect(expected, ignored -> {}); }

    // A cache hit inherits the original deadline. Neither reads of history nor edits can renew it.
    synchronized Finding inspect(Baseline expected, Consumer<Instant> validUntil) {
        if (expected == null || !expected.equals(baseline(expected.finance()))) {
            cached = null;
            return Finding.CHECK_UNAVAILABLE;
        }
        if (expected.equals(cached) && clock.instant().isBefore(expires)) {
            validUntil.accept(expires);
            return Finding.RULE_MATCHES_REVIEWED_ZERO_BRANCH;
        }
        cached = null;
        Finding finding = ((OracleSource) source).inspectPackage(expected);
        expires = clock.instant().plus(TTL);
        validUntil.accept(expires);
        if (finding == Finding.RULE_MATCHES_REVIEWED_ZERO_BRANCH) {
            cached = expected;
        }
        return finding;
    }
}
