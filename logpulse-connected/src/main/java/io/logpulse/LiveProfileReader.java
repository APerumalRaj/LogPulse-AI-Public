package io.logpulse;

import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.jna.platform.win32.Crypt32Util;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.security.DigestOutputStream;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.*;
import java.util.function.Function;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/**
 * Trusted in-process Windows DPAPI reader for LP_LIVE_MONITOR_V1 protected profiles.
 * Active ONLY when --logpulse.live.alias is supplied (preserving legacy interactive startup untouched).
 * Validates path safety, demo.env SHA-256 + Quick DPAPI cross-check, pinned driver + orai18n digests,
 * strict JSON schema (no BOM, no duplicate keys), expiry (<= 8h), cycle/call caps, and Base64 fingerprint.
 * Keeps decrypted secrets strictly in private in-process memory; never logs, writes, or exposes them.
 */
@Component
final class LiveProfileReader {
    static final Set<String> ALLOWED_ALIASES = Set.of("DEV_DEMO_02", "DEV_DEMO_03");
    static final String APPROVED_ORAI18N_SHA256 =
            "df1dd69b92bb52d228b059aeb3dc148a1996a7ca2161c0a712d42de94f87dbee";
    private static final long MAX_DPAPI_BYTES = 32_768L;
    private static final long MAX_WINDOW_SECONDS = 8L * 3600L;
    private static final List<String> QUICK_FIELDS = List.of(
            "LP_ENVIRONMENT", "LP_SITE_ALIAS", "LP_ORACLE_URL", "LP_ORACLE_DB", "LP_ORACLE_SERVICE",
            "LP_ORACLE_PDB", "LP_ORACLE_SCHEMA", "LP_ORACLE_OWNER", "LP_RELEASE", "LP_EDITION",
            "LP_DEPLOYMENT", "LP_ORACLE_JAR", "LP_ORACLE_JAR_SHA256");
    private static final ObjectMapper STRICT = new ObjectMapper()
            .enable(DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY, DeserializationFeature.FAIL_ON_TRAILING_TOKENS);

    private final boolean requested;
    private final boolean loaded;
    private final String alias;
    private final String runId;
    private final long expiresUtc;
    private final int maxCycles;
    private final int maxProviderCalls;
    private final String modelId;
    private final String blockedReason;
    private final Map<String, String> privateSettings;

    LiveProfileReader(@Value("${logpulse.live.alias:}") String liveAlias) {
        if (liveAlias == null || liveAlias.isBlank()) {
            this.requested = false;
            this.loaded = false;
            this.alias = "";
            this.runId = "";
            this.expiresUtc = 0L;
            this.maxCycles = 0;
            this.maxProviderCalls = 0;
            this.modelId = "";
            this.blockedReason = null;
            this.privateSettings = Map.of();
            return;
        }
        this.requested = true;
        String chosen = liveAlias.trim().toUpperCase(Locale.ROOT);
        this.alias = chosen;
        Map<String, String> parsed = null;
        String rId = "";
        long exp = 0L;
        int cycles = 0;
        int calls = 0;
        String model = "";
        String fail = null;
        String stage = "INIT";
        try {
            if (!System.getProperty("os.name", "").startsWith("Windows")) throw new Failure("WINDOWS_REQUIRED");
            if (!ALLOWED_ALIASES.contains(chosen)) throw new Failure("DISALLOWED_ALIAS");
            String localAppData = System.getenv("LOCALAPPDATA");
            if (localAppData == null || localAppData.isBlank()) throw new Failure("LOCALAPPDATA_MISSING");

            stage = "QUICK_DIR";
            Path quickRoot = Path.of(localAppData, "LogPulseQuick");
            verifyDirectory(quickRoot, "QUICK_DIR_INVALID");
            stage = "DEMO_ENV";
            Path demoEnvPath = quickRoot.resolve("demo.env");
            verifyRegularFile(demoEnvPath, MAX_DPAPI_BYTES, "DEMO_ENV_INVALID");
            byte[] demoEnvRaw = Files.readAllBytes(demoEnvPath);
            String actualProfileSha = sha256Hex(demoEnvRaw);
            Map<String, String> demoFields = parseDemoEnv(new String(demoEnvRaw, StandardCharsets.UTF_8));

            // Cross-check demo.env against Quick v3 DPAPI record if present
            stage = "QUICK_DPAPI";
            Path quickDpapi = quickRoot.resolve("monitor-v1.dpapi");
            verifyRegularFile(quickDpapi, MAX_DPAPI_BYTES, "QUICK_DPAPI_MISSING");
            verifyQuickCrossCheck(quickDpapi, demoFields);

            // Verify pinned Oracle Thin driver & orai18n companion JAR locally
            stage = "DRIVER_PIN";
            verifyDriverAndI18n(demoFields.get("LP_ORACLE_JAR"), demoFields.get("LP_ORACLE_JAR_SHA256"));

            // Read and validate LP_LIVE_MONITOR_V1 protected record
            stage = "LIVE_DIR";
            Path liveRoot = Path.of(localAppData, "LogPulseLive");
            verifyDirectory(liveRoot, "LIVE_DIR_INVALID");
            Path aliasDir = liveRoot.resolve(chosen);
            verifyDirectory(aliasDir, "ALIAS_DIR_INVALID");
            Path monitorDpapi = aliasDir.resolve("monitor-v1.dpapi");
            verifyRegularFile(monitorDpapi, MAX_DPAPI_BYTES, "MONITOR_DPAPI_MISSING");

            stage = "MONITOR_DPAPI";
            byte[] plain = dpapiUnprotect(Files.readAllBytes(monitorDpapi));
            try {
                stage = "MONITOR_JSON";
                if (plain.length >= 3 && (plain[0] & 0xFF) == 0xEF && (plain[1] & 0xFF) == 0xBB && (plain[2] & 0xFF) == 0xBF) {
                    throw new Failure("BOM_REJECTED");
                }
                JsonNode root = STRICT.readTree(plain);
                stage = "MONITOR_FIELDS";
                if (root == null || !root.isObject()) throw new Failure("INVALID_FORMAT");
                if (!"LP_LIVE_MONITOR_V1".equals(reqText(root, "format", "INVALID_FORMAT"))) throw new Failure("INVALID_FORMAT");

                rId = reqText(root, "runId", "INVALID_RUN_ID");
                if (!rId.matches("[A-Za-z0-9._-]{1,64}")) throw new Failure("INVALID_RUN_ID");

                if (!"DEV".equals(reqText(root, "environment", "INVALID_ENVIRONMENT"))) throw new Failure("INVALID_ENVIRONMENT");
                if (!chosen.equals(reqText(root, "alias", "ALIAS_MISMATCH"))) throw new Failure("ALIAS_MISMATCH");

                long issued = reqLong(root, "issuedUtc", "INVALID_TIMESTAMPS");
                exp = reqLong(root, "expiresUtc", "INVALID_TIMESTAMPS");
                long now = Instant.now().getEpochSecond();
                if (issued <= 0 || exp <= issued || (exp - issued) > MAX_WINDOW_SECONDS) throw new Failure("INVALID_WINDOW");
                if (now >= exp) throw new Failure("CONSENT_EXPIRED");

                String expectedSha = reqText(root, "profileSha256", "PROFILE_DRIFT").toLowerCase(Locale.ROOT);
                if (!expectedSha.matches("[a-f0-9]{64}") || !expectedSha.equals(actualProfileSha)) {
                    throw new Failure("PROFILE_DRIFT");
                }
                if (!reqBool(root, "readDev", "CONSENT_DENIED")) throw new Failure("CONSENT_DENIED");
                if (!"SYSDATE".equals(reqText(root, "clock", "INVALID_CLOCK"))) throw new Failure("INVALID_CLOCK");
                if (!reqBool(root, "maskedTriage", "TRIAGE_NOT_APPROVED")) throw new Failure("TRIAGE_NOT_APPROVED");
                if (reqBool(root, "schedule", "SCHEDULE_FORBIDDEN")) throw new Failure("SCHEDULE_FORBIDDEN");
                if (!"GEMINI".equalsIgnoreCase(reqText(root, "provider", "UNSUPPORTED_PROVIDER"))) throw new Failure("UNSUPPORTED_PROVIDER");

                model = reqText(root, "model", "INVALID_MODEL");
                if (!model.matches("gemini-[a-zA-Z0-9._-]{1,80}")) throw new Failure("INVALID_MODEL");

                cycles = (int) reqLong(root, "maxCycles", "INVALID_CAPS");
                calls = (int) reqLong(root, "maxProviderCalls", "INVALID_CAPS");
                if (cycles < 1 || cycles > 3 || calls < 1 || calls > 12) throw new Failure("INVALID_CAPS");

                String fingerprint = reqSecret(root, "fingerprint", "INVALID_FINGERPRINT");
                byte[] fpBytes;
                try { fpBytes = Base64.getDecoder().decode(fingerprint); } catch (IllegalArgumentException e) { throw new Failure("INVALID_FINGERPRINT"); }
                try {
                    if (fpBytes.length < 32) throw new Failure("INVALID_FINGERPRINT");
                } finally {
                    Arrays.fill(fpBytes, (byte) 0);
                }

                String oracleUser = reqSecret(root, "oracleUser", "MISSING_ORACLE_USER").toUpperCase(Locale.ROOT);
                String oraclePassword = reqSecret(root, "oraclePassword", "MISSING_ORACLE_PASSWORD");
                String geminiKey = reqSecret(root, "geminiKey", "MISSING_GEMINI_KEY");

                var env = new LinkedHashMap<String, String>(demoFields);
                // Follow verified launcher alias substitution without modifying demo.env
                env.put("LP_SITE_ALIAS", chosen);
                env.put("LP_MODE", "CONNECTED");
                env.put("LP_ORACLE_APPROVED", "true");
                env.put("LP_CLOCK_CONFIRMED", "true");
                env.put("LP_ERR_DT_BASIS", "SYSDATE");
                env.put("LP_ORACLE_POLLING_APPROVED", "false");
                env.put("LP_AI_PROVIDER", "GEMINI");
                env.put("LP_GEMINI_ENABLED", "true");
                env.put("LP_TRIAGE_FACTS_APPROVED", "true");
                env.put("LP_GEMINI_MODEL", model);
                env.put("LP_ORACLE_USER", oracleUser);
                env.put("LP_ORACLE_PASSWORD", oraclePassword);
                env.put("LP_FINGERPRINT_KEY", fingerprint);
                env.put("LP_GEMINI_KEY", geminiKey);
                parsed = Collections.unmodifiableMap(env);
            } finally {
                Arrays.fill(plain, (byte) 0);
            }
        } catch (Failure f) {
            fail = f.code;
        } catch (Exception ex) {
            fail = stage + "_" + ex.getClass().getSimpleName();
        }

        if (fail == null && parsed != null) {
            this.loaded = true;
            this.runId = rId;
            this.expiresUtc = exp;
            this.maxCycles = cycles;
            this.maxProviderCalls = calls;
            this.modelId = model;
            this.blockedReason = null;
            this.privateSettings = parsed;
            System.out.println("LP_LIVE | PROFILE=" + chosen + " | RUN_ID=" + rId + " | MODEL=" + model
                    + " | MAX_CYCLES=" + cycles + " | MAX_CALLS=" + calls + " | EXPIRES_UTC=" + exp + " | STATUS=LOADED");
        } else {
            this.loaded = false;
            this.runId = "";
            this.expiresUtc = 0L;
            this.maxCycles = 0;
            this.maxProviderCalls = 0;
            this.modelId = "";
            this.blockedReason = fail == null ? "UNKNOWN_ERROR" : fail;
            this.privateSettings = Map.of();
            System.out.println("LP_LIVE | PROFILE=" + chosen + " | STATUS=BLOCKED | REASON=" + this.blockedReason);
        }
    }

    boolean requested() { return requested; }
    boolean loaded() { return loaded; }
    boolean maskedTriageApproved() { return loaded; }
    String alias() { return alias; }
    String runId() { return runId; }
    long expiresUtc() { return expiresUtc; }
    int maxCycles() { return maxCycles; }
    int maxProviderCalls() { return maxProviderCalls; }
    String modelId() { return modelId; }
    String blockedReason() { return blockedReason; }

    Function<String, String> settings() {
        return privateSettings::get;
    }

    private static final class Failure extends RuntimeException {
        final String code;
        Failure(String code) { super(code); this.code = code; }
    }

    private static void verifyDirectory(Path dir, String code) throws IOException {
        if (!dir.isAbsolute() || dir.toString().startsWith("\\\\")
                || !Files.isDirectory(dir, LinkOption.NOFOLLOW_LINKS)
                || Files.isSymbolicLink(dir)
                || !dir.toRealPath().toString().equalsIgnoreCase(dir.toAbsolutePath().normalize().toString())) {
            throw new Failure(code);
        }
    }

    private static void verifyRegularFile(Path file, long maxBytes, String code) throws IOException {
        if (!file.isAbsolute() || file.toString().startsWith("\\\\")
                || !Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS)
                || Files.isSymbolicLink(file)) {
            throw new Failure(code);
        }
        long size = Files.size(file);
        if (size <= 0 || size > maxBytes) throw new Failure(code);
    }

    private static Map<String, String> parseDemoEnv(String text) {
        String[] rawLines = text.split("\\r?\\n");
        var lines = new ArrayList<String>();
        for (String line : rawLines) if (!line.isEmpty()) lines.add(line);
        if (lines.size() != 15 || !"LP_MODE=CONNECTED".equals(lines.get(13))
                || !("LP_AI_PROVIDER=GEMINI".equals(lines.get(14)) || "LP_AI_PROVIDER=OFF".equals(lines.get(14)))) {
            throw new Failure("DEMO_ENV_FORMAT");
        }
        var out = new LinkedHashMap<String, String>();
        for (int i = 0; i < QUICK_FIELDS.size(); i++) {
            String key = QUICK_FIELDS.get(i);
            String line = lines.get(i);
            if (!line.startsWith(key + "=")) throw new Failure("DEMO_ENV_FORMAT");
            String val = line.substring(key.length() + 1).trim();
            if (val.isEmpty() || val.length() > 1024 || val.chars().anyMatch(Character::isISOControl)) {
                throw new Failure("DEMO_ENV_FORMAT");
            }
            out.put(key, val);
        }
        if (!"DEV".equals(out.get("LP_ENVIRONMENT"))) throw new Failure("DEMO_ENV_TIER");
        return out;
    }

    private static void verifyQuickCrossCheck(Path quickDpapi, Map<String, String> demoFields) throws Exception {
        byte[] raw;
        try { raw = Files.readAllBytes(quickDpapi); } catch (IOException e) { throw new Failure("QUICK_FILE_READ_IO"); }
        byte[] plain = dpapiUnprotect(raw);
        try {
            JsonNode arr;
            try { arr = STRICT.readTree(plain); } catch (Exception e) { throw new Failure("QUICK_JSON_PARSE"); }
            if (arr == null || !arr.isArray() || arr.size() != QUICK_FIELDS.size()) throw new Failure("QUICK_CROSSCHECK_FAILED");
            for (int i = 0; i < QUICK_FIELDS.size(); i++) {
                String expected = demoFields.get(QUICK_FIELDS.get(i));
                if (!arr.get(i).isTextual() || !arr.get(i).asText().equals(expected)) {
                    throw new Failure("QUICK_CROSSCHECK_FAILED");
                }
            }
        } finally {
            Arrays.fill(plain, (byte) 0);
        }
    }

    private static void verifyDriverAndI18n(String jarPath, String expectedSha) throws Exception {
        if (jarPath == null || expectedSha == null || !expectedSha.matches("[a-fA-F0-9]{64}")) {
            throw new Failure("DRIVER_PIN_INVALID");
        }
        Path driver = Path.of(jarPath);
        verifyRegularFile(driver, 64L * 1024 * 1024, "DRIVER_MISSING");
        if (!sha256File(driver).equalsIgnoreCase(expectedSha)) throw new Failure("DRIVER_SHA_MISMATCH");
        Path companion = driver.toRealPath().getParent().resolve("orai18n.jar");
        if (Files.exists(companion, LinkOption.NOFOLLOW_LINKS)) {
            verifyRegularFile(companion, 64L * 1024 * 1024, "ORAI18N_INVALID");
            if (!sha256File(companion).equalsIgnoreCase(APPROVED_ORAI18N_SHA256)) {
                throw new Failure("ORAI18N_SHA_MISMATCH");
            }
        }
    }

    private static byte[] dpapiUnprotect(byte[] protectedBytes) {
        try {
            byte[] plain = Crypt32Util.cryptUnprotectData(protectedBytes);
            if (plain == null || plain.length == 0) throw new Failure("DPAPI_UNPROTECT_EMPTY");
            return plain;
        } catch (Failure f) {
            throw f;
        } catch (Throwable t) {
            throw new Failure("DPAPI_UNPROTECT_FAILED");
        }
    }

    private static String reqText(JsonNode root, String field, String code) {
        JsonNode n = root.get(field);
        if (n == null || !n.isTextual()) throw new Failure(code);
        String v = n.asText().trim();
        if (v.isEmpty() || v.chars().anyMatch(Character::isISOControl)) throw new Failure(code);
        return v;
    }

    private static String reqSecret(JsonNode root, String field, String code) {
        JsonNode n = root.get(field);
        if (n == null || !n.isTextual()) throw new Failure(code);
        String v = n.asText().trim();
        if (v.isEmpty() || v.length() > 512 || v.chars().anyMatch(Character::isISOControl)) throw new Failure(code);
        return v;
    }

    private static long reqLong(JsonNode root, String field, String code) {
        JsonNode n = root.get(field);
        if (n == null || !n.isIntegralNumber()) throw new Failure(code);
        return n.asLong();
    }

    private static boolean reqBool(JsonNode root, String field, String code) {
        JsonNode n = root.get(field);
        if (n == null || !n.isBoolean()) throw new Failure(code);
        return n.asBoolean();
    }

    private static String sha256Hex(byte[] bytes) throws Exception {
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
    }

    private static String sha256File(Path file) throws Exception {
        MessageDigest sha = MessageDigest.getInstance("SHA-256");
        try (var in = Files.newInputStream(file, LinkOption.NOFOLLOW_LINKS);
             var out = new DigestOutputStream(OutputStream.nullOutputStream(), sha)) {
            in.transferTo(out);
        }
        return HexFormat.of().formatHex(sha.digest());
    }
}
