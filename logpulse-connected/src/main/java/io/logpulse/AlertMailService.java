package io.logpulse;

import static io.logpulse.Domain.Scope;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyStore;
import java.sql.Timestamp;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.Arrays;
import java.util.Base64;
import java.util.List;
import java.util.Properties;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManagerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

@Component
class AlertMailService {
    record Dispatch(long id, long incidentId, String severity, String recipient, String subject,
                    String mode, String status, String detail, Instant sentAt, String investigationId) {}

    private record MailConfig(String brevoKey, String webhookUrl, String host, int port, String user, String pass,
                              boolean startTls, String from, List<String> recipients) {}

    private static final DateTimeFormatter FILE_TS = DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss").withZone(ZoneOffset.UTC);

    private final JdbcTemplate jdbc;
    private final Clock clock;
    private final String defaultWebhookUrl;
    private final String defaultHost;
    private final int defaultPort;
    private final String defaultUser;
    private final String defaultPass;
    private final boolean defaultStartTls;
    private final String defaultFrom;
    private final String defaultTo;
    private final Path outboxDir;
    private final Path configFile;
    private final String publicUrl;

    @org.springframework.beans.factory.annotation.Autowired
    AlertMailService(
            JdbcTemplate jdbc,
            Clock clock,
            @Value("${logpulse.mail.webhook.url:}") String webhookUrl,
            @Value("${logpulse.mail.smtp.host:}") String smtpHost,
            @Value("${logpulse.mail.smtp.port:587}") int smtpPort,
            @Value("${logpulse.mail.smtp.username:}") String smtpUser,
            @Value("${logpulse.mail.smtp.password:}") String smtpPass,
            @Value("${logpulse.mail.smtp.starttls:true}") boolean smtpStartTls,
            @Value("${logpulse.mail.from:logpulse-noreply@localhost}") String mailFrom,
            @Value("${logpulse.mail.to:support-local-outbox@localhost}") String mailTo,
            @Value("${logpulse.mail.outbox:private/mail-outbox}") String outboxDir,
            @Value("${logpulse.mail.config:private/mail.properties}") String configFile,
            @Value("${logpulse.public-url:http://127.0.0.1:8787/}") String publicUrl) {
        this.jdbc = jdbc;
        this.clock = clock;
        this.defaultWebhookUrl = trim(webhookUrl);
        this.defaultHost = trim(smtpHost);
        this.defaultPort = smtpPort;
        this.defaultUser = trim(smtpUser);
        this.defaultPass = smtpPass == null ? "" : smtpPass;
        this.defaultStartTls = smtpStartTls;
        this.defaultFrom = trim(mailFrom).isEmpty() ? "logpulse-noreply@localhost" : trim(mailFrom);
        this.defaultTo = trim(mailTo).isEmpty() ? "support-local-outbox@localhost" : trim(mailTo);
        this.outboxDir = Path.of(outboxDir);
        this.configFile = Path.of(configFile);
        this.publicUrl = trim(publicUrl).isEmpty() ? "http://127.0.0.1:8787/" : trim(publicUrl);
    }

    AlertMailService(
            JdbcTemplate jdbc,
            Clock clock,
            String webhookUrl,
            String smtpHost,
            int smtpPort,
            String smtpUser,
            String smtpPass,
            boolean smtpStartTls,
            String mailFrom,
            String mailTo,
            String outboxDir,
            String configFile) {
        this(jdbc, clock, webhookUrl, smtpHost, smtpPort, smtpUser, smtpPass, smtpStartTls,
                mailFrom, mailTo, outboxDir, configFile, "http://127.0.0.1:8787/");
    }

    private MailConfig resolveConfig() {
        String webhookUrl = defaultWebhookUrl;
        String brevoKey = "";
        String host = defaultHost;
        int port = defaultPort;
        String user = defaultUser;
        String pass = defaultPass;
        boolean startTls = defaultStartTls;
        String from = defaultFrom;
        String toRaw = defaultTo;

        if (Files.isRegularFile(configFile)) {
            Properties p = new Properties();
            try (InputStream in = Files.newInputStream(configFile)) {
                p.load(in);
                if (!trim(p.getProperty("mail.webhook.url")).isEmpty()) webhookUrl = trim(p.getProperty("mail.webhook.url"));
                brevoKey = trim(p.getProperty("brevo.api.key"));
                if (!trim(p.getProperty("smtp.host")).isEmpty()) host = trim(p.getProperty("smtp.host"));
                if (!trim(p.getProperty("smtp.port")).isEmpty()) port = Integer.parseInt(trim(p.getProperty("smtp.port")));
                if (p.getProperty("smtp.username") != null) user = trim(p.getProperty("smtp.username"));
                if (p.getProperty("smtp.password") != null) pass = p.getProperty("smtp.password");
                if (p.getProperty("smtp.starttls") != null) startTls = Boolean.parseBoolean(trim(p.getProperty("smtp.starttls")));
                if (!trim(p.getProperty("mail.from")).isEmpty()) from = trim(p.getProperty("mail.from"));
                if (!trim(p.getProperty("mail.to")).isEmpty()) toRaw = trim(p.getProperty("mail.to"));
            } catch (Exception ex) {
                System.err.println("LP_MAIL_CONFIG_WARN | Failed reading " + configFile + ": " + safeMsg(ex.getMessage()));
            }
        }
        List<String> recipients = Arrays.stream(toRaw.split("[,;]"))
                .map(String::trim)
                .filter(s -> !s.isEmpty() && !s.contains("\r") && !s.contains("\n"))
                .toList();
        if (recipients.isEmpty()) recipients = List.of("support-local-outbox@localhost");
        return new MailConfig(brevoKey, webhookUrl, host, port, user, pass, startTls, from, recipients);
    }

    List<Dispatch> history(Scope scope) {
        return history(scope, null);
    }

    List<Dispatch> history(Scope scope, String investigationId) {
        String inv = investigationId == null ? "" : investigationId.trim();
        if (!inv.isEmpty()) {
            return jdbc.query("""
                    SELECT id, incident_id, severity, recipient, subject, mode, status, detail, sent_at,
                           COALESCE(investigation_id, '') AS investigation_id
                    FROM lp_mail_dispatch
                    WHERE scope = ? AND investigation_id = ?
                    ORDER BY sent_at DESC, id DESC LIMIT 50
                    """, (rs, n) -> mapDispatch(rs), scope.key(), inv);
        }
        return jdbc.query("""
                SELECT id, incident_id, severity, recipient, subject, mode, status, detail, sent_at,
                       COALESCE(investigation_id, '') AS investigation_id
                FROM lp_mail_dispatch WHERE scope = ? ORDER BY sent_at DESC, id DESC LIMIT 30
                """, (rs, n) -> mapDispatch(rs), scope.key());
    }

    private static Dispatch mapDispatch(java.sql.ResultSet rs) throws java.sql.SQLException {
        String inv = "";
        try {
            inv = rs.getString("investigation_id");
            if (inv == null) inv = "";
        } catch (java.sql.SQLException ignored) {
            inv = "";
        }
        return new Dispatch(
                rs.getLong("id"),
                rs.getLong("incident_id"),
                rs.getString("severity"),
                rs.getString("recipient"),
                rs.getString("subject"),
                rs.getString("mode"),
                rs.getString("status"),
                rs.getString("detail"),
                rs.getTimestamp("sent_at").toInstant(),
                inv);
    }

    Dispatch sendAlert(Scope scope, long incidentId, String severity, String subject, String body) {
        return sendAlert(scope, incidentId, severity, subject, body, "");
    }

    Dispatch sendAlert(Scope scope, long incidentId, String severity, String subject, String body, String investigationId) {
        MailConfig cfg = resolveConfig();
        Instant now = clock.instant();
        String safeSubj = (subject == null || subject.isBlank() ? "[LogPulse] Incident LP-" + incidentId : subject)
                .replaceAll("[\\r\\n]+", " ").trim();
        if (safeSubj.length() > 190) safeSubj = safeSubj.substring(0, 190);
        String safeBody = body == null ? "" : body;
        String recipientSummary = String.join(", ", cfg.recipients());
        if (recipientSummary.length() > 160) recipientSummary = recipientSummary.substring(0, 157) + "...";

        String mode;
        String status;
        String detail;

        if (!cfg.brevoKey().isEmpty()) {
            mode = "HTTPS_BREVO";
            try {
                sendViaBrevo(cfg, scope, incidentId, severity == null ? "UNKNOWN" : severity, safeSubj, safeBody, now);
                status = "SENT";
                detail = "Delivered via Brevo API to " + cfg.recipients().size() + " recipient(s)";
            } catch (Exception ex) {
                status = "FAILED";
                detail = "Brevo error: " + ex.getClass().getSimpleName() + ": " + safeMsg(ex.getMessage());
            }
        } else if (!cfg.webhookUrl().isEmpty()) {
            mode = "HTTPS_WEBHOOK";
            try {
                sendViaWebhook(cfg, safeSubj, safeBody);
                status = "SENT";
                detail = "Delivered via HTTPS webhook to " + cfg.recipients().size() + " recipient(s)";
            } catch (Exception ex) {
                status = "FAILED";
                detail = "Webhook error: " + ex.getClass().getSimpleName() + ": " + safeMsg(ex.getMessage());
            }
        } else if (!cfg.host().isEmpty()) {
            mode = "SMTP";
            try {
                sendViaSmtp(cfg, safeSubj, safeBody);
                status = "SENT";
                detail = "Delivered via SMTP " + cfg.host() + ":" + cfg.port() + " to " + cfg.recipients().size() + " recipient(s)";
            } catch (Exception ex) {
                status = "FAILED";
                detail = "SMTP error: " + ex.getClass().getSimpleName() + ": " + safeMsg(ex.getMessage());
            }
        } else {
            mode = "LOCAL_OUTBOX";
            try {
                Files.createDirectories(outboxDir);
                String filename = "alert-LP-" + incidentId + "-" + FILE_TS.format(now) + ".eml";
                Path file = outboxDir.resolve(filename);
                String eml = "From: " + cfg.from() + "\r\n"
                        + "To: " + String.join(", ", cfg.recipients()) + "\r\n"
                        + "Subject: " + safeSubj + "\r\n"
                        + "Date: " + now + "\r\n"
                        + "Content-Type: text/plain; charset=UTF-8\r\n\r\n"
                        + safeBody + "\r\n";
                Files.writeString(file, eml, StandardCharsets.UTF_8);
                status = "QUEUED_EML";
                detail = "Saved RFC-822 .eml to " + file.toString().replace('\\', '/') + " for " + cfg.recipients().size() + " recipient(s)";
            } catch (IOException ex) {
                status = "FAILED";
                detail = "Outbox write failed: " + safeMsg(ex.getMessage());
            }
        }

        if (detail.length() > 240) detail = detail.substring(0, 240);
        String inv = investigationId == null ? "" : investigationId.trim();
        jdbc.update("""
                INSERT INTO lp_mail_dispatch
                (scope, incident_id, severity, recipient, subject, mode, status, detail, sent_at, investigation_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """, scope.key(), incidentId, severity == null ? "UNKNOWN" : severity,
                recipientSummary, safeSubj, mode, status, detail, Timestamp.from(now), inv);
        System.out.println("LP_MAIL | INCIDENT=" + incidentId + " | INV=" + inv + " | SEVERITY=" + severity
                + " | RECIPIENTS=" + cfg.recipients().size() + " | MODE=" + mode + " | STATUS=" + status);
        if (!inv.isEmpty()) {
            return history(scope, inv).stream().findFirst().orElseThrow();
        }
        return history(scope).stream().findFirst().orElseThrow();
    }

    private void sendViaWebhook(MailConfig cfg, String subject, String body) throws IOException, InterruptedException {
        String payload = "{\"to\":" + jsonStr(String.join(",", cfg.recipients()))
                + ",\"subject\":" + jsonStr(subject)
                + ",\"body\":" + jsonStr(body) + "}";
        HttpClient.Builder cb = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(10))
                .followRedirects(HttpClient.Redirect.NORMAL);
        SSLContext winSsl = windowsRootSslContext();
        if (winSsl != null) cb.sslContext(winSsl);
        HttpClient client = cb.build();
        HttpRequest req = HttpRequest.newBuilder(URI.create(cfg.webhookUrl()))
                .timeout(Duration.ofSeconds(20))
                .header("Content-Type", "application/json; charset=UTF-8")
                .POST(HttpRequest.BodyPublishers.ofString(payload, StandardCharsets.UTF_8))
                .build();
        HttpResponse<String> resp = client.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        if (resp.statusCode() < 200 || resp.statusCode() >= 300) {
            throw new IOException("HTTP " + resp.statusCode() + ": " + safeMsg(resp.body()));
        }
    }

    private void sendViaBrevo(MailConfig cfg, Scope scope, long incidentId, String severity, String subject, String body, Instant now)
            throws IOException, InterruptedException {
        StringBuilder to = new StringBuilder("[");
        for (int i = 0; i < cfg.recipients().size(); i++) {
            if (i > 0) to.append(',');
            to.append("{\"email\":").append(jsonStr(cfg.recipients().get(i))).append('}');
        }
        to.append(']');
        String html = buildHtmlAlert(scope, incidentId, severity, subject, body, now, publicUrl);
        String payload = "{\"sender\":{\"email\":" + jsonStr(cfg.from()) + ",\"name\":\"LogPulse AI\"}"
                + ",\"to\":" + to
                + ",\"subject\":" + jsonStr(subject)
                + ",\"textContent\":" + jsonStr(body)
                + ",\"htmlContent\":" + jsonStr(html) + "}";
        HttpClient.Builder cb = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(10))
                .followRedirects(HttpClient.Redirect.NORMAL);
        SSLContext winSsl = windowsRootSslContext();
        if (winSsl != null) cb.sslContext(winSsl);
        HttpRequest req = HttpRequest.newBuilder(URI.create("https://api.brevo.com/v3/smtp/email"))
                .timeout(Duration.ofSeconds(20))
                .header("Content-Type", "application/json; charset=UTF-8")
                .header("Accept", "application/json")
                .header("api-key", cfg.brevoKey())
                .POST(HttpRequest.BodyPublishers.ofString(payload, StandardCharsets.UTF_8))
                .build();
        HttpResponse<String> resp = cb.build().send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        if (resp.statusCode() < 200 || resp.statusCode() >= 300) {
            throw new IOException("HTTP " + resp.statusCode() + ": " + safeMsg(resp.body()));
        }
    }

    static String buildHtmlAlert(Scope scope, long incidentId, String severity, String subject, String body, Instant now, String consoleUrl) {
        String sev = severity == null ? "UNKNOWN" : severity.toUpperCase();
        String badgeBg = switch (sev) {
            case "CRITICAL" -> "#dc2626";
            case "HIGH" -> "#d97706";
            case "MEDIUM" -> "#2563eb";
            default -> "#475569";
        };
        StringBuilder rows = new StringBuilder();
        for (String raw : body.split("\\r?\\n")) {
            String line = raw.trim();
            if (line.isEmpty()) continue;
            int colon = line.indexOf(':');
            if (colon > 0 && colon < 34 && !line.startsWith("http")) {
                String k = htmlEsc(line.substring(0, colon).trim());
                String v = htmlEsc(line.substring(colon + 1).trim());
                rows.append("<tr><td style=\"padding:6px 10px;font-weight:600;color:#334155;width:170px;vertical-align:top;border-bottom:1px solid #e2e8f0;\">")
                        .append(k)
                        .append("</td><td style=\"padding:6px 10px;color:#0f172a;border-bottom:1px solid #e2e8f0;\">")
                        .append(v).append("</td></tr>");
            } else {
                rows.append("<tr><td colspan=\"2\" style=\"padding:8px 10px;color:#1e293b;border-bottom:1px solid #e2e8f0;\">")
                        .append(htmlEsc(line)).append("</td></tr>");
            }
        }
        return "<div style=\"font-family:Segoe UI,Arial,sans-serif;max-width:680px;margin:0 auto;border:1px solid #cbd5e1;border-radius:8px;overflow:hidden;\">"
                + "<div style=\"background:#0f172a;color:#ffffff;padding:16px 20px;\">"
                + "<span style=\"display:inline-block;background:" + badgeBg + ";color:#ffffff;font-weight:700;font-size:12px;padding:3px 10px;border-radius:4px;letter-spacing:0.5px;\">"
                + htmlEsc(sev) + "</span>"
                + "<span style=\"margin-left:10px;font-size:13px;color:#94a3b8;\">Incident LP-" + incidentId + " &bull; " + htmlEsc(now.toString()) + "</span>"
                + "<h2 style=\"margin:10px 0 0 0;font-size:17px;font-weight:600;color:#f8fafc;\">" + htmlEsc(subject) + "</h2>"
                + "</div>"
                + "<table style=\"width:100%;border-collapse:collapse;font-size:13px;background:#ffffff;\">" + rows + "</table>"
                + "<div style=\"background:#f8fafc;padding:12px 20px;font-size:12px;color:#64748b;border-top:1px solid #e2e8f0;\">"
                + "Automated alert from <strong>LogPulse AI</strong> (" + htmlEsc(scope.site() + " / " + scope.mode().name()) + "). Review in console: <code>" + htmlEsc(consoleUrl) + "</code>"
                + "</div></div>";
    }

    private static String htmlEsc(String s) {
        return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;");
    }

    private static SSLContext windowsRootSslContext() {
        try {
            KeyStore ks = KeyStore.getInstance("Windows-ROOT");
            ks.load(null, null);
            TrustManagerFactory tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
            tmf.init(ks);
            SSLContext ctx = SSLContext.getInstance("TLS");
            ctx.init(null, tmf.getTrustManagers(), null);
            return ctx;
        } catch (Exception ignored) {
            return null;
        }
    }

    private static String jsonStr(String s) {
        if (s == null) return "\"\"";
        StringBuilder sb = new StringBuilder(s.length() + 16).append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"' -> sb.append("\\\"");
                case '\\' -> sb.append("\\\\");
                case '\r' -> sb.append("\\r");
                case '\n' -> sb.append("\\n");
                case '\t' -> sb.append("\\t");
                default -> {
                    if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
                    else sb.append(c);
                }
            }
        }
        return sb.append('"').toString();
    }

    private void sendViaSmtp(MailConfig cfg, String subject, String body) throws IOException {
        try (Socket raw = new Socket()) {
            raw.connect(new InetSocketAddress(cfg.host(), cfg.port()), 10_000);
            raw.setSoTimeout(15_000);
            Socket sock = raw;
            BufferedReader in = new BufferedReader(new InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8));
            BufferedWriter out = new BufferedWriter(new OutputStreamWriter(sock.getOutputStream(), StandardCharsets.UTF_8));

            expect(in, 220);
            cmd(out, in, "EHLO localhost", 250);
            if (cfg.startTls()) {
                cmd(out, in, "STARTTLS", 220);
                SSLSocket tls = (SSLSocket) ((SSLSocketFactory) SSLSocketFactory.getDefault())
                        .createSocket(sock, cfg.host(), cfg.port(), true);
                tls.startHandshake();
                sock = tls;
                in = new BufferedReader(new InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8));
                out = new BufferedWriter(new OutputStreamWriter(sock.getOutputStream(), StandardCharsets.UTF_8));
                cmd(out, in, "EHLO localhost", 250);
            }
            if (!cfg.user().isEmpty()) {
                String token = Base64.getEncoder().encodeToString(("\0" + cfg.user() + "\0" + cfg.pass()).getBytes(StandardCharsets.UTF_8));
                cmd(out, in, "AUTH PLAIN " + token, 235);
            }
            cmd(out, in, "MAIL FROM:<" + cfg.from() + ">", 250);
            for (String rcpt : cfg.recipients()) {
                cmd(out, in, "RCPT TO:<" + rcpt + ">", 250);
            }
            cmd(out, in, "DATA", 354);
            out.write("From: " + cfg.from() + "\r\n");
            out.write("To: " + String.join(", ", cfg.recipients()) + "\r\n");
            out.write("Subject: " + subject + "\r\n");
            out.write("Content-Type: text/plain; charset=UTF-8\r\n\r\n");
            for (String line : body.split("\\r?\\n")) {
                out.write((line.startsWith(".") ? "." + line : line) + "\r\n");
            }
            out.write(".\r\n");
            out.flush();
            expect(in, 250);
            cmd(out, in, "QUIT", 221);
        }
    }

    private static void cmd(BufferedWriter out, BufferedReader in, String line, int expected) throws IOException {
        out.write(line + "\r\n");
        out.flush();
        expect(in, expected);
    }

    private static void expect(BufferedReader in, int expected) throws IOException {
        String line;
        while ((line = in.readLine()) != null) {
            if (line.length() >= 4 && line.charAt(3) == ' ') {
                int code = Integer.parseInt(line.substring(0, 3));
                if (code != expected) throw new IOException("Expected " + expected + " got " + line);
                return;
            }
        }
        throw new IOException("Unexpected EOF from SMTP server");
    }

    private static String trim(String s) {
        return s == null ? "" : s.trim();
    }

    private static String safeMsg(String msg) {
        return msg == null ? "" : msg.replaceAll("[\\r\\n]+", " ");
    }
}
