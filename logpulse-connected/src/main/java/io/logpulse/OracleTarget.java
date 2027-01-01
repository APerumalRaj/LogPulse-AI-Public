package io.logpulse;

import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.security.MessageDigest;
import java.sql.*;
import java.time.*;
import java.util.*;
import java.util.function.Function;
import java.util.regex.Pattern;

/** Shared profile verification for independently opened sessions. No password, posting or browser input here. */
final class OracleTarget {
    private static final Pattern IDENT = Pattern.compile("[A-Z][A-Z0-9_$#]{0,127}");
    private static final Pattern URL = Pattern.compile("jdbc:oracle:thin:@//([A-Za-z0-9.-]+):([0-9]{1,5})/([A-Za-z0-9._-]+)");
    private final String url, database, service, container, edition, release, deployment, driverPath, driverDigest;
    final String schema, owner, user, alias, environment;
    private final String basis;

    static final class Refusal extends IllegalArgumentException {
        private final String stage;
        private final String reason;
        private final String field;
        Refusal(String safeReason) { this(safeReason, "PROFILE", "CHECK_FAILED", null, null); }
        Refusal(String safeReason, String stage, Throwable cause) {
            this(safeReason, stage, null, null, cause);
        }
        Refusal(String safeReason, String stage, String reason, String field, Throwable cause) {
            super(safeReason, cause);
            this.stage = stage;
            this.reason = reason;
            this.field = field;
        }
        String stage() { return stage; }
        String reason() { return reason; }
        String field() { return field; }
    }

    static final class StepFailure extends SQLException {
        private final String stage;
        private final Throwable diagnosticCause;
        StepFailure(String stage, String safeReason) {
            super(safeReason);
            this.stage = stage;
            this.diagnosticCause = null;
        }
        StepFailure(String stage, String safeReason, Throwable cause) {
            super(safeReason, cause);
            this.stage = stage;
            this.diagnosticCause = cause;
        }
        String stage() { return stage; }
        Throwable diagnosticCause() { return diagnosticCause; }
    }

    OracleTarget(Function<String, String> env) {
        environment = required(env, "LP_ENVIRONMENT");
        if (!Set.of("DEV", "UAT").contains(environment))
            throw new Refusal("Approved DEV or UAT monitor profile required.", "PROFILE", "INVALID_SETTING", "LP_ENVIRONMENT", null);
        alias = required(env, "LP_SITE_ALIAS");
        if (!alias.matches("[A-Z][A-Z0-9_-]{0,31}"))
            throw new Refusal("Approved DEV or UAT monitor profile required.", "PROFILE", "INVALID_SETTING", "LP_SITE_ALIAS", null);
        if (!Boolean.parseBoolean(env.apply("LP_ORACLE_APPROVED")))
            throw new Refusal("Approved DEV or UAT monitor profile required.", "PROFILE", "APPROVAL_MISSING", "LP_ORACLE_APPROVED", null);
        if (!Boolean.parseBoolean(env.apply("LP_CLOCK_CONFIRMED")))
            throw new Refusal("Confirm the source clock independently before connecting.", "PROFILE", "CLOCK_UNCONFIRMED", "LP_CLOCK_CONFIRMED", null);
        basis = required(env, "LP_ERR_DT_BASIS");
        if (!"SYSDATE".equals(basis))
            throw new Refusal("Only a confirmed SYSDATE source clock is supported.", "PROFILE", "INVALID_SETTING", "LP_ERR_DT_BASIS", null);
        url = required(env, "LP_ORACLE_URL");
        database = required(env, "LP_ORACLE_DB");
        service = required(env, "LP_ORACLE_SERVICE");
        container = required(env, "LP_ORACLE_PDB");
        if ("CDB$ROOT".equalsIgnoreCase(container) || "PDB$SEED".equalsIgnoreCase(container))
            throw new Refusal("Root and seed containers are excluded.", "PROFILE", "INVALID_SETTING", "LP_ORACLE_PDB", null);
        schema = identifier(required(env, "LP_ORACLE_SCHEMA"), "LP_ORACLE_SCHEMA");
        user = identifier(required(env, "LP_ORACLE_USER"), "LP_ORACLE_USER");
        owner = identifier(required(env, "LP_ORACLE_OWNER"), "LP_ORACLE_OWNER");
        release = required(env, "LP_RELEASE");
        edition = identifier(required(env, "LP_EDITION"), "LP_EDITION");
        deployment = required(env, "LP_DEPLOYMENT");
        driverPath = required(env, "LP_ORACLE_JAR");
        String rawDigest = required(env, "LP_ORACLE_JAR_SHA256");
        var match = URL.matcher(url);
        if (!match.matches() || Integer.parseInt(match.group(2)) == 0 || Integer.parseInt(match.group(2)) > 65535)
            throw new Refusal("Review the Thin service and approved driver fingerprint.", "PROFILE", "INVALID_SETTING", "LP_ORACLE_URL", null);
        if (!service.equalsIgnoreCase(match.group(3)))
            throw new Refusal("Review the Thin service and approved driver fingerprint.", "PROFILE", "INVALID_SETTING", "LP_ORACLE_SERVICE", null);
        if (!rawDigest.matches("[0-9a-fA-F]{64}"))
            throw new Refusal("Review the Thin service and approved driver fingerprint.", "PROFILE", "DRIVER_PIN", "LP_ORACLE_JAR_SHA256", null);
        driverDigest = rawDigest.toLowerCase(Locale.ROOT);
        for (var entry : List.of(
                Map.entry("LP_SITE_ALIAS", alias),
                Map.entry("LP_ORACLE_URL", url),
                Map.entry("LP_ORACLE_DB", database),
                Map.entry("LP_ORACLE_SERVICE", service),
                Map.entry("LP_ORACLE_PDB", container),
                Map.entry("LP_ORACLE_SCHEMA", schema),
                Map.entry("LP_ORACLE_USER", user),
                Map.entry("LP_ORACLE_OWNER", owner),
                Map.entry("LP_DEPLOYMENT", deployment))) {
            if (entry.getValue().toUpperCase(Locale.ROOT).matches(".*(?:PROD|PRD).*"))
                throw new Refusal("Production profiles are prohibited.", "PROFILE", "INVALID_SETTING", entry.getKey(), null);
        }
    }

    static String identifier(String input) {
        return identifier(input, null);
    }

    private static String identifier(String input, String field) {
        if (input == null || !IDENT.matcher(input).matches())
            throw new Refusal("Invalid approved identifier.", "PROFILE", "INVALID_SETTING", field, null);
        return input;
    }

    private static String required(Function<String,String> env, String name) {
        String s = env.apply(name);
        if (s == null || s.isBlank())
            throw new Refusal("Configure " + name + " in the private launcher.", "PROFILE", "MISSING_SETTING", name, null);
        if (s.length() > 512 || s.chars().anyMatch(Character::isISOControl))
            throw new Refusal("Configure " + name + " in the private launcher.", "PROFILE", "INVALID_SETTING", name, null);
        return s;
    }

    String identity() {
        return digest(String.join("\0", environment, alias, url, database, service, container, user, schema, owner, basis));
    }

    String releaseKey() { return digest(String.join("\0", identity(), release, edition, deployment, driverDigest)); }

    Map<String, String> bindingFields() {
        var fields = new LinkedHashMap<String, String>();
        fields.put("LP_ENVIRONMENT", environment);
        fields.put("LP_SITE_ALIAS", alias);
        fields.put("LP_ORACLE_URL", url);
        fields.put("LP_ORACLE_DB", database);
        fields.put("LP_ORACLE_SERVICE", service);
        fields.put("LP_ORACLE_PDB", container);
        fields.put("LP_ORACLE_USER", user);
        fields.put("LP_ORACLE_SCHEMA", schema);
        fields.put("LP_ORACLE_OWNER", owner);
        fields.put("LP_ERR_DT_BASIS", basis);
        fields.put("LP_RELEASE", release);
        fields.put("LP_EDITION", edition);
        fields.put("LP_DEPLOYMENT", deployment);
        fields.put("LP_ORACLE_JAR_SHA256", driverDigest);
        return Collections.unmodifiableMap(fields);
    }

    private static String digest(String value) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8)));
        } catch (Exception e) { throw new Refusal("Profile fingerprint unavailable."); }
    }

    Driver driver() {
        try {
            Path p = Path.of(driverPath);
            if (!p.isAbsolute() || driverPath.startsWith("\\\\") || !Files.isRegularFile(p, LinkOption.NOFOLLOW_LINKS)
                    || Files.size(p) > 64L * 1024 * 1024)
                throw new Refusal("Local driver required.", "DRIVER_LOAD", "DRIVER_PIN", "LP_ORACLE_JAR", null);
            byte[] actual = MessageDigest.getInstance("SHA-256").digest(Files.readAllBytes(p));
            if (!MessageDigest.isEqual(HexFormat.of().parseHex(driverDigest), actual))
                throw new Refusal("Unapproved driver.", "DRIVER_LOAD", "DRIVER_PIN", "LP_ORACLE_JAR_SHA256", null);
            Class<?> type = Class.forName("oracle.jdbc.OracleDriver", false, OracleTarget.class.getClassLoader());
            if (!Files.isSameFile(p, Path.of(type.getProtectionDomain().getCodeSource().getLocation().toURI())))
                throw new Refusal("Unexpected driver location.", "DRIVER_LOAD", "DRIVER_PIN", "LP_ORACLE_JAR", null);
            Driver driver = (Driver) type.getDeclaredConstructor().newInstance();
            if (!driver.acceptsURL(url))
                throw new Refusal("Driver does not support the configured URL.", "DRIVER_LOAD", "INVALID_SETTING", "LP_ORACLE_URL", null);
            return driver;
        } catch (Refusal refusal) {
            throw refusal;
        } catch (Exception | LinkageError e) {
            throw new Refusal("Approved Thin driver missing, changed or incompatible. Check the private launcher.",
                    "DRIVER_LOAD", "DRIVER_PIN", "LP_ORACLE_JAR", e);
        }
    }

    Connection open(Driver driver, String account, String password) throws SQLException {
        Properties credentials = new Properties();
        credentials.setProperty("user", identifier(account));
        credentials.setProperty("password", password);
        credentials.setProperty("oracle.net.CONNECT_TIMEOUT", "5000");
        credentials.setProperty("oracle.jdbc.ReadTimeout", "10000");
        Connection connection = driver.connect(url, credentials);
        if (connection == null) throw new SQLException("No connection");
        return connection;
    }

    record Sample(LocalDateTime wall, OffsetDateTime serverTime, String sessionOffset) {}

    // Non-CDB reports CON_ID=0 and may return the DB name or Noncdb in CON_NAME; DB_UNIQUE_NAME,
    // SERVICE_NAME, SESSION_USER, CURRENT_SCHEMA and EDITION are all independently verified.
    // PDBs must have CON_ID > 2 (excluding 0, 1=CDB$ROOT, 2=PDB$SEED) and match CON_NAME.
    static boolean matchesContainer(String expected, String conId, String conName) {
        if (expected == null || conId == null) return false;
        if ("CDB$ROOT".equalsIgnoreCase(conName) || "PDB$SEED".equalsIgnoreCase(conName)) return false;
        if ("NON$CDB".equalsIgnoreCase(expected)) {
            return "0".equals(conId);
        }
        if ("CDB$ROOT".equalsIgnoreCase(expected) || "PDB$SEED".equalsIgnoreCase(expected)) return false;
        if (!conId.matches("[0-9]{1,10}")) return false;
        long id = Long.parseLong(conId);
        return id > 2 && conName != null && expected.equalsIgnoreCase(conName);
    }

    Sample verify(Connection connection, String expectedUser, boolean readOnly) throws SQLException {
        try {
            DatabaseMetaData md = connection.getMetaData();
            if (!"Oracle".equalsIgnoreCase(md.getDatabaseProductName()) || md.getDatabaseMajorVersion() != 12
                    || md.getDatabaseMinorVersion() != 2 || connection.getAutoCommit())
                throw new StepFailure("READ_IDENTITY", "Target mismatch");
            if (readOnly) {
                try (var tx = connection.createStatement()) {
                    tx.setQueryTimeout(5);
                    tx.execute("SET TRANSACTION READ ONLY");
                }
            }
        } catch (StepFailure step) {
            throw step;
        } catch (SQLException ex) {
            throw new StepFailure("READ_IDENTITY", "Target mismatch", ex);
        }
        try (var ps = connection.prepareStatement("""
                SELECT SYS_CONTEXT('USERENV','DB_UNIQUE_NAME'), SYS_CONTEXT('USERENV','SERVICE_NAME'),
                       SYS_CONTEXT('USERENV','CON_NAME'), SYS_CONTEXT('USERENV','SESSION_USER'),
                       SYS_CONTEXT('USERENV','CURRENT_SCHEMA'), SYS_CONTEXT('USERENV','CURRENT_EDITION_NAME'),
                       SYSDATE, TO_CHAR(SYSTIMESTAMP,'YYYY-MM-DD"T"HH24:MI:SS.FF6TZH:TZM'),
                       TO_CHAR(CURRENT_TIMESTAMP,'TZH:TZM'), SYS_CONTEXT('USERENV','CON_ID') FROM SYS.DUAL
                """)) {
            ps.setQueryTimeout(5);
            try (var rs = ps.executeQuery()) {
                if (!rs.next()) throw new StepFailure("READ_IDENTITY", "Unverified session");
                String actualDb = rs.getString(1);
                String actualService = rs.getString(2);
                String actualConName = rs.getString(3);
                String actualUser = rs.getString(4);
                String actualSchema = rs.getString(5);
                String actualEdition = rs.getString(6);
                String actualConId = rs.getString(10);
                if (!database.equalsIgnoreCase(actualDb))
                    throw new StepFailure("CHECK_DB_UNIQUE_NAME", "Unverified session");
                if (!service.equalsIgnoreCase(actualService))
                    throw new StepFailure("CHECK_SERVICE", "Unverified session");
                if (!matchesContainer(container, actualConId, actualConName))
                    throw new StepFailure("CHECK_CONTAINER", "Unverified session");
                if (!identifier(expectedUser).equals(actualUser))
                    throw new StepFailure("CHECK_LOGIN", "Unverified session");
                if (!schema.equals(actualSchema))
                    throw new StepFailure("CHECK_SCHEMA", "Unverified session");
                if (!edition.equals(actualEdition))
                    throw new StepFailure("CHECK_EDITION", "Unverified session");
                try {
                    Timestamp ts = rs.getTimestamp(7, utc());
                    String serverRaw = rs.getString(8);
                    String offsetRaw = rs.getString(9);
                    var wall = LocalDateTime.ofInstant(ts.toInstant(), ZoneOffset.UTC);
                    OffsetDateTime server = OffsetDateTime.parse(serverRaw);
                    String offset = ZoneOffset.of(offsetRaw).getId();
                    if (Duration.between(wall, server.toLocalDateTime()).abs().compareTo(Duration.ofSeconds(2)) > 0)
                        throw new StepFailure("CHECK_CLOCK", "Clock mismatch");
                    return new Sample(wall, server, offset);
                } catch (StepFailure step) {
                    throw step;
                } catch (SQLException ex) {
                    throw new StepFailure("CHECK_CLOCK", "Clock unavailable", ex);
                } catch (DateTimeException | NullPointerException invalid) {
                    throw new StepFailure("CHECK_CLOCK", "Clock unavailable");
                }
            }
        } catch (StepFailure step) {
            throw step;
        } catch (SQLException ex) {
            throw new StepFailure("READ_IDENTITY", "Unverified session", ex);
        }
    }

    // Qualify only with a validated local identifier. A synonym or view cannot satisfy the local base-table proof.
    String logTable() { return "\"" + owner + "\".PREMIA_ERROR_LOG"; }

    void verifyLog(Connection connection) throws SQLException {
        try (var ps = connection.prepareStatement("""
                SELECT c.column_name,c.data_type FROM SYS.ALL_TAB_COLUMNS c
                JOIN SYS.ALL_OBJECTS o ON o.owner=c.owner AND o.object_name=c.table_name
                WHERE c.owner=? AND c.table_name='PREMIA_ERROR_LOG' AND o.object_type='TABLE' AND o.status='VALID'
                AND c.column_name IN ('ERR_DT','MSG_STACK')
                """)) {
            ps.setQueryTimeout(5);
            ps.setString(1, owner);
            int seen = 0;
            boolean time = false, message = false;
            try (var rs = ps.executeQuery()) {
                while (rs.next()) {
                    seen++;
                    String name = rs.getString(1), type = rs.getString(2);
                    if ("ERR_DT".equals(name) && type != null && type.matches("DATE|TIMESTAMP(?:\\([0-9]\\))?")) time = true;
                    if ("MSG_STACK".equals(name) && type != null && Set.of("CLOB","NCLOB","VARCHAR2","NVARCHAR2").contains(type)) message = true;
                }
            }
            if (seen == 0) throw new StepFailure("CHECK_OWNER", "Required local table mapping unavailable");
            if (!time || !message) throw new StepFailure("CHECK_LOG_COLUMNS", "Required local table mapping unavailable");
        } catch (StepFailure step) {
            throw step;
        } catch (SQLException ex) {
            throw new StepFailure("CHECK_OWNER", "Required local table mapping unavailable", ex);
        }
        try (var probe = connection.prepareStatement("SELECT ERR_DT, MSG_STACK FROM " + logTable() + " WHERE 1=0")) {
            probe.setQueryTimeout(5);
            try (var rows = probe.executeQuery()) {
                if (rows.next()) throw new StepFailure("READ_LOG_PROBE", "Unexpected probe result");
            }
        } catch (StepFailure step) {
            throw step;
        } catch (SQLException ex) {
            throw new StepFailure("READ_LOG_PROBE", "Log read probe failed", ex);
        }
    }

    static Calendar utc() { return Calendar.getInstance(TimeZone.getTimeZone("UTC")); }
}
