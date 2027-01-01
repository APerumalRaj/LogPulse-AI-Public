package com.example.billing.db;

import java.sql.Connection;
import java.sql.SQLException;
import java.util.ArrayDeque;
import java.util.Deque;

/** Minimal synthetic pool — not a production Hikari fork. */
public class ConnectionPool {
    private final Deque<Connection> idle = new ArrayDeque<>();
    private final int maxSize;
    private int leased;

    public ConnectionPool(int maxSize) {
        this.maxSize = maxSize;
    }

    public synchronized Connection borrow() throws SQLException {
        if (!idle.isEmpty()) {
            leased++;
            return idle.removeFirst();
        }
        if (leased >= maxSize) {
            throw new SQLException("Connection is not available: pool exhausted (max=" + maxSize + ")");
        }
        leased++;
        return new FakeConnection();
    }

    public synchronized void release(Connection connection) {
        if (connection == null) return;
        idle.addLast(connection);
        leased = Math.max(0, leased - 1);
    }

    public synchronized int active() {
        return leased;
    }

    public int maximum() {
        return maxSize;
    }
}
