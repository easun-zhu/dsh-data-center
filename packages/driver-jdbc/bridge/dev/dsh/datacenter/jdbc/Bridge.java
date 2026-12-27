package dev.dsh.datacenter.jdbc;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.sql.CallableStatement;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.Driver;
import java.sql.ParameterMetaData;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.sql.Savepoint;
import java.sql.SQLWarning;
import java.sql.Statement;
import java.sql.Types;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.ServiceLoader;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * The JDBC bridge: one JVM per driver group, speaking JSON lines over stdin / stdout with the
 * SDK's sidecar client (design: docs/JDBC驱动接入设计-2026-12-26.md §5).
 *
 * <pre>
 *   request   one line of JSON on stdin:   { "id": 1, "kind": "execute", ... }
 *   reply     one line of JSON on stdout:  { "id": 1, "ok": true, ...body }
 *                                       or { "id": 1, "ok": false, "error": { message, className, sqlState, ... } }
 * </pre>
 *
 * <p>The driver JARs are on the class path at launch; {@code hello} instantiates exactly one
 * {@link java.sql.Driver} (never {@code DriverManager}) and every session calls its
 * {@code connect(url, props)}. A reader thread parses frames; each session owns a single-thread
 * executor (a {@link Connection} is not safe for concurrent use) while {@code cancel} stays on the
 * reader thread, because the session thread is busy inside the statement it must interrupt. The
 * end of stdin shuts everything down: the JVM never outlives the Host that spawned it.
 */
public final class Bridge {
  static final String BRIDGE_VERSION = "1";
  static final boolean DEBUG = Boolean.getBoolean("dev.dsh.jdbc.debug");
  /** Per-batch row byte budget when the request names none. */
  static final long HARD_ROW_BUDGET = 64L * 1024 * 1024;
  /** Per-cell byte budget when the request names none. */
  static final long HARD_CELL_BUDGET = 16L * 1024 * 1024;
  static final long SAFE_INTEGER = 9007199254740991L;

  private final PrintStream out;
  private final Object writeLock = new Object();
  private final Map<String, Session> sessions = new ConcurrentHashMap<>();
  private Driver driver;
  private String driverClass;
  private String driverVersion;
  private int driverMajor;
  private List<String> driverClasses = new ArrayList<>();
  private volatile boolean shuttingDown;

  private Bridge(PrintStream out) { this.out = out; }

  public static void main(String[] args) {
    PrintStream out = new PrintStream(new FileOutputStream(FileDescriptor.out), true, StandardCharsets.UTF_8);
    BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    new Bridge(out).run(in);
  }

  void run(BufferedReader in) {
    try {
      String line;
      while (!shuttingDown && (line = in.readLine()) != null) {
        line = line.trim();
        if (line.isEmpty()) continue;
        long id = -1;
        try {
          Map<String, Object> request = Json.parseObject(line);
          Object rawId = request.get("id");
          if (rawId instanceof Number) id = ((Number) rawId).longValue();
          dispatch(id, request);
        } catch (Json.JsonError e) {
          debug("bad frame: " + e.getMessage());
        } catch (Throwable t) {
          replyError(id, failure(t, null));
        }
      }
    } catch (IOException e) {
      debug("stdin closed: " + e);
    }
    shutdownAll();
    System.exit(0);
  }

  private void dispatch(long id, Map<String, Object> request) throws SQLException {
    String kind = str(request, "kind");
    if (kind == null) throw failure("protocol", "a frame needs a kind");
    switch (kind) {
      case "hello": hello(id, request); return;
      case "acceptsUrl": acceptsUrl(id, request); return;
      case "open": open(id, request); return;
      case "cancel": cancel(id, request); return;
      case "shutdown":
        reply(id, Json.obj());
        shuttingDown = true;
        return;
      default:
        break;
    }
    String sessionId = str(request, "sessionId");
    Session session = sessionId == null ? null : sessions.get(sessionId);
    if (session == null) throw failure("no-session", "unknown sessionId \"" + sessionId + "\"");
    session.submit(id, request);
  }

  // ---- frames on the reader thread -----------------------------------------------------------------------

  private void hello(long id, Map<String, Object> request) throws SQLException {
    String wanted = str(request, "driverClass");
    List<String> found = new ArrayList<>();
    Driver chosen = null;
    if (wanted != null && !wanted.isEmpty()) {
      try {
        Class<?> type = Class.forName(wanted);
        Object instance = type.getDeclaredConstructor().newInstance();
        if (!(instance instanceof Driver)) throw new ClassCastException(wanted + " is not a java.sql.Driver");
        chosen = (Driver) instance;
      } catch (Throwable t) {
        throw failure("no-driver", wanted + " could not be instantiated: " + t);
      }
      found.add(wanted);
    } else {
      for (Driver candidate : ServiceLoader.load(java.sql.Driver.class)) {
        found.add(candidate.getClass().getName());
        if (chosen == null) chosen = candidate;
      }
    }
    if (chosen == null) throw failure("no-driver", "no java.sql.Driver implementation is on the class path");
    driver = chosen;
    driverClass = chosen.getClass().getName();
    driverClasses = found;
    driverMajor = chosen.getMajorVersion();
    Package pkg = chosen.getClass().getPackage();
    String version = pkg == null ? null : pkg.getImplementationVersion();
    driverVersion = version == null || version.isEmpty() ? Integer.toString(driverMajor) : version;
    reply(id, Json.obj(
        "bridgeVersion", BRIDGE_VERSION,
        "javaVersion", System.getProperty("java.version"),
        "driverClass", driverClass,
        "driverVersion", driverVersion,
        "majorVersion", (long) driverMajor,
        "classes", driverClasses,
        "pid", ProcessHandle.current().pid()));
  }

  /** Whether the loaded driver recognises a URL: the test load's answer without any server. */
  private void acceptsUrl(long id, Map<String, Object> request) throws SQLException {
    if (driver == null) throw failure("no-driver", "hello must load a driver first");
    String url = str(request, "url");
    if (url == null || url.isEmpty()) throw failure("protocol", "acceptsUrl needs a url");
    boolean accepts;
    try { accepts = driver.acceptsURL(url); } catch (SQLException e) { accepts = false; }
    reply(id, Json.obj("accepts", accepts));
  }

  private void open(long id, Map<String, Object> request) throws SQLException {
    if (driver == null) throw failure("no-driver", "hello must load a driver before any session opens");
    String sessionId = str(request, "sessionId");
    if (sessionId == null || sessionId.isEmpty()) throw failure("protocol", "open needs a sessionId");
    String url = str(request, "url");
    if (url == null || url.isEmpty()) throw failure("protocol", "open needs a url");
    Properties props = new Properties();
    Map<?, ?> properties = mapOf(request, "properties");
    if (properties != null) for (Map.Entry<?, ?> entry : properties.entrySet()) props.setProperty(String.valueOf(entry.getKey()), String.valueOf(entry.getValue()));
    String user = str(request, "user");
    String password = str(request, "password");
    if (user != null) props.setProperty("user", user);
    if (password != null) props.setProperty("password", password);
    Connection connection = driver.connect(url, props);
    if (connection == null) throw failure("no-driver", "the driver did not accept the URL " + redact(url));
    Session session = new Session(sessionId, connection);
    Session previous = sessions.put(sessionId, session);
    if (previous != null) previous.closeQuietly();
    boolean readOnly = Boolean.TRUE.equals(request.get("readOnly"));
    if (readOnly) connection.setReadOnly(true);
    DatabaseMetaData meta = connection.getMetaData();
    reply(id, Json.obj(
        "sessionId", sessionId,
        "productName", meta.getDatabaseProductName(),
        "productVersion", meta.getDatabaseProductVersion(),
        "driverName", meta.getDriverName(),
        "driverVersion", meta.getDriverVersion(),
        "autoCommit", connection.getAutoCommit(),
        "isolation", (long) connection.getTransactionIsolation(),
        "readOnly", connection.isReadOnly()));
  }

  private void cancel(long id, Map<String, Object> request) throws SQLException {
    String sessionId = str(request, "sessionId");
    Session session = sessionId == null ? null : sessions.get(sessionId);
    if (session == null) throw failure("no-session", "unknown sessionId \"" + sessionId + "\"");
    session.cancelRequested.set(true);
    Statement statement = session.current;
    String cancelError = null;
    if (statement != null) {
      try { statement.cancel(); } catch (SQLException e) { cancelError = e.getMessage(); }
    }
    reply(id, Json.obj("cancelled", Boolean.TRUE, "found", statement != null, "cancelError", cancelError));
  }

  private void shutdownAll() {
    for (Session session : sessions.values()) session.closeQuietly();
    sessions.clear();
  }

  // ---- sessions ------------------------------------------------------------------------------------------

  final class Session {
    final String id;
    final Connection connection;
    final ExecutorService executor;
    final AtomicBoolean cancelRequested = new AtomicBoolean();
    final Map<Integer, Cursor> cursors = new HashMap<>();
    final Map<Integer, Statement> statements = new HashMap<>();
    final Map<String, Savepoint> savepoints = new HashMap<>();
    volatile Statement current;
    volatile boolean aborted;
    private int nextId = 1;
    private boolean closed;

    Session(String id, Connection connection) {
      this.id = id;
      this.connection = connection;
      String sessionId = id;
      this.executor = Executors.newSingleThreadExecutor(r -> {
        Thread thread = new Thread(r, "dc-jdbc-session-" + sessionId);
        thread.setDaemon(true);
        return thread;
      });
    }

    void submit(long id, Map<String, Object> request) {
      executor.execute(() -> {
        try {
          handle(id, request);
        } catch (Throwable t) {
          if (DEBUG) t.printStackTrace(System.err);
          replyError(id, failure(t, this));
        }
      });
    }

    private void handle(long id, Map<String, Object> request) throws Exception {
      switch (str(request, "kind")) {
        case "close": close(); reply(id, Json.obj()); return;
        case "ping": ping(id, request); return;
        case "transaction": transaction(id, request); return;
        case "status": reply(id, status()); return;
        case "execute": execute(id, request); return;
        case "fetch": fetch(id, request); return;
        case "next": next(id, request); return;
        case "cursorClose": cursorClose(id, request); return;
        case "statementClose": statementClose(id, request); return;
        case "query": query(id, request); return;
        case "metadata": metadata(id, request); return;
        default: throw failure("protocol", "unknown frame kind \"" + str(request, "kind") + "\"");
      }
    }

    void close() throws SQLException {
      if (closed) return;
      closed = true;
      SQLException failure = null;
      for (Cursor cursor : new ArrayList<>(cursors.values())) { try { cursor.close(false); } catch (SQLException e) { failure = e; } }
      cursors.clear();
      for (Statement statement : new ArrayList<>(statements.values())) { try { statement.close(); } catch (SQLException e) { failure = e; } }
      statements.clear();
      try { connection.close(); } catch (SQLException e) { failure = e; }
      executor.shutdown();
      sessions.remove(id, this);
      if (failure != null) throw failure;
    }

    void closeQuietly() {
      try { close(); } catch (SQLException e) { debug("session " + id + " close failed: " + e.getMessage()); }
    }

    private void ping(long id, Map<String, Object> request) throws SQLException {
      int timeoutMs = intOf(request, "timeoutMs", 0);
      int seconds = timeoutMs <= 0 ? 5 : Math.max(1, (timeoutMs + 999) / 1000);
      boolean valid;
      try { valid = connection.isValid(seconds); } catch (SQLException e) { noteAbort(e); throw e; }
      reply(id, Json.obj("valid", valid));
    }

    private Map<String, Object> status() throws SQLException {
      boolean autoCommit = connection.getAutoCommit();
      return Json.obj(
          "autoCommit", autoCommit,
          "isolation", (long) connection.getTransactionIsolation(),
          "readOnly", connection.isReadOnly(),
          "aborted", aborted && !autoCommit);
    }

    private void transaction(long id, Map<String, Object> request) throws SQLException {
      String action = str(request, "action");
      String isolation = str(request, "isolation");
      Boolean readOnly = request.get("readOnly") instanceof Boolean ? (Boolean) request.get("readOnly") : null;
      String name = str(request, "name");
      try {
        switch (action == null ? "" : action) {
          case "begin":
            if (!connection.getAutoCommit()) connection.setAutoCommit(true);
            if (isolation != null) connection.setTransactionIsolation(isolationOf(isolation));
            if (readOnly != null) connection.setReadOnly(readOnly);
            connection.setAutoCommit(false);
            aborted = false;
            savepoints.clear();
            break;
          case "commit": {
            if (connection.getAutoCommit()) throw failure("protocol", "no transaction is open");
            boolean rolledBack = aborted;
            connection.commit();
            connection.setAutoCommit(true);
            aborted = false;
            savepoints.clear();
            reply(id, Json.obj("autoCommit", Boolean.TRUE, "isolation", (long) connection.getTransactionIsolation(), "readOnly", connection.isReadOnly(), "aborted", Boolean.FALSE, "outcome", rolledBack ? "rollback" : "commit"));
            return;
          }
          case "rollback":
            if (!connection.getAutoCommit()) {
              connection.rollback();
              connection.setAutoCommit(true);
            }
            aborted = false;
            savepoints.clear();
            break;
          case "savepoint":
            if (connection.getAutoCommit()) throw failure("protocol", "no transaction is open");
            if (name == null) throw failure("protocol", "savepoint needs a name");
            savepoints.put(name, connection.setSavepoint(name));
            break;
          case "rollbackTo":
            if (!savepoints.containsKey(name)) throw failure("protocol", "unknown savepoint \"" + name + "\"");
            connection.rollback(savepoints.get(name));
            break;
          case "release":
            if (!savepoints.containsKey(name)) throw failure("protocol", "unknown savepoint \"" + name + "\"");
            connection.releaseSavepoint(savepoints.remove(name));
            break;
          default:
            throw failure("protocol", "unknown transaction action \"" + action + "\"");
        }
        reply(id, status());
      } catch (SQLException e) {
        noteAbort(e);
        throw e;
      }
    }

    private void execute(long id, Map<String, Object> request) throws Exception {
      String sql = str(request, "sql");
      if (sql == null || sql.isEmpty()) throw failure("protocol", "execute needs sql");
      boolean call = Boolean.TRUE.equals(request.get("call"));
      List<Object> params = list(request, "params");
      List<String> modes = listOfStrings(request, "paramModes");
      Limits limits = Limits.of(request);
      boolean continuable = Boolean.TRUE.equals(request.get("continuable"));
      cancelRequested.set(false);
      // A plain Statement only when there is nothing to bind; PreparedStatement / CallableStatement otherwise.
      PreparedStatement prepared = call ? connection.prepareCall(sql) : params.isEmpty() ? null : connection.prepareStatement(sql);
      Statement statement = prepared == null ? connection.createStatement() : prepared;
      current = statement;
      try {
        if (limits.fetchSize > 0) statement.setFetchSize(limits.fetchSize);
        if (limits.timeoutMs > 0) statement.setQueryTimeout(Math.max(1, (limits.timeoutMs + 999) / 1000));
        if (call && prepared instanceof CallableStatement) {
          CallableStatement callable = (CallableStatement) statement;
          ParameterMetaData parameterMeta = null;
          try { parameterMeta = callable.getParameterMetaData(); } catch (SQLException | AbstractMethodError ignored) { /* no metadata: fall back to OTHER */ }
          for (int index = 0; index < modes.size(); index++) {
            if ("in".equals(modes.get(index))) continue;
            int type = Types.OTHER;
            if (parameterMeta != null) {
              try {
                int declared = parameterMeta.getParameterType(index + 1);
                if (declared != 0 && declared != Types.OTHER && declared != Types.NULL) type = declared;
              } catch (SQLException | AbstractMethodError ignored) { /* keep OTHER */ }
            }
            try {
              callable.registerOutParameter(index + 1, type);
            } catch (SQLException unsupportedType) {
              // Oracle's PL/SQL CallableStatement does not expose parameter types and refuses
              // Types.OTHER (ORA-17004). For an OUT scalar VARCHAR accepts whatever the driver can
              // convert to text; an INOUT parameter must match its input type (ORA-17012), so a
              // numeric input registers NUMERIC (the input keeps its number).
              if (type != Types.OTHER) throw unsupportedType;
              int fallback = Types.VARCHAR;
              if ("inout".equals(modes.get(index)) && index < params.size() && isNumericParam(params.get(index))) fallback = Types.NUMERIC;
              callable.registerOutParameter(index + 1, fallback);
            }
          }
        }
        if (prepared != null) bind(connection, prepared, params, modes);
        boolean has = prepared != null ? prepared.execute() : statement.execute(sql);
        // Some drivers (Connector/J on an interrupted SLEEP) return from execute() normally after
        // Statement.cancel() instead of throwing. The cancellation was requested: never read the
        // result as a success, report it as cancelled and close the statement.
        if (cancelRequested.get()) throw new SQLException("The JDBC statement was cancelled.", "57014");
        Map<String, Object> body = new LinkedHashMap<>();
        boolean keep = call;
        if (has) {
          RowsOutcome outcome = rows(statement, statement.getResultSet(), limits, continuable);
          body.putAll(outcome.body);
          if (call) body.put("outParams", outParams((CallableStatement) statement, modes));
          keep = call || outcome.cursorKept;
        } else {
          int count = statement.getUpdateCount();
          if (count >= 0) {
            body.put("result", Json.obj("kind", "status", "affectedRows", (long) count));
            if (call) body.put("outParams", outParams((CallableStatement) statement, modes));
            keep = true;
          } else {
            body.put("result", null);
            if (call) body.put("outParams", outParams((CallableStatement) statement, modes));
            // Warnings must be read before the close: pgjdbc refuses getWarnings on a closed statement.
            attachWarnings(body, statement, null);
            statement.close();
            keep = false;
          }
        }
        if (!has && keep) attachWarnings(body, statement, null);
        if (keep) {
          int statementId = nextId++;
          statements.put(statementId, statement);
          body.put("stmtId", (long) statementId);
        }
        reply(id, body);
      } catch (SQLException e) {
        noteAbort(e);
        try { statement.close(); } catch (SQLException ignored) { /* the original failure is the answer */ }
        throw e;
      } finally {
        current = null;
      }
    }

    /**
     * Reads up to maxRows + 1 rows (the extra one only learns hasMore). A continuable remainder
     * becomes a cursor; otherwise unread rows are discarded, which for MySQL closes the statement.
     */
    private RowsOutcome rows(Statement statement, ResultSet rs, Limits limits, boolean continuable) throws SQLException {
      ResultSetMetaData meta = rs.getMetaData();
      List<Object> rows = new ArrayList<>();
      Budget budget = new Budget(limits.maxBytes > 0 ? limits.maxBytes : HARD_ROW_BUDGET);
      boolean more = false;
      while (limits.maxRows <= 0 || rows.size() <= limits.maxRows) {
        if (!rs.next()) { more = false; break; }
        List<Object> row = new ArrayList<>(meta.getColumnCount());
        for (int column = 1; column <= meta.getColumnCount(); column++) row.add(cell(rs, column, meta, limits.cellLimit()));
        if (!budget.add(row)) { more = true; break; }
        rows.add(row);
      }
      // Up to maxRows + 1 rows travel: the lookahead row proves `hasMore` and is kept (JDBC cannot peek).
      if (limits.maxRows > 0 && rows.size() > limits.maxRows) more = true;
      if (cancelRequested.get()) throw new SQLException("The JDBC statement was cancelled.", "57014");
      Map<String, Object> result = Json.obj("kind", "rows", "columns", columns(meta), "rows", rows);
      Map<String, Object> body = new LinkedHashMap<>();
      body.put("result", result);
      body.put("hasMore", more);
      // Warnings are read while the result set is still open: H2 refuses getWarnings() on a closed statement.
      attachWarnings(body, statement, rs);
      boolean kept = false;
      if (more && continuable) {
        int cursorId = nextId++;
        cursors.put(cursorId, new Cursor(rs, statement, meta, budget.limit));
        body.put("cursorId", (long) cursorId);
        kept = true;
      } else if (more) {
        closeCursorStatement(statement, rs);
      } else {
        rs.close();
      }
      if (statement instanceof CallableStatement) body.put("outParams", outParams((CallableStatement) statement));
      return new RowsOutcome(body, kept);
    }

    private void fetch(long id, Map<String, Object> request) throws Exception {
      int cursorId = intOf(request, "cursorId", -1);
      Cursor cursor = cursors.get(cursorId);
      if (cursor == null) throw failure("no-cursor", "unknown cursorId " + cursorId);
      Limits limits = Limits.of(request);
      cancelRequested.set(false);
      current = cursor.statement;
      try {
        List<Object> rows = new ArrayList<>();
        Budget budget = new Budget(limits.maxBytes > 0 ? limits.maxBytes : cursor.budget);
        boolean more = false;
        while (limits.maxRows <= 0 || rows.size() <= limits.maxRows) {
          if (!cursor.rs.next()) { more = false; break; }
          List<Object> row = new ArrayList<>(cursor.meta.getColumnCount());
          for (int column = 1; column <= cursor.meta.getColumnCount(); column++) row.add(cell(cursor.rs, column, cursor.meta, limits.cellLimit()));
          if (!budget.add(row)) { more = true; break; }
          rows.add(row);
        }
        // The page carries up to maxRows + 1 rows: the extra row is the lookahead that proves `hasMore`
        // without being lost (JDBC cannot peek); the core expects and labels the overflow row.
        if (limits.maxRows > 0 && rows.size() > limits.maxRows) more = true;
        if (cancelRequested.get()) throw new SQLException("The JDBC statement was cancelled.", "57014");
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("rows", rows);
        body.put("hasMore", more);
        attachWarnings(body, cursor.statement, cursor.rs);
        if (!more) {
          cursor.close(false);
          cursors.remove(cursorId);
        }
        reply(id, body);
      } catch (SQLException e) {
        noteAbort(e);
        cursor.closeQuietly();
        cursors.remove(cursorId);
        throw e;
      } finally {
        current = null;
      }
    }

    /** Advances a multi-result statement (CALL, or a batch the driver reports piecewise). */
    private void next(long id, Map<String, Object> request) throws Exception {
      int statementId = intOf(request, "stmtId", -1);
      Statement statement = statements.get(statementId);
      if (statement == null) throw failure("no-statement", "unknown stmtId " + statementId);
      Limits limits = Limits.of(request);
      current = statement;
      try {
        boolean has = statement.getMoreResults(Statement.CLOSE_CURRENT_RESULT);
        Map<String, Object> body = new LinkedHashMap<>();
        boolean keep = false;
        if (has) {
          RowsOutcome outcome = rows(statement, statement.getResultSet(), limits, false);
          body.putAll(outcome.body);
          keep = outcome.cursorKept;
        } else {
          int count = statement.getUpdateCount();
          if (count >= 0) {
            body.put("result", Json.obj("kind", "status", "affectedRows", (long) count));
            keep = true;
          } else {
            body.put("result", null);
            if (statement instanceof CallableStatement) body.put("outParams", outParams((CallableStatement) statement));
            // Warnings must be read before the close: pgjdbc refuses getWarnings on a closed statement.
            attachWarnings(body, statement, null);
            statement.close();
            statements.remove(statementId);
          }
        }
        if (!has && keep) attachWarnings(body, statement, null);
        reply(id, body);
      } catch (SQLException e) {
        noteAbort(e);
        try { statement.close(); } catch (SQLException ignored) { /* the original failure answers */ }
        statements.remove(statementId);
        throw e;
      } finally {
        current = null;
      }
    }

    private void cursorClose(long id, Map<String, Object> request) throws Exception {
      int cursorId = intOf(request, "cursorId", -1);
      Cursor cursor = cursors.remove(cursorId);
      if (cursor == null) throw failure("no-cursor", "unknown cursorId " + cursorId);
      cursor.close(Boolean.TRUE.equals(request.get("cancelFirst")));
      reply(id, Json.obj());
    }

    /** Closes a statement kept for `next` (multi-result) before it ran to its end. */
    private void statementClose(long id, Map<String, Object> request) throws Exception {
      int statementId = intOf(request, "stmtId", -1);
      Statement statement = statements.remove(statementId);
      if (statement == null) throw failure("no-statement", "unknown stmtId " + statementId);
      statement.close();
      reply(id, Json.obj());
    }

    /** One-shot read for the facets' catalog / planner / session SQL: reads up to maxRows and closes. */
    private void query(long id, Map<String, Object> request) throws Exception {
      String sql = str(request, "sql");
      if (sql == null || sql.isEmpty()) throw failure("protocol", "query needs sql");
      List<Object> params = list(request, "params");
      int maxRows = Math.max(1, intOf(request, "maxRows", 10_000));
      Limits limits = Limits.of(request);
      cancelRequested.set(false);
      try (PreparedStatement statement = connection.prepareStatement(sql)) {
        current = statement;
        statement.setFetchSize(Math.min(maxRows, 1000));
        if (limits.timeoutMs > 0) statement.setQueryTimeout(Math.max(1, (limits.timeoutMs + 999) / 1000));
        bind(connection, statement, params);
        if (Boolean.TRUE.equals(request.get("command"))) {
          // A facet statement without a result set (KILL QUERY / KILL for session administration).
          statement.execute();
          Map<String, Object> body = new LinkedHashMap<>();
          body.put("columns", new ArrayList<>());
          body.put("rows", new ArrayList<>());
          reply(id, body);
          return;
        }
        try (ResultSet rs = statement.executeQuery()) {
          ResultSetMetaData meta = rs.getMetaData();
          List<Object> columns = new ArrayList<>();
          for (int column = 1; column <= meta.getColumnCount(); column++) columns.add(meta.getColumnLabel(column));
          List<Object> rows = new ArrayList<>();
          while (rows.size() < maxRows && rs.next()) {
            List<Object> row = new ArrayList<>(columns.size());
            for (int column = 1; column <= columns.size(); column++) row.add(plain(rs, column, meta, limits.cellLimit()));
            rows.add(row);
          }
          Map<String, Object> body = new LinkedHashMap<>();
          body.put("columns", columns);
          body.put("rows", rows);
          attachWarnings(body, statement, rs);
          reply(id, body);
        }
      } catch (SQLException e) {
        noteAbort(e);
        throw e;
      } finally {
        current = null;
      }
    }

    private void metadata(long id, Map<String, Object> request) throws SQLException {
      DatabaseMetaData meta = connection.getMetaData();
      String op = str(request, "op");
      String catalog = emptyToNull(str(request, "catalog"));
      String schema = emptyToNull(str(request, "schema"));
      String table = str(request, "table");
      Map<String, Object> body = new LinkedHashMap<>();
      if ("namespaces".equals(op)) {
        List<Object> catalogs = new ArrayList<>();
        try (ResultSet rs = meta.getCatalogs()) { while (rs.next()) catalogs.add(rs.getString(1)); }
        body.put("catalogs", catalogs);
        body.put("schemas", rowsOf(meta.getSchemas(), "TABLE_SCHEM", "TABLE_CATALOG"));
      } else if ("objects".equals(op)) {
        List<Object> kinds = list(request, "kinds");
        String[] types = kinds.isEmpty() ? null : kinds.stream().map(String::valueOf).toArray(String[]::new);
        body.putAll(rowsOf(meta.getTables(catalog, schema, "%", types), "TABLE_CAT", "TABLE_SCHEM", "TABLE_NAME", "TABLE_TYPE", "REMARKS"));
      } else if ("describe".equals(op)) {
        body.putAll(rowsOf(meta.getColumns(catalog, schema, table, "%"),
            "ORDINAL_POSITION", "COLUMN_NAME", "DATA_TYPE", "TYPE_NAME", "COLUMN_SIZE", "DECIMAL_DIGITS", "NULLABLE", "COLUMN_DEF", "IS_AUTOINCREMENT", "IS_GENERATEDCOLUMN", "REMARKS"));
        body.put("primaryKey", rowsOf(meta.getPrimaryKeys(catalog, schema, table), "COLUMN_NAME", "KEY_SEQ", "PK_NAME"));
      } else if ("indexes".equals(op)) {
        body.putAll(rowsOf(meta.getIndexInfo(catalog, schema, table, false, true), "INDEX_NAME", "NON_UNIQUE", "COLUMN_NAME", "ORDINAL_POSITION", "TYPE"));
        body.put("imports", rowsOf(meta.getImportedKeys(catalog, schema, table), "PKTABLE_CAT", "PKTABLE_SCHEM", "PKTABLE_NAME", "PKCOLUMN_NAME", "FKCOLUMN_NAME", "FK_NAME", "PK_NAME", "UPDATE_RULE", "DELETE_RULE"));
      } else if ("routines".equals(op)) {
        body.put("procedures", rowsOf(meta.getProcedures(catalog, schema, "%"), "PROCEDURE_CAT", "PROCEDURE_SCHEM", "PROCEDURE_NAME", "PROCEDURE_TYPE", "REMARKS"));
        try {
          body.put("functions", rowsOf(meta.getFunctions(catalog, schema, "%"), "FUNCTION_CAT", "FUNCTION_SCHEM", "FUNCTION_NAME", "FUNCTION_TYPE", "REMARKS"));
        } catch (SQLException | AbstractMethodError ignored) { /* JDBC 2 legacy: functions are not catalogued */ }
      } else {
        throw failure("protocol", "unknown metadata op \"" + op + "\"");
      }
      reply(id, body);
    }

    /** A PostgreSQL transaction is aborted once a statement failed with SQLSTATE 25P02; the TS side reads the flag. */
    void noteAbort(SQLException e) {
      if ("25P02".equals(e.getSQLState())) aborted = true;
    }
  }

  /** An open result set kept for `fetch`; its statement stays open until the cursor closes. */
  private static final class Cursor {
    final ResultSet rs;
    final Statement statement;
    final ResultSetMetaData meta;
    final long budget;

    Cursor(ResultSet rs, Statement statement, ResultSetMetaData meta, long budget) {
      this.rs = rs;
      this.statement = statement;
      this.meta = meta;
      this.budget = budget;
    }

    void close(boolean cancelFirst) throws SQLException {
      SQLException failure = null;
      if (cancelFirst) { try { statement.cancel(); } catch (SQLException e) { failure = e; } }
      closeCursorStatement(statement, rs);
      if (failure != null) throw failure;
    }

    void closeQuietly() { try { close(true); } catch (SQLException ignored) { /* already failing */ } }
  }

  /** The row / byte limits of one execute, fetch or query request. */
  private static final class Limits {
    final int maxRows;
    final int fetchSize;
    final int timeoutMs;
    final long maxCell;
    final long maxBytes;

    Limits(int maxRows, int fetchSize, int timeoutMs, long maxCell, long maxBytes) {
      this.maxRows = maxRows;
      this.fetchSize = fetchSize;
      this.timeoutMs = timeoutMs;
      this.maxCell = maxCell;
      this.maxBytes = maxBytes;
    }

    static Limits of(Map<String, Object> request) {
      return new Limits(intOf(request, "maxRows", 0), intOf(request, "fetchSize", 0), intOf(request, "timeoutMs", 0),
          longOf(request, "maxCellBytes", 0), longOf(request, "maxBytes", 0));
    }

    long cellLimit() { return maxCell > 0 ? maxCell : HARD_CELL_BUDGET; }
  }

  /** A rows result and whether its remainder was kept as a cursor. */
  private static final class RowsOutcome {
    final Map<String, Object> body;
    final boolean cursorKept;

    RowsOutcome(Map<String, Object> body, boolean cursorKept) {
      this.body = body;
      this.cursorKept = cursorKept;
    }
  }

  // ---- values --------------------------------------------------------------------------------------------

  private static void bind(Connection connection, PreparedStatement statement, List<Object> params) throws SQLException {
    bind(connection, statement, params, null);
  }

  private static void bind(Connection connection, PreparedStatement statement, List<Object> params, List<String> modes) throws SQLException {
    for (int index = 0; index < params.size(); index++) {
      // A pure OUT parameter has no input value; setting one after registerOutParameter is refused
      // by some drivers (Oracle: invalid column type). INOUT keeps its input and is set as usual.
      if (modes != null && index < modes.size() && "out".equals(modes.get(index))) continue;
      statement.setObject(index + 1, sqlValue(connection, params.get(index)));
    }
  }

  private static Object sqlValue(Connection connection, Object encoded) throws SQLException {
    if (encoded == null || encoded instanceof String || encoded instanceof Boolean) return encoded;
    if (encoded instanceof Double && !Double.isFinite((Double) encoded)) throw failure("data", "NaN and infinity need a typed parameter");
    // JSON integers arrive as Long; a value that fits int4 is bound as an Integer so functions and
    // operators that take int4 (pg_cancel_backend(integer), …) accept it without an explicit cast.
    if (encoded instanceof Long) {
      long value = (Long) encoded;
      if (value >= Integer.MIN_VALUE && value <= Integer.MAX_VALUE) return (int) value;
      return encoded;
    }
    if (encoded instanceof Number) return encoded;
    if (encoded instanceof Map) {
      Map<?, ?> tag = (Map<?, ?>) encoded;
      if (tag.containsKey("$int64")) return Long.parseLong(String.valueOf(tag.get("$int64")));
      if (tag.containsKey("$bytes")) return Base64.getDecoder().decode(String.valueOf(tag.get("$bytes")));
      if (tag.containsKey("$decimal")) return new BigDecimal(String.valueOf(tag.get("$decimal")));
      if (tag.containsKey("$json")) return String.valueOf(tag.get("$json"));
      if (tag.containsKey("$array")) {
        // A text array (= ANY(?)): the connection builds it, so pgjdbc binds a real SQL array.
        List<?> items = (List<?>) tag.get("$array");
        Object[] texts = items.stream().map(String::valueOf).toArray();
        return connection.createArrayOf("text", texts);
      }
      if (tag.containsKey("$temporal")) {
        String value = String.valueOf(tag.get("value"));
        try {
          switch (String.valueOf(tag.get("$temporal"))) {
            case "date": return java.sql.Date.valueOf(value);
            case "time": return java.sql.Time.valueOf(value);
            case "timestamp": return java.sql.Timestamp.valueOf(value);
            case "timestamptz": return OffsetDateTime.parse(value);
            default: return value;
          }
        } catch (IllegalArgumentException | java.time.DateTimeException e) {
          throw failure("data", "a temporal parameter could not be parsed: " + value);
        }
      }
      throw failure("data", "unsupported parameter shape " + tag.keySet());
    }
    throw failure("data", "unsupported parameter " + encoded.getClass().getSimpleName());
  }

  /** Whether an encoded input is numeric (what an Oracle INOUT fallback needs to register as). */
  private static boolean isNumericParam(Object encoded) {
    if (encoded instanceof Number) return true;
    if (encoded instanceof Map) {
      Map<?, ?> tag = (Map<?, ?>) encoded;
      return tag.containsKey("$int64") || tag.containsKey("$decimal");
    }
    return false;
  }

  private static List<Object> columns(ResultSetMetaData meta) throws SQLException {
    List<Object> columns = new ArrayList<>();
    for (int column = 1; column <= meta.getColumnCount(); column++) {
      String name = meta.getColumnName(column);
      String label = meta.getColumnLabel(column);
      String typeName = meta.getColumnTypeName(column);
      int precision = meta.getPrecision(column);
      boolean autoIncrement = false;
      try { autoIncrement = meta.isAutoIncrement(column); } catch (SQLException | AbstractMethodError ignored) { /* not every driver answers */ }
      String schema = meta.getSchemaName(column);
      String table = meta.getTableName(column);
      boolean hasSource = notEmpty(schema) || notEmpty(table) || notEmpty(name);
      columns.add(Json.obj(
          "name", name,
          "label", label == null || label.equals(name) ? null : label,
          "nativeType", typeName,
          "logicalType", logicalType(meta.getColumnType(column), typeName),
          "nullable", meta.isNullable(column) != ResultSetMetaData.columnNoNulls,
          "autoIncrement", autoIncrement ? Boolean.TRUE : null,
          "precision", (long) precision,
          "scale", (long) meta.getScale(column),
          "length", (long) meta.getColumnDisplaySize(column),
          "unsigned", typeName != null && typeName.toLowerCase().contains("unsigned") ? Boolean.TRUE : null,
          "source", hasSource ? Json.obj("namespace", schema, "table", table, "column", name) : null));
    }
    return columns;
  }

  private static String logicalType(int type, String typeName) {
    String lower = typeName == null ? "" : typeName.toLowerCase();
    if (lower.contains("json")) return "json";
    if (lower.contains("interval")) return "interval";
    switch (type) {
      case Types.BIT:
      case Types.BOOLEAN: return "bool";
      case Types.TINYINT:
      case Types.SMALLINT:
      case Types.INTEGER:
      case Types.BIGINT: return "integer";
      case Types.REAL:
      case Types.FLOAT:
      case Types.DOUBLE: return "number";
      case Types.NUMERIC:
      case Types.DECIMAL: return "decimal";
      case Types.BINARY:
      case Types.VARBINARY:
      case Types.LONGVARBINARY:
      case Types.BLOB: return "bytes";
      case Types.DATE: return "date";
      case Types.TIME:
      case Types.TIME_WITH_TIMEZONE: return "time";
      case Types.TIMESTAMP: return "timestamp";
      case Types.TIMESTAMP_WITH_TIMEZONE: return "timestamptz";
      case Types.ARRAY: return "array";
      case Types.OTHER:
      case Types.JAVA_OBJECT:
      case Types.STRUCT:
      case Types.ROWID:
      case Types.SQLXML:
      case Types.DISTINCT: return "unknown";
      default: return "text";
    }
  }

  /** One result cell as a tagged JSON value (design §6.3): typed getters, never bare getObject. */
  private static Object cell(ResultSet rs, int column, ResultSetMetaData meta, long maxCell) throws SQLException {
    int type = meta.getColumnType(column);
    String typeName = meta.getColumnTypeName(column);
    String lower = typeName == null ? "" : typeName.toLowerCase();
    if (lower.contains("interval")) {
      String value = rs.getString(column);
      return rs.wasNull() ? null : Json.obj("$temporal", "interval", "value", value);
    }
    if (lower.contains("json") && type != Types.VARCHAR && type != Types.CHAR && type != Types.NVARCHAR && type != Types.LONGVARCHAR) {
      String value = rs.getString(column);
      return rs.wasNull() ? null : Json.obj("$json", truncate(value, maxCell));
    }
    switch (type) {
      case Types.BIT:
      case Types.BOOLEAN: {
        boolean value = rs.getBoolean(column);
        return rs.wasNull() ? null : value;
      }
      case Types.TINYINT:
      case Types.SMALLINT:
      case Types.INTEGER:
      case Types.BIGINT: {
        long value = rs.getLong(column);
        if (rs.wasNull()) return null;
        return Math.abs(value) <= SAFE_INTEGER ? (Object) value : Json.obj("$int64", Long.toString(value));
      }
      case Types.REAL:
      case Types.FLOAT:
      case Types.DOUBLE: {
        double value = rs.getDouble(column);
        if (rs.wasNull()) return null;
        if (Double.isNaN(value)) return Json.obj("$float", "NaN");
        if (Double.isInfinite(value)) return Json.obj("$float", value > 0 ? "Infinity" : "-Infinity");
        return value;
      }
      case Types.NUMERIC:
      case Types.DECIMAL: {
        BigDecimal decimal = rs.getBigDecimal(column);
        if (decimal == null || rs.wasNull()) return null;
        if (decimal.scale() <= 0 && decimal.precision() - decimal.scale() <= 18) {
          try { return decimal.longValueExact(); } catch (ArithmeticException ignored) { /* fall through to the tagged form */ }
        }
        return Json.obj("$decimal", decimal.toPlainString(), "scale", (long) Math.max(0, decimal.scale()));
      }
      case Types.BINARY:
      case Types.VARBINARY:
      case Types.LONGVARBINARY:
      case Types.BLOB: {
        java.sql.Blob blob = rs.getBlob(column);
        if (blob == null || rs.wasNull()) return null;
        try (InputStream stream = blob.getBinaryStream()) {
          Bytes bytes = readBytes(stream, maxCell);
          return Json.obj("$bytes", Base64.getEncoder().encodeToString(bytes.data), "truncated", bytes.truncated ? Boolean.TRUE : null);
        } catch (IOException e) {
          throw failure("data", typeName + " could not be read: " + e);
        }
      }
      case Types.DATE: {
        String value = rs.getString(column);
        return rs.wasNull() ? null : Json.obj("$temporal", "date", "value", value);
      }
      case Types.TIME:
      case Types.TIME_WITH_TIMEZONE: {
        String value = rs.getString(column);
        return rs.wasNull() ? null : Json.obj("$temporal", "time", "value", value);
      }
      case Types.TIMESTAMP: {
        String value = rs.getString(column);
        return rs.wasNull() ? null : Json.obj("$temporal", "timestamp", "value", value);
      }
      case Types.TIMESTAMP_WITH_TIMEZONE: {
        String value = rs.getString(column);
        return rs.wasNull() ? null : Json.obj("$temporal", "timestamptz", "value", value);
      }
      case Types.CLOB:
      case Types.NCLOB: {
        java.sql.Clob clob = rs.getClob(column);
        if (clob == null || rs.wasNull()) return null;
        long length = clob.length();
        long keep = Math.min(length, maxCell);
        return textValue(clob.getSubString(1, (int) keep), keep < length, maxCell);
      }
      case Types.OTHER:
      case Types.JAVA_OBJECT:
      case Types.STRUCT:
      case Types.ROWID:
      case Types.SQLXML:
      case Types.ARRAY: {
        String display = null;
        try { display = rs.getString(column); } catch (SQLException | AbstractMethodError ignored) { /* opaque without text */ }
        if (rs.wasNull()) return null;
        return Json.obj("$opaque", typeName, "display", truncate(display == null ? "" : display, Math.min(maxCell, 4096)));
      }
      default: {
        String value = rs.getString(column);
        if (rs.wasNull()) return null;
        return textValue(value, false, maxCell);
      }
    }
  }

  /** A plain JSON value for the facet queries: numbers stay numbers, everything else is text. */
  private static Object plain(ResultSet rs, int column, ResultSetMetaData meta, long maxCell) throws SQLException {
    int type = meta.getColumnType(column);
    switch (type) {
      case Types.BIT:
      case Types.BOOLEAN: {
        boolean value = rs.getBoolean(column);
        return rs.wasNull() ? null : value;
      }
      case Types.TINYINT:
      case Types.SMALLINT:
      case Types.INTEGER:
      case Types.BIGINT: {
        long value = rs.getLong(column);
        if (rs.wasNull()) return null;
        return Math.abs(value) <= SAFE_INTEGER ? (Object) value : Json.obj("$int64", Long.toString(value));
      }
      case Types.REAL:
      case Types.FLOAT:
      case Types.DOUBLE: {
        double value = rs.getDouble(column);
        if (rs.wasNull()) return null;
        if (Double.isNaN(value)) return Json.obj("$float", "NaN");
        if (Double.isInfinite(value)) return Json.obj("$float", value > 0 ? "Infinity" : "-Infinity");
        return value;
      }
      case Types.BINARY:
      case Types.VARBINARY:
      case Types.LONGVARBINARY:
      case Types.BLOB: {
        java.sql.Blob blob = rs.getBlob(column);
        if (blob == null || rs.wasNull()) return null;
        try (InputStream stream = blob.getBinaryStream()) {
          return Json.obj("$bytes", Base64.getEncoder().encodeToString(readBytes(stream, maxCell).data));
        } catch (IOException e) {
          throw failure("data", "a binary value could not be read: " + e);
        }
      }
      default: {
        String value = rs.getString(column);
        return rs.wasNull() ? null : truncate(value, maxCell);
      }
    }
  }

  /** Text within its budget as itself; beyond it as `{ $text, truncated }` cut on a UTF-8 boundary. */
  private static Object textValue(String value, boolean truncated, long maxCell) {
    if (!truncated && (maxCell <= 0 || value.getBytes(StandardCharsets.UTF_8).length <= maxCell)) return value;
    String cut = truncate(value, maxCell);
    return Json.obj("$text", cut, "truncated", Boolean.TRUE);
  }

  private static String truncate(String value, long maxBytes) {
    if (value == null || maxBytes <= 0) return value;
    byte[] bytes = value.getBytes(StandardCharsets.UTF_8);
    if (bytes.length <= maxBytes) return value;
    long keep = maxBytes;
    while (keep > 0 && (bytes[(int) keep] & 0xC0) == 0x80) keep--;
    return new String(bytes, 0, (int) keep, StandardCharsets.UTF_8);
  }

  private static final class Bytes { final byte[] data; final boolean truncated; Bytes(byte[] data, boolean truncated) { this.data = data; this.truncated = truncated; } }

  private static Bytes readBytes(InputStream stream, long maxCell) throws IOException {
    long limit = maxCell > 0 ? maxCell : HARD_CELL_BUDGET;
    ByteArrayOutputStream buffer = new ByteArrayOutputStream();
    byte[] chunk = new byte[8192];
    long total = 0;
    int read;
    while ((read = stream.read(chunk)) > 0) {
      long room = limit - total;
      if (room <= 0) return new Bytes(buffer.toByteArray(), true);
      int take = (int) Math.min(read, room);
      buffer.write(chunk, 0, take);
      total += take;
      if (take < read) return new Bytes(buffer.toByteArray(), true);
    }
    return new Bytes(buffer.toByteArray(), false);
  }

  /** The row byte budget of one batch (UTF-8 sizes of strings, 8 per number, the JSON size of tags). */
  private static final class Budget {
    final long limit;
    long used;
    Budget(long limit) { this.limit = limit; }
    boolean add(List<Object> row) {
      long size = 2;
      for (Object cell : row) {
        if (cell instanceof String) size += ((String) cell).getBytes(StandardCharsets.UTF_8).length + 2;
        else if (cell instanceof Map) size += Json.write(cell).getBytes(StandardCharsets.UTF_8).length;
        else size += 10;
      }
      if (used + size > limit && used > 0) return false;
      used += size;
      return true;
    }
  }

  private static Map<String, Object> outParams(CallableStatement statement) throws SQLException {
    Map<String, Object> out = new LinkedHashMap<>();
    ParameterMetaData meta;
    try { meta = statement.getParameterMetaData(); } catch (SQLException | AbstractMethodError ignored) { return out; }
    if (meta == null) return out;
    for (int index = 1; index <= meta.getParameterCount(); index++) {
      int mode;
      try { mode = meta.getParameterMode(index); } catch (SQLException | AbstractMethodError ignored) { continue; }
      if (mode == ParameterMetaData.parameterModeOut || mode == ParameterMetaData.parameterModeInOut) {
        Object value;
        try { value = statement.getObject(index); } catch (SQLException e) { value = null; }
        out.put(Integer.toString(index), value == null ? null : value instanceof Number ? value : value.toString());
      }
    }
    return out;
  }

  /**
   * OUT / INOUT parameters as the caller declared them (`paramModes`). Preferred over driver
   * metadata: Oracle's PL/SQL CallableStatement does not expose parameter modes, and pgjdbc
   * reports an INOUT call parameter as IN there. A value keeps its number, anything else is text.
   */
  private static Map<String, Object> outParams(CallableStatement statement, List<String> modes) throws SQLException {
    if (modes == null || modes.isEmpty()) return outParams(statement);
    Map<String, Object> out = new LinkedHashMap<>();
    for (int index = 0; index < modes.size(); index++) {
      if ("in".equals(modes.get(index))) continue;
      Object value;
      try { value = statement.getObject(index + 1); } catch (SQLException e) { value = null; }
      out.put(Integer.toString(index + 1), value == null ? null : value instanceof Number ? value : value.toString());
    }
    return out;
  }

  private static void attachWarnings(Map<String, Object> body, Statement statement, ResultSet rs) throws SQLException {
    List<Object> warnings = new ArrayList<>();
    SQLWarning warning = statement.getWarnings();
    int guard = 0;
    while (warning != null && guard++ < 50) {
      warnings.add(Json.obj("level", "warning", "sqlState", warning.getSQLState(), "code", Integer.toString(warning.getErrorCode()), "message", warning.getMessage()));
      warning = warning.getNextWarning();
    }
    if (rs != null) {
      SQLWarning resultWarning = rs.getWarnings();
      guard = 0;
      while (resultWarning != null && guard++ < 50) {
        warnings.add(Json.obj("level", "warning", "sqlState", resultWarning.getSQLState(), "code", Integer.toString(resultWarning.getErrorCode()), "message", resultWarning.getMessage()));
        resultWarning = resultWarning.getNextWarning();
      }
    }
    if (!warnings.isEmpty()) body.put("warnings", warnings);
  }

  private static void closeCursorStatement(Statement statement, ResultSet rs) {
    try { rs.close(); } catch (SQLException ignored) { /* closing the statement closes it anyway */ }
    try { statement.close(); } catch (SQLException ignored) { /* already closed */ }
  }

  /**
   * Rows of a metadata result set, as plain JSON values (numbers as Long / Double, bytes base64).
   * Values are read by column name: every driver orders DatabaseMetaData columns differently
   * (H2 lists TABLE_CATALOG before TABLE_SCHEM, the standard the reverse), position would mix them up.
   */
  private static Map<String, Object> rowsOf(ResultSet rs, String... columns) throws SQLException {
    List<Object> names = new ArrayList<>();
    List<Object> rows = new ArrayList<>();
    try (ResultSet set = rs) {
      for (String column : columns) names.add(column);
      while (set.next()) {
        List<Object> row = new ArrayList<>(columns.length);
        for (String column : columns) {
          Object value;
          try { value = set.getObject(column); } catch (SQLException e) { value = null; }
          if (value == null || value instanceof Boolean || value instanceof String) row.add(value);
          else if (value instanceof BigDecimal) row.add(((BigDecimal) value).toPlainString());
          else if (value instanceof Double || value instanceof Float) row.add(((Number) value).doubleValue());
          else if (value instanceof Number) row.add(((Number) value).longValue());
          else if (value instanceof byte[]) row.add(Base64.getEncoder().encodeToString((byte[]) value));
          else row.add(value.toString());
        }
        rows.add(row);
      }
    }
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("columns", names);
    body.put("rows", rows);
    return body;
  }

  // ---- plumbing ------------------------------------------------------------------------------------------

  private void reply(long id, Map<String, Object> body) {
    Map<String, Object> frame = new LinkedHashMap<>();
    frame.put("id", id);
    frame.put("ok", Boolean.TRUE);
    frame.putAll(body);
    write(frame);
  }

  private void replyError(long id, Map<String, Object> error) {
    Map<String, Object> frame = new LinkedHashMap<>();
    frame.put("id", id);
    frame.put("ok", Boolean.FALSE);
    frame.put("error", error);
    write(frame);
  }

  private void write(Map<String, Object> frame) {
    String line = Json.write(frame);
    synchronized (writeLock) {
      out.println(line);
      out.flush();
    }
  }

  static void debug(String message) {
    if (DEBUG) System.err.println("[dc-jdbc] " + message);
  }

  /** A failure the bridge reports as `{ className, message }`, thrown like any SQLException. */
  static final class FrameError extends SQLException {
    private static final long serialVersionUID = 1L;
    final Map<String, Object> error;
    FrameError(String className, String message) {
      super(message);
      this.error = Json.obj("message", message, "className", className);
    }
  }

  static FrameError failure(String className, String message) { return new FrameError(className, message); }

  /** The error object of a failure: SQL facts for SQLExceptions, the bridge's own words otherwise. */
  static Map<String, Object> failure(Throwable t, Session session) {
    if (t instanceof FrameError) return ((FrameError) t).error;
    if (t instanceof SQLException) {
      SQLException e = (SQLException) t;
      String className = e.getClass().getSimpleName();
      if (session != null && session.cancelRequested.get()) className = "cancelled";
      List<Object> chain = new ArrayList<>();
      SQLException next = e.getNextException();
      int guard = 0;
      while (next != null && guard++ < 8) {
        chain.add(Json.obj("className", next.getClass().getSimpleName(), "sqlState", next.getSQLState(), "vendorCode", (long) next.getErrorCode(), "message", next.getMessage()));
        next = next.getNextException();
      }
      Map<String, Object> error = Json.obj(
          "message", e.getMessage() == null ? className : e.getMessage(),
          "className", className,
          "sqlState", e.getSQLState(),
          "vendorCode", (long) e.getErrorCode(),
          "chain", chain.isEmpty() ? null : chain);
      // Some drivers (Connector/J with a server-side fetch cursor) invalidate the connection on
      // cancel / KILL QUERY without throwing a connection exception now. Ask the driver, after the
      // statement error, whether the connection survived: a false answer is a fact the TS session
      // turns into a disconnect instead of letting a later statement hit a driver bug.
      if (session != null) {
        try {
          if (session.connection.isClosed() || !session.connection.isValid(2)) error.put("connectionClosed", Boolean.TRUE);
        } catch (Throwable invalid) {
          error.put("connectionClosed", Boolean.TRUE);
        }
      }
      return error;
    }
    String message = t.getMessage() == null ? t.getClass().getSimpleName() : t.getMessage();
    // Some drivers throw a RuntimeException instead of a SQLException after the connection was
    // closed by Statement.cancel() / KILL QUERY (Connector/J: IndexOutOfBoundsException). If the
    // connection is no longer usable, report the honest disconnect rather than an unknown fault.
    if (session != null && !t.getClass().getName().startsWith("dev.dsh.datacenter.jdbc.")) {
      boolean dead = true;
      try {
        dead = session.connection.isClosed() || !session.connection.isValid(2);
      } catch (Throwable ignored) {
        dead = true;
      }
      if (dead) {
        return Json.obj(
            "message", message + " (the JDBC connection is no longer usable)",
            "className", "SQLNonTransientConnectionException",
            "sqlState", "08003",
            "vendorCode", 0L);
      }
    }
    return Json.obj("message", message, "className", t.getClass().getSimpleName());
  }

  private static String redact(String url) {
    int at = url.indexOf("//");
    return at < 0 ? url : url.substring(0, at + 2) + "…";
  }

  private static int isolationOf(String level) throws SQLException {
    switch (level) {
      case "read-uncommitted": return Connection.TRANSACTION_READ_UNCOMMITTED;
      case "read-committed": return Connection.TRANSACTION_READ_COMMITTED;
      case "repeatable-read": return Connection.TRANSACTION_REPEATABLE_READ;
      case "serializable": return Connection.TRANSACTION_SERIALIZABLE;
      default: throw failure("protocol", "unsupported isolation level " + level);
    }
  }

  private static boolean notEmpty(String value) { return value != null && !value.isEmpty(); }

  private static String emptyToNull(String value) { return notEmpty(value) ? value : null; }

  private static String str(Map<String, Object> map, String key) {
    Object value = map.get(key);
    return value == null ? null : String.valueOf(value);
  }

  private static int intOf(Map<String, Object> map, String key, int fallback) {
    Object value = map.get(key);
    return value instanceof Number ? (int) ((Number) value).longValue() : fallback;
  }

  private static long longOf(Map<String, Object> map, String key, long fallback) {
    Object value = map.get(key);
    return value instanceof Number ? ((Number) value).longValue() : fallback;
  }

  private static List<Object> list(Map<String, Object> map, String key) {
    Object value = map.get(key);
    return value instanceof List ? new ArrayList<>((List<?>) value) : new ArrayList<>();
  }

  private static List<String> listOfStrings(Map<String, Object> map, String key) {
    List<String> strings = new ArrayList<>();
    for (Object item : list(map, key)) strings.add(String.valueOf(item));
    return strings;
  }

  private static Map<?, ?> mapOf(Map<String, Object> map, String key) {
    Object value = map.get(key);
    return value instanceof Map ? (Map<?, ?>) value : null;
  }
}
