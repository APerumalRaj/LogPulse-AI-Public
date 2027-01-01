package io.logpulse;

import java.net.ConnectException;
import java.net.SocketTimeoutException;
import java.net.UnknownHostException;
import java.sql.SQLException;
import java.sql.SQLTimeoutException;
import java.util.ArrayDeque;
import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.Set;

/** Format one operator-facing status for a manual Oracle connection test.
 * No logging, I/O, SQL, connection creation, retry or decision about access.
 * Only fixed allowlisted tokens and numeric JDBC vendor codes may be formatted.
 * Never reads Throwable.getMessage(), toString() or SQLException.getSQLState().
 */
final class ProbeDiagnostic {
    enum Stage {
        PROFILE, DRIVER_LOAD, OPEN_CONNECTION, PING_DUAL, READ_IDENTITY,
        CHECK_DB_UNIQUE_NAME, CHECK_SERVICE, CHECK_CONTAINER, CHECK_LOGIN,
        CHECK_SCHEMA, CHECK_EDITION, CHECK_CLOCK, CHECK_OWNER, CHECK_LOG_COLUMNS,
        READ_LOG_PROBE, CLOSE_CONNECTION, OTHER
    }

    enum Reason {
        MISSING_SETTING, INVALID_SETTING, TARGET_BINDING, FINGERPRINT_BINDING,
        CLOCK_UNCONFIRMED, APPROVAL_MISSING, DRIVER_PIN, MODE, WRONG_STATE_DIR,
        CLASS_MISSING, CLASS_LINK, HOST_LOOKUP, CONNECT_FAILED, TIMEOUT,
        SQL_ERROR, CHECK_FAILED, UNCLASSIFIED
    }

    enum Field {
        LP_MODE, LP_ENVIRONMENT, LP_SITE_ALIAS, LP_ORACLE_APPROVED, LP_CLOCK_CONFIRMED,
        LP_ERR_DT_BASIS, LP_ORACLE_URL, LP_ORACLE_DB, LP_ORACLE_SERVICE, LP_ORACLE_PDB,
        LP_ORACLE_SCHEMA, LP_ORACLE_USER, LP_ORACLE_OWNER, LP_RELEASE, LP_EDITION,
        LP_DEPLOYMENT, LP_ORACLE_JAR, LP_ORACLE_JAR_SHA256, LP_ORACLE_PASSWORD,
        LP_FINGERPRINT_KEY
    }

    enum OpenAttempted { NO, YES, UNKNOWN }

    private ProbeDiagnostic() {}

    static String readable() {
        return "LP_PROBE | READABLE";
    }

    static Stage parseStage(String name) {
        if (name == null) return Stage.OTHER;
        try {
            return Stage.valueOf(name);
        } catch (IllegalArgumentException ignored) {
            return Stage.OTHER;
        }
    }

    static Reason parseReason(String name) {
        if (name == null) return null;
        try {
            return Reason.valueOf(name);
        } catch (IllegalArgumentException ignored) {
            return Reason.UNCLASSIFIED;
        }
    }

    static Field parseField(String name) {
        if (name == null) return null;
        try {
            return Field.valueOf(name);
        } catch (IllegalArgumentException ignored) {
            return null;
        }
    }

    static String failure(Stage stage, Throwable problem) {
        return failure(stage, null, null, problem, OpenAttempted.UNKNOWN);
    }

    static String failure(Stage stage, Reason reason, Field field, OpenAttempted openAttempted) {
        return failure(stage, reason, field, null, openAttempted);
    }

    static String failureWithFields(Stage stage, Reason reason, java.util.List<Field> fields, OpenAttempted openAttempted) {
        Stage safeStage = stage == null ? Stage.OTHER : stage;
        Reason safeReason = reason == null ? Reason.CHECK_FAILED : reason;
        OpenAttempted safeOpen = openAttempted == null ? OpenAttempted.UNKNOWN : openAttempted;
        StringBuilder out = new StringBuilder();
        out.append("LP_PROBE | ").append(safeStage.name()).append(" | ").append(safeReason.name());
        if (fields != null && !fields.isEmpty()) {
            var unique = fields.stream().filter(java.util.Objects::nonNull).distinct().toList();
            if (unique.size() == 1) {
                out.append(" | FIELD=").append(unique.get(0).name());
            } else if (unique.size() > 1) {
                out.append(" | FIELDS=");
                for (int i = 0; i < unique.size(); i++) {
                    if (i > 0) out.append(',');
                    out.append(unique.get(i).name());
                }
            }
        }
        out.append(" | OPEN_ATTEMPTED=").append(safeOpen.name());
        return out.toString();
    }

    static String failure(Stage stage, Reason reason, Field field, Throwable problem, OpenAttempted openAttempted) {
        Stage safeStage = stage == null ? Stage.OTHER : stage;
        OpenAttempted safeOpen = openAttempted == null ? OpenAttempted.UNKNOWN : openAttempted;
        Reason detected = null;
        int vendor = 0;
        if (problem != null) {
            Set<Throwable> seen = Collections.newSetFromMap(new IdentityHashMap<>());
            ArrayDeque<Throwable> q = new ArrayDeque<>();
            q.add(problem);
            while (!q.isEmpty() && seen.size() < 16) {
                Throwable t = q.removeFirst();
                if (!seen.add(t)) continue;
                if (t instanceof SQLException e) {
                    if (detected == null) detected = Reason.SQL_ERROR;
                    // SQL vendor numbers are not necessarily server-side ORA messages.
                    int n = e.getErrorCode();
                    if (vendor == 0 && n > 0 && n <= 99999) vendor = n;
                    SQLException next = e.getNextException();
                    if (next != null) q.addLast(next);
                }
                if (t instanceof ClassNotFoundException || t instanceof NoClassDefFoundError)
                    detected = Reason.CLASS_MISSING;
                else if (t instanceof LinkageError) detected = Reason.CLASS_LINK;
                else if (t instanceof UnknownHostException) detected = Reason.HOST_LOOKUP;
                else if (t instanceof ConnectException) detected = Reason.CONNECT_FAILED;
                else if (t instanceof SQLTimeoutException || t instanceof SocketTimeoutException)
                    detected = Reason.TIMEOUT;
                Throwable cause = t.getCause();
                if (cause != null) q.addLast(cause);
            }
        }
        Reason finalReason = detected != null ? detected
                : reason != null ? reason
                : problem == null ? Reason.CHECK_FAILED : Reason.UNCLASSIFIED;
        StringBuilder out = new StringBuilder();
        out.append("LP_PROBE | ").append(safeStage.name()).append(" | ").append(finalReason.name());
        if (field != null) out.append(" | FIELD=").append(field.name());
        if (vendor != 0) out.append(" | JDBC_CODE=").append(vendor);
        out.append(" | OPEN_ATTEMPTED=").append(safeOpen.name());
        return out.toString();
    }
}
