package io.logpulse;

import io.logpulse.StackFrameParser.Frame;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.SQLTimeoutException;
import java.util.*;
import java.util.regex.Pattern;
import logpulse.triage.Triage.Finding;

/**
 * Authorized read-only dynamic PL/SQL source inspector using SYS.ALL_SOURCE.
 * Works for any previously unseen package within the configured authorized schema/owner scope.
 * Standalone helper procedures never prevent examination of later eligible package-body frames.
 * Classifies stack frames structurally in memory (never storing or disclosing raw PL/SQL source text).
 */
final class DynamicPackageInspector {
    private static final int WINDOW_RADIUS = 25;
    private static final int MAX_FRAMES_TO_INSPECT = 6;
    private static final String SOURCE_SQL = """
            SELECT line, text FROM SYS.ALL_SOURCE
            WHERE owner = ? AND name = ? AND type = ? AND (line = 1 OR line BETWEEN ? AND ?)
            ORDER BY line
            """;

    private static final Pattern WRAPPED_HEADER = Pattern.compile("(?i)\\bwrapped\\b");
    private static final Pattern RAISE_APP = Pattern.compile(
            "(?i)(?:raise_application_error|err_bridge|log_error|raise_error|p_error|prc_err|pkg_err|set_error|disp_err|error_msg|err_code|err_no|message_package)");
    private static final Pattern WHEN_EXCEPTION = Pattern.compile("(?i)\\b(?:when\\s+others|when\\s+[a-z0-9_]+\\s+then|sqlerrm|sqlcode)\\b");
    private static final Pattern EXCEPTION_HEADER = Pattern.compile("(?i)^\\s*exception\\b");
    private static final Pattern CONFIG_TABLE = Pattern.compile(
            "(?i)(?:param|config|setup|master|control|rule|code_mast|sys_para|gl_setup|acct_map|mapping|defn|definition|pgim_|pcom_)");
    private static final Pattern CALC_OPS = Pattern.compile(
            "(?i)(?:debit|credit|dr_amt|cr_amt|dr_tot|cr_tot|tot_dr|tot_cr|dr_lc|cr_lc|dr_fc|cr_fc|balance|tally|tolerance|\\bround\\s*\\(|\\btrunc\\s*\\(|\\bsum\\s*\\(|\\babs\\s*\\(|zero_divide|exch_rate|curr_rate|lc_amt|fc_amt|lc_1|fc_1)");
    private static final Pattern DATA_CHECK = Pattern.compile(
            "(?i)\\b(?:is\\s+null|length\\s*\\(|trim\\s*\\(|value_error|invalid_number|to_number|to_date|invalid|mandatory|required|format)\\b");
    private static final Pattern DEFECT_SIGNALS = Pattern.compile(
            "(?i)\\b(?:too_many_rows|subscript_beyond_count|cursor_already_open|invalid_cursor|collection_is_null|self_is_null|program_error|storage_error|savepoint|ora-06502)\\b");
    private static final Pattern IF_COND = Pattern.compile("(?i)\\b(?:if\\b|elsif\\b|case\\b|<>|!=|\\s=\\s*0\\b|>\\s*0\\b|<\\s*0\\b)");

    enum FrameKind {
        EXCEPTION_PROPAGATION,
        VALIDATION_CONDITION,
        MISSING_CONFIGURATION,
        INCORRECT_DATA,
        CALCULATION_FAILURE,
        APPLICATION_DEFECT,
        WRAPPED,
        INCONCLUSIVE
    }

    record FrameAnalysis(String objectName, int line, FrameKind kind, boolean wrapperOnly) {}
    record Inspection(Finding finding, String outcome, int rowsFetched, Integer jdbcCode, List<FrameAnalysis> frames) {
        static Inspection empty(Finding finding, String outcome) {
            return new Inspection(finding, outcome, 0, null, List.of());
        }
    }

    private record WindowRead(Map<Integer, String> lines, boolean wrapped, boolean hasHead, boolean hasTargetLine,
                              boolean timedOut, Integer sqlErrorCode) {}

    private DynamicPackageInspector() {}

    static Inspection inspect(Connection session, Set<String> authorizedOwners, String defaultOwner, List<Frame> frames) {
        if (session == null || authorizedOwners == null || authorizedOwners.isEmpty()) {
            return Inspection.empty(Finding.CHECK_UNAVAILABLE, "NO_VISIBLE_SOURCE");
        }
        if (frames == null || frames.isEmpty()) {
            return Inspection.empty(Finding.CHECK_UNAVAILABLE, "NO_NAMED_FRAME");
        }
        var upperAuthorized = new HashSet<String>();
        for (String o : authorizedOwners) {
            if (o != null && !o.isBlank()) upperAuthorized.add(o.trim().toUpperCase(Locale.ROOT));
        }
        String fallbackOwner = defaultOwner == null ? "" : defaultOwner.trim().toUpperCase(Locale.ROOT);

        var analyzed = new ArrayList<FrameAnalysis>();
        int inspected = 0;
        int totalRows = 0;
        int eligibleFrames = 0;
        boolean sawHeadMissingLine = false;
        boolean sawWrapped = false;
        boolean sawTimeout = false;
        Integer lastSqlCode = null;

        for (Frame frame : frames) {
            if (inspected >= MAX_FRAMES_TO_INSPECT) break;
            String owner = frame.owner().isEmpty() ? fallbackOwner : frame.owner();
            if (owner.isEmpty() || !upperAuthorized.contains(owner)) {
                continue; // Strictly refuse unauthorized schemas (SYS, SYSTEM, other schemas).
            }
            eligibleFrames++;
            WindowRead read = readWindow(session, owner, frame.objectName(), "PACKAGE BODY", frame.line());
            if (read.lines.isEmpty() && !read.timedOut && read.sqlErrorCode == null) {
                // Standalone raising helper procedure/function: inspect so we recognize propagation,
                // without preventing examination of subsequent eligible PACKAGE BODY frames.
                WindowRead procRead = readWindow(session, owner, frame.objectName(), "PROCEDURE", frame.line());
                if (!procRead.lines.isEmpty() || procRead.timedOut || procRead.sqlErrorCode != null) {
                    read = procRead;
                } else {
                    WindowRead fnRead = readWindow(session, owner, frame.objectName(), "FUNCTION", frame.line());
                    if (!fnRead.lines.isEmpty() || fnRead.timedOut || fnRead.sqlErrorCode != null) {
                        read = fnRead;
                    }
                }
            }
            if (read.timedOut) { sawTimeout = true; continue; }
            if (read.sqlErrorCode != null) { lastSqlCode = read.sqlErrorCode; continue; }
            totalRows += read.lines.size();
            if (read.lines.isEmpty()) continue;

            inspected++;
            if (read.wrapped) {
                sawWrapped = true;
                analyzed.add(new FrameAnalysis(frame.objectName(), frame.line(), FrameKind.WRAPPED, false));
                continue;
            }
            if (!read.hasTargetLine && read.hasHead) {
                sawHeadMissingLine = true;
                continue;
            }
            analyzed.add(classifySnippet(frame.objectName(), frame.line(), read.lines));
        }

        if (eligibleFrames == 0) {
            return new Inspection(Finding.CHECK_UNAVAILABLE, "OWNER_OUT_OF_SCOPE", totalRows, null, List.of());
        }
        if (analyzed.isEmpty()) {
            if (sawTimeout) return new Inspection(Finding.CHECK_UNAVAILABLE, "TIMEOUT", totalRows, null, List.of());
            if (lastSqlCode != null) return new Inspection(Finding.CHECK_UNAVAILABLE, "SQL_ERROR", totalRows, lastSqlCode, List.of());
            if (sawHeadMissingLine) return new Inspection(Finding.CHECK_UNAVAILABLE, "LINE_MISSING", totalRows, null, List.of());
            return new Inspection(Finding.CHECK_UNAVAILABLE, "NO_VISIBLE_SOURCE", totalRows, null, List.of());
        }
        FrameAnalysis chosen = choosePrimaryFrame(analyzed);
        Finding finding = toFinding(chosen.kind());
        String outcome = switch (chosen.kind()) {
            case WRAPPED -> "WRAPPED";
            case EXCEPTION_PROPAGATION -> "PROPAGATION_ONLY";
            case INCONCLUSIVE -> sawWrapped ? "WRAPPED" : "INCONCLUSIVE";
            default -> finding.name();
        };
        return new Inspection(finding, outcome, totalRows, null, List.copyOf(analyzed));
    }

    private static WindowRead readWindow(Connection session, String owner, String objectName, String type, int targetLine) {
        int start = Math.max(1, targetLine - WINDOW_RADIUS);
        int end = targetLine + WINDOW_RADIUS;
        var lines = new LinkedHashMap<Integer, String>();
        boolean wrapped = false;
        boolean hasHead = false;
        boolean hasTarget = false;
        try (PreparedStatement ps = session.prepareStatement(SOURCE_SQL)) {
            ps.setQueryTimeout(5);
            ps.setMaxRows(80);
            ps.setFetchSize(80);
            ps.setString(1, owner);
            ps.setString(2, objectName);
            ps.setString(3, type);
            ps.setInt(4, start);
            ps.setInt(5, end);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    int ln = rs.getInt(1);
                    String text = rs.getString(2);
                    if (text != null && text.length() <= 4000) {
                        lines.put(ln, text);
                        if (ln == 1) {
                            hasHead = true;
                            if (WRAPPED_HEADER.matcher(text).find()) wrapped = true;
                        }
                        if (ln == targetLine) hasTarget = true;
                    }
                }
            }
            return new WindowRead(lines, wrapped, hasHead, hasTarget, false, null);
        } catch (SQLTimeoutException timeout) {
            return new WindowRead(Map.of(), false, false, false, true, null);
        } catch (SQLException ex) {
            int code = extractSqlErrorCode(ex);
            return new WindowRead(Map.of(), false, false, false, false, code > 0 ? code : null);
        }
    }

    private static int extractSqlErrorCode(SQLException ex) {
        SQLException cur = ex;
        for (int i = 0; cur != null && i < 8; i++, cur = cur.getNextException()) {
            int code = cur.getErrorCode();
            if (code > 0 && code < 100_000) return code;
        }
        return 0;
    }

    static FrameAnalysis classifySnippet(String objectName, int targetLine, Map<Integer, String> lines) {
        String head = lines.getOrDefault(1, "");
        if (WRAPPED_HEADER.matcher(head).find()) {
            return new FrameAnalysis(objectName, targetLine, FrameKind.WRAPPED, false);
        }
        String focus = lines.getOrDefault(targetLine, "");
        var before = new StringBuilder();
        var window = new StringBuilder();
        boolean inExceptionSection = false;
        boolean hasConditionBeforeException = false;
        boolean hasRaiseAtTarget = RAISE_APP.matcher(focus).find() || focus.toLowerCase(Locale.ROOT).contains("raise");

        int minWin = Math.max(1, targetLine - WINDOW_RADIUS);
        for (var entry : lines.entrySet()) {
            int ln = entry.getKey();
            if (ln < minWin) continue; // Ignore line=1 head when targetLine is deep in the body
            String text = entry.getValue();
            window.append(text).append('\n');
            if (ln <= targetLine) {
                before.append(text).append('\n');
                if (EXCEPTION_HEADER.matcher(text).find()) {
                    inExceptionSection = true;
                }
                if (!inExceptionSection && IF_COND.matcher(text).find()) {
                    hasConditionBeforeException = true;
                }
            }
        }

        String beforeStr = before.toString();
        String windowStr = window.toString();
        boolean nearWhenOthers = WHEN_EXCEPTION.matcher(focus).find()
                || (inExceptionSection && WHEN_EXCEPTION.matcher(beforeStr).find());

        if (nearWhenOthers && !hasConditionBeforeException) {
            return new FrameAnalysis(objectName, targetLine, FrameKind.EXCEPTION_PROPAGATION, true);
        }

        String analysisScope = inExceptionSection && hasConditionBeforeException
                ? beforeStr.substring(0, Math.max(0, beforeStr.toLowerCase(Locale.ROOT).lastIndexOf("exception")))
                : windowStr;

        if (DEFECT_SIGNALS.matcher(windowStr).find()) {
            return new FrameAnalysis(objectName, targetLine, FrameKind.APPLICATION_DEFECT, false);
        }
        if (CALC_OPS.matcher(analysisScope).find() && (IF_COND.matcher(analysisScope).find() || hasRaiseAtTarget)) {
            return new FrameAnalysis(objectName, targetLine, FrameKind.CALCULATION_FAILURE, false);
        }
        if (CONFIG_TABLE.matcher(analysisScope).find()
                && (analysisScope.toLowerCase(Locale.ROOT).contains("no_data_found")
                || analysisScope.toLowerCase(Locale.ROOT).contains("count(")
                || analysisScope.toLowerCase(Locale.ROOT).contains("is null")
                || IF_COND.matcher(analysisScope).find())) {
            return new FrameAnalysis(objectName, targetLine, FrameKind.MISSING_CONFIGURATION, false);
        }
        if (DATA_CHECK.matcher(analysisScope).find() && (IF_COND.matcher(analysisScope).find() || hasRaiseAtTarget)) {
            return new FrameAnalysis(objectName, targetLine, FrameKind.INCORRECT_DATA, false);
        }
        if (IF_COND.matcher(analysisScope).find() && (hasRaiseAtTarget || RAISE_APP.matcher(analysisScope).find())) {
            return new FrameAnalysis(objectName, targetLine, FrameKind.VALIDATION_CONDITION, false);
        }
        if (nearWhenOthers || hasRaiseAtTarget) {
            return new FrameAnalysis(objectName, targetLine, FrameKind.EXCEPTION_PROPAGATION, true);
        }
        return new FrameAnalysis(objectName, targetLine, FrameKind.INCONCLUSIVE, false);
    }

    private static FrameAnalysis choosePrimaryFrame(List<FrameAnalysis> frames) {
        // Prefer the first non-wrapper originating condition frame over pure propagation wrappers or inconclusive frames.
        return frames.stream()
                .filter(f -> !f.wrapperOnly() && f.kind() != FrameKind.EXCEPTION_PROPAGATION
                        && f.kind() != FrameKind.INCONCLUSIVE && f.kind() != FrameKind.WRAPPED)
                .findFirst()
                .orElseGet(() -> frames.stream()
                        .filter(f -> f.kind() == FrameKind.WRAPPED)
                        .findFirst()
                        .orElseGet(() -> frames.stream()
                                .filter(f -> f.kind() == FrameKind.INCONCLUSIVE)
                                .findFirst()
                                .orElse(frames.get(0))));
    }

    private static Finding toFinding(FrameKind kind) {
        return switch (kind) {
            case CALCULATION_FAILURE -> Finding.SOURCE_CALCULATION_FAILURE;
            case VALIDATION_CONDITION -> Finding.SOURCE_VALIDATION_CONDITION;
            case MISSING_CONFIGURATION -> Finding.SOURCE_MISSING_CONFIGURATION;
            case INCORRECT_DATA -> Finding.SOURCE_INCORRECT_DATA;
            case APPLICATION_DEFECT -> Finding.SOURCE_APPLICATION_DEFECT;
            case EXCEPTION_PROPAGATION -> Finding.SOURCE_EXCEPTION_PROPAGATION;
            case WRAPPED -> Finding.SOURCE_WRAPPED;
            case INCONCLUSIVE -> Finding.SOURCE_INCONCLUSIVE;
        };
    }
}
