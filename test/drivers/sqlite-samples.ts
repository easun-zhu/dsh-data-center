/**
 * SQLite's contract-suite sample tables (design §1.12): the error table pins `classifyError` and
 * the lexical table pins the shared splitter under the SQLite authoring profile. Every native
 * error is faked the way node:sqlite raises it: `code: 'ERR_SQLITE_ERROR'` plus the numeric
 * `errcode` (extended, primary code in the low byte) and `errstr`.
 */
import { SidecarReplyError } from '@dsh-data-center/driver-sdk/runtime'
import type { ErrorSample, LexicalSample } from '@dsh-data-center/driver-sdk/contract'
import { statementFailure } from '../../packages/driver-sqlite/src/errors.ts'

export function sqliteError(message: string, errcode: number): Error {
  return Object.assign(new Error(message), { code: 'ERR_SQLITE_ERROR', errcode, errstr: 'SQL logic error' })
}

/** A runner `ok: false` reply as the host sees it after the database opened (statement stage). */
function statementReply(message: string, errcode: number): unknown {
  return statementFailure(new SidecarReplyError({ message, code: 'ERR_SQLITE_ERROR', errcode, errstr: 'SQL logic error' }))
}

export const errorSamples: readonly ErrorSample[] = [
  { label: 'syntax error', error: sqliteError('near "SELEC": syntax error', 1), kind: 'syntax' },
  { label: 'incomplete input', error: sqliteError('incomplete input', 1), kind: 'syntax' },
  { label: 'unrecognized token', error: sqliteError('unrecognized token: "\'abc"', 1), kind: 'syntax' },
  { label: 'bind index out of range', error: sqliteError('column index out of range', 25), kind: 'syntax' },
  { label: 'UNIQUE constraint', error: sqliteError('UNIQUE constraint failed: users.email', 2067), kind: 'constraint', retryable: false,
    details: { constraint: 'users.email', table: 'users', column: 'email' } },
  { label: 'PRIMARY KEY constraint', error: sqliteError('PRIMARY KEY constraint failed: people.id', 1555), kind: 'constraint',
    details: { table: 'people', column: 'id' } },
  { label: 'NOT NULL constraint', error: sqliteError('NOT NULL constraint failed: users.name', 1299), kind: 'constraint', details: { column: 'name' } },
  { label: 'CHECK constraint', error: sqliteError('CHECK constraint failed: balance >= 0', 275), kind: 'constraint', details: { constraint: 'balance >= 0' } },
  { label: 'FOREIGN KEY constraint', error: sqliteError('FOREIGN KEY constraint failed', 787), kind: 'constraint' },
  { label: 'datatype mismatch', error: sqliteError('datatype mismatch', 20), kind: 'constraint' },
  { label: 'no such table', error: sqliteError('no such table: nope', 1), kind: 'not-found', details: { table: 'nope' } },
  { label: 'no such column', error: sqliteError('no such column: t.c', 1), kind: 'not-found', details: { table: 't', column: 'c' } },
  { label: 'BUSY', error: sqliteError('database is locked', 5), kind: 'transient', retryable: true },
  { label: 'BUSY_TIMEOUT', error: sqliteError('database is locked', 773), kind: 'transient', retryable: true },
  { label: 'LOCKED', error: sqliteError('database table is locked', 6), kind: 'transient', retryable: true },
  { label: 'ABORT_ROLLBACK', error: sqliteError('ROLLBACK', 516), kind: 'transient', retryable: true },
  { label: 'FULL', error: sqliteError('database or disk is full', 13), kind: 'transient', retryable: false },
  { label: 'READONLY', error: sqliteError('attempt to write a readonly database', 8), kind: 'permission', retryable: false },
  { label: 'IOERR', error: sqliteError('disk I/O error', 10), kind: 'disconnect', retryable: false },
  { label: 'CANTOPEN while opening', error: sqliteError('unable to open database file', 14), kind: 'disconnect', retryable: false },
  // The same code from an ATTACH statement leaves the database open: a data error, never a dead session.
  { label: 'CANTOPEN from ATTACH', error: statementReply('unable to open database file', 14), kind: 'data', retryable: false },
  { label: 'NOTADB', error: sqliteError('file is not a database', 26), kind: 'disconnect', retryable: false },
  { label: 'CORRUPT', error: sqliteError('database disk image is malformed', 11), kind: 'disconnect', retryable: false },
  { label: 'INTERRUPT', error: sqliteError('interrupted', 9), kind: 'cancelled', retryable: false },
  { label: 'int64 out of range', error: Object.assign(new Error('int64 parameter 9223372036854775808 is out of the SQLite INTEGER range.'), { code: 'DC_INT64_RANGE' }), kind: 'data', retryable: false },
  { label: 'multi-statement text', error: { code: 'DC_MULTI_STATEMENT', message: 'SQLite runs one statement per execute; 2 statements were sent.' }, kind: 'unsupported', retryable: false },
  { label: 'statement timeout', error: Object.assign(new Error('The SQLite statement timed out.'), { name: 'TimeoutError' }), kind: 'timeout', retryable: true },
  { label: 'abort signal', error: Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }), kind: 'cancelled', retryable: false },
  { label: 'code-less failure', error: new Error('strange unknown failure'), kind: 'unknown', retryable: false },
]

/**
 * SQLite's splitter difficulties: `--` comments wherever they appear (`5--3` is `5` then a comment),
 * trigger bodies whose `;` separate statements inside `BEGIN … END`, `CASE … END` inside a trigger,
 * strings and double-quoted identifiers holding `;`, parenthesised subqueries, multi-line text,
 * trailing comments and segments that are only comments.
 */
export const lexicalSamples: readonly LexicalSample[] = [
  { sql: 'SELECT 1;', statements: ['SELECT 1'] },
  { sql: 'SELECT 1; SELECT 2;', statements: ['SELECT 1', 'SELECT 2'] },
  { sql: 'SELECT 1;\nSELECT 2;\n-- trailing comment', statements: ['SELECT 1', 'SELECT 2'] },
  { sql: '  \n\t SELECT 1 ;  ', statements: ['SELECT 1'] },
  { sql: 'SELECT 1;;;', statements: ['SELECT 1'] },
  { sql: '; SELECT 1 ;', statements: ['SELECT 1'] },
  { sql: '', statements: [] },
  { sql: '   ', statements: [] },
  { sql: '-- only a comment', statements: [] },
  { sql: '/* only a block comment */', statements: [] },
  { sql: 'SELECT 1 -- comment\n; SELECT 2', statements: ['SELECT 1 -- comment', 'SELECT 2'] },
  { sql: 'SELECT 1 /* block ; comment */;', statements: ['SELECT 1 /* block ; comment */'] },
  { sql: '/* a; b */ SELECT 1 /* c; d */; /* e; f */ SELECT 2', statements: ['/* a; b */ SELECT 1 /* c; d */', '/* e; f */ SELECT 2'] },
  { sql: "SELECT ';' AS s, 'a;b' AS t;", statements: ["SELECT ';' AS s, 'a;b' AS t"] },
  { sql: "SELECT 'it''s; fine' AS s;", statements: ["SELECT 'it''s; fine' AS s"] },
  { sql: 'SELECT "a;b" FROM "t;u";', statements: ['SELECT "a;b" FROM "t;u"'] },
  { sql: 'SELECT 1 AS "a"";b";', statements: ['SELECT 1 AS "a"";b"'] },
  { sql: 'SELECT 5--3\n;', statements: ['SELECT 5--3'] },
  { sql: 'SELECT 5 -- 3;', statements: ['SELECT 5 -- 3;'] },
  { sql: "SELECT 'multi\nline; string' AS s;", statements: ["SELECT 'multi\nline; string' AS s"] },
  { sql: "SELECT 'a' || ';' AS s;", statements: ["SELECT 'a' || ';' AS s"] },
  { sql: 'CREATE TRIGGER trg AFTER INSERT ON t BEGIN UPDATE u SET a = 1; SELECT CASE WHEN 1 THEN 2 END; END;', statements: ['CREATE TRIGGER trg AFTER INSERT ON t BEGIN UPDATE u SET a = 1; SELECT CASE WHEN 1 THEN 2 END; END'] },
  { sql: 'CREATE TRIGGER trg AFTER INSERT ON t BEGIN UPDATE u SET a = 1; SELECT 2; END; SELECT 3;', statements: ['CREATE TRIGGER trg AFTER INSERT ON t BEGIN UPDATE u SET a = 1; SELECT 2; END', 'SELECT 3'] },
  { sql: 'CREATE TRIGGER trg AFTER INSERT ON t BEGIN INSERT INTO log VALUES (1); INSERT INTO log VALUES (2); END;\nSELECT * FROM log;', statements: ['CREATE TRIGGER trg AFTER INSERT ON t BEGIN INSERT INTO log VALUES (1); INSERT INTO log VALUES (2); END', 'SELECT * FROM log'] },
  { sql: "CREATE TRIGGER trg INSTEAD OF DELETE ON v BEGIN SELECT RAISE(ABORT, 'no; deletes'); END;", statements: ["CREATE TRIGGER trg INSTEAD OF DELETE ON v BEGIN SELECT RAISE(ABORT, 'no; deletes'); END"] },
  { sql: 'CREATE TRIGGER trg AFTER UPDATE OF a, b ON t WHEN new.a > 1 BEGIN SELECT 1; END; SELECT 2;', statements: ['CREATE TRIGGER trg AFTER UPDATE OF a, b ON t WHEN new.a > 1 BEGIN SELECT 1; END', 'SELECT 2'] },
  { sql: 'CREATE TRIGGER trg AFTER INSERT ON t BEGIN SELECT 1; END; -- after trigger\nSELECT 2;', statements: ['CREATE TRIGGER trg AFTER INSERT ON t BEGIN SELECT 1; END', '-- after trigger\nSELECT 2'] },
  { sql: 'WITH c(x) AS (SELECT 1) SELECT x FROM c;', statements: ['WITH c(x) AS (SELECT 1) SELECT x FROM c'] },
  { sql: 'WITH c(x) AS (SELECT 1) INSERT INTO t SELECT x FROM c RETURNING id;', statements: ['WITH c(x) AS (SELECT 1) INSERT INTO t SELECT x FROM c RETURNING id'] },
  { sql: "INSERT INTO t (a, b) VALUES ('a;b'), ('c;d');", statements: ["INSERT INTO t (a, b) VALUES ('a;b'), ('c;d')"] },
  { sql: "INSERT INTO t (a) VALUES ('a;b'); INSERT INTO t (a) VALUES ('c;d');", statements: ["INSERT INTO t (a) VALUES ('a;b')", "INSERT INTO t (a) VALUES ('c;d')"] },
  { sql: 'INSERT INTO t (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET b = (SELECT max(x) FROM u WHERE u.id = t.id);', statements: ['INSERT INTO t (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET b = (SELECT max(x) FROM u WHERE u.id = t.id)'] },
  { sql: 'SELECT 1 UNION ALL SELECT 2; SELECT 3 INTERSECT SELECT 3;', statements: ['SELECT 1 UNION ALL SELECT 2', 'SELECT 3 INTERSECT SELECT 3'] },
  { sql: 'SELECT a FROM t WHERE b IN (SELECT b FROM u WHERE c = 1);', statements: ['SELECT a FROM t WHERE b IN (SELECT b FROM u WHERE c = 1)'] },
  { sql: 'EXPLAIN QUERY PLAN SELECT * FROM t WHERE a = 1;', statements: ['EXPLAIN QUERY PLAN SELECT * FROM t WHERE a = 1'] },
  { sql: 'EXPLAIN SELECT 1; PRAGMA table_info(t);', statements: ['EXPLAIN SELECT 1', 'PRAGMA table_info(t)'] },
  { sql: 'PRAGMA foreign_keys = ON;', statements: ['PRAGMA foreign_keys = ON'] },
  { sql: 'BEGIN TRANSACTION; SELECT 1; COMMIT;', statements: ['BEGIN TRANSACTION', 'SELECT 1', 'COMMIT'] },
  { sql: 'SELECT\n  a,\n  b\nFROM\n  t\nWHERE\n  c = 1;', statements: ['SELECT\n  a,\n  b\nFROM\n  t\nWHERE\n  c = 1'] },
  { sql: 'SELECT 1;\r\nSELECT 2;\r\n', statements: ['SELECT 1', 'SELECT 2'] },
  { sql: 'SELECT 1;\n/* trailing block */', statements: ['SELECT 1'] },
  { sql: 'CREATE TABLE "t;1" ("a;b" TEXT, c INTEGER);', statements: ['CREATE TABLE "t;1" ("a;b" TEXT, c INTEGER)'] },
  { sql: "CREATE TABLE t (a TEXT, b TEXT, CHECK (a <> ';'));", statements: ["CREATE TABLE t (a TEXT, b TEXT, CHECK (a <> ';'))"] },
  { sql: 'SELECT 1; -- c1\n-- c2\nSELECT 2;', statements: ['SELECT 1', '-- c1\n-- c2\nSELECT 2'] },
  { sql: 'SELECT 1; /* ; */ ; /* ; */ SELECT 2;', statements: ['SELECT 1', '/* ; */', '/* ; */ SELECT 2'] },
  { sql: "ATTACH DATABASE 'x;y.db' AS aux; SELECT 1;", statements: ["ATTACH DATABASE 'x;y.db' AS aux", 'SELECT 1'] },
  { sql: 'VACUUM; REINDEX; ANALYZE;', statements: ['VACUUM', 'REINDEX', 'ANALYZE'] },
]
