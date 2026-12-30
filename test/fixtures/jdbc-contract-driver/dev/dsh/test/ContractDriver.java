package dev.dsh.test;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.Driver;
import java.sql.DriverManager;
import java.sql.DriverPropertyInfo;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.sql.SQLFeatureNotSupportedException;
import java.sql.Statement;
import java.util.Properties;
import java.util.logging.Logger;

/**
 * A dependency-free JDBC driver for the bridge contract tests. It exposes Oracle /
 * OceanBase Connector/J's proprietary type codes and keeps read-only / isolation state on the
 * physical connection, like a real driver does. The bridge talks to it through a real JVM.
 */
public final class ContractDriver implements Driver {
  static {
    try {
      DriverManager.registerDriver(new ContractDriver());
    } catch (SQLException impossible) {
      throw new ExceptionInInitializerError(impossible);
    }
  }

  private static final String[] NAMES = {
      "BF", "BD", "TSTZ", "TSLTZ", "RID", "BF_NAN", "BD_INFINITY",
  };
  private static final int[] TYPES = {100, 101, -101, -102, -8, 100, 101};
  private static final String[] TYPE_NAMES = {
      "BINARY_FLOAT", "BINARY_DOUBLE", "TIMESTAMP WITH TIME ZONE",
      "TIMESTAMP WITH LOCAL TIME ZONE", "ROWID", "BINARY_FLOAT", "BINARY_DOUBLE",
  };

  @Override
  public Connection connect(String url, Properties info) throws SQLException {
    if (!acceptsURL(url)) return null;
    return connection(new State(url.contains("readonly")));
  }

  @Override
  public boolean acceptsURL(String url) {
    return url != null && url.startsWith("jdbc:contract:");
  }

  @Override
  public DriverPropertyInfo[] getPropertyInfo(String url, Properties info) {
    return new DriverPropertyInfo[0];
  }

  @Override
  public int getMajorVersion() { return 1; }

  @Override
  public int getMinorVersion() { return 0; }

  @Override
  public boolean jdbcCompliant() { return false; }

  @Override
  public Logger getParentLogger() throws SQLFeatureNotSupportedException {
    throw new SQLFeatureNotSupportedException();
  }

  private static final class State {
    boolean autoCommit = true;
    boolean readOnly;
    int isolation = Connection.TRANSACTION_READ_COMMITTED;
    boolean closed;
    boolean resultServed;
    int rowIndex;
    String sql = "";

    State(boolean readOnly) {
      this.readOnly = readOnly;
    }
  }

  private static Connection connection(State state) {
    return proxy(Connection.class, (proxy, method, args) -> {
      switch (method.getName()) {
        case "getMetaData": return metaData();
        case "createStatement": return statement(state, Statement.class, "");
        case "prepareStatement": {
          String sql = String.valueOf(args[0]);
          if (sql.trim().regionMatches(true, 0, "ALTER SESSION", 0, 13)) {
            throw new SQLException("ALTER SESSION cannot be server-prepared");
          }
          return statement(state, PreparedStatement.class, sql);
        }
        case "prepareCall": return statement(state, PreparedStatement.class, String.valueOf(args[0]));
        case "getAutoCommit": return state.autoCommit;
        case "setAutoCommit": state.autoCommit = (Boolean) args[0]; return null;
        case "isReadOnly": return state.readOnly;
        case "setReadOnly": state.readOnly = (Boolean) args[0]; return null;
        case "getTransactionIsolation": return state.isolation;
        case "setTransactionIsolation": state.isolation = (Integer) args[0]; return null;
        case "commit": case "rollback": return null;
        case "isValid": return !state.closed;
        case "isClosed": return state.closed;
        case "close": state.closed = true; return null;
        case "getWarnings": return null;
        case "clearWarnings": return null;
        default: return defaultValue(method.getReturnType());
      }
    });
  }

  private static DatabaseMetaData metaData() {
    return proxy(DatabaseMetaData.class, (proxy, method, args) -> {
      switch (method.getName()) {
        case "getDatabaseProductName": return "Contract JDBC";
        case "getDatabaseProductVersion": return "1.0";
        case "getDriverName": return "Contract JDBC Driver";
        case "getDriverVersion": return "1.0";
        case "supportsTransactions": return true;
        default: return defaultValue(method.getReturnType());
      }
    });
  }

  private static <T extends Statement> T statement(State state, Class<T> type, String preparedSql) {
    state.sql = preparedSql;
    boolean[] statementClosed = {false};
    return proxy(type, (proxy, method, args) -> {
      if (statementClosed[0] && !"close".equals(method.getName()) && !"isClosed".equals(method.getName())) {
        throw new SQLException("Cannot do an operation on a closed statement");
      }
      switch (method.getName()) {
        case "execute": {
          String sql = (args == null || args.length == 0 ? state.sql : String.valueOf(args[0])).trim();
          if (sql.equalsIgnoreCase("ABORT")) throw new SQLException("current transaction is aborted", "25P02");
          state.sql = sql;
          state.resultServed = false;
          state.rowIndex = 0;
          return sql.regionMatches(true, 0, "SELECT", 0, 6);
        }
        case "executeQuery": {
          String sql = (args == null || args.length == 0 ? state.sql : String.valueOf(args[0])).trim();
          state.sql = sql;
          state.resultServed = false;
          state.rowIndex = 0;
          return resultSet(state, sql);
        }
        case "getResultSet": return resultSet(state, state.sql);
        case "getUpdateCount": return -1;
        case "getMoreResults": return false;
        case "getWarnings": case "getConnection": return null;
        case "isClosed": return statementClosed[0];
        case "close": statementClosed[0] = true; return null;
        case "cancel": case "setFetchSize": case "setQueryTimeout": case "setObject": return null;
        default: return defaultValue(method.getReturnType());
      }
    });
  }

  private static ResultSet resultSet(State state, String sql) {
    boolean paged = "SELECT STRICT_PAGED".equalsIgnoreCase(sql.trim());
    return proxy(ResultSet.class, (proxy, method, args) -> {
      switch (method.getName()) {
        case "next":
          if (paged) {
            if (state.rowIndex >= 604) return false;
            state.rowIndex += 1;
            return true;
          }
          if (state.resultServed) return false;
          state.resultServed = true;
          return true;
        case "getMetaData": return paged ? pagedMetaData() : resultMetaData();
        case "wasNull": return false;
        case "close": return null;
        case "getString": return string((Integer) args[0]);
        case "getFloat": return (Integer) args[0] == 6 ? Float.NaN : 1.25f;
        case "getDouble": return (Integer) args[0] == 7 ? Double.POSITIVE_INFINITY : -2.5d;
        case "getLong": return paged ? (long) state.rowIndex : 7L;
        case "getObject": return paged ? (long) state.rowIndex : "ORACLE_TYPES".equals(sql) ? "typed" : 7L;
        default: return defaultValue(method.getReturnType());
      }
    });
  }

  private static ResultSetMetaData pagedMetaData() {
    return proxy(ResultSetMetaData.class, (proxy, method, args) -> {
      switch (method.getName()) {
        case "getColumnCount": return 1;
        case "getColumnName": case "getColumnLabel": return "N";
        case "getColumnType": return java.sql.Types.BIGINT;
        case "getColumnTypeName": return "BIGINT";
        case "getPrecision": return 19;
        case "getScale": return 0;
        case "getColumnDisplaySize": return 20;
        case "isNullable": return ResultSetMetaData.columnNoNulls;
        case "isAutoIncrement": return false;
        case "getSchemaName": return "";
        case "getTableName": return "";
        default: return defaultValue(method.getReturnType());
      }
    });
  }

  private static String string(int column) {
    switch (column) {
      case 3: return "2025-01-02 03:04:05.123456 +08:00";
      case 4: return "2025-01-02 03:04:05.654321";
      case 5: return "AAJ+ContractRowId";
      default: return "1";
    }
  }

  private static ResultSetMetaData resultMetaData() {
    return proxy(ResultSetMetaData.class, (proxy, method, args) -> {
      int column = args == null || args.length == 0 ? 0 : ((Integer) args[0]) - 1;
      switch (method.getName()) {
        case "getColumnCount": return NAMES.length;
        case "getColumnName": case "getColumnLabel": return NAMES[column];
        case "getColumnType": return TYPES[column];
        case "getColumnTypeName": return TYPE_NAMES[column];
        case "getPrecision": return 38;
        case "getScale": return 0;
        case "getColumnDisplaySize": return 64;
        case "isNullable": return ResultSetMetaData.columnNullable;
        case "isAutoIncrement": return false;
        case "getSchemaName": return "APP";
        case "getTableName": return "TYPES_T";
        default: return defaultValue(method.getReturnType());
      }
    });
  }

  @SuppressWarnings("unchecked")
  private static <T> T proxy(Class<T> type, InvocationHandler handler) {
    return (T) Proxy.newProxyInstance(ContractDriver.class.getClassLoader(), new Class<?>[]{type}, (proxy, method, args) -> {
      if (method.getDeclaringClass() == Object.class) {
        switch (method.getName()) {
          case "toString": return type.getSimpleName() + "Proxy";
          case "hashCode": return System.identityHashCode(proxy);
          case "equals": return proxy == args[0];
          default: break;
        }
      }
      return handler.invoke(proxy, method, args);
    });
  }

  private static Object defaultValue(Class<?> type) {
    if (!type.isPrimitive()) return null;
    if (type == boolean.class) return false;
    if (type == byte.class) return (byte) 0;
    if (type == short.class) return (short) 0;
    if (type == int.class) return 0;
    if (type == long.class) return 0L;
    if (type == float.class) return 0f;
    if (type == double.class) return 0d;
    if (type == char.class) return '\0';
    return null;
  }
}
