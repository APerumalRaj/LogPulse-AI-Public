package io.logpulse;

import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Separate local dependency process surface for lab latency injection.
 * Bound only on loopback; delay is administrative, response body never names faults.
 */
final class LabDependencyStub {
    private static HttpServer server;
    private static final AtomicLong delayMs = new AtomicLong(0);
    private static int port = -1;

    private LabDependencyStub() {}

    static synchronized int ensureStarted() throws IOException {
        if (server != null) return port;
        HttpServer s = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        s.createContext("/upstream/health", exchange -> {
            long d = delayMs.get();
            if (d > 0) {
                try {
                    Thread.sleep(Math.min(d, 20_000));
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            }
            byte[] body = "{\"status\":\"UP\",\"service\":\"lab-upstream\"}".getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, body.length);
            try (OutputStream os = exchange.getResponseBody()) {
                os.write(body);
            }
        });
        s.setExecutor(Executors.newCachedThreadPool());
        s.start();
        server = s;
        port = s.getAddress().getPort();
        return port;
    }

    static void setDelayMs(long ms) {
        delayMs.set(Math.max(0, ms));
    }

    static long getDelayMs() {
        return delayMs.get();
    }

    static String healthUrl() throws IOException {
        int p = ensureStarted();
        return "http://127.0.0.1:" + p + "/upstream/health";
    }

    static synchronized void stop() {
        if (server != null) {
            server.stop(0);
            server = null;
            port = -1;
        }
        delayMs.set(0);
    }
}
