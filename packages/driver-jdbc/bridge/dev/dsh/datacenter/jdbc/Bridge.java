package dev.dsh.datacenter.jdbc;

import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.math.BigDecimal;
import java.math.BigInteger;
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
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeFormatterBuilder;
import java.time.temporal.ChronoField;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.Set;
import java.util.ServiceLoader;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * The JDBC bridge: one JVM per driver group, speaking JSON lines over stdin / stdout with the
 * SDK's sidecar client (design: docs/design/2026-12-27-jdbc-driver-integration.md §5).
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
  static final String BRIDGE_VERSION = "2";
  static final boolean DEBUG = Boolean.getBoolean("dev.dsh.jdbc.debug");
  /** Per-batch row byte budget when the request names none. */
  static final long HARD_ROW_BUDGET = 64L * 1024 * 1024;
  /** Hard limit of one JSON reply; larger logical results travel over multiple cursor pages. */
  static final long MAX_FRAME_BYTES = 32L * 1024 * 1024;
  /** Fetch size for a bridge-owned cursor transaction when the request names none. */
  static final int DEFAULT_CURSOR_FETCH_SIZE = 100;
  /** Per-cell byte budget when the request names none. */
  static final long HARD_CELL_BUDGET = 16L * 1024 * 1024;
  static final long SAFE_INTEGER = 9007199254740991L;
  /**
   * Oracle and OceanBase Connector/J report these SQL type codes outside java.sql.Types.
   * BINARY_FLOAT / BINARY_DOUBLE are numeric values, the two negative timestamp codes carry a
   * zone, and ROWID is a text row locator that editing binds back as a string.
   */
  static final int ORACLE_BINARY_FLOAT = 100;
  static final int ORACLE_BINARY_DOUBLE = 101;
  static final int ORACLE_TIMESTAMP_WITH_TIMEZONE = -101;
  static final int ORACLE_TIMESTAMP_WITH_LOCAL_TIMEZONE = -102;
  /** Oracle's NLS_TIMESTAMP_TZ_FORMAT text, including a numeric offset or a session region name. */
  static final DateTimeFormatter ORACLE_TIMESTAMP_WITH_ZONE = new DateTimeFormatterBuilder()
      .appendPattern("uuuu-MM-dd HH:mm:ss")
      .optionalStart().appendFraction(ChronoField.NANO_OF_SECOND, 1, 9, true).optionalEnd()
      .optionalStart().appendLiteral(' ').optionalEnd()
      .appendZoneOrOffsetId()
      .toFormatter();

  private final PrintStream out;
  private final Object writeLock = new Object();
  private final Map<String, Session> sessions = new ConcurrentHashMap<>();
  private final Map<Long, OpenAttempt> opens = new ConcurrentHashMap<>();
  private final ExecutorService openExecutor = Executors.newCachedThreadPool(r -> daemon(r, "dc-jdbc-open"));
  private final ExecutorService cancelExecutor = Executors.newCachedThreadPool(r -> daemon(r, "dc-jdbc-cancel"));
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
      case "cancel":
        cancelExecutor.execute(() -> {
          try {
            cancel(id, request);
          } catch (Throwable t) {
            replyError(id, failure(t, null));
          }
        });
        return;
      case "shutdown":
        reply(id, Json.obj());
        shuttingDown = true;
        return;
      default:
        break;
    }
    String sessionId = str(request, "sessionId");
    Session session = sessionId == null ? null : sessions.get(sessionId);
    if (session == null && "close".equals(kind)) {
      cancelPendingOpen(sessionId);
      reply(id, Json.obj());
      return;
    }
    if (session == null) throw failure("no-session", "unknown sessionId \"" + sessionId + "\"");
    session.submit(id, request);
  }

  private static Thread daemon(Runnable work, String prefix) {
    Thread thread = new Thread(work, prefix + "-" + System.nanoTime());
    thread.setDaemon(true);
    return thread;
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
    boolean readOnly = Boolean.TRUE.equals(request.get("readOnly"));
    OpenAttempt attempt = new OpenAttempt(id, sessionId);
    opens.put(id, attempt);
    openExecutor.execute(() -> {
      Connection connection = null;
      try {
        attempt.thread = Thread.currentThread();
        synchronized (attempt) {
          if (attempt.cancelled) throw cancelledOpen();
        }
        connection = driver.connect(url, props);
        if (connection == null) throw failure("no-driver", "the driver did not accept the URL " + redact(url));
        if (readOnly) connection.setReadOnly(true);
        DatabaseMetaData meta = connection.getMetaData();
        Map<String, Object> body = Json.obj(
            "sessionId", sessionId,
            "productName", meta.getDatabaseProductName(),
            "productVersion", meta.getDatabaseProductVersion(),
            "driverName", meta.getDriverName(),
            "driverVersion", meta.getDriverVersion(),
            "autoCommit", connection.getAutoCommit(),
            "isolation", (long) connection.getTransactionIsolation(),
            "readOnly", connection.isReadOnly());
        Session replacement = new Session(sessionId, connection);
        Session previous;
        synchronized (attempt) {
          if (attempt.cancelled || shuttingDown) throw cancelledOpen();
          previous = sessions.put(sessionId, replacement);
          attempt.completed = true;
        }
        if (previous != null) previous.closeQuietly();
        reply(id, body);
      } catch (Throwable t) {
        if (connection != null) try { connection.close(); } catch (SQLException ignored) { /* original failure wins */ }
        replyError(id, failure(attempt.cancelled ? cancelledOpen() : t, null));
      } finally {
        attempt.thread = null;
        opens.remove(id, attempt);
      }
    });
  }

  private static SQLException cancelledOpen() {
    return new SQLException("The JDBC connection attempt was cancelled.", "57014");
  }

  private void cancel(long id, Map<String, Object> request) throws SQLException {
    String sessionId = str(request, "sessionId");
    long opId = longOf(request, "opId", -1);
    if (opId < 0) throw failure("protocol", "cancel needs the opId of the operation it targets");
    OpenAttempt attempt = opens.get(opId);
    if (attempt != null && (sessionId == null || sessionId.equals(attempt.sessionId))) {
      boolean found;
      synchronized (attempt) {
        found = !attempt.completed;
        if (found) {
          attempt.cancelled = true;
          if (attempt.thread != null) attempt.thread.interrupt();
        }
      }
      if (found) {
        reply(id, Json.obj("cancelled", Boolean.TRUE, "found", Boolean.TRUE, "cancelError", (Object) null));
        return;
      }
    }
    Session session = sessionId == null ? null : sessions.get(sessionId);
    if (session == null) {
      reply(id, Json.obj("cancelled", Boolean.TRUE, "found", Boolean.FALSE, "cancelError", (Object) null));
      return;
    }
    CancelOutcome outcome = session.cancelOperation(opId);
    reply(id, Json.obj("cancelled", Boolean.TRUE, "found", outcome.found, "cancelError", outcome.error));
  }

  private void cancelPendingOpen(String sessionId) {
    if (sessionId == null) return;
    for (OpenAttempt attempt : opens.values()) {
      if (!sessionId.equals(attempt.sessionId)) continue;
      synchronized (attempt) {
        if (attempt.completed) continue;
        attempt.cancelled = true;
        if (attempt.thread != null) attempt.thread.interrupt();
      }
    }
  }

  private void shutdownAll() {
    shuttingDown = true;
    for (OpenAttempt attempt : opens.values()) {
      synchronized (attempt) {
        if (!attempt.completed) {
          attempt.cancelled = true;
          if (attempt.thread != null) attempt.thread.interrupt();
        }
      }
    }
    openExecutor.shutdownNow();
    cancelExecutor.shutdownNow();
    for (Session session : sessions.values()) session.closeQuietly();
    sessions.clear();
  }

  /** One connect that runs off the reader thread; cancellation is checked before it is published. */
  private static final class OpenAttempt {
    final long operation;
    final String sessionId;
    volatile Thread thread;
    boolean cancelled;
    boolean completed;

    OpenAttempt(long operation, String sessionId) {
      this.operation = operation;
      this.sessionId = sessionId;
    }
  }

  private static final class CancelOutcome {
    final boolean found;
    final String error;

    CancelOutcome(boolean found, String error) {
      this.found = found;
      this.error = error;
    }
  }

  // ---- sessions ------------------------------------------------------------------------------------------

  final class Session {
    final String id;
    final Connection connection;
    final ExecutorService executor;
    /** Operation ids accepted by this session, including queued ones; cancelling one never touches another. */
    final Set<Long> operations = ConcurrentHashMap.newKeySet();
    final Set<Long> cancelledOperations = ConcurrentHashMap.newKeySet();
    final Map<Integer, Cursor> cursors = new HashMap<>();
    final Map<Integer, Statement> statements = new HashMap<>();
    final Map<String, Savepoint> savepoints = new HashMap<>();
    /** Connection defaults captured after open, before any managed transaction changes them. */
    private final boolean initialAutoCommit;
    private final boolean initialReadOnly;
    private final int initialIsolation;
    volatile Statement current;
    volatile long currentOperation = -1;
    volatile boolean aborted;
    /**
     * True while this session holds a bridge-owned read transaction around an open cursor. Some
     * drivers (pgjdbc) only fetch by fetchSize with autocommit off; callers still observe
     * autocommit semantics and the transaction ends with the cursor.
     */
    private boolean implicitTransaction;
    private int nextId = 1;
    private boolean closed;

    Session(String id, Connection connection) throws SQLException {
      this.id = id;
      this.connection = connection;
      this.initialAutoCommit = connection.getAutoCommit();
      this.initialReadOnly = connection.isReadOnly();
      this.initialIsolation = connection.getTransactionIsolation();
      String sessionId = id;
      this.executor = Executors.newSingleThreadExecutor(r -> {
        Thread thread = new Thread(r, "dc-jdbc-session-" + sessionId);
        thread.setDaemon(true);
        return thread;
      });
    }

    void submit(long id, Map<String, Object> request) {
      operations.add(id);
      executor.execute(() -> {
        currentOperation = id;
        try {
          if (cancelledOperations.contains(id)) throw new SQLException("The JDBC statement was cancelled.", "57014");
          handle(id, request);
        } catch (Throwable t) {
          if (DEBUG) t.printStackTrace(System.err);
          replyError(id, failure(t, this));
        } finally {
          current = null;
          currentOperation = -1;
          operations.remove(id);
          cancelledOperations.remove(id);
        }
      });
    }

    CancelOutcome cancelOperation(long opId) {
      if (!operations.contains(opId)) return new CancelOutcome(false, null);
      cancelledOperations.add(opId);
      if (currentOperation != opId) return new CancelOutcome(true, null);
      Statement statement = current;
      if (statement == null) return new CancelOutcome(true, null);
      try {
        statement.cancel();
        return new CancelOutcome(true, null);
      } catch (SQLException e) {
        return new CancelOutcome(true, e.getMessage());
      }
    }

    boolean isCancelled(long operation) {
      return cancelledOperations.contains(operation);
    }

    boolean isCurrentCancelled() {
      long operation = currentOperation;
      return operation >= 0 && cancelledOperations.contains(operation);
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
      for (Cursor cursor : new ArrayList<>(cursors.values())) {
        try { cursor.closeAll(false); } catch (SQLException e) { failure = e; }
        statements.remove(cursor.statementId, cursor.statement);
      }
      cursors.clear();
      if (implicitTransaction) { try { endImplicitTransaction(false); } catch (SQLException e) { failure = e; } }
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
      // The bridge-owned read transaction is an implementation detail of an open cursor: callers
      // see the same autocommit state they would see without it.
      boolean autoCommit = connection.getAutoCommit() || implicitTransaction;
      return Json.obj(
          "autoCommit", autoCommit,
          "isolation", (long) connection.getTransactionIsolation(),
          "readOnly", connection.isReadOnly(),
          "aborted", aborted && !autoCommit);
    }

    /**
     * Commits (a fully consumed read) or rolls back (abandoned / failed) the transaction opened
     * for a cursor, then restores autocommit. The flag is cleared first so an exception from the
     * cleanup itself cannot leave the session believing it still owns the transaction.
     */
    private void endImplicitTransaction(boolean commit) throws SQLException {
      if (!implicitTransaction) return;
      implicitTransaction = false;
      SQLException failure = null;
      try {
        if (!connection.getAutoCommit()) {
          if (commit) connection.commit(); else connection.rollback();
        }
      } catch (SQLException e) {
        failure = e;
        // A failed commit (for example an aborted transaction) must not leave the connection
        // parked in a transaction: roll back before restoring autocommit.
        try { if (!connection.getAutoCommit()) connection.rollback(); } catch (SQLException cleanup) { e.addSuppressed(cleanup); }
      }
      try {
        if (!connection.getAutoCommit()) connection.setAutoCommit(true);
      } catch (SQLException e) {
        if (failure == null) failure = e;
      }
      aborted = false;
      if (failure != null) throw failure;
    }

    /** Best-effort rollback on an error path; the original failure is always the one reported. */
    private void rollbackImplicit(Throwable primary) {
      if (!implicitTransaction) return;
      try { endImplicitTransaction(false); } catch (SQLException cleanup) { primary.addSuppressed(cleanup); }
    }

    /**
     * Ends a managed transaction and restores every connection option the bridge owns. A driver
     * can retain read-only and isolation on the physical Connection after commit; without this
     * reset, a later begin() that leaves the options unspecified would inherit the previous
     * transaction's mode.
     */
    private boolean finishManagedTransaction(boolean commit) throws SQLException {
      boolean rolledBack = !commit || aborted;
      SQLException failure = null;
      try {
        if (!connection.getAutoCommit()) {
          if (rolledBack) connection.rollback(); else connection.commit();
        }
      } catch (SQLException e) {
        failure = e;
        try {
          if (!connection.getAutoCommit()) connection.rollback();
        } catch (SQLException cleanup) {
          e.addSuppressed(cleanup);
        }
      }
      try {
        restoreConnectionDefaults();
      } catch (SQLException e) {
        if (failure == null) failure = e; else failure.addSuppressed(e);
      }
      aborted = false;
      savepoints.clear();
      if (failure != null) throw failure;
      return rolledBack;
    }

    /** Restores one lease's original autocommit, read-only and isolation state, reporting every failure. */
    private void restoreConnectionDefaults() throws SQLException {
      SQLException failure = null;
      try {
        if (connection.getAutoCommit() != initialAutoCommit) connection.setAutoCommit(initialAutoCommit);
      } catch (SQLException e) {
        failure = e;
      }
      try {
        connection.setReadOnly(initialReadOnly);
      } catch (SQLException e) {
        if (failure == null) failure = e; else failure.addSuppressed(e);
      }
      try {
        connection.setTransactionIsolation(initialIsolation);
      } catch (SQLException e) {
        if (failure == null) failure = e; else failure.addSuppressed(e);
      }
      if (failure != null) throw failure;
    }

    private void transaction(long id, Map<String, Object> request) throws SQLException {
      String action = str(request, "action");
      String isolation = str(request, "isolation");
      Boolean readOnly = request.get("readOnly") instanceof Boolean ? (Boolean) request.get("readOnly") : null;
      String name = str(request, "name");
      try {
        if (implicitTransaction) endImplicitTransaction(false);
        switch (action == null ? "" : action) {
          case "begin":
            if (!connection.getAutoCommit()) throw failure("protocol", "a transaction is already open");
            int targetIsolation = isolation == null ? initialIsolation : isolationOf(isolation);
            boolean targetReadOnly = readOnly == null ? initialReadOnly : readOnly;
            try {
              connection.setReadOnly(targetReadOnly);
              connection.setTransactionIsolation(targetIsolation);
              connection.setAutoCommit(false);
            } catch (SQLException e) {
              try { restoreConnectionDefaults(); } catch (SQLException cleanup) { e.addSuppressed(cleanup); }
              throw e;
            }
            aborted = false;
            savepoints.clear();
            break;
          case "commit": {
            if (connection.getAutoCommit()) throw failure("protocol", "no transaction is open");
            boolean rolledBack = finishManagedTransaction(true);
            reply(id, Json.obj(
                "autoCommit", connection.getAutoCommit(),
                "isolation", (long) connection.getTransactionIsolation(),
                "readOnly", connection.isReadOnly(),
                "aborted", Boolean.FALSE,
                "outcome", rolledBack ? "rollback" : "commit"));
            return;
          }
          case "rollback":
            finishManagedTransaction(false);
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
      boolean cursorTransaction = Boolean.TRUE.equals(request.get("cursorTransaction")) && continuable && !call;
      // A cursor owns its bridge transaction until it is exhausted or closed. A previous cursor
      // must have been closed first; if it was abandoned, roll its transaction back before reuse.
      if (implicitTransaction) endImplicitTransaction(false);
      boolean wrapped = false;
      PreparedStatement prepared = null;
      Statement statement = null;
      int statementId = -1;
      current = null;
      try {
        // pgjdbc only fetches by fetchSize with autocommit off. The transaction is internal to
        // the cursor (status still reports autocommit) and ends with the cursor.
        if (cursorTransaction && connection.getAutoCommit()) {
          connection.setAutoCommit(false);
          implicitTransaction = true;
          wrapped = true;
        }
        // A plain Statement only when there is nothing to bind; PreparedStatement / CallableStatement otherwise.
        prepared = call ? connection.prepareCall(sql) : params.isEmpty() ? null : connection.prepareStatement(sql);
        statement = prepared == null ? connection.createStatement() : prepared;
        statementId = nextId++;
        current = statement;
        if (limits.fetchSize > 0) statement.setFetchSize(limits.fetchSize);
        else if (wrapped) statement.setFetchSize(DEFAULT_CURSOR_FETCH_SIZE);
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
        if (isCancelled(id)) throw new SQLException("The JDBC statement was cancelled.", "57014");
        Map<String, Object> body = new LinkedHashMap<>();
        boolean keep = false;
        boolean cursorOwnsTransaction = false;
        if (has) {
          Map<String, Object> out = call ? outParams((CallableStatement) statement, modes, limits.cellLimit()) : null;
          RowsOutcome outcome = rows(id, statement, statementId, statement.getResultSet(), limits, continuable, out, null, wrapped);
          body.putAll(outcome.body);
          // Keep every statement that produced a result. Even a result set that fits in the first
          // page can be followed by another set, and only getMoreResults() can prove otherwise.
          keep = true;
          cursorOwnsTransaction = outcome.cursor != null && outcome.cursor.implicitTransaction;
        } else {
          int count = statement.getUpdateCount();
          if (count >= 0) {
            body.put("result", Json.obj("kind", "status", "affectedRows", (long) count));
            if (call) body.put("outParams", outParams((CallableStatement) statement, modes, limits.cellLimit()));
            keep = true;
          } else {
            body.put("result", null);
            if (call) body.put("outParams", outParams((CallableStatement) statement, modes, limits.cellLimit()));
            // Warnings must be read before the close: pgjdbc refuses getWarnings on a closed statement.
            attachWarnings(body, statement, null);
            keep = false;
          }
        }
        if (!has && keep) attachWarnings(body, statement, null);
        // A wrapped statement with no cursor to keep the transaction alive (one page, empty result,
        // or a status) is finished before the reply, so the caller never sees an open transaction.
        if (implicitTransaction && !cursorOwnsTransaction) endImplicitTransaction(true);
        if (keep) {
          statements.put(statementId, statement);
          body.put("stmtId", (long) statementId);
        } else {
          statement.close();
        }
        reply(id, body);
      } catch (SQLException e) {
        noteAbort(e);
        rollbackImplicit(e);
        discardStatement(statementId, statement);
        throw e;
      } catch (RuntimeException e) {
        rollbackImplicit(e);
        discardStatement(statementId, statement);
        throw e;
      } finally {
        current = null;
      }
    }

    /**
     * Reads at most maxRows rows. A row that proves there is a remainder is kept by the bridge in
     * the cursor instead of leaking into the caller's page or being dropped after the JDBC cursor
     * advanced. The byte budget is measured from the final UTF-8 JSON frame, including columns,
     * warnings, out parameters and framing. A single row is always returned even when it alone
     * exceeds the requested budget, so every page makes progress.
     */
    private RowsOutcome rows(
        long id, Statement statement, int statementId, ResultSet rs, Limits limits, boolean continuable,
        Map<String, Object> outParams, List<Object> pendingRow, boolean ownsImplicitTransaction) throws SQLException {
      ResultSetMetaData meta = rs.getMetaData();
      List<Object> columns = columns(meta);
      List<Object> warnings = warningsOf(statement, rs);
      List<Object> rows = new ArrayList<>();
      Map<String, Object> result = new LinkedHashMap<>();
      result.put("kind", "rows");
      result.put("columns", columns);
      result.put("rows", new ArrayList<>());
      Map<String, Object> template = new LinkedHashMap<>();
      template.put("id", (long) id);
      template.put("ok", Boolean.TRUE);
      template.put("result", result);
      template.put("hasMore", Boolean.TRUE);
      template.put("cursorId", Long.MAX_VALUE);
      template.put("stmtId", Long.MAX_VALUE);
      if (outParams != null) template.put("outParams", outParams);
      if (!warnings.isEmpty()) template.put("warnings", warnings);
      Budget budget = new Budget(frameBytes(template), Math.min(limits.maxBytes > 0 ? limits.maxBytes : HARD_ROW_BUDGET, MAX_FRAME_BYTES));
      RowBatch batch = readRows(rs, meta, limits, budget, pendingRow);
      rows.addAll(batch.rows);
      boolean more = batch.hasMore;
      if (isCancelled(id)) throw new SQLException("The JDBC statement was cancelled.", "57014");
      Map<String, Object> body = new LinkedHashMap<>();
      result.put("rows", rows);
      body.put("result", result);
      body.put("hasMore", more);
      if (!warnings.isEmpty()) body.put("warnings", warnings);
      if (outParams != null) body.put("outParams", outParams);
      boolean kept = false;
      Cursor keptCursor = null;
      if (more && continuable) {
        int cursorId = nextId++;
        keptCursor = new Cursor(rs, statement, statementId, meta, budget.limit, batch.pending, ownsImplicitTransaction);
        cursors.put(cursorId, keptCursor);
        body.put("cursorId", (long) cursorId);
        kept = true;
      } else {
        rs.close();
      }
      return new RowsOutcome(body, kept, keptCursor);
    }

    /**
     * Pulls one page from a live JDBC result set. The caller's pending row, when present, is the
     * first row of the page; otherwise the JDBC cursor is only advanced when a row is either
     * emitted or carried forward in `pending`. `hasMore` is therefore an exact fact.
     */
    private RowBatch readRows(
        ResultSet rs, ResultSetMetaData meta, Limits limits, Budget budget, List<Object> pendingRow)
        throws SQLException {
      List<Object> rows = new ArrayList<>();
      List<Object> pending = pendingRow;
      boolean more = false;
      while (limits.maxRows <= 0 || rows.size() < limits.maxRows) {
        List<Object> row = pending;
        pending = null;
        if (row == null) {
          if (!rs.next()) { more = false; break; }
          row = readRow(rs, meta, limits.cellLimit());
        }
        if (!budget.add(row)) {
          pending = row;
          more = true;
          break;
        }
        rows.add(row);
      }
      if (!more && (limits.maxRows <= 0 || rows.size() == limits.maxRows)) {
        // JDBC has no peek: read one row to learn whether another page exists, then keep it here.
        if (rs.next()) {
          pending = readRow(rs, meta, limits.cellLimit());
          more = true;
        }
      }
      return new RowBatch(rows, more, pending);
    }

    private List<Object> readRow(ResultSet rs, ResultSetMetaData meta, long maxCell) throws SQLException {
      List<Object> row = new ArrayList<>(meta.getColumnCount());
      for (int column = 1; column <= meta.getColumnCount(); column++) row.add(cell(rs, column, meta, maxCell));
      return row;
    }

    private void fetch(long id, Map<String, Object> request) throws Exception {
      int cursorId = intOf(request, "cursorId", -1);
      Cursor cursor = cursors.get(cursorId);
      if (cursor == null) throw failure("no-cursor", "unknown cursorId " + cursorId);
      Limits limits = Limits.of(request);
      current = cursor.statement;
      try {
        List<Object> warningsList = warningsOf(cursor.statement, cursor.rs);
        Map<String, Object> template = new LinkedHashMap<>();
        template.put("id", (long) id);
        template.put("ok", Boolean.TRUE);
        template.put("rows", new ArrayList<>());
        template.put("hasMore", Boolean.TRUE);
        if (!warningsList.isEmpty()) template.put("warnings", warningsList);
        Budget budget = new Budget(frameBytes(template), Math.min(limits.maxBytes > 0 ? limits.maxBytes : cursor.budget, MAX_FRAME_BYTES));
        RowBatch batch = readRows(cursor.rs, cursor.meta, limits, budget, cursor.pending);
        cursor.pending = batch.pending;
        List<Object> rows = batch.rows;
        boolean more = batch.hasMore;
        if (isCancelled(id)) throw new SQLException("The JDBC statement was cancelled.", "57014");
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("rows", rows);
        body.put("hasMore", more);
        if (!warningsList.isEmpty()) body.put("warnings", warningsList);
        if (!more) {
          // The current result set is exhausted, but the statement may still expose later result
          // sets through getMoreResults(). Keep the statement alive until next() proves there are
          // none; closing it here makes strictly-conformant drivers throw on that probe.
          cursor.closeResultSet(false);
          cursors.remove(cursorId);
          if (cursor.implicitTransaction) endImplicitTransaction(true);
        }
        reply(id, body);
      } catch (SQLException e) {
        noteAbort(e);
        discardCursor(cursorId, cursor);
        rollbackImplicit(e);
        throw e;
      } catch (RuntimeException e) {
        discardCursor(cursorId, cursor);
        rollbackImplicit(e);
        throw e;
      } finally {
        current = null;
      }
    }

    /** Drops a failed cursor together with the statement that owns it; the original error wins. */
    private void discardCursor(int cursorId, Cursor cursor) {
      cursors.remove(cursorId, cursor);
      discardStatement(cursor.statementId, cursor.statement);
    }

    private void discardStatement(int statementId, Statement statement) {
      if (statement == null) return;
      if (statementId >= 0) {
        statements.remove(statementId, statement);
        for (Map.Entry<Integer, Cursor> entry : new ArrayList<>(cursors.entrySet())) {
          if (entry.getValue().statementId == statementId) cursors.remove(entry.getKey());
        }
      }
      try { statement.close(); } catch (SQLException ignored) { /* the original failure is the answer */ }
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
        boolean keep = true;
        if (has) {
          Map<String, Object> out = statement instanceof CallableStatement ? outParams((CallableStatement) statement, limits.cellLimit()) : null;
          RowsOutcome outcome = rows(id, statement, statementId, statement.getResultSet(), limits, true, out, null, false);
          body.putAll(outcome.body);
        } else {
          int count = statement.getUpdateCount();
          if (count >= 0) {
            body.put("result", Json.obj("kind", "status", "affectedRows", (long) count));
          } else {
            body.put("result", null);
            if (statement instanceof CallableStatement) body.put("outParams", outParams((CallableStatement) statement, limits.cellLimit()));
            // Warnings must be read before the close: pgjdbc refuses getWarnings on a closed statement.
            attachWarnings(body, statement, null);
            keep = false;
          }
        }
        if (!has && keep) attachWarnings(body, statement, null);
        if (keep) {
          // A rows set may have a cursor (byte-budget split) or may already be complete. Either way
          // the same statement can still have another result, so retain its id for the next probe.
          body.put("stmtId", (long) statementId);
        } else {
          statements.remove(statementId, statement);
          statement.close();
        }
        reply(id, body);
      } catch (SQLException e) {
        noteAbort(e);
        discardStatement(statementId, statement);
        throw e;
      } catch (RuntimeException e) {
        discardStatement(statementId, statement);
        throw e;
      } finally {
        current = null;
      }
    }

    private void cursorClose(long id, Map<String, Object> request) throws Exception {
      int cursorId = intOf(request, "cursorId", -1);
      Cursor cursor = cursors.remove(cursorId);
      if (cursor == null) throw failure("no-cursor", "unknown cursorId " + cursorId);
      boolean cancelFirst = Boolean.TRUE.equals(request.get("cancelFirst"));
      try {
        // Closing a cursor abandons its current ResultSet only. The statement stays registered so
        // next() can advance to a later result set; continuation.close() follows with statementClose.
        cursor.closeResultSet(cancelFirst);
        if (cursor.implicitTransaction) endImplicitTransaction(!cancelFirst);
        reply(id, Json.obj());
      } catch (SQLException e) {
        discardStatement(cursor.statementId, cursor.statement);
        if (cursor.implicitTransaction) rollbackImplicit(e);
        throw e;
      } catch (RuntimeException e) {
        discardStatement(cursor.statementId, cursor.statement);
        if (cursor.implicitTransaction) rollbackImplicit(e);
        throw e;
      }
    }

    /** Closes a statement kept for `next` (multi-result) before it ran to its end. */
    private void statementClose(long id, Map<String, Object> request) throws Exception {
      int statementId = intOf(request, "stmtId", -1);
      Statement statement = statements.remove(statementId);
      if (statement == null) throw failure("no-statement", "unknown stmtId " + statementId);
      for (Map.Entry<Integer, Cursor> entry : new ArrayList<>(cursors.entrySet())) {
        if (entry.getValue().statementId != statementId) continue;
        cursors.remove(entry.getKey());
        try { entry.getValue().closeResultSet(false); } catch (SQLException ignored) { /* statement close is the primary cleanup */ }
      }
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
      boolean command = Boolean.TRUE.equals(request.get("command"));
      if (command && params.isEmpty()) {
        // Session setup (ALTER SESSION) and administration commands are not DML. In particular,
        // Connector/J's Oracle mode otherwise attempts a server-side prepare of the ALTER and can
        // reject it before the server ever sees the statement.
        try (Statement statement = connection.createStatement()) {
          current = statement;
          statement.setFetchSize(Math.min(maxRows, 1000));
          if (limits.timeoutMs > 0) statement.setQueryTimeout(Math.max(1, (limits.timeoutMs + 999) / 1000));
          statement.execute(sql);
          Map<String, Object> body = new LinkedHashMap<>();
          body.put("columns", new ArrayList<>());
          body.put("rows", new ArrayList<>());
          reply(id, body);
          return;
        } catch (SQLException e) {
          noteAbort(e);
          throw e;
        } finally {
          current = null;
        }
      }
      try (PreparedStatement statement = connection.prepareStatement(sql)) {
        current = statement;
        statement.setFetchSize(Math.min(maxRows, 1000));
        if (limits.timeoutMs > 0) statement.setQueryTimeout(Math.max(1, (limits.timeoutMs + 999) / 1000));
        bind(connection, statement, params);
        if (command) {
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
            for (int column = 1; column <= columns.size(); column++) row.add(cell(rs, column, meta, limits.cellLimit()));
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

  /** An open result set kept for `fetch`; its statement is owned by the session's statement table. */
  private static final class Cursor {
    final ResultSet rs;
    final Statement statement;
    final int statementId;
    final ResultSetMetaData meta;
    final long budget;
    /** This cursor is the only reason the session's bridge-owned read transaction is open. */
    final boolean implicitTransaction;
    List<Object> pending;

    Cursor(ResultSet rs, Statement statement, int statementId, ResultSetMetaData meta, long budget, List<Object> pending, boolean implicitTransaction) {
      this.rs = rs;
      this.statement = statement;
      this.statementId = statementId;
      this.meta = meta;
      this.budget = budget;
      this.pending = pending;
      this.implicitTransaction = implicitTransaction;
    }

    /** Ends only this result set; the owning statement may still expose later result sets. */
    void closeResultSet(boolean cancelFirst) throws SQLException {
      SQLException failure = null;
      if (cancelFirst) { try { statement.cancel(); } catch (SQLException e) { failure = e; } }
      try { rs.close(); } catch (SQLException e) { failure = e; }
      if (failure != null) throw failure;
    }

    /** Full cleanup for session close or a failed operation. */
    void closeAll(boolean cancelFirst) throws SQLException {
      SQLException failure = null;
      if (cancelFirst) { try { statement.cancel(); } catch (SQLException e) { failure = e; } }
      try { rs.close(); } catch (SQLException e) { failure = e; }
      try { statement.close(); } catch (SQLException e) { failure = e; }
      if (failure != null) throw failure;
    }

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
    final Cursor cursor;

    RowsOutcome(Map<String, Object> body, boolean cursorKept, Cursor cursor) {
      this.body = body;
      this.cursorKept = cursorKept;
      this.cursor = cursor;
    }
  }

  /** One emitted page plus the row held back for the next fetch. */
  private static final class RowBatch {
    final List<Object> rows;
    final boolean hasMore;
    final List<Object> pending;

    RowBatch(List<Object> rows, boolean hasMore, List<Object> pending) {
      this.rows = rows;
      this.hasMore = hasMore;
      this.pending = pending;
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
            case "date":
              // Oracle DATE carries a time component and our NLS_DATE_FORMAT renders it as
              // yyyy-MM-dd HH:mm:ss; binding it as java.sql.Date would reject or truncate it.
              return value.indexOf(':') >= 0 ? java.sql.Timestamp.valueOf(dateTimeText(value)) : java.sql.Date.valueOf(value);
            case "time": return java.sql.Time.valueOf(value);
            case "timestamp": return java.sql.Timestamp.valueOf(dateTimeText(value));
            case "timestamptz": return offsetDateTimeOf(value);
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

  /** ISO and Oracle NLS timestamps both use a space; java.sql.Timestamp only accepts the former. */
  private static String dateTimeText(String value) {
    return value.length() > 10 && (value.charAt(10) == 'T' || value.charAt(10) == 't')
        ? value.substring(0, 10) + ' ' + value.substring(11)
        : value;
  }

  /** Accepts ISO offsets and Oracle's `... +08:00` / `... Asia/Shanghai` getString rendering. */
  private static OffsetDateTime offsetDateTimeOf(String value) {
    try {
      return OffsetDateTime.parse(value);
    } catch (java.time.DateTimeException isoFailure) {
      return ZonedDateTime.parse(value, ORACLE_TIMESTAMP_WITH_ZONE).toOffsetDateTime();
    }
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
    if (type == ORACLE_BINARY_FLOAT || type == ORACLE_BINARY_DOUBLE
        || lower.contains("binary_float") || lower.contains("binary_double")) return "number";
    if (type == ORACLE_TIMESTAMP_WITH_TIMEZONE || type == ORACLE_TIMESTAMP_WITH_LOCAL_TIMEZONE
        || (lower.contains("timestamp") && lower.contains("time zone"))) return "timestamptz";
    if (type == Types.ROWID || lower.equals("rowid") || lower.equals("urowid")) return "text";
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
    if (type == ORACLE_BINARY_FLOAT || lower.contains("binary_float")) {
      float value = rs.getFloat(column);
      return rs.wasNull() ? null : floatingValue(value);
    }
    if (type == ORACLE_BINARY_DOUBLE || lower.contains("binary_double")) {
      double value = rs.getDouble(column);
      return rs.wasNull() ? null : floatingValue(value);
    }
    if (type == ORACLE_TIMESTAMP_WITH_TIMEZONE || type == ORACLE_TIMESTAMP_WITH_LOCAL_TIMEZONE
        || (lower.contains("timestamp") && lower.contains("time zone"))) {
      String value = rs.getString(column);
      return rs.wasNull() ? null : Json.obj("$temporal", "timestamptz", "value", value);
    }
    if (type == Types.ROWID || lower.equals("rowid") || lower.equals("urowid")) {
      String value = rs.getString(column);
      return rs.wasNull() ? null : textValue(value, false, maxCell);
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
        return integerValue(value);
      }
      case Types.REAL:
      case Types.FLOAT:
      case Types.DOUBLE: {
        double value = rs.getDouble(column);
        return rs.wasNull() ? null : floatingValue(value);
      }
      case Types.NUMERIC:
      case Types.DECIMAL: {
        BigDecimal decimal = rs.getBigDecimal(column);
        if (decimal == null || rs.wasNull()) return null;
        return decimalValue(decimal);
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

  private static Object floatingValue(double value) {
    if (Double.isNaN(value)) return Json.obj("$float", "NaN");
    if (Double.isInfinite(value)) return Json.obj("$float", value > 0 ? "Infinity" : "-Infinity");
    return value;
  }

  private static Object integerValue(long value) {
    return value >= -SAFE_INTEGER && value <= SAFE_INTEGER
        ? (Object) value
        : Json.obj("$int64", Long.toString(value));
  }

  private static Object decimalValue(BigDecimal value) {
    return Json.obj("$decimal", value.toPlainString(), "scale", (long) Math.max(0, value.scale()));
  }

  /** OUT / INOUT values from `getObject`, encoded with the same wire vocabulary as result cells. */
  private static Object outValue(Object value, long maxCell) throws SQLException {
    if (value == null) return null;
    if (value instanceof Boolean) return value;
    if (value instanceof Byte || value instanceof Short || value instanceof Integer || value instanceof Long) {
      return integerValue(((Number) value).longValue());
    }
    if (value instanceof BigInteger) return decimalValue(new BigDecimal((BigInteger) value));
    if (value instanceof BigDecimal) return decimalValue((BigDecimal) value);
    if (value instanceof Float || value instanceof Double) {
      double number = ((Number) value).doubleValue();
      if (Double.isNaN(number)) return Json.obj("$float", "NaN");
      if (Double.isInfinite(number)) return Json.obj("$float", number > 0 ? "Infinity" : "-Infinity");
      return number;
    }
    if (value instanceof byte[]) {
      byte[] bytes = (byte[]) value;
      try (InputStream stream = new ByteArrayInputStream(bytes)) {
        Bytes read = readBytes(stream, maxCell);
        return Json.obj("$bytes", Base64.getEncoder().encodeToString(read.data), "truncated", read.truncated ? Boolean.TRUE : null);
      } catch (IOException impossible) {
        throw failure("data", "a binary OUT value could not be read: " + impossible);
      }
    }
    if (value instanceof String) return textValue((String) value, false, maxCell);
    if (value instanceof java.sql.Blob) {
      java.sql.Blob blob = (java.sql.Blob) value;
      try (InputStream stream = blob.getBinaryStream()) {
        Bytes read = readBytes(stream, maxCell);
        return Json.obj("$bytes", Base64.getEncoder().encodeToString(read.data), "truncated", read.truncated ? Boolean.TRUE : null);
      } catch (IOException e) {
        throw failure("data", "a binary OUT value could not be read: " + e);
      }
    }
    if (value instanceof java.sql.Clob) {
      java.sql.Clob clob = (java.sql.Clob) value;
      long length = clob.length();
      long keep = Math.min(length, maxCell);
      return textValue(clob.getSubString(1, (int) keep), keep < length, maxCell);
    }
    if (value instanceof java.sql.Date) return Json.obj("$temporal", "date", "value", value.toString());
    if (value instanceof java.sql.Time) return Json.obj("$temporal", "time", "value", value.toString());
    if (value instanceof java.sql.Timestamp) return Json.obj("$temporal", "timestamp", "value", value.toString());
    if (value instanceof OffsetDateTime) return Json.obj("$temporal", "timestamptz", "value", value.toString());
    return Json.obj("$opaque", value.getClass().getSimpleName(), "display", truncate(String.valueOf(value), Math.min(maxCell, 4096)));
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

  /**
   * Exact UTF-8 size budget of a reply frame. The template already contains the columns, warnings,
   * out parameters and framing with an empty rows array; each row contributes its own serialized
   * JSON bytes plus the separating comma. One row is always accepted so an oversized row cannot
   * wedge pagination.
   */
  private static final class Budget {
    final long limit;
    long used;
    int rows;
    Budget(long base, long limit) {
      this.used = base;
      this.limit = limit;
      if (base > MAX_FRAME_BYTES) throw new FrameTooLarge("The JDBC result metadata exceeds the bridge frame limit.");
    }
    boolean add(List<Object> row) {
      long size = frameBytes(row) + (rows == 0 ? 0 : 1);
      if (rows > 0 && used + size > limit) return false;
      if (used + size > MAX_FRAME_BYTES) {
        throw new FrameTooLarge("A single JDBC row, including its metadata, exceeds the bridge frame limit of "
            + MAX_FRAME_BYTES + " bytes; narrow the selected columns or lower maxCellBytes.");
      }
      used += size;
      rows++;
      return true;
    }
  }

  private static long frameBytes(Object value) {
    return Json.write(value).getBytes(StandardCharsets.UTF_8).length;
  }

  private static Map<String, Object> outParams(CallableStatement statement, long maxCell) throws SQLException {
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
        out.put(Integer.toString(index), outValue(value, maxCell));
      }
    }
    return out;
  }

  /**
   * OUT / INOUT parameters as the caller declared them (`paramModes`). Preferred over driver
   * metadata: Oracle's PL/SQL CallableStatement does not expose parameter modes, and pgjdbc
   * reports an INOUT call parameter as IN there. A value keeps its number, anything else is text.
   */
  private static Map<String, Object> outParams(CallableStatement statement, List<String> modes, long maxCell) throws SQLException {
    if (modes == null || modes.isEmpty()) return outParams(statement, maxCell);
    Map<String, Object> out = new LinkedHashMap<>();
    for (int index = 0; index < modes.size(); index++) {
      if ("in".equals(modes.get(index))) continue;
      Object value;
      try { value = statement.getObject(index + 1); } catch (SQLException e) { value = null; }
      out.put(Integer.toString(index + 1), outValue(value, maxCell));
    }
    return out;
  }

  private static void attachWarnings(Map<String, Object> body, Statement statement, ResultSet rs) throws SQLException {
    List<Object> warnings = warningsOf(statement, rs);
    if (!warnings.isEmpty()) body.put("warnings", warnings);
  }

  private static List<Object> warningsOf(Statement statement, ResultSet rs) throws SQLException {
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
    return warnings;
  }

  /**
   * Rows of a metadata result set, encoded by the same typed cell reader as query results. The
   * requested columns are matched by label first (case-insensitively), then by name: every driver
   * orders DatabaseMetaData columns differently (H2 lists TABLE_CATALOG before TABLE_SCHEM, the
   * standard the reverse), so raw positions would mix them up.
   */
  private static Map<String, Object> rowsOf(ResultSet rs, String... columns) throws SQLException {
    List<Object> names = new ArrayList<>();
    List<Object> rows = new ArrayList<>();
    try (ResultSet set = rs) {
      for (String column : columns) names.add(column);
      ResultSetMetaData meta = set.getMetaData();
      int[] indexes = new int[columns.length];
      for (int wanted = 0; wanted < columns.length; wanted++) {
        indexes[wanted] = -1;
        for (int candidate = 1; candidate <= meta.getColumnCount(); candidate++) {
          if (columns[wanted].equalsIgnoreCase(meta.getColumnLabel(candidate))
              || columns[wanted].equalsIgnoreCase(meta.getColumnName(candidate))) {
            indexes[wanted] = candidate;
            break;
          }
        }
      }
      while (set.next()) {
        List<Object> row = new ArrayList<>(columns.length);
        for (int wanted = 0; wanted < columns.length; wanted++) {
          if (indexes[wanted] < 0) {
            try { row.add(outValue(set.getObject(columns[wanted]), HARD_CELL_BUDGET)); }
            catch (SQLException missing) { row.add(null); }
          } else {
            row.add(cell(set, indexes[wanted], meta, HARD_CELL_BUDGET));
          }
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
    if (line.getBytes(StandardCharsets.UTF_8).length > MAX_FRAME_BYTES) {
      if (Boolean.FALSE.equals(frame.get("ok"))) {
        Map<String, Object> compact = new LinkedHashMap<>();
        compact.put("id", frame.get("id"));
        compact.put("ok", Boolean.FALSE);
        compact.put("error", Json.obj(
            "className", "frame-too-large",
            "message", "The JDBC bridge error response exceeded " + MAX_FRAME_BYTES + " bytes."));
        line = Json.write(compact);
      } else {
        throw new FrameTooLarge("The JDBC bridge response exceeded the hard frame limit of " + MAX_FRAME_BYTES + " bytes.");
      }
    }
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

  static final class FrameTooLarge extends RuntimeException {
    private static final long serialVersionUID = 1L;
    FrameTooLarge(String message) { super(message); }
  }

  /** The error object of a failure: SQL facts for SQLExceptions, the bridge's own words otherwise. */
  static Map<String, Object> failure(Throwable t, Session session) {
    if (t instanceof FrameError) return ((FrameError) t).error;
    if (t instanceof FrameTooLarge) return Json.obj("className", "frame-too-large", "message", t.getMessage());
    if (t instanceof SQLException) {
      SQLException e = (SQLException) t;
      String className = e.getClass().getSimpleName();
      if (session != null && session.isCurrentCancelled()) className = "cancelled";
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
