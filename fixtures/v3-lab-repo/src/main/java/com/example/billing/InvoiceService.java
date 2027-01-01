package com.example.billing;

import com.example.billing.config.PoolSettings;
import com.example.billing.db.ConnectionPool;
import com.example.billing.remote.RatingClient;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;

/**
 * Synthetic billing service used only in the disposable V3 lab repository.
 */
public class InvoiceService {
    private final ConnectionPool pool;
    private final RatingClient ratingClient;
    private final PoolSettings settings;

    public InvoiceService(ConnectionPool pool, RatingClient ratingClient, PoolSettings settings) {
        this.pool = pool;
        this.ratingClient = ratingClient;
        this.settings = settings;
    }

    /**
     * INTENTIONAL DEFECT (pool leak): connection is not closed on the happy path
     * when rating succeeds, which exhausts the small Hikari-like pool under load.
     */
    public String generateInvoice(String accountId) throws SQLException {
        Connection connection = pool.borrow();
        try {
            String premium = loadPremium(connection, accountId);
            String rating = ratingClient.rate(accountId, premium);
            // Missing connection.close() / pool.release(connection) on success.
            return "INV-" + accountId + "-" + rating;
        } catch (RuntimeException ex) {
            pool.release(connection);
            throw ex;
        }
    }

    private String loadPremium(Connection connection, String accountId) throws SQLException {
        try (PreparedStatement ps = connection.prepareStatement("SELECT premium FROM accounts WHERE id = ?")) {
            ps.setString(1, accountId);
            try (ResultSet rs = ps.executeQuery()) {
                if (!rs.next()) {
                    throw new IllegalArgumentException("unknown account");
                }
                return rs.getString(1);
            }
        }
    }

    public int configuredMaxPool() {
        return settings.maxPoolSize();
    }
}
