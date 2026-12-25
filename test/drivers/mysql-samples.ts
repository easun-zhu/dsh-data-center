/**
 * MySQL's contract-suite sample tables (方案 §1.12): the error table pins `classifyMysqlError` and the
 * lexical table pins the shared splitter under the MySQL authoring profile. Server errors are faked the
 * way mysql2 raises them: the symbolic `code`, the numeric `errno`, the SQLSTATE and the server's text.
 */
import { DriverFault } from '@dsh-data-center/driver-sdk/runtime'
import type { ErrorSample, LexicalSample } from '@dsh-data-center/driver-sdk/contract'
import { clientError, mysqlError } from '../../packages/driver-mysql/src/errors.ts'

/** A server error as mysql2 raises it (`code` is undefined for the 2xxx client range, which it has no names for). */
export { mysqlError, clientError }

const dup = (key: string): Error => mysqlError('ER_DUP_ENTRY', 1062, '23000', `Duplicate entry 'x' for key '${key}'`)

export const errorSamples: readonly ErrorSample[] = [
  // who: authentication and privileges
  { label: 'access denied', error: mysqlError('ER_ACCESS_DENIED_ERROR', 1045, '28000', "Access denied for user 'root'@'host' (using password: YES)"), kind: 'auth', retryable: false, sqlState: '28000' },
  { label: 'database access denied', error: mysqlError('ER_DBACCESS_DENIED_ERROR', 1044, '42000', 'Access denied for user to database'), kind: 'permission', retryable: false, sqlState: '42000' },
  { label: 'table access denied', error: mysqlError('ER_TABLEACCESS_DENIED_ERROR', 1142, '42000', 'SELECT command denied to user for table'), kind: 'permission' },
  { label: 'specific access denied (SUPER required)', error: mysqlError('ER_SPECIFIC_ACCESS_DENIED_ERROR', 1227, '42000', 'Access denied; you need (at least one of) the SUPER privilege(s)'), kind: 'permission' },
  { label: 'authentication plugin unsupported', error: mysqlError('ER_NOT_SUPPORTED_AUTH_MODE', 2059, 'HY000', 'Authentication plugin requires secure connection'), kind: 'auth' },
  { label: 'caching_sha2 public key retrieval refused', error: clientError('PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED', "Server requested authentication using caching_sha2_password, which needs the server's RSA public key; retrieving it over a connection without TLS is disabled by default"), kind: 'auth' },
  // what: statement text and objects
  { label: 'parse error', error: mysqlError('ER_PARSE_ERROR', 1064, '42000', 'You have an error in your SQL syntax; near \'SELEC 1\' at line 1'), kind: 'syntax', retryable: false, sqlState: '42000' },
  { label: 'duplicate column name', error: mysqlError('ER_DUP_FIELDNAME', 1060, '42S21', "Duplicate column name 'i'"), kind: 'syntax', details: { column: 'i' } },
  { label: 'unknown system variable', error: mysqlError('ER_UNKNOWN_SYSTEM_VARIABLE', 1193, 'HY000', "Unknown system variable 'in_transaction'"), kind: 'syntax' },
  { label: 'group by violation (42S22 class via SQLSTATE)', error: mysqlError('ER_WRONG_FIELD_WITH_GROUP', 1055, '42000', "Expression #1 of SELECT list is not in GROUP BY clause"), kind: 'syntax' },
  { label: 'unknown server code with a 42S02 state', error: mysqlError('ER_SOMETHING_NEW', 9999, '42S02', "Table 'db.t' doesn't exist"), kind: 'not-found' },
  { label: 'unknown server code with HY000', error: mysqlError('ER_SOMETHING_NEW', 9998, 'HY000', 'Something odd happened'), kind: 'data' },
  // integrity
  { label: 'duplicate entry (qualified key)', error: dup('t.PRIMARY'), kind: 'constraint', retryable: false, sqlState: '23000', details: { constraint: 'PRIMARY', table: 't' } },
  { label: 'duplicate entry (index name only)', error: dup('uq_name'), kind: 'constraint', retryable: false, details: { constraint: 'uq_name' } },
  {
    label: 'foreign key child row', kind: 'constraint', retryable: false, sqlState: '23000',
    error: mysqlError('ER_NO_REFERENCED_ROW_2', 1452, '23000', 'Cannot add or update a child row: a foreign key constraint fails `db`.`child`, CONSTRAINT `fk_child` FOREIGN KEY (`pid`) REFERENCES `db`.`parent` (`id`)'),
    details: { constraint: 'fk_child', table: 'child', column: 'pid' },
  },
  { label: 'foreign key parent row', error: mysqlError('ER_ROW_IS_REFERENCED_2', 1451, '23000', 'Cannot delete or update a parent row: a foreign key constraint fails (`db`.`child`, CONSTRAINT `fk_child` FOREIGN KEY (`pid`) REFERENCES `parent` (`id`))'), kind: 'constraint', details: { constraint: 'fk_child', column: 'pid' } },
  { label: 'check constraint violated', error: mysqlError('ER_CHECK_CONSTRAINT_VIOLATED', 3819, 'HY000', "Check constraint 't_chk_1' is violated."), kind: 'constraint', details: { constraint: 't_chk_1' } },
  { label: 'NOT NULL violation', error: mysqlError('ER_BAD_NULL_ERROR', 1048, '23000', "Column 'name' cannot be null"), kind: 'constraint', details: { column: 'name' } },
  // not found
  { label: 'no such table', error: mysqlError('ER_NO_SUCH_TABLE', 1146, '42S02', "Table 'db.nope' doesn't exist"), kind: 'not-found', retryable: false, sqlState: '42S02', details: { table: 'nope' } },
  { label: 'unknown column', error: mysqlError('ER_BAD_FIELD_ERROR', 1054, '42S22', "Unknown column 'x' in 'field list'"), kind: 'not-found', details: { column: 'x' } },
  { label: 'unknown qualified column', error: mysqlError('ER_BAD_FIELD_ERROR', 1054, '42S22', "Unknown column 't.x' in 'on clause'"), kind: 'not-found', details: { table: 't', column: 'x' } },
  { label: 'savepoint does not exist', error: mysqlError('ER_SP_DOES_NOT_EXIST', 1305, '42000', 'SAVEPOINT sp_never does not exist'), kind: 'not-found', details: { constraint: 'sp_never' } },
  { label: 'no such thread', error: mysqlError('ER_NO_SUCH_THREAD', 1094, 'HY000', 'Unknown thread id: 999999'), kind: 'not-found' },
  // data
  { label: 'no database selected', error: mysqlError('ER_NO_DB_ERROR', 1046, '3D000', 'No database selected'), kind: 'data' },
  { label: 'table exists', error: mysqlError('ER_TABLE_EXISTS_ERROR', 1050, '42S07', "Table 't' already exists"), kind: 'data' },
  { label: 'data too long', error: mysqlError('ER_DATA_TOO_LONG', 1406, '22001', "Data too long for column 'name' at row 1"), kind: 'data' },
  { label: 'truncated wrong value', error: mysqlError('ER_TRUNCATED_WRONG_VALUE', 1292, '22007', "Truncated incorrect INTEGER value: 'abc'"), kind: 'data' },
  { label: 'division by zero', error: mysqlError('ER_DIVISION_BY_ZERO', 1365, '22012', 'Division by 0'), kind: 'data' },
  { label: 'wrong value for variable', error: mysqlError('ER_WRONG_VALUE_FOR_VAR', 1231, '42000', "Variable 'sql_mode' can't be set to the value of 'DEFAULT'"), kind: 'data' },
  // how it ended
  { label: 'lock wait timeout', error: mysqlError('ER_LOCK_WAIT_TIMEOUT', 1205, 'HY000', 'Lock wait timeout exceeded; try restarting transaction'), kind: 'transient', retryable: true },
  { label: 'deadlock', error: mysqlError('ER_LOCK_DEADLOCK', 1213, '40001', 'Deadlock found when trying to get lock; try restarting transaction'), kind: 'transient', retryable: true, sqlState: '40001' },
  { label: 'query interrupted (KILL QUERY)', error: mysqlError('ER_QUERY_INTERRUPTED', 1317, '70100', 'Query execution was interrupted'), kind: 'cancelled', retryable: false, sqlState: '70100' },
  { label: 'max_execution_time exceeded', error: mysqlError('ER_QUERY_TIMEOUT', 3024, 'HY000', 'Query execution was interrupted, maximum statement execution time exceeded'), kind: 'timeout', retryable: true },
  { label: 'too many connections', error: mysqlError('ER_CON_COUNT_ERROR', 1040, '08004', 'Too many connections'), kind: 'transient', retryable: true },
  { label: 'server shutdown', error: mysqlError('ER_SERVER_SHUTDOWN', 1053, '08S01', 'Server shutdown in progress'), kind: 'disconnect', retryable: false },
  { label: 'errno 2013 without a name (CR_SERVER_LOST)', error: mysqlError(undefined, 2013, undefined, 'Lost connection to MySQL server during query'), kind: 'disconnect' },
  { label: 'errno 2006 without a name (CR_SERVER_GONE_ERROR)', error: mysqlError(undefined, 2006, undefined, 'MySQL server has gone away'), kind: 'disconnect' },
  { label: 'errno 2003 without a name (CR_CONN_HOST_ERROR)', error: mysqlError(undefined, 2003, undefined, "Can't connect to MySQL server on 'host' (111)"), kind: 'disconnect' },
  { label: 'errno 2002 without a name (CR_CONNECTION_ERROR)', error: mysqlError(undefined, 2002, undefined, "Can't connect to local MySQL server through socket"), kind: 'transient', retryable: true },
  { label: 'protocol connection lost', error: clientError('PROTOCOL_CONNECTION_LOST', 'Connection lost: The server closed the connection.'), kind: 'disconnect' },
  { label: 'ECONNRESET while reading', error: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET', errno: -4077, syscall: 'read' }), kind: 'disconnect', retryable: false },
  { label: 'EPIPE', error: clientError('EPIPE', 'write EPIPE'), kind: 'disconnect' },
  { label: 'ECONNREFUSED', error: clientError('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:3306'), kind: 'disconnect', retryable: false },
  { label: 'ETIMEDOUT', error: clientError('ETIMEDOUT', `connect ETIMEDOUT`), kind: 'transient', retryable: true },
  { label: 'mysql2 closed-state client error (no code)', error: new Error("Can't add new command when connection is in closed state"), kind: 'disconnect' },
  { label: 'TLS not offered by the server', error: clientError('HANDSHAKE_NO_SSL_SUPPORT', 'Server does not support secure connection'), kind: 'unsupported' },
  { label: 'TLS handshake failed', error: clientError('HANDSHAKE_SSL_ERROR', 'self-signed certificate in certificate chain'), kind: 'protocol' },
  { label: 'not supported yet', error: mysqlError('ER_NOT_SUPPORTED_YET', 1235, '42000', 'This version of MySQL doesn\'t yet support something'), kind: 'unsupported', retryable: false },
  { label: 'LOAD DATA LOCAL refused by the client capability', error: mysqlError('ER_CLIENT_LOCAL_FILES_DISABLED', 3948, 'HY000', 'LOAD DATA LOCAL INFILE file request rejected due to restrictions on access.'), kind: 'unsupported' },
  // OceanBase: its own negative numbers, reaching us negative or as the 16-bit two's complement
  { label: 'OB -4012 timeout', error: mysqlError(undefined, -4012, 'HY000', 'Timeout'), kind: 'timeout', retryable: true },
  { label: 'OB -5065 query interrupted', error: mysqlError(undefined, -5065, '70100', 'Query execution was interrupted'), kind: 'cancelled', retryable: false },
  { label: 'OB -4014 connection error', error: mysqlError(undefined, -4014, '08S01', 'Connection error'), kind: 'disconnect' },
  { label: 'OB -5066 session interrupted', error: mysqlError(undefined, -5066, '08S01', 'Session interrupted'), kind: 'disconnect' },
  { label: 'OB -4025 deadlock', error: mysqlError(undefined, -4025, '40001', 'Deadlock found'), kind: 'transient', retryable: true },
  { label: 'OB -5024 lock wait timeout', error: mysqlError(undefined, -5024, 'HY000', 'Lock wait timeout exceeded'), kind: 'transient', retryable: true },
  { label: 'OB -4012 in its wire spelling (61524)', error: mysqlError(undefined, 61524, 'HY000', 'Timeout'), kind: 'timeout', retryable: true },
  { label: 'OB -5001 unknown, classified by its SQLSTATE', error: mysqlError(undefined, -5001, '42S02', "Table 'db.t' doesn't exist"), kind: 'not-found', sqlState: '42S02' },
  { label: 'OB -5002 unknown, no SQLSTATE, classified by its message', error: mysqlError(undefined, -5002, undefined, "Unknown table 'db.t'"), kind: 'not-found' },
  { label: 'OB -5003 unknown, nothing to go on: data, never unknown', error: mysqlError(undefined, -5003, undefined, 'Internal error'), kind: 'data', retryable: false },
  { label: 'OB 1235 refusing KILL inside a transaction', error: mysqlError('ER_NOT_SUPPORTED_YET', 1235, '42000', 'KILL QUERY is not allowed in a transaction in this version'), kind: 'permission' },
  // the SDK's own carrier and the one case that is allowed to be unknown
  { label: 'DriverFault passes through', error: new DriverFault('unsupported', 'no cursor', { driverCode: 'DC_NO_CURSOR' }), kind: 'unsupported', retryable: false },
  { label: 'code-less client failure', error: new Error('strange unknown failure'), kind: 'unknown', retryable: false },
]

/**
 * MySQL's splitter difficulties: `--` only with whitespace (`5--3` is subtraction), `#` comments,
 * executable comment bodies (`/*!` … `*` `/`), strings with `''` and `\'` escapes and `"a;b"` (a string under
 * the default sql_mode), back-ticked identifiers holding `;`, stored-program bodies (`BEGIN … END`, `IF`,
 * `WHILE`, `REPEAT`, `CASE`), the `IF()` / `REPEAT()` functions that are not blocks, CTEs, window functions,
 * trailing comments, segments that are only comments, and the statements that end without `;`.
 */
export const lexicalSamples: readonly LexicalSample[] = [
  { sql: 'SELECT 1;', statements: ['SELECT 1'] },
  { sql: 'SELECT 1; SELECT 2;', statements: ['SELECT 1', 'SELECT 2'] },
  { sql: 'SELECT 1', statements: ['SELECT 1'] },
  { sql: 'SELECT 1;;;SELECT 2;;', statements: ['SELECT 1', 'SELECT 2'] },
  { sql: '; SELECT 1 ;', statements: ['SELECT 1'] },
  { sql: '', statements: [] },
  { sql: '   \n\t ', statements: [] },
  { sql: '-- only a comment', statements: [] },
  { sql: '# only a comment', statements: [] },
  { sql: '/* only a block comment */', statements: [] },
  { sql: '-- 注释\nSELECT 1;', statements: ['-- 注释\nSELECT 1'] },
  { sql: '# 注释\nSELECT 1;', statements: ['# 注释\nSELECT 1'] },
  // A `;` inside a comment never separates; a leading comment stays part of the statement text.
  { sql: '-- 注释;\nSELECT 1;', statements: ['-- 注释;\nSELECT 1'] },
  { sql: 'SELECT 1;\n-- trailing comment', statements: ['SELECT 1'] },
  { sql: 'SELECT 1 # x\n; SELECT 2', statements: ['SELECT 1 # x', 'SELECT 2'] },
  { sql: 'SELECT 1 #comment; still comment\nSELECT 2;', statements: ['SELECT 1 #comment; still comment\nSELECT 2'] },
  { sql: '#note\nSELECT 1;', statements: ['#note\nSELECT 1'] },
  { sql: 'SELECT 1; -- note\nSELECT 2;', statements: ['SELECT 1', '-- note\nSELECT 2'] },
  { sql: 'SELECT 5--3\n;', statements: ['SELECT 5--3'] },
  { sql: 'SELECT 5 -- 3;', statements: ['SELECT 5 -- 3;'] },
  { sql: 'SELECT 1 /* block ; comment */;', statements: ['SELECT 1 /* block ; comment */'] },
  { sql: '/* a; b */ SELECT 1 /* c; d */; /* e; f */ SELECT 2', statements: ['/* a; b */ SELECT 1 /* c; d */', '/* e; f */ SELECT 2'] },
  { sql: 'SELECT "a;b" AS s;', statements: ['SELECT "a;b" AS s'] },
  { sql: "SELECT 'it''s; fine' AS s;", statements: ["SELECT 'it''s; fine' AS s"] },
  { sql: "SELECT 'a\\'b;c' AS s;", statements: ["SELECT 'a\\'b;c' AS s"] },
  { sql: 'SELECT `a;b` FROM `t;u`;', statements: ['SELECT `a;b` FROM `t;u`'] },
  { sql: "SELECT 'multi\nline; string' AS s;", statements: ["SELECT 'multi\nline; string' AS s"] },
  { sql: 'SELECT * FROM t /*! FOR UPDATE */;', statements: ['SELECT * FROM t /*! FOR UPDATE */'] },
  { sql: '/*!80000 SELECT 1 */;', statements: ['/*!80000 SELECT 1 */'] },
  { sql: 'CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END;', statements: ['CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END'] },
  { sql: 'CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END;\nSELECT 3;', statements: ['CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END', 'SELECT 3'] },
  { sql: 'CREATE PROCEDURE p(IN a INT, OUT b INT) BEGIN WHILE a > 0 DO SET a = a - 1; END WHILE; SET b = a; END;', statements: ['CREATE PROCEDURE p(IN a INT, OUT b INT) BEGIN WHILE a > 0 DO SET a = a - 1; END WHILE; SET b = a; END'] },
  { sql: 'CREATE PROCEDURE p() BEGIN IF 1 THEN SELECT 1; ELSEIF 2 THEN SELECT 2; ELSE SELECT 3; END IF; END; SELECT 9;', statements: ['CREATE PROCEDURE p() BEGIN IF 1 THEN SELECT 1; ELSEIF 2 THEN SELECT 2; ELSE SELECT 3; END IF; END', 'SELECT 9'] },
  { sql: 'CREATE PROCEDURE p() BEGIN REPEAT SET @x = @x + 1; UNTIL @x > 3 END REPEAT; END;', statements: ['CREATE PROCEDURE p() BEGIN REPEAT SET @x = @x + 1; UNTIL @x > 3 END REPEAT; END'] },
  { sql: 'CREATE PROCEDURE p() BEGIN CASE @x WHEN 1 THEN SET @y = 1; ELSE SET @y = 2; END CASE; END;', statements: ['CREATE PROCEDURE p() BEGIN CASE @x WHEN 1 THEN SET @y = 1; ELSE SET @y = 2; END CASE; END'] },
  { sql: 'CREATE TRIGGER trg BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.a = 1; INSERT INTO log VALUES (1); END; SELECT 3;', statements: ['CREATE TRIGGER trg BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.a = 1; INSERT INTO log VALUES (1); END', 'SELECT 3'] },
  { sql: 'CREATE FUNCTION f(n INT) RETURNS INT DETERMINISTIC BEGIN RETURN n + 1; END;', statements: ['CREATE FUNCTION f(n INT) RETURNS INT DETERMINISTIC BEGIN RETURN n + 1; END'] },
  { sql: 'CREATE EVENT e ON SCHEDULE EVERY 1 DAY DO BEGIN INSERT INTO log VALUES (1); END;', statements: ['CREATE EVENT e ON SCHEDULE EVERY 1 DAY DO BEGIN INSERT INTO log VALUES (1); END'] },
  { sql: 'SELECT IF(1 > 0, \'a;b\', \'c\') AS r;', statements: ["SELECT IF(1 > 0, 'a;b', 'c') AS r"] },
  { sql: "SELECT REPEAT('x;', 3) AS r;", statements: ["SELECT REPEAT('x;', 3) AS r"] },
  { sql: 'SELECT RANK() OVER (PARTITION BY a ORDER BY b) AS r FROM t;', statements: ['SELECT RANK() OVER (PARTITION BY a ORDER BY b) AS r FROM t'] },
  { sql: 'WITH c AS (SELECT 1) SELECT * FROM c;', statements: ['WITH c AS (SELECT 1) SELECT * FROM c'] },
  { sql: 'WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 3) SELECT n FROM s;', statements: ['WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 3) SELECT n FROM s'] },
  { sql: 'INSERT INTO t VALUES (1) ON DUPLICATE KEY UPDATE x = VALUES(x);', statements: ['INSERT INTO t VALUES (1) ON DUPLICATE KEY UPDATE x = VALUES(x)'] },
  { sql: "SELECT JSON_EXTRACT(j, '$.a;b') FROM t;", statements: ["SELECT JSON_EXTRACT(j, '$.a;b') FROM t"] },
  { sql: 'START TRANSACTION; COMMIT;', statements: ['START TRANSACTION', 'COMMIT'] },
  { sql: 'BEGIN; SELECT 1; COMMIT;', statements: ['BEGIN', 'SELECT 1', 'COMMIT'] },
  { sql: 'SET @a = 1;', statements: ['SET @a = 1'] },
  { sql: "PREPARE s FROM 'SELECT ?';", statements: ["PREPARE s FROM 'SELECT ?'"] },
  { sql: "LOAD DATA LOCAL INFILE 'a;b.csv' INTO TABLE t;", statements: ["LOAD DATA LOCAL INFILE 'a;b.csv' INTO TABLE t"] },
  { sql: "CALL p('a;b');", statements: ["CALL p('a;b')"] },
  { sql: 'SELECT a FROM t WHERE b = "x;y" AND c = \'z;w\';', statements: ['SELECT a FROM t WHERE b = "x;y" AND c = \'z;w\''] },
  { sql: "CREATE TABLE t (a INT, b INT, CHECK (a <> ';'));", statements: ["CREATE TABLE t (a INT, b INT, CHECK (a <> ';'))"] },
  { sql: 'SELECT 1;\r\nSELECT 2;\r\n', statements: ['SELECT 1', 'SELECT 2'] },
  { sql: 'SELECT 1; /* ; */ ; /* ; */ SELECT 2;', statements: ['SELECT 1', '/* ; */', '/* ; */ SELECT 2'] },
  { sql: 'SELECT\n  a,\n  b\nFROM\n  t\nWHERE\n  c = 1;', statements: ['SELECT\n  a,\n  b\nFROM\n  t\nWHERE\n  c = 1'] },
]
