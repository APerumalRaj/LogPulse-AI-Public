package com.example.billing.remote;

/** Synthetic remote rating dependency. */
public class RatingClient {
    private final long timeoutMs;

    public RatingClient(long timeoutMs) {
        this.timeoutMs = timeoutMs;
    }

    public String rate(String accountId, String premium) {
        // Healthy path for the pool-leak scenario (no injected latency here).
        if (accountId == null) throw new IllegalArgumentException("accountId");
        return "R" + premium.hashCode();
    }

    public long timeoutMs() {
        return timeoutMs;
    }
}
