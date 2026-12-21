import { createRequire as __dshDcCreateRequire } from 'node:module'; const require = __dshDcCreateRequire(import.meta.url);
var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res) => function __init() {
  return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
};
var __export = (target, all) => {
  for (var name2 in all)
    __defProp(target, name2, { get: all[name2], enumerable: true });
};

// packages/driver-sqlite/src/errors.ts
function defaultRetryable(kind) {
  return kind === "transient" || kind === "timeout";
}
function isDriverErrorKind(value) {
  return typeof value === "string" && KINDS.includes(value);
}
function cancellationError(reason) {
  return new SqliteDriverError("cancelled", "The SQLite statement was cancelled.", {
    driverCode: "SQLITE_INTERRUPT",
    retryable: false
  });
}
function timeoutError(message = "The SQLite statement timed out.") {
  return new SqliteDriverError("timeout", message, { driverCode: "SQLITE_INTERRUPT", retryable: true });
}
function invalidatedSessionError(kind) {
  return new SqliteDriverError(kind, `The SQLite session is no longer usable after ${kind === "timeout" ? "a timeout" : "cancellation"}.`, {
    driverCode: "SQLITE_INTERRUPT",
    retryable: false
  });
}
function sessionClosedError(message = "The SQLite session is closed.") {
  return new SqliteDriverError("disconnect", message, { driverCode: "DC_SESSION_CLOSED", retryable: false });
}
function disconnectedError(message, driverCode = "DC_RUNNER_EXITED") {
  return new SqliteDriverError("disconnect", message, { driverCode, retryable: false });
}
function noCursorError() {
  return new SqliteDriverError("unsupported", "No active continuation cursor exists for this SQLite session.", {
    driverCode: "DC_NO_ACTIVE_CURSOR",
    retryable: false
  });
}
function protocolError(message) {
  return new SqliteDriverError("protocol", message, { driverCode: "DC_PROTOCOL", retryable: false });
}
function unsupportedError(message, driverCode = "DC_UNSUPPORTED") {
  return new SqliteDriverError("unsupported", message, { driverCode, retryable: false });
}
function objectNotFoundError(name2) {
  return new SqliteDriverError("unknown", `SQLite object "${name2}" was not found.`, {
    driverCode: "SQLITE_NOTFOUND",
    retryable: false
  });
}
function missingDatabaseError(path) {
  return new SqliteDriverError("disconnect", `SQLite database file does not exist: ${path}`, {
    driverCode: "SQLITE_CANTOPEN",
    retryable: false
  });
}
function sqliteCodeName(errcode) {
  return EXTENDED_CODES[errcode] ?? PRIMARY_CODES[errcode & 255];
}
function shapeOf(error) {
  if (typeof error === "object" && error !== null) return error;
  return {};
}
function textOf(error, shape) {
  if (typeof shape.message === "string") return shape.message;
  if (typeof error === "string") return error;
  if (error === void 0 || error === null) return "Unknown SQLite error.";
  try {
    return String(error);
  } catch {
    return "Unknown SQLite error.";
  }
}
function numericCode(value) {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  return void 0;
}
function stringCode(value) {
  return typeof value === "string" && value.length > 0 ? value : void 0;
}
function result(kind, message, retryable, driverCode, sqlState) {
  return {
    kind,
    message,
    retryable,
    ...driverCode === void 0 ? {} : { driverCode },
    ...sqlState === void 0 ? {} : { sqlState }
  };
}
function classifyError(error) {
  if (error instanceof SqliteDriverError) {
    return result(error.kind, error.message, error.retryable, error.driverCode, error.sqlState);
  }
  const shape = shapeOf(error);
  const message = textOf(error, shape);
  const code = stringCode(shape.code);
  const name2 = stringCode(shape.name);
  if (isDriverErrorKind(shape.kind)) {
    return result(
      shape.kind,
      message,
      typeof shape.retryable === "boolean" ? shape.retryable : defaultRetryable(shape.kind),
      stringCode(shape.driverCode) ?? code,
      stringCode(shape.sqlState)
    );
  }
  if (name2 === "TimeoutError" || code === "ERR_TIMEOUT" || code === "DC_TIMEOUT") return result("timeout", message, true, "SQLITE_INTERRUPT");
  if (name2 === "AbortError" || code === "ABORT_ERR" || code === "DC_CANCELLED" || code === "DC_SESSION_CANCELLED") {
    return result(code === "DC_TIMEOUT" ? "timeout" : "cancelled", message, false, "SQLITE_INTERRUPT");
  }
  if (code === "DC_NO_ACTIVE_CURSOR" || code === "DC_CURSOR_CLOSED" || code === "DC_EDIT_NO_ROW_IDENTITY" || code === "DC_NO_RESULT_SET") {
    return result("unsupported", message, false, code);
  }
  if (code === "DC_SESSION_CLOSED" || code === "DC_RUNNER_EXITED" || code === "DC_RUNNER_CLOSED" || code === "DC_RUNNER_ERROR" || code === "DC_RUNNER_SEND") {
    return result("disconnect", message, false, code);
  }
  if (code === "DC_PROTOCOL") return result("protocol", message, false, code);
  const errcode = numericCode(shape.errcode);
  if (errcode !== void 0) {
    const primary = errcode & 255;
    const driverCode = sqliteCodeName(errcode) ?? stringCode(shape.driverCode) ?? code;
    switch (primary) {
      case 1:
        return classifyMessage(message) ?? result("unknown", message, false, driverCode ?? "SQLITE_ERROR");
      case 3:
        return result("permission", message, false, driverCode ?? "SQLITE_PERM");
      case 4:
        return errcode === 516 ? result("transient", message, true, driverCode) : result("cancelled", message, false, driverCode ?? "SQLITE_ABORT");
      case 5:
      case 6:
        return result("transient", message, true, driverCode);
      case 7:
        return result("transient", message, true, driverCode);
      case 8:
        return result("permission", message, false, driverCode ?? "SQLITE_READONLY");
      case 9:
        return result("cancelled", message, false, driverCode ?? "SQLITE_INTERRUPT");
      case 10:
        return result("disconnect", message, false, driverCode ?? "SQLITE_IOERR");
      case 11:
        return result("unknown", message, false, driverCode ?? "SQLITE_CORRUPT");
      case 13:
        return result("transient", message, false, driverCode ?? "SQLITE_FULL");
      case 14:
      case 15:
        return result("disconnect", message, false, driverCode ?? "SQLITE_CANTOPEN");
      case 19:
        return result("constraint", message, false, driverCode ?? "SQLITE_CONSTRAINT");
      case 23:
        return result("auth", message, false, driverCode ?? "SQLITE_AUTH");
      case 26:
        return result("disconnect", message, false, driverCode ?? "SQLITE_NOTADB");
      default:
        return classifyMessage(message) ?? result("unknown", message, false, driverCode);
    }
  }
  return classifyMessage(message, code) ?? result("unknown", message, false, stringCode(shape.driverCode) ?? code, stringCode(shape.sqlState));
}
function classifyMessage(message, code) {
  const lower = message.toLowerCase();
  if (/syntax error|incomplete input|unrecognized token|parser stack overflow/.test(lower)) {
    return result("syntax", message, false, "SQLITE_ERROR");
  }
  if (/readonly|read-only|attempt to write a readonly|not authorized|permission denied/.test(lower)) {
    return result("permission", message, false, "SQLITE_READONLY");
  }
  if (/constraint failed|unique constraint|not null constraint|foreign key constraint|check constraint|primary key constraint|datatype mismatch.*constraint/.test(lower)) {
    return result("constraint", message, false, "SQLITE_CONSTRAINT");
  }
  if (/interrupted|cancelled|canceled|\baborted\b/.test(lower) && !/transaction/.test(lower)) {
    return result("cancelled", message, false, "SQLITE_INTERRUPT");
  }
  if (/database is locked|database table is locked|database schema is locked|sqlite_busy|sqlite_locked|\bis busy\b|\bbusy\b/.test(lower)) {
    return result("transient", message, true, "SQLITE_BUSY");
  }
  if (/timed out|timeout/.test(lower)) return result("timeout", message, true, "SQLITE_INTERRUPT");
  if (/unable to open database file|could not open|connection (?:is )?closed|session is closed|runner (?:process )?(?:exited|closed|lost)|disk i\/o error|sqlite_ioerr|not a database/.test(lower)) {
    return result("disconnect", message, false, "SQLITE_CANTOPEN");
  }
  if (code === "ERR_SQLITE_ERROR") return void 0;
  return void 0;
}
var KINDS, SqliteDriverError, PRIMARY_CODES, EXTENDED_CODES;
var init_errors = __esm({
  "packages/driver-sqlite/src/errors.ts"() {
    "use strict";
    KINDS = [
      "auth",
      "permission",
      "syntax",
      "constraint",
      "cancelled",
      "timeout",
      "disconnect",
      "transient",
      "unsupported",
      "protocol",
      "unknown"
    ];
    SqliteDriverError = class extends Error {
      kind;
      driverCode;
      sqlState;
      retryable;
      constructor(kind, message, options = {}) {
        super(message);
        this.name = "SqliteDriverError";
        this.kind = kind;
        this.driverCode = options.driverCode;
        this.sqlState = options.sqlState;
        this.retryable = options.retryable ?? defaultRetryable(kind);
        if (options.cause !== void 0) this.cause = options.cause;
      }
    };
    PRIMARY_CODES = {
      1: "SQLITE_ERROR",
      3: "SQLITE_PERM",
      4: "SQLITE_ABORT",
      5: "SQLITE_BUSY",
      6: "SQLITE_LOCKED",
      7: "SQLITE_NOMEM",
      8: "SQLITE_READONLY",
      9: "SQLITE_INTERRUPT",
      10: "SQLITE_IOERR",
      11: "SQLITE_CORRUPT",
      12: "SQLITE_NOTFOUND",
      13: "SQLITE_FULL",
      14: "SQLITE_CANTOPEN",
      15: "SQLITE_PROTOCOL",
      16: "SQLITE_EMPTY",
      17: "SQLITE_SCHEMA",
      18: "SQLITE_TOOBIG",
      19: "SQLITE_CONSTRAINT",
      20: "SQLITE_MISMATCH",
      21: "SQLITE_MISUSE",
      23: "SQLITE_AUTH",
      24: "SQLITE_FORMAT",
      25: "SQLITE_RANGE",
      26: "SQLITE_NOTADB"
    };
    EXTENDED_CODES = {
      275: "SQLITE_CONSTRAINT_CHECK",
      531: "SQLITE_CONSTRAINT_COMMITHOOK",
      787: "SQLITE_CONSTRAINT_FOREIGNKEY",
      1043: "SQLITE_CONSTRAINT_FUNCTION",
      1299: "SQLITE_CONSTRAINT_NOTNULL",
      1555: "SQLITE_CONSTRAINT_PRIMARYKEY",
      1811: "SQLITE_CONSTRAINT_TRIGGER",
      2067: "SQLITE_CONSTRAINT_UNIQUE",
      2323: "SQLITE_CONSTRAINT_VTAB",
      2579: "SQLITE_CONSTRAINT_ROWID",
      2835: "SQLITE_CONSTRAINT_PINNED",
      3091: "SQLITE_CONSTRAINT_DATATYPE",
      516: "SQLITE_ABORT_ROLLBACK",
      261: "SQLITE_BUSY_RECOVERY",
      517: "SQLITE_BUSY_SNAPSHOT",
      773: "SQLITE_BUSY_TIMEOUT",
      262: "SQLITE_LOCKED_SHAREDCACHE",
      518: "SQLITE_LOCKED_VTAB",
      264: "SQLITE_READONLY_RECOVERY",
      520: "SQLITE_READONLY_CANTLOCK",
      776: "SQLITE_READONLY_ROLLBACK",
      1032: "SQLITE_READONLY_DBMOVED",
      1288: "SQLITE_READONLY_CANTINIT",
      1544: "SQLITE_READONLY_DIRECTORY"
    };
  }
});

// packages/driver-sqlite/src/values.ts
function logicalTypeForNativeType(nativeType) {
  const declared = nativeType.trim().toUpperCase();
  if (declared === "") return "unknown";
  const base = declared.replace(/\s*\(.*$/, "").trim();
  if (base === "BOOL" || base === "BOOLEAN") return "bool";
  if (base.includes("JSON")) return "json";
  if (base === "DATE") return "date";
  if (base === "TIME") return "time";
  if (base.includes("TIMESTAMPTZ") || base.includes("TIMESTAMP WITH TIME ZONE")) return "timestamptz";
  if (base.includes("DATETIME") || base.includes("TIMESTAMP")) return "timestamp";
  if (base === "INTERVAL") return "interval";
  if (base.includes("DECIMAL") || base === "MONEY" || base === "NUMERIC") return "decimal";
  if (base.includes("INT")) return "integer";
  if (base.includes("CHAR") || base.includes("CLOB") || base.includes("TEXT")) return "text";
  if (base.includes("BLOB") || base === "BINARY" || base === "VARBINARY") return "bytes";
  if (base.includes("REAL") || base.includes("FLOA") || base.includes("DOUB")) return "number";
  return "unknown";
}
function resultColumnMetadata(column, index) {
  return {
    name: column.name,
    ordinal: index + 1,
    nativeType: column.nativeType,
    logicalType: logicalTypeForNativeType(column.nativeType),
    nullable: true,
    editable: false,
    generated: false,
    identity: false
  };
}
function bytesToBase64(bytes) {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}
function bytesFromBase64Cell(base64, length) {
  if (typeof base64 !== "string" || !BASE64.test(base64)) throw protocolError("Invalid base64 bytes cell.");
  const decoded = Buffer.from(base64, "base64");
  if (length !== void 0 && length !== decoded.byteLength) throw protocolError("Bytes cell length does not match its base64 payload.");
  const copy = new Uint8Array(decoded.byteLength);
  copy.set(decoded);
  return copy;
}
function opaque(raw, nativeType) {
  let display;
  try {
    display = String(raw);
  } catch {
    display = "[unprintable]";
  }
  return { kind: "opaque", typeName: nativeType || "UNKNOWN", display };
}
function cellToJson(cell) {
  switch (cell.kind) {
    case "null":
      return null;
    case "bool":
      return cell.value;
    case "number":
      return cell.value;
    case "int64":
    case "decimal":
    case "text":
    case "temporal":
      return cell.value;
    case "bytes":
      return cell.base64;
    case "json":
      return cell.value;
    case "array":
      return cell.value.map(cellToJson);
    case "opaque":
      return cell.display;
    default:
      return null;
  }
}
var BASE64, sqliteValueCodec;
var init_values = __esm({
  "packages/driver-sqlite/src/values.ts"() {
    "use strict";
    init_errors();
    BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
    sqliteValueCodec = {
      decode(raw, column) {
        const nativeType = column?.nativeType ?? "";
        if (raw === null || raw === void 0) return { kind: "null" };
        switch (typeof raw) {
          case "bigint":
            return { kind: "int64", value: raw.toString() };
          case "boolean":
            return { kind: "bool", value: raw };
          case "number":
            if (!Number.isFinite(raw)) return opaque(raw, nativeType || "REAL");
            if (column?.logicalType === "integer" && Number.isSafeInteger(raw)) return { kind: "int64", value: String(raw) };
            return { kind: "number", value: raw };
          case "string":
            return { kind: "text", value: raw };
          case "object":
            if (raw instanceof Uint8Array) {
              return { kind: "bytes", base64: bytesToBase64(raw), length: raw.byteLength };
            }
            return opaque(raw, nativeType);
          default:
            return opaque(raw, nativeType);
        }
      },
      encode(value, _column) {
        if (value === null || typeof value !== "object" || typeof value.kind !== "string") {
          throw protocolError("encode expects a canonical CellValue.");
        }
        switch (value.kind) {
          case "null":
            return null;
          case "bool":
            return value.value ? 1 : 0;
          case "number":
            if (!Number.isFinite(value.value)) throw protocolError("SQLite cannot bind a non-finite number.");
            return value.value;
          case "int64":
            if (!/^-?\d+$/.test(value.value)) throw protocolError("Invalid int64 cell.");
            return BigInt(value.value);
          case "decimal":
            if (!/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.value)) throw protocolError("Invalid decimal cell.");
            return value.value;
          case "text":
            return value.value;
          case "bytes":
            return bytesFromBase64Cell(value.base64, value.length);
          case "temporal":
            return value.value;
          case "json":
            return JSON.stringify(value.value);
          case "array":
            return JSON.stringify(value.value.map(cellToJson));
          case "opaque":
            throw unsupportedError("An opaque value cannot be bound as a SQLite parameter.", "DC_OPAQUE_PARAMETER");
          default:
            throw protocolError(`Unsupported CellValue kind "${String(value.kind)}".`);
        }
      }
    };
  }
});

// packages/driver-sqlite/src/dialect.ts
function quoteIdentifier(name2) {
  return `"${String(name2).replaceAll('"', '""')}"`;
}
function literalText(value) {
  if (value.includes("\0")) return `CAST(X'${Buffer.from(value, "utf8").toString("hex")}' AS TEXT)`;
  return `'${value.replaceAll("'", "''")}'`;
}
function literal(value, _column) {
  if (value === null || typeof value !== "object" || typeof value.kind !== "string") {
    throw unsupportedError("Cannot render a non-CellValue as a SQLite literal.", "DC_BAD_CELL");
  }
  switch (value.kind) {
    case "null":
      return "NULL";
    case "bool":
      return value.value ? "1" : "0";
    case "number":
      if (!Number.isFinite(value.value)) throw unsupportedError("Cannot render a non-finite number as a SQLite literal.", "DC_BAD_CELL");
      return Object.is(value.value, -0) ? "0" : String(value.value);
    case "int64":
      if (!/^-?\d+$/.test(value.value)) throw unsupportedError("Invalid int64 cell.", "DC_BAD_CELL");
      return value.value;
    case "decimal":
      if (!/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.value)) throw unsupportedError("Invalid decimal cell.", "DC_BAD_CELL");
      return value.value;
    case "text":
      return literalText(value.value);
    case "bytes": {
      const bytes = bytesFromBase64Cell(value.base64, value.length);
      return `X'${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex")}'`;
    }
    case "temporal":
      return literalText(value.value);
    case "json":
      return literalText(JSON.stringify(value.value));
    case "array":
      return literalText(JSON.stringify(value.value.map(cellToJson)));
    case "opaque":
      throw unsupportedError("An opaque value cannot be rendered as a SQLite literal.", "DC_OPAQUE_LITERAL");
    default:
      throw unsupportedError(`Cannot render CellValue kind "${String(value.kind)}".`, "DC_BAD_CELL");
  }
}
function nonNegativeInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${label} must be a non-negative safe integer.`);
  return value;
}
var sqliteDialect;
var init_dialect = __esm({
  "packages/driver-sqlite/src/dialect.ts"() {
    "use strict";
    init_values();
    init_errors();
    sqliteDialect = {
      quoteIdentifier,
      qualify(ref) {
        const namespace = ref.namespace.length > 0 ? ref.namespace : ["main"];
        return `${namespace.map(quoteIdentifier).join(".")}.${quoteIdentifier(ref.name)}`;
      },
      placeholder(_index) {
        return "?";
      },
      paginateRead(sql, limit, offset) {
        nonNegativeInteger(limit, "limit");
        nonNegativeInteger(offset, "offset");
        if (limit >= Number.MAX_SAFE_INTEGER) throw new RangeError("limit is too large to ask for one more row.");
        const body = sql.trim().replace(/;+\s*$/, "");
        return `SELECT * FROM (${body}) AS "dc_page" LIMIT ${limit + 1} OFFSET ${offset}`;
      },
      literal
    };
  }
});

// packages/driver-sqlite/src/runner-client.ts
import { fork } from "node:child_process";
import { existsSync } from "node:fs";
function resolveRunnerScript() {
  const here = new URL("./", import.meta.url);
  const candidates = [
    { url: new URL("runner.js", here), execArgv: ["--no-warnings"] },
    { url: new URL("sqlite-runner.js", here), execArgv: ["--no-warnings"] },
    { url: new URL("runner.ts", here), execArgv: ["--no-warnings", "--experimental-strip-types"] },
    { url: new URL("../src/runner.ts", here), execArgv: ["--no-warnings", "--experimental-strip-types"] }
  ];
  for (const candidate of candidates) if (existsSync(candidate.url)) return candidate;
  throw new SqliteDriverError("unknown", "The SQLite runner script was not found next to the driver bundle.", {
    driverCode: "DC_RUNNER_NOT_FOUND",
    retryable: false
  });
}
function isTimeoutReason(reason) {
  return typeof reason === "object" && reason !== null && reason.name === "TimeoutError";
}
async function openRunnerClient(options) {
  if (options.signal?.aborted) {
    throw isTimeoutReason(options.signal.reason) ? timeoutError("The SQLite connection timed out.") : cancellationError("connect");
  }
  const connectMs = typeof options.connectMs === "number" && Number.isFinite(options.connectMs) && options.connectMs > 0 ? Math.floor(options.connectMs) : 15e3;
  const client = new RunnerClient();
  let timedOut = false;
  const timeout = () => timeoutError(`The SQLite connection timed out after ${connectMs} ms.`);
  const onAbort = () => {
    const aborted = isTimeoutReason(options.signal?.reason) ? timeout() : cancellationError("connect");
    void client.kill(aborted).catch(() => void 0);
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    void client.kill(timeout()).catch(() => void 0);
  }, connectMs);
  try {
    const reply = await client.open(options.path, options.readOnly);
    if (timedOut) throw timeout();
    if (options.signal?.aborted) {
      throw isTimeoutReason(options.signal.reason) ? timeout() : cancellationError("connect");
    }
    return { client, version: reply.version };
  } catch (error) {
    const cleanup = timedOut ? timeout() : options.signal?.aborted ? isTimeoutReason(options.signal.reason) ? timeout() : cancellationError("connect") : disconnectedError("The SQLite connection could not be opened.", "DC_CONNECT_FAILED");
    await client.kill(cleanup).catch(() => void 0);
    if (timedOut) throw timeout();
    if (options.signal?.aborted) throw isTimeoutReason(options.signal.reason) ? timeout() : cancellationError("connect");
    throw error;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}
var RunnerClientError, RunnerClient;
var init_runner_client = __esm({
  "packages/driver-sqlite/src/runner-client.ts"() {
    "use strict";
    init_errors();
    RunnerClientError = class extends Error {
      code;
      errcode;
      errstr;
      constructor(payload) {
        super(payload.message);
        this.name = "SqliteRunnerError";
        this.code = payload.code;
        this.errcode = payload.errcode;
        this.errstr = payload.errstr;
      }
    };
    RunnerClient = class {
      #child;
      #pending = /* @__PURE__ */ new Map();
      #nextId = 1;
      #stderr = "";
      #exited = false;
      #dead = false;
      #expectedExit = false;
      #closedError;
      #exitPromise;
      #resolveExitFn;
      #onUnexpectedExit;
      #closePromise;
      get dead() {
        return this.#dead;
      }
      get failure() {
        return this.#closedError;
      }
      get stderrTail() {
        return this.#stderr.slice(-4e3);
      }
      set onUnexpectedExit(handler) {
        this.#onUnexpectedExit = handler;
      }
      async open(path, readOnly) {
        if (this.#child !== void 0) throw new Error("The SQLite runner was already started.");
        const runner = resolveRunnerScript();
        this.#exitPromise = new Promise((resolve) => {
          this.#resolveExitFn = resolve;
        });
        let child;
        try {
          child = fork(runner.url, [], {
            execArgv: runner.execArgv,
            env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
            stdio: ["ignore", "ignore", "pipe", "ipc"],
            serialization: "advanced"
          });
        } catch (error) {
          this.#resolveExit();
          throw disconnectedError(`The SQLite runner could not be started: ${error instanceof Error ? error.message : String(error)}`, "DC_RUNNER_ERROR");
        }
        this.#child = child;
        this.#stderr = "";
        child.stderr?.on("data", (chunk) => {
          this.#stderr = `${this.#stderr}${String(chunk)}`.slice(-8e3);
        });
        child.on("message", (message) => {
          this.#onMessage(message);
        });
        child.on("error", (error) => {
          this.#resolveExit();
          this.#die(disconnectedError(`The SQLite runner failed: ${error.message}`, "DC_RUNNER_ERROR"), true);
        });
        child.on("exit", (code, signal) => {
          this.#resolveExit();
          if (!this.#expectedExit) {
            const suffix = this.#stderr.trim() === "" ? "" : `: ${this.#stderr.trim().slice(-500)}`;
            this.#die(disconnectedError(`The SQLite runner exited unexpectedly (code ${code ?? "null"}, signal ${signal ?? "null"})${suffix}`), true);
          } else {
            const error = this.#closedError ?? sessionClosedError("The SQLite runner stopped.");
            this.#closedError = error;
            this.#die(error, false);
          }
        });
        const reply = await this.request({ kind: "open", path, readOnly });
        if (reply.kind !== "open") throw new Error("Unexpected SQLite runner open reply.");
        return reply;
      }
      request(payload) {
        if (this.#dead || this.#closedError !== void 0) {
          return Promise.reject(this.#closedError ?? sessionClosedError());
        }
        const child = this.#child;
        if (child === void 0 || child.connected !== true) {
          return Promise.reject(disconnectedError("The SQLite runner IPC channel is not connected.", "DC_RUNNER_CLOSED"));
        }
        const id = this.#nextId++;
        return new Promise((resolve, reject) => {
          this.#pending.set(id, { resolve: (reply) => {
            resolve(reply);
          }, reject });
          const failSend = (error) => {
            const pending = this.#pending.get(id);
            if (pending === void 0) return;
            this.#pending.delete(id);
            pending.reject(disconnectedError(`Could not send to the SQLite runner: ${error instanceof Error ? error.message : String(error)}`, "DC_RUNNER_SEND"));
          };
          try {
            child.send({ id, ...payload }, (error) => {
              if (error != null) failSend(error);
            });
          } catch (error) {
            failSend(error);
          }
        });
      }
      #onMessage(reply) {
        if (reply === null || typeof reply !== "object" || typeof reply.id !== "number") return;
        const pending = this.#pending.get(reply.id);
        if (pending === void 0) return;
        this.#pending.delete(reply.id);
        if (reply.ok) pending.resolve(reply);
        else pending.reject(new RunnerClientError(reply.error));
      }
      #resolveExit() {
        if (this.#exited) return;
        this.#exited = true;
        this.#resolveExitFn?.();
        this.#resolveExitFn = void 0;
      }
      #die(error, unexpected) {
        if (this.#dead) return;
        this.#dead = true;
        if (this.#closedError === void 0) this.#closedError = error;
        const pending = [...this.#pending.values()];
        this.#pending.clear();
        for (const entry of pending) entry.reject(error);
        if (unexpected && !this.#expectedExit) {
          try {
            this.#onUnexpectedExit?.(error);
          } catch {
          }
        }
      }
      #waitExit(milliseconds) {
        if (this.#exited) return Promise.resolve(true);
        const exitPromise = this.#exitPromise;
        if (exitPromise === void 0) return Promise.resolve(true);
        return new Promise((resolve) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            resolve(false);
          }, Math.max(1, milliseconds));
          void exitPromise.then(() => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(true);
          });
        });
      }
      /** Force-stop the runner. Pending requests reject with `error` at once; the process is awaited. */
      async kill(error) {
        this.#expectedExit = true;
        if (!this.#dead) this.#die(error, false);
        const child = this.#child;
        if (child !== void 0 && !this.#exited) {
          try {
            if (child.exitCode === null && child.signalCode === null) child.kill();
          } catch {
          }
          const exited = await this.#waitExit(2e3);
          if (!exited) {
            try {
              child.kill("SIGKILL");
            } catch {
            }
            await this.#waitExit(1e3);
          }
        }
        if (!this.#exited) this.#resolveExit();
        if (this.#closedError === void 0) this.#closedError = error;
      }
      /** Gracefully close an idle runner; idempotent. Falls back to a kill after `graceMs`. */
      close(graceMs = 2e3) {
        if (this.#closePromise !== void 0) return this.#closePromise;
        this.#closePromise = (async () => {
          const child = this.#child;
          if (child === void 0) {
            this.#expectedExit = true;
            const error = this.#closedError ?? sessionClosedError();
            this.#closedError = error;
            this.#die(error, false);
            return;
          }
          if (this.#dead) {
            await (this.#exitPromise ?? Promise.resolve());
            return;
          }
          if (this.#pending.size > 0) {
            await this.kill(sessionClosedError());
            return;
          }
          this.#expectedExit = true;
          try {
            await this.request({ kind: "close" });
          } catch {
          }
          const exited = await this.#waitExit(graceMs);
          if (!exited) {
            try {
              child.kill();
            } catch {
            }
            const done = await this.#waitExit(1e3);
            if (!done) {
              try {
                child.kill("SIGKILL");
              } catch {
              }
              await this.#waitExit(1e3);
            }
            this.#resolveExit();
          }
          this.#closedError = sessionClosedError();
          this.#die(this.#closedError, false);
        })();
        return this.#closePromise;
      }
    };
  }
});

// packages/driver-sqlite/src/catalog.ts
function text(value) {
  return value === null || value === void 0 ? "" : String(value);
}
function integer(value, fallback = 0) {
  if (typeof value === "bigint") return Number(value);
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}
function recordsOf(result2) {
  const names = result2.columns.map((column) => column.name);
  return result2.rows.map((row) => {
    const record = {};
    for (let index = 0; index < names.length; index += 1) record[names[index] ?? String(index)] = row[index];
    return record;
  });
}
function normalizeNamespace(namespace, fallback) {
  const chosen = namespace?.find((part) => typeof part === "string" && part.length > 0);
  return chosen ?? (fallback.length > 0 ? fallback : "main");
}
function escapeLike(input) {
  return input.replace(/[\\%_]/g, "\\$&");
}
function isWithoutRowid(sql) {
  return /\bWITHOUT\s+ROWID\b/i.test(sql);
}
function createCatalogFacet(deps) {
  const defaultName = () => {
    const value = deps.defaultSchema();
    return value.length > 0 ? value : "main";
  };
  const master = (schema) => `${quoteIdentifier(schema)}.sqlite_master`;
  const listObjects = async (schema, signal) => {
    const result2 = await deps.query(
      `SELECT name, type FROM ${master(schema)} WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name`,
      [],
      signal
    );
    return recordsOf(result2).map((record) => ({
      name: text(record.name),
      kind: record.type === "view" ? "view" : "table",
      schema
    }));
  };
  return {
    async namespaces(signal) {
      const result2 = await deps.query("SELECT seq, name FROM pragma_database_list ORDER BY seq", [], signal);
      const fallback = defaultName();
      const names = recordsOf(result2).map((record) => text(record.name)).filter((name2) => name2.length > 0);
      if (names.length === 0) names.push("main");
      return names.map((name2) => ({ name: name2, isDefault: name2 === fallback }));
    },
    async objects(namespace, signal) {
      return listObjects(normalizeNamespace(namespace, defaultName()), signal);
    },
    async describe(ref, signal) {
      const schema = normalizeNamespace(ref.namespace, defaultName());
      const headRows = recordsOf(await deps.query(
        `SELECT type, sql FROM ${master(schema)} WHERE name = ? AND type IN ('table', 'view')`,
        [ref.name],
        signal
      ));
      const head = headRows[0];
      if (head === void 0) throw objectNotFoundError(ref.name);
      const kind = head.type === "view" ? "view" : "table";
      const sqlText = head.sql == null ? "" : String(head.sql);
      const withoutRowid = kind === "table" && isWithoutRowid(sqlText);
      const columnRows = recordsOf(await deps.query(
        'SELECT cid, name, type, "notnull" AS not_null, dflt_value, pk, hidden FROM pragma_table_xinfo(?, ?) ORDER BY cid',
        [ref.name, schema],
        signal
      ));
      const pkEntries = columnRows.map((row) => ({ row, pk: integer(row.pk) })).filter((entry) => entry.pk > 0).sort((left, right) => left.pk - right.pk);
      const pkColumns = pkEntries.map((entry) => text(entry.row.name));
      const singlePk = pkColumns.length === 1;
      const columns = columnRows.map((row, index) => {
        const name2 = text(row.name);
        const nativeType = text(row.type);
        const pk = integer(row.pk);
        const hidden = integer(row.hidden);
        const generated = hidden === 2 || hidden === 3;
        const identity = kind === "table" && !withoutRowid && singlePk && pk > 0 && nativeType.trim().toUpperCase() === "INTEGER";
        return {
          name: name2,
          ordinal: integer(row.cid, index) + 1,
          nativeType,
          logicalType: logicalTypeForNativeType(nativeType),
          nullable: integer(row.not_null) === 0 && pk === 0,
          editable: kind === "table" && !generated && hidden !== 1,
          generated,
          identity
        };
      });
      const indexes = [];
      const listRows = recordsOf(await deps.query(
        'SELECT seq, name, "unique" AS is_unique, origin, partial FROM pragma_index_list(?, ?) ORDER BY seq',
        [ref.name, schema],
        signal
      ));
      for (const entry of listRows) {
        const indexName = text(entry.name);
        const infoRows = recordsOf(await deps.query(
          "SELECT seqno, cid, name FROM pragma_index_info(?, ?) ORDER BY seqno",
          [indexName, schema],
          signal
        ));
        const origin = text(entry.origin);
        const unique = integer(entry.is_unique) === 1;
        const indexKind = origin === "pk" ? "primary" : unique ? "unique" : "nonUnique";
        const indexColumns = infoRows.map((row) => text(row.name)).filter((name2) => name2.length > 0);
        indexes.push({
          name: indexName,
          kind: indexKind,
          columns: indexColumns,
          method: "BTREE",
          ...integer(entry.partial) === 1 ? { partial: true } : {}
        });
      }
      if (!indexes.some((index) => index.kind === "primary") && pkColumns.length > 0) {
        indexes.unshift({ name: "PRIMARY", kind: "primary", columns: pkColumns, method: "BTREE" });
      }
      const foreignKeys = [];
      const fkRows = recordsOf(await deps.query(
        'SELECT id, seq, "table" AS ref_table, "from" AS from_col, "to" AS to_col FROM pragma_foreign_key_list(?, ?) ORDER BY id, seq',
        [ref.name, schema],
        signal
      ));
      const fkGroups = /* @__PURE__ */ new Map();
      for (const row of fkRows) {
        const id = integer(row.id);
        const group = fkGroups.get(id);
        if (group === void 0) fkGroups.set(id, [row]);
        else group.push(row);
      }
      for (const [id, rows] of [...fkGroups.entries()].sort((left, right) => left[0] - right[0])) {
        const refTable = text(rows[0]?.ref_table);
        const fromColumns = rows.map((row) => text(row.from_col)).filter((name2) => name2.length > 0);
        let referencedColumns = rows.map((row) => row.to_col == null ? void 0 : text(row.to_col));
        if (referencedColumns.some((name2) => name2 === void 0 || name2 === "")) {
          const parentRows = recordsOf(await deps.query(
            "SELECT name, pk FROM pragma_table_xinfo(?, ?) WHERE pk > 0 ORDER BY pk",
            [refTable, schema],
            signal
          ));
          const parentPk = parentRows.map((row) => text(row.name));
          referencedColumns = referencedColumns.map((name2, index) => name2 !== void 0 && name2 !== "" ? name2 : parentPk[index] ?? "");
        }
        foreignKeys.push({
          name: `fk_${id}`,
          columns: fromColumns,
          references: { namespace: [schema], table: refTable, columns: referencedColumns }
        });
      }
      let rowIdentity;
      if (pkColumns.length > 0) rowIdentity = { kind: "primary-key", columns: pkColumns };
      else if (kind === "view" || withoutRowid) rowIdentity = { kind: "none", columns: [] };
      else {
        const lowerNames = new Set(columns.map((column) => column.name.toLowerCase()));
        const alias = ["rowid", "_rowid_", "oid"].find((candidate) => !lowerNames.has(candidate));
        rowIdentity = alias === void 0 ? { kind: "none", columns: [] } : { kind: "rowid", columns: [alias] };
      }
      if (rowIdentity.kind === "rowid") {
        columns.push({
          name: rowIdentity.columns[0],
          ordinal: columns.length + 1,
          nativeType: "INTEGER",
          logicalType: "integer",
          nullable: false,
          editable: false,
          generated: false,
          identity: true
        });
      }
      return { ref: { namespace: [schema], name: ref.name, kind }, kind, columns, indexes, foreignKeys, rowIdentity };
    },
    async ddl(ref, signal) {
      const schema = normalizeNamespace(ref.namespace, defaultName());
      const rows = recordsOf(await deps.query(
        `SELECT sql FROM ${master(schema)} WHERE name = ? AND type IN ('table', 'view')`,
        [ref.name],
        signal
      ));
      const sql = rows[0]?.sql;
      if (rows.length === 0) throw objectNotFoundError(ref.name);
      if (sql === null || sql === void 0) throw objectNotFoundError(ref.name);
      return String(sql);
    },
    async search(searchText, namespace, limit, signal) {
      const schema = normalizeNamespace(namespace, defaultName());
      const capped = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 1e4) : 0;
      if (capped === 0) return [];
      const pattern = `%${escapeLike(searchText)}%`;
      const result2 = await deps.query(
        `SELECT name, type FROM ${master(schema)} WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name LIKE ? ESCAPE '\\' ORDER BY name LIMIT ?`,
        [pattern, capped],
        signal
      );
      return recordsOf(result2).map((record) => ({
        name: text(record.name),
        kind: record.type === "view" ? "view" : "table",
        schema
      }));
    }
  };
}
var init_catalog = __esm({
  "packages/driver-sqlite/src/catalog.ts"() {
    "use strict";
    init_values();
    init_errors();
    init_dialect();
  }
});

// packages/driver-sqlite/src/edit.ts
function columnMap(columns) {
  return new Map(columns.map((column) => [column.name, column]));
}
function rowIdentityColumns(request, operation) {
  const identity = request.rowIdentity;
  if (identity === void 0 || identity === null || identity.kind === "none" || identity.columns.length === 0) {
    throw unsupportedError(`\u8868 "${request.table.name}" \u6CA1\u6709\u7A33\u5B9A\u7684\u884C\u6807\u8BC6\uFF0C\u65E0\u6CD5\u751F\u6210 ${operation.kind.toUpperCase()} \u8BED\u53E5\u3002`, "DC_EDIT_NO_ROW_IDENTITY");
  }
  const keys = Object.keys(operation.key);
  const expected = identity.columns;
  if (keys.length !== expected.length || !expected.every((name2) => Object.prototype.hasOwnProperty.call(operation.key, name2))) {
    throw protocolError("The edit key must exactly match the row identity columns.");
  }
  return expected;
}
function buildEditPlan(dialect, request) {
  const tableSql = dialect.qualify(request.table);
  const tableName = request.table.name;
  const columns = columnMap(request.columns ?? []);
  const sql = [];
  const preview = [];
  const params = [];
  const raw = (text2) => {
    sql.push(text2);
    preview.push(text2);
  };
  const bind = (cell, column) => {
    sql.push("?");
    preview.push(dialect.literal(cell, column));
    params.push(cell);
  };
  const identifier = (name2) => dialect.quoteIdentifier(name2);
  const operation = request.operation;
  let summary;
  switch (operation.kind) {
    case "insert": {
      const entries = Object.entries(operation.values);
      if (entries.length === 0) throw protocolError("An INSERT needs at least one value.");
      raw(`INSERT INTO ${tableSql} (`);
      entries.forEach(([name2], index) => {
        if (index > 0) raw(", ");
        raw(identifier(name2));
      });
      raw(") VALUES (");
      entries.forEach(([name2, cell], index) => {
        if (index > 0) raw(", ");
        bind(cell, columns.get(name2));
      });
      raw(")");
      summary = `\u5411\u8868 ${tableName} \u63D2\u5165 1 \u884C\uFF08${entries.length} \u5217\uFF09`;
      break;
    }
    case "update": {
      const entries = Object.entries(operation.values);
      if (entries.length === 0) throw protocolError("An UPDATE needs at least one changed value.");
      const keyColumns = rowIdentityColumns(request, operation);
      raw(`UPDATE ${tableSql} SET `);
      entries.forEach(([name2, cell], index) => {
        if (index > 0) raw(", ");
        raw(`${identifier(name2)} = `);
        bind(cell, columns.get(name2));
      });
      raw(" WHERE ");
      keyColumns.forEach((name2, index) => {
        if (index > 0) raw(" AND ");
        raw(`${identifier(name2)} = `);
        bind(operation.key[name2], columns.get(name2));
      });
      summary = `\u66F4\u65B0\u8868 ${tableName} \u7684 ${entries.length} \u5217\uFF08\u5B9A\u4F4D 1 \u884C\uFF09`;
      break;
    }
    case "delete": {
      const keyColumns = rowIdentityColumns(request, operation);
      raw(`DELETE FROM ${tableSql} WHERE `);
      keyColumns.forEach((name2, index) => {
        if (index > 0) raw(" AND ");
        raw(`${identifier(name2)} = `);
        bind(operation.key[name2], columns.get(name2));
      });
      summary = `\u5220\u9664\u8868 ${tableName} \u7684 1 \u884C`;
      break;
    }
    default:
      throw unsupportedError(`Unsupported edit operation "${String(operation.kind)}".`, "DC_EDIT_OPERATION");
  }
  const statement = { sql: sql.join(""), params, preview: preview.join(""), summary };
  return { statements: [statement] };
}
function createEditFacet(dialect) {
  return { async build(request) {
    return buildEditPlan(dialect, request);
  } };
}
var init_edit = __esm({
  "packages/driver-sqlite/src/edit.ts"() {
    "use strict";
    init_errors();
  }
});

// packages/driver-sqlite/src/session.ts
function countOf(value, fallback = 0) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER) : fallback;
}
function isTimeoutReason2(reason) {
  return typeof reason === "object" && reason !== null && reason.name === "TimeoutError";
}
function handled(promise) {
  void promise.catch(() => void 0);
  return promise;
}
var SqliteSession;
var init_session = __esm({
  "packages/driver-sqlite/src/session.ts"() {
    "use strict";
    init_runner_client();
    init_values();
    init_errors();
    init_catalog();
    init_edit();
    init_manifest();
    SqliteSession = class {
      continuation;
      transaction;
      catalog;
      edit;
      #client;
      #dialect;
      #codec;
      #version;
      #access;
      #statementTimeoutMs;
      #defaultSchema;
      #state = "open";
      #invalidError;
      #invalidatePromise;
      #closePromise;
      #activeCursorId;
      #activeCursorColumns;
      #activeCursorRunnerColumns;
      constructor(options) {
        this.#client = options.client;
        this.#dialect = options.dialect;
        this.#codec = options.codec;
        this.#version = options.version;
        this.#access = options.access;
        this.#statementTimeoutMs = countOf(options.statementTimeoutMs, 0);
        this.#defaultSchema = options.defaultSchema.length > 0 ? options.defaultSchema : "main";
        this.continuation = this.#createContinuation();
        this.transaction = this.#createTransaction();
        this.catalog = createCatalogFacet({
          defaultSchema: () => this.#defaultSchema,
          query: (sql, params, signal) => this.#query(sql, params, signal)
        });
        this.edit = createEditFacet(this.#dialect);
        this.#client.onUnexpectedExit = (error) => {
          this.#handleUnexpectedExit(error);
        };
        if (this.#client.dead) this.#handleUnexpectedExit(this.#client.failure ?? sessionClosedError("The SQLite runner stopped."));
      }
      /** True after cancel, an unexpected runner exit or close; such a session is never reused. */
      get closed() {
        return this.#state !== "open";
      }
      get sessionClosed() {
        return this.closed;
      }
      #handleUnexpectedExit(error) {
        if (this.#state !== "open") return;
        this.#state = "broken";
        this.#invalidError = error instanceof SqliteDriverError ? error : disconnectedError(error.message);
        this.#clearActiveCursor();
      }
      #throwIfUnusable() {
        if (this.#state === "open") return;
        throw this.#invalidError ?? (this.#state === "closed" ? sessionClosedError() : cancellationError("invalid"));
      }
      #clearActiveCursor() {
        this.#activeCursorId = void 0;
        this.#activeCursorColumns = void 0;
        this.#activeCursorRunnerColumns = void 0;
      }
      /** Kill the runner at once, reject the pending statement as cancelled/timeout, never reuse the session. */
      #invalidate(kind) {
        if (this.#invalidatePromise !== void 0) return this.#invalidatePromise;
        if (this.#state !== "open") return Promise.resolve();
        this.#state = "cancelled";
        const error = kind === "timeout" ? timeoutError("The SQLite statement timed out.") : cancellationError("user");
        this.#invalidError = error;
        this.#clearActiveCursor();
        this.#invalidatePromise = this.#client.kill(error).then(() => void 0);
        return this.#invalidatePromise;
      }
      #triggerAbort(signal, timedOut) {
        if (this.#state !== "open") return;
        const kind = timedOut || isTimeoutReason2(signal.reason) ? "timeout" : "cancelled";
        void this.#invalidate(kind).catch(() => void 0);
      }
      async #requestWithSignal(payload, signal) {
        this.#throwIfUnusable();
        if (signal?.aborted) {
          await this.#invalidate(isTimeoutReason2(signal.reason) ? "timeout" : "cancelled");
          this.#throwIfUnusable();
        }
        const controller = new AbortController();
        let timedOut = false;
        let timer;
        const onExternalAbort = () => {
          controller.abort(signal?.reason);
        };
        signal?.addEventListener("abort", onExternalAbort, { once: true });
        if (this.#statementTimeoutMs > 0) {
          timer = setTimeout(() => {
            timedOut = true;
            controller.abort(new DOMException("The SQLite statement timed out.", "TimeoutError"));
          }, this.#statementTimeoutMs);
        }
        const onAbort = () => {
          this.#triggerAbort(controller.signal, timedOut);
        };
        controller.signal.addEventListener("abort", onAbort, { once: true });
        try {
          if (controller.signal.aborted) {
            this.#triggerAbort(controller.signal, timedOut);
            await this.#invalidatePromise;
            this.#throwIfUnusable();
          }
          return await this.#client.request(payload);
        } finally {
          if (timer !== void 0) clearTimeout(timer);
          signal?.removeEventListener("abort", onExternalAbort);
          controller.signal.removeEventListener("abort", onAbort);
        }
      }
      async #query(sql, params, signal) {
        const reply = await this.#requestWithSignal({ kind: "query", sql, params, maxRows: 1e5 }, signal);
        if (reply.kind !== "query") throw protocolError("Unexpected SQLite query reply.");
        return { columns: reply.columns, rows: reply.rows };
      }
      #decodeRows(rawRows, runnerColumns, columns) {
        return rawRows.map((row) => {
          const decoded = [];
          for (let index = 0; index < columns.length; index += 1) {
            const column = columns[index];
            const runner = runnerColumns[index];
            decoded.push(this.#codec.decode(row[index], runner === void 0 ? column : {
              nativeType: runner.nativeType,
              logicalType: column.logicalType
            }));
          }
          return decoded;
        });
      }
      execute(request) {
        return handled(this.#execute(request));
      }
      async #execute(request) {
        this.#throwIfUnusable();
        if (typeof request.sql !== "string") throw protocolError("ExecuteRequest.sql must be a string.");
        if (this.#activeCursorId !== void 0) await this.continuation.close();
        this.#throwIfUnusable();
        const params = [];
        for (const cell of request.params ?? []) {
          const encoded = this.#codec.encode(cell);
          params.push(encoded);
        }
        const maxRows = countOf(request.maxRows, 0);
        const fetchSize = countOf(request.fetchSize, maxRows);
        const offset = countOf(request.offset, 0);
        const reply = await this.#requestWithSignal({
          kind: "execute",
          sql: request.sql,
          params,
          maxRows,
          fetchSize,
          offset,
          continuable: request.continuable === true
        }, request.signal);
        if (reply.kind !== "execute") throw protocolError("Unexpected SQLite execute reply.");
        const columns = reply.columns.map((column, index) => resultColumnMetadata(column, index));
        const rows = this.#decodeRows(reply.rows, reply.columns, columns);
        if (reply.continuation && reply.cursorId === void 0) throw protocolError("SQLite reported a continuation without a cursor.");
        const continuation = reply.continuation === true && reply.cursorId !== void 0;
        if (continuation) {
          this.#activeCursorId = reply.cursorId;
          this.#activeCursorColumns = columns;
          this.#activeCursorRunnerColumns = reply.columns;
        }
        return {
          columns,
          rows,
          ...reply.affectedRows === void 0 ? {} : { affectedRows: reply.affectedRows },
          ...reply.insertId === void 0 ? {} : { insertId: reply.insertId },
          hasMore: reply.hasMore === true,
          continuation
        };
      }
      #createContinuation() {
        const fetchChunk = async (request) => {
          this.#throwIfUnusable();
          const cursorId = this.#activeCursorId;
          const runnerColumns = this.#activeCursorRunnerColumns;
          const columns = this.#activeCursorColumns;
          if (cursorId === void 0 || runnerColumns === void 0 || columns === void 0) throw noCursorError();
          const maxRows = countOf(request.maxRows, 0);
          const fetchSize = countOf(request.fetchSize, maxRows);
          let reply;
          try {
            reply = await this.#requestWithSignal({ kind: "fetch", cursorId, maxRows, fetchSize }, request.signal);
          } catch (error) {
            if (error instanceof RunnerClientError && (error.code === "DC_NO_ACTIVE_CURSOR" || error.code === "DC_CURSOR_CLOSED")) {
              this.#clearActiveCursor();
              throw noCursorError();
            }
            throw error;
          }
          if (reply.kind !== "fetch") throw protocolError("Unexpected SQLite fetch reply.");
          const rows = this.#decodeRows(reply.rows, runnerColumns, columns);
          if (!reply.hasMore) this.#clearActiveCursor();
          return { rows, hasMore: reply.hasMore === true };
        };
        return {
          fetch: (request) => handled(fetchChunk(request)),
          close: async () => {
            const cursorId = this.#activeCursorId;
            this.#clearActiveCursor();
            if (cursorId === void 0 || this.#state !== "open") return;
            try {
              await this.#requestWithSignal({ kind: "cursorClose", cursorId }, void 0);
            } catch {
            }
          }
        };
      }
      #createTransaction() {
        const run = async (action, signal) => {
          this.#throwIfUnusable();
          if (this.#activeCursorId !== void 0) await this.continuation.close();
          const reply = await this.#requestWithSignal({ kind: "transaction", action }, signal);
          if (reply.kind !== "transaction") throw protocolError("Unexpected SQLite transaction reply.");
          return reply;
        };
        return {
          begin: async (signal) => {
            const reply = await run("begin", signal);
            if (!reply.inTransaction) throw protocolError("SQLite did not enter a transaction after BEGIN.");
          },
          commit: async (signal) => {
            const reply = await run("commit", signal);
            if (reply.inTransaction) throw protocolError("SQLite still reports a transaction after COMMIT.");
          },
          rollback: async (signal) => {
            const reply = await run("rollback", signal);
            if (reply.inTransaction) throw protocolError("SQLite still reports a transaction after ROLLBACK.");
          },
          inTransaction: async () => {
            this.#throwIfUnusable();
            const reply = await this.#requestWithSignal({ kind: "inTransaction" }, void 0);
            if (reply.kind !== "inTransaction") throw protocolError("Unexpected SQLite transaction state reply.");
            return reply.inTransaction === true;
          }
        };
      }
      async probe(signal) {
        this.#throwIfUnusable();
        const result2 = await this.#query('SELECT sqlite_version() AS "version"', [], signal);
        const rawVersion = result2.rows[0]?.[0];
        const serverVersion = typeof rawVersion === "string" && rawVersion.length > 0 ? rawVersion : this.#version;
        const facts = {
          readOnlyEnforcement: this.#access === "read-only" ? "server" : "policy-only",
          stringEscapes: "standard"
        };
        return { serverVersion, facts, features: probeFeatureStates() };
      }
      async cancel(reason) {
        if (this.#state === "closed" || this.#state === "broken") return;
        if (this.#state === "cancelled") {
          if (this.#invalidatePromise !== void 0) await this.#invalidatePromise;
          return;
        }
        await this.#invalidate(reason === "timeout" ? "timeout" : "cancelled");
      }
      close() {
        if (this.#closePromise !== void 0) return this.#closePromise;
        this.#closePromise = (async () => {
          const prior = this.#state;
          this.#clearActiveCursor();
          if (this.#invalidatePromise !== void 0) {
            await this.#invalidatePromise.catch(() => void 0);
            this.#state = "closed";
            this.#invalidError ??= invalidatedSessionError(prior === "cancelled" ? "cancelled" : "cancelled");
            return;
          }
          if (prior === "broken") {
            this.#state = "closed";
            this.#invalidError ??= sessionClosedError();
            return;
          }
          this.#state = "closed";
          this.#invalidError ??= sessionClosedError();
          await this.#client.close(2e3).catch(() => void 0);
        })();
        return this.#closePromise;
      }
    };
  }
});

// packages/driver-sqlite/src/runtime.ts
var runtime_exports = {};
__export(runtime_exports, {
  createSqliteRuntime: () => createSqliteRuntime,
  normalizeDefaultNamespace: () => normalizeDefaultNamespace,
  pathFromOptions: () => pathFromOptions,
  sqliteRuntime: () => sqliteRuntime
});
import { existsSync as existsSync2, statSync } from "node:fs";
function pathFromOptions(options) {
  const raw = options?.["path"];
  return typeof raw === "string" ? raw.trim() : "";
}
function normalizeDefaultNamespace(namespace) {
  return namespace?.find((part) => typeof part === "string" && part.length > 0) ?? "main";
}
function createSqliteRuntime() {
  const runtime = {
    async validateConnection(input) {
      const path = pathFromOptions(input.options);
      if (path === "") return [{ path: "path", message: "SQLite \u6570\u636E\u5E93\u6587\u4EF6\u8DEF\u5F84\u4E0D\u80FD\u4E3A\u7A7A\u3002", code: "required" }];
      if (path === ":memory:") return [];
      if (!existsSync2(path)) return [{ path: "path", message: `SQLite \u6570\u636E\u5E93\u6587\u4EF6\u4E0D\u5B58\u5728\uFF1A${path}`, code: "not-found" }];
      try {
        if (!statSync(path).isFile()) return [{ path: "path", message: `\u8DEF\u5F84\u4E0D\u662F SQLite \u6570\u636E\u5E93\u6587\u4EF6\uFF1A${path}`, code: "not-a-file" }];
      } catch {
        return [{ path: "path", message: `\u65E0\u6CD5\u8BBF\u95EE SQLite \u6570\u636E\u5E93\u6587\u4EF6\uFF1A${path}`, code: "not-accessible" }];
      }
      return [];
    },
    async connect(request) {
      if (request.signal?.aborted) {
        throw new SqliteDriverError("cancelled", "The SQLite connection was cancelled before it started.", { driverCode: "SQLITE_INTERRUPT" });
      }
      const path = pathFromOptions(request.options);
      if (path === "") throw protocolError("SQLite \u6570\u636E\u5E93\u6587\u4EF6\u8DEF\u5F84\u4E0D\u80FD\u4E3A\u7A7A\u3002");
      if (path !== ":memory:" && !existsSync2(path)) throw missingDatabaseError(path);
      const readOnly = request.access === "read-only";
      const { client, version } = await openRunnerClient({
        path,
        readOnly,
        signal: request.signal,
        connectMs: request.timeouts?.connectMs
      });
      try {
        return new SqliteSession({
          client,
          path,
          access: request.access,
          version,
          statementTimeoutMs: request.timeouts?.statementMs ?? 0,
          defaultSchema: normalizeDefaultNamespace(request.namespace),
          dialect: sqliteDialect,
          codec: sqliteValueCodec
        });
      } catch (error) {
        await client.kill(new SqliteDriverError("disconnect", "The SQLite connection could not be created.", { driverCode: "DC_CONNECT_FAILED" })).catch(() => void 0);
        throw error;
      }
    },
    dialect: sqliteDialect,
    valueCodec: sqliteValueCodec,
    classifyError,
    supportedFeatures: SUPPORTED_FEATURES
  };
  return runtime;
}
var SUPPORTED_FEATURES, sqliteRuntime;
var init_runtime = __esm({
  "packages/driver-sqlite/src/runtime.ts"() {
    "use strict";
    init_dialect();
    init_values();
    init_errors();
    init_runner_client();
    init_session();
    init_manifest();
    SUPPORTED_FEATURES = Object.freeze(
      Object.fromEntries(Object.entries(featureDeclarations).map(([id, declared]) => [id, declared.available]))
    );
    sqliteRuntime = createSqliteRuntime();
  }
});

// packages/driver-sqlite/src/manifest.ts
function probeFeatureStates() {
  return {
    "query.execute": { state: "supported" },
    "query.cancel": { state: "supported", limits: { mode: "destroy-session" } },
    "result.continue": { state: "supported", limits: { mode: "cursor" } },
    "transaction.managed": { state: "supported" },
    "catalog.browse": { state: "supported" },
    "catalog.ddl": { state: "supported" },
    "catalog.search": { state: "supported" },
    "data.edit": { state: "supported" }
  };
}
var DRIVER_ID, DRIVER_VERSION, PRODUCT_ID, driverLabel, productLabel, statementCategories, keywords, authoring, featureDeclarations, productManifest, manifest, contribution;
var init_manifest = __esm({
  "packages/driver-sqlite/src/manifest.ts"() {
    "use strict";
    DRIVER_ID = "sqlite";
    DRIVER_VERSION = "1.0.0";
    PRODUCT_ID = "sqlite";
    driverLabel = { zh: "SQLite \u9A71\u52A8", en: "SQLite driver" };
    productLabel = { zh: "SQLite \u6570\u636E\u5E93", en: "SQLite database" };
    statementCategories = Object.freeze({
      SELECT: "read",
      VALUES: "read",
      TABLE: "read",
      SHOW: "read",
      DESCRIBE: "read",
      DESC: "read",
      EXPLAIN: "explain",
      WITH: "unknown",
      INSERT: "insert",
      REPLACE: "insert",
      UPDATE: "update",
      DELETE: "delete",
      CREATE: "create",
      ALTER: "alter",
      DROP: "drop",
      GRANT: "grant",
      REVOKE: "grant",
      CALL: "call",
      EXEC: "call",
      EXECUTE: "call",
      PRAGMA: "maintain",
      ATTACH: "maintain",
      DETACH: "maintain",
      VACUUM: "maintain",
      ANALYZE: "maintain",
      REINDEX: "maintain",
      BEGIN: "transaction",
      START: "transaction",
      COMMIT: "transaction",
      END: "transaction",
      ROLLBACK: "transaction",
      SAVEPOINT: "transaction",
      RELEASE: "transaction"
    });
    keywords = Object.freeze([
      "ABORT",
      "ACTION",
      "ADD",
      "AFTER",
      "ALL",
      "ALTER",
      "ALWAYS",
      "ANALYZE",
      "AND",
      "AS",
      "ASC",
      "ATTACH",
      "AUTOINCREMENT",
      "BEFORE",
      "BEGIN",
      "BETWEEN",
      "BY",
      "CASCADE",
      "CASE",
      "CAST",
      "CHECK",
      "COLLATE",
      "COLUMN",
      "COMMIT",
      "CONFLICT",
      "CONSTRAINT",
      "CREATE",
      "CROSS",
      "CURRENT",
      "CURRENT_DATE",
      "CURRENT_TIME",
      "CURRENT_TIMESTAMP",
      "DATABASE",
      "DEFAULT",
      "DEFERRABLE",
      "DEFERRED",
      "DELETE",
      "DESC",
      "DETACH",
      "DISTINCT",
      "DO",
      "DROP",
      "EACH",
      "ELSE",
      "END",
      "ESCAPE",
      "EXCEPT",
      "EXCLUDE",
      "EXCLUSIVE",
      "EXISTS",
      "EXPLAIN",
      "FAIL",
      "FILTER",
      "FIRST",
      "FOLLOWING",
      "FOR",
      "FOREIGN",
      "FROM",
      "FULL",
      "GENERATED",
      "GLOB",
      "GROUP",
      "GROUPS",
      "HAVING",
      "IF",
      "IGNORE",
      "IMMEDIATE",
      "IN",
      "INDEX",
      "INDEXED",
      "INITIALLY",
      "INNER",
      "INSERT",
      "INSTEAD",
      "INTERSECT",
      "INTO",
      "IS",
      "ISNULL",
      "JOIN",
      "KEY",
      "LAST",
      "LEFT",
      "LIKE",
      "LIMIT",
      "MATCH",
      "MATERIALIZED",
      "NATURAL",
      "NO",
      "NOT",
      "NOTHING",
      "NOTNULL",
      "NULL",
      "NULLS",
      "OF",
      "OFFSET",
      "ON",
      "OR",
      "ORDER",
      "OTHERS",
      "OUTER",
      "OVER",
      "PARTITION",
      "PLAN",
      "PRAGMA",
      "PRECEDING",
      "PRIMARY",
      "QUERY",
      "RAISE",
      "RANGE",
      "RECURSIVE",
      "REFERENCES",
      "REGEXP",
      "REINDEX",
      "RELEASE",
      "RENAME",
      "REPLACE",
      "RESTRICT",
      "RETURNING",
      "RIGHT",
      "ROLLBACK",
      "ROW",
      "ROWS",
      "SAVEPOINT",
      "SELECT",
      "SET",
      "TABLE",
      "TEMP",
      "TEMPORARY",
      "THEN",
      "TIES",
      "TO",
      "TRANSACTION",
      "TRIGGER",
      "UNBOUNDED",
      "UNION",
      "UNIQUE",
      "UPDATE",
      "USING",
      "VACUUM",
      "VALUES",
      "VIEW",
      "VIRTUAL",
      "WHEN",
      "WHERE",
      "WINDOW",
      "WITH",
      "WITHOUT"
    ]);
    authoring = Object.freeze({
      version: 1,
      editorLanguageId: "sqlite",
      identifierQuote: '"',
      stringQuote: "'",
      stringEscape: "standard",
      lineComments: ["--"],
      blockComments: [{ start: "/*", end: "*/" }],
      supportsDollarQuote: false,
      statementCategories,
      keywords
    });
    featureDeclarations = Object.freeze({
      "query.execute": Object.freeze({ available: true }),
      "query.cancel": Object.freeze({ available: true, limits: Object.freeze({ mode: "destroy-session" }) }),
      "result.continue": Object.freeze({ available: true, limits: Object.freeze({ mode: "cursor" }) }),
      "transaction.managed": Object.freeze({ available: true }),
      "catalog.browse": Object.freeze({ available: true }),
      "catalog.ddl": Object.freeze({ available: true }),
      "catalog.search": Object.freeze({ available: true }),
      "data.edit": Object.freeze({ available: true })
    });
    productManifest = {
      id: PRODUCT_ID,
      label: productLabel,
      description: {
        zh: "\u5D4C\u5165\u5F0F\u5173\u7CFB\u6570\u636E\u5E93\uFF1B\u6BCF\u4E2A\u8FDE\u63A5\u6253\u5F00\u4E00\u4E2A SQLite \u6570\u636E\u5E93\u6587\u4EF6\uFF0C\u6216\u4E00\u4E2A\u4EC5\u5F53\u524D\u4F1A\u8BDD\u53EF\u89C1\u7684\u5185\u5B58\u6570\u636E\u5E93\u3002",
        en: "Embedded relational database: each connection opens one SQLite file or a session-local in-memory database."
      },
      namespaces: [{ key: "database", label: { zh: "\u6570\u636E\u5E93", en: "Database" } }],
      fields: [
        {
          key: "path",
          label: { zh: "\u6570\u636E\u5E93\u6587\u4EF6", en: "Database file" },
          kind: "path",
          required: true,
          placeholder: ":memory: \u6216\u6570\u636E\u5E93\u6587\u4EF6\u8DEF\u5F84",
          help: {
            zh: "SQLite \u6570\u636E\u5E93\u6587\u4EF6\u8DEF\u5F84\u3002\u586B\u5199 :memory: \u4F7F\u7528\u4EC5\u5F53\u524D\u4F1A\u8BDD\u53EF\u89C1\u7684\u5185\u5B58\u6570\u636E\u5E93\uFF1B\u4E0D\u5B58\u5728\u7684\u6587\u4EF6\u4E0D\u4F1A\u81EA\u52A8\u521B\u5EFA\u3002",
            en: "Path to a SQLite database file. Use :memory: for a session-local in-memory database; a missing file is never created implicitly."
          }
        }
      ],
      // readOnly is managed by the connection record (access), not by a product field.
      secretSlots: [],
      authoring,
      features: featureDeclarations
    };
    manifest = {
      apiVersion: 1,
      id: DRIVER_ID,
      version: DRIVER_VERSION,
      label: driverLabel,
      products: [productManifest]
    };
    contribution = {
      manifest,
      /** Lazy product runtime: importing it opens no file and spawns no runner. */
      async load(productId) {
        if (productId !== PRODUCT_ID) throw new Error(`SQLite DriverPack does not declare product "${productId}".`);
        const runtime = await Promise.resolve().then(() => (init_runtime(), runtime_exports));
        return runtime.createSqliteRuntime();
      }
    };
  }
});

// packages/driver-sqlite/src/index.ts
init_manifest();
init_manifest();
init_runtime();
init_edit();
init_errors();
init_dialect();
init_values();
var name = "@dsh-data-center/driver-sqlite";
var inject = ["dataCenterDrivers"];
function apply(ctx) {
  ctx.effect(() => ctx.get("dataCenterDrivers").register(contribution));
}
var plugin = { name, inject, apply };
var index_default = plugin;
export {
  SqliteDriverError,
  apply,
  authoring,
  buildEditPlan,
  classifyError,
  contribution,
  createEditFacet,
  createSqliteRuntime,
  index_default as default,
  featureDeclarations,
  featureDeclarations as features,
  inject,
  keywords,
  literal,
  logicalTypeForNativeType,
  manifest,
  name,
  probeFeatureStates,
  productManifest,
  quoteIdentifier,
  sqliteDialect,
  sqliteRuntime,
  sqliteValueCodec,
  statementCategories
};
//# sourceMappingURL=driver.js.map
