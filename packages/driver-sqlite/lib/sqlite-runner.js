// packages/driver-sqlite/src/runner.ts
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

// packages/driver-sqlite/src/protocol.ts
function batchCount(maxRows, fetchSize) {
  const cap = Number.isFinite(maxRows) && maxRows > 0 ? Math.min(Math.floor(maxRows), Number.MAX_SAFE_INTEGER) : 0;
  const preferred = Number.isFinite(fetchSize) && fetchSize > 0 ? Math.floor(fetchSize) : cap;
  return Math.max(0, Math.min(cap, preferred));
}

// packages/driver-sqlite/src/runner.ts
var db;
var nextCursorId = 1;
var cursors = /* @__PURE__ */ new Map();
function failurePayload(error) {
  const shape = typeof error === "object" && error !== null ? error : {};
  const payload = {
    message: typeof shape.message === "string" ? shape.message : String(error)
  };
  if (typeof shape.code === "string") payload.code = shape.code;
  if (typeof shape.errcode === "number") payload.errcode = shape.errcode;
  if (typeof shape.errstr === "string") payload.errstr = shape.errstr;
  return payload;
}
function sqliteFailure(message, errcode) {
  return Object.assign(new Error(message), { code: "ERR_SQLITE_ERROR", errcode });
}
function columnsOf(statement) {
  return statement.columns().map((column) => {
    const mapped = {
      name: typeof column.name === "string" ? column.name : "",
      nativeType: column.type == null ? "" : String(column.type)
    };
    if (typeof column.table === "string" && column.table.length > 0) mapped.table = column.table;
    if (typeof column.column === "string" && column.column.length > 0) mapped.column = column.column;
    if (typeof column.database === "string" && column.database.length > 0) mapped.database = column.database;
    return mapped;
  });
}
function configureStatement(statement) {
  statement.setReadBigInts(true);
  const candidate = statement;
  if (typeof candidate.setReturnArrays === "function") {
    candidate.setReturnArrays(true);
    return true;
  }
  return false;
}
function wrapIterator(raw, columns, arrays) {
  if (arrays) return raw;
  const mapped = {
    next() {
      const next = raw.next();
      if (next.done === true) return { done: true, value: void 0 };
      const record = next.value ?? {};
      return { done: false, value: columns.map((column) => record[column.name]) };
    },
    return() {
      try {
        raw.return?.();
      } catch {
      }
      return { done: true, value: void 0 };
    },
    [Symbol.iterator]() {
      return mapped;
    }
  };
  return mapped;
}
function closeIterator(cursor) {
  if (cursor.exhausted) return;
  try {
    cursor.iterator.return?.();
  } catch {
  }
  cursor.exhausted = true;
}
function closeAllCursors() {
  for (const cursor of cursors.values()) closeIterator(cursor);
  cursors.clear();
}
function isReturningDml(sql) {
  return /^\s*(?:(?:--[^\n]*(?:\n|$))|\/\*[\s\S]*?\*\/|\s)*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql);
}
function returningStats() {
  if (db === void 0) return {};
  try {
    const statement = db.prepare("SELECT changes() AS changes, last_insert_rowid() AS insert_id");
    const arrays = configureStatement(statement);
    const row = statement.get();
    if (arrays && Array.isArray(row)) {
      return { affectedRows: Number(row[0]), insertId: String(row[1]) };
    }
    const record = row;
    return { affectedRows: Number(record.changes), insertId: String(record.insert_id) };
  } catch {
    return {};
  }
}
function pullRows(cursor, count) {
  const rows = [];
  try {
    while (rows.length < count) {
      if (cursor.pending !== void 0) {
        rows.push(cursor.pending);
        cursor.pending = void 0;
        continue;
      }
      if (cursor.exhausted) break;
      const next = cursor.iterator.next();
      if (next.done === true) {
        cursor.exhausted = true;
        break;
      }
      rows.push(next.value);
    }
    if (cursor.pending === void 0 && !cursor.exhausted) {
      const next = cursor.iterator.next();
      if (next.done === true) cursor.exhausted = true;
      else cursor.pending = next.value;
    }
    return { rows, hasMore: cursor.pending !== void 0 };
  } catch (error) {
    closeIterator(cursor);
    throw error;
  }
}
function handle(message) {
  const { id } = message;
  const fail = (error) => ({ id, ok: false, error: failurePayload(error) });
  if (message.kind === "open") {
    if (db !== void 0) return fail(new Error("The SQLite database is already open."));
    if (message.path !== ":memory:" && !existsSync(message.path)) {
      return fail(sqliteFailure(`SQLite database file does not exist: ${message.path}`, 14));
    }
    try {
      db = new DatabaseSync(message.path, { readOnly: message.readOnly, timeout: 5e3 });
      db.exec("PRAGMA foreign_keys = ON");
      const row = db.prepare("SELECT sqlite_version() AS version").get();
      return { id, ok: true, kind: "open", version: String(row?.version ?? ""), inTransaction: db.isTransaction };
    } catch (error) {
      try {
        db?.close();
      } catch {
      }
      db = void 0;
      return fail(error);
    }
  }
  if (db === void 0) return fail(new Error("The SQLite database is not open."));
  try {
    switch (message.kind) {
      case "close": {
        closeAllCursors();
        const closing = db;
        db = void 0;
        closing.close();
        return { id, ok: true, kind: "close" };
      }
      case "inTransaction":
        return { id, ok: true, kind: "inTransaction", inTransaction: db.isTransaction };
      case "transaction": {
        closeAllCursors();
        const sql = message.action === "begin" ? "BEGIN" : message.action === "commit" ? "COMMIT" : "ROLLBACK";
        db.exec(sql);
        return { id, ok: true, kind: "transaction", inTransaction: db.isTransaction };
      }
      case "cursorClose": {
        const cursor = cursors.get(message.cursorId);
        if (cursor !== void 0) {
          cursors.delete(message.cursorId);
          closeIterator(cursor);
        }
        return { id, ok: true, kind: "cursorClose" };
      }
      case "fetch": {
        const cursor = cursors.get(message.cursorId);
        if (cursor === void 0) {
          return fail(Object.assign(new Error("No active continuation cursor."), { code: "DC_NO_ACTIVE_CURSOR" }));
        }
        const count = batchCount(message.maxRows, message.fetchSize);
        const batch = pullRows(cursor, count);
        if (!batch.hasMore) {
          cursors.delete(message.cursorId);
          closeIterator(cursor);
        }
        const stats = cursor.exhausted && cursor.returningDml ? returningStats() : {};
        return { id, ok: true, kind: "fetch", rows: batch.rows, hasMore: batch.hasMore, ...stats };
      }
      case "query": {
        const statement = db.prepare(message.sql);
        const arrays = configureStatement(statement);
        const columns = columnsOf(statement);
        if (columns.length === 0) return { id, ok: true, kind: "query", columns, rows: [] };
        const cap = typeof message.maxRows === "number" && Number.isFinite(message.maxRows) && message.maxRows >= 0 ? Math.floor(message.maxRows) : Number.MAX_SAFE_INTEGER;
        const rows = [];
        const iterator = wrapIterator(statement.iterate(...message.params), columns, arrays);
        for (const row of iterator) {
          if (rows.length >= cap) break;
          rows.push(row);
        }
        try {
          iterator.return?.();
        } catch {
        }
        return { id, ok: true, kind: "query", columns, rows };
      }
      case "execute": {
        closeAllCursors();
        const statement = db.prepare(message.sql);
        const arrays = configureStatement(statement);
        const columns = columnsOf(statement);
        if (columns.length === 0) {
          const result = statement.run(...message.params);
          return {
            id,
            ok: true,
            kind: "execute",
            columns: [],
            rows: [],
            hasMore: false,
            continuation: false,
            affectedRows: Number(result.changes),
            insertId: String(result.lastInsertRowid)
          };
        }
        const returningDml = isReturningDml(message.sql);
        const iterator = wrapIterator(statement.iterate(...message.params), columns, arrays);
        const cursor = {
          id: 0,
          columns,
          iterator,
          pending: void 0,
          exhausted: false,
          returningDml
        };
        const offset = Number.isFinite(message.offset) && message.offset > 0 ? Math.floor(message.offset) : 0;
        let skipped = 0;
        while (skipped < offset) {
          const next = cursor.iterator.next();
          if (next.done === true) {
            cursor.exhausted = true;
            break;
          }
          skipped += 1;
        }
        const count = batchCount(message.maxRows, message.fetchSize);
        const batch = pullRows(cursor, count);
        if (batch.hasMore && message.continuable) {
          const cursorId = nextCursorId++;
          cursor.id = cursorId;
          cursors.set(cursorId, cursor);
          return {
            id,
            ok: true,
            kind: "execute",
            columns,
            rows: batch.rows,
            hasMore: true,
            continuation: true,
            cursorId
          };
        }
        const fullyConsumed = cursor.exhausted;
        closeIterator(cursor);
        const stats = fullyConsumed && returningDml ? returningStats() : {};
        return {
          id,
          ok: true,
          kind: "execute",
          columns,
          rows: batch.rows,
          hasMore: batch.hasMore,
          continuation: false,
          ...stats
        };
      }
      default:
        return fail(new Error("Unknown SQLite runner request."));
    }
  } catch (error) {
    return fail(error);
  }
}
function shutdownDatabase() {
  try {
    closeAllCursors();
  } catch {
  }
  try {
    db?.close();
  } catch {
  }
  db = void 0;
}
process.on("message", (message) => {
  let reply;
  try {
    reply = handle(message);
  } catch (error) {
    reply = { id: message.id, ok: false, error: failurePayload(error) };
  }
  process.send?.(reply);
  if (message.kind === "close" && reply.ok) {
    setImmediate(() => {
      shutdownDatabase();
      process.exit(0);
    });
  }
});
process.on("disconnect", () => {
  shutdownDatabase();
  process.exit(0);
});
//# sourceMappingURL=sqlite-runner.js.map
