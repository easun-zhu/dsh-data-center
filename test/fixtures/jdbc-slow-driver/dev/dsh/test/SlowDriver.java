package dev.dsh.test;

import java.io.IOException;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.sql.Connection;
import java.sql.Driver;
import java.sql.DriverPropertyInfo;
import java.sql.SQLException;
import java.util.Properties;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Test-only JDBC driver: immediate connections use H2, `block` connect calls are interruptible, and
 * `late` connect calls deliberately ignore interrupts so tests can prove the bridge closes a
 * connection that succeeds after its operation was cancelled.
 */
public final class SlowDriver implements Driver {
  private static final AtomicInteger NEXT = new AtomicInteger();
  private static final String PREFIX = "jdbc:slow:";

  @Override
  public Connection connect(String url, Properties info) throws SQLException {
    if (!acceptsURL(url)) return null;
    String[] parts = url.substring(PREFIX.length()).split(":", 2);
    String mode = parts[0];
    long delayMs = parts.length > 1 ? Long.parseLong(parts[1]) : 0;
    if ("block".equals(mode)) {
      try {
        Thread.sleep(delayMs);
      } catch (InterruptedException interrupted) {
        Thread.currentThread().interrupt();
        return null;
      }
    } else if ("late".equals(mode)) {
      long deadline = System.nanoTime() + delayMs * 1_000_000L;
      while (System.nanoTime() < deadline) {
        try {
          long remaining = Math.max(1L, deadline - System.nanoTime());
          Thread.sleep(Math.min(remaining / 1_000_000L, 50L));
        } catch (InterruptedException ignored) {
          // The purpose of this mode is to return successfully after cancellation.
        }
      }
    }
    try {
      Driver h2 = (Driver) Class.forName("org.h2.Driver").getDeclaredConstructor().newInstance();
      Connection real = h2.connect("jdbc:h2:mem:slow_" + NEXT.incrementAndGet() + ";DB_CLOSE_DELAY=-1", info);
      if (real == null) throw new SQLException("H2 driver did not accept the backing URL");
      return (Connection) Proxy.newProxyInstance(
          Connection.class.getClassLoader(),
          new Class<?>[] { Connection.class },
          (proxy, method, args) -> {
            if ("close".equals(method.getName()) && "late".equals(mode)) writeMarker();
            try {
              return method.invoke(real, args);
            } catch (InvocationTargetException failure) {
              throw failure.getCause();
            }
          });
    } catch (SQLException e) {
      throw e;
    } catch (Exception e) {
      throw new SQLException("SlowDriver could not open its H2 backing connection", e);
    }
  }

  private static void writeMarker() {
    String marker = System.getProperty("dc.slow.closeMarker");
    if (marker == null || marker.isEmpty()) return;
    try {
      Files.write(
          Path.of(marker), "closed".getBytes(StandardCharsets.UTF_8),
          StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING);
    } catch (IOException ignored) {
      // The test fails on the missing marker and prints the bridge stderr if this cannot be written.
    }
  }

  @Override public boolean acceptsURL(String url) { return url != null && url.startsWith(PREFIX); }
  @Override public DriverPropertyInfo[] getPropertyInfo(String url, Properties info) { return new DriverPropertyInfo[0]; }
  @Override public int getMajorVersion() { return 1; }
  @Override public int getMinorVersion() { return 0; }
  @Override public boolean jdbcCompliant() { return false; }
  @Override public java.util.logging.Logger getParentLogger() { return java.util.logging.Logger.getGlobal(); }
}
