package logpulse.triage;

import static logpulse.triage.Triage.Finding;

import java.nio.charset.StandardCharsets;
import java.security.*;
import java.sql.*;
import java.util.HexFormat;
import javax.sql.DataSource;

/** One reviewed body on a verified read-only DEV/UAT session. Neither store nor execute the text. */
public final class ReviewedPackage {
    private ReviewedPackage() {}
    private static final String SQL = """
            SELECT line, text FROM SYS.ALL_SOURCE
            WHERE owner = ? AND name = 'PGIPK_INSTALLMENT_COVER' AND type = 'PACKAGE BODY'
            ORDER BY line
            """;
    private static final String GL_SQL = """
            SELECT line, text FROM SYS.ALL_SOURCE
            WHERE owner = ? AND name = 'PGIPK_GL' AND type = 'PACKAGE BODY'
            ORDER BY line
            """;

    static void addLine(MessageDigest md, int line, String source) {
        byte[] bytes = source.getBytes(StandardCharsets.UTF_8);
        md.update((line + ":" + bytes.length + ":").getBytes(StandardCharsets.US_ASCII));
        md.update(bytes);
    }

    private static boolean reviewed(String owner, String digest) {
        return owner != null && !owner.isBlank() && digest != null && digest.matches("[0-9a-fA-F]{64}");
    }

    public static Finding inspect(DataSource verifiedTarget, String owner, String expectedSha256) {
        if (verifiedTarget == null || !reviewed(owner, expectedSha256)) return Finding.CHECK_UNAVAILABLE;
        try (Connection c = verifiedTarget.getConnection()) {
            return inspectSession(c, owner, expectedSha256);
        } catch (SQLException ignored) {
            return Finding.CHECK_UNAVAILABLE;
        }
    }

    public static Finding inspectSession(Connection session, String owner, String expectedSha256) {
        return compare(session, owner, expectedSha256, false);
    }

    public static Finding inspectFinance(Connection session, String owner, String expectedSha256) {
        return compare(session, owner, expectedSha256, true);
    }

    private static Finding compare(Connection session, String owner, String expectedSha256, boolean finance) {
        if (session == null || !reviewed(owner, expectedSha256)) return Finding.CHECK_UNAVAILABLE;
        try (PreparedStatement p = session.prepareStatement(finance ? GL_SQL : SQL)) {
            p.setString(1, owner);
            p.setQueryTimeout(5);
            p.setMaxRows(10001);
            p.setFetchSize(100);
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            int lines = 0;
            try (ResultSet rs = p.executeQuery()) {
                while (rs.next()) {
                    String src = rs.getString(2);
                    if (++lines > 10000 || rs.getInt(1) != lines || src == null || src.length() > 4000)
                        return Finding.CHECK_UNAVAILABLE;
                    addLine(md, lines, src);
                }
            }
            if (lines == 0) return Finding.CHECK_UNAVAILABLE;
            if (!MessageDigest.isEqual(md.digest(), HexFormat.of().parseHex(expectedSha256))) return Finding.PACKAGE_CHANGED;
            return finance ? Finding.GL_COMPARISON_BODY_MATCHES : Finding.RULE_MATCHES_REVIEWED_ZERO_BRANCH;
        } catch (SQLException | NoSuchAlgorithmException ignored) {
            return Finding.CHECK_UNAVAILABLE;
        }
    }
}
