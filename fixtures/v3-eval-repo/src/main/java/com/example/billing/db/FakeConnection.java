package com.example.billing.db;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLWarning;
import java.util.Map;
import java.util.Properties;
import java.util.concurrent.Executor;
import java.sql.*;

/** Stub JDBC connection for the lab — methods unused by the defect path throw. */
public class FakeConnection implements Connection {
    @Override public PreparedStatement prepareStatement(String sql) {
        return new FakePreparedStatement();
    }
    @Override public void close() {}
    @Override public boolean isClosed() { return false; }
    @Override public void setAutoCommit(boolean autoCommit) {}
    @Override public boolean getAutoCommit() { return true; }
    @Override public void commit() {}
    @Override public void rollback() {}
    @Override public DatabaseMetaData getMetaData() { throw new UnsupportedOperationException(); }
    @Override public void setReadOnly(boolean readOnly) {}
    @Override public boolean isReadOnly() { return false; }
    @Override public void setCatalog(String catalog) {}
    @Override public String getCatalog() { return ""; }
    @Override public void setTransactionIsolation(int level) {}
    @Override public int getTransactionIsolation() { return TRANSACTION_NONE; }
    @Override public SQLWarning getWarnings() { return null; }
    @Override public void clearWarnings() {}
    @Override public Statement createStatement() { throw new UnsupportedOperationException(); }
    @Override public Statement createStatement(int a, int b) { throw new UnsupportedOperationException(); }
    @Override public Statement createStatement(int a, int b, int c) { throw new UnsupportedOperationException(); }
    @Override public PreparedStatement prepareStatement(String sql, int a) { return prepareStatement(sql); }
    @Override public PreparedStatement prepareStatement(String sql, int a, int b) { return prepareStatement(sql); }
    @Override public PreparedStatement prepareStatement(String sql, int a, int b, int c) { return prepareStatement(sql); }
    @Override public PreparedStatement prepareStatement(String sql, int[] cols) { return prepareStatement(sql); }
    @Override public PreparedStatement prepareStatement(String sql, String[] cols) { return prepareStatement(sql); }
    @Override public CallableStatement prepareCall(String sql) { throw new UnsupportedOperationException(); }
    @Override public CallableStatement prepareCall(String sql, int a, int b) { throw new UnsupportedOperationException(); }
    @Override public CallableStatement prepareCall(String sql, int a, int b, int c) { throw new UnsupportedOperationException(); }
    @Override public String nativeSQL(String sql) { return sql; }
    @Override public Map<String,Class<?>> getTypeMap() { return Map.of(); }
    @Override public void setTypeMap(Map<String,Class<?>> map) {}
    @Override public void setHoldability(int holdability) {}
    @Override public int getHoldability() { return 0; }
    @Override public Savepoint setSavepoint() { throw new UnsupportedOperationException(); }
    @Override public Savepoint setSavepoint(String name) { throw new UnsupportedOperationException(); }
    @Override public void rollback(Savepoint savepoint) {}
    @Override public void releaseSavepoint(Savepoint savepoint) {}
    @Override public Clob createClob() { throw new UnsupportedOperationException(); }
    @Override public Blob createBlob() { throw new UnsupportedOperationException(); }
    @Override public NClob createNClob() { throw new UnsupportedOperationException(); }
    @Override public SQLXML createSQLXML() { throw new UnsupportedOperationException(); }
    @Override public boolean isValid(int timeout) { return true; }
    @Override public void setClientInfo(String name, String value) {}
    @Override public void setClientInfo(Properties properties) {}
    @Override public String getClientInfo(String name) { return null; }
    @Override public Properties getClientInfo() { return new Properties(); }
    @Override public Array createArrayOf(String typeName, Object[] elements) { throw new UnsupportedOperationException(); }
    @Override public Struct createStruct(String typeName, Object[] attributes) { throw new UnsupportedOperationException(); }
    @Override public void setSchema(String schema) {}
    @Override public String getSchema() { return ""; }
    @Override public void abort(Executor executor) {}
    @Override public void setNetworkTimeout(Executor executor, int milliseconds) {}
    @Override public int getNetworkTimeout() { return 0; }
    @Override public <T> T unwrap(Class<T> iface) { throw new UnsupportedOperationException(); }
    @Override public boolean isWrapperFor(Class<?> iface) { return false; }
}
