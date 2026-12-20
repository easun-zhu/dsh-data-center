/**
 * The splitter corpus (M4 round 1, D23): every boundary rule the splitter has — comments, quotes, dollar
 * quotes, q-quotes, routine bodies, the SQL*Plus `/`, CRLF, leading comments, empty chunks. Shared by the
 * snapshot test (test/shared/sql-split.test.ts) and the formatter's fidelity test (test/client/format.test.ts).
 */
export type Dialect = 'mysql' | 'postgres' | 'sqlite' | 'oracle'

/** [sql, dialect, stringEscapes?] — escapes given only where the text contains a backslash. */
export const CORPUS: readonly (readonly [string, Dialect] | readonly [string, Dialect, 'standard' | 'backslash'])[] = [
  ['SELECT 1', 'postgres'],
  ['SELECT 1;', 'postgres'],
  ['SELECT 1; ', 'postgres'],
  ['  \n  SELECT 1;\n\n  SELECT 2;\n\n  ', 'postgres'],
  ['SELECT ";" AS sep; /* note */ SELECT 2', 'postgres'],
  ['-- lead\nSELECT 1 -- trailing\n', 'postgres'],
  ['# hash comment\nSELECT 1 # tail', 'mysql'],
  ['-- not a comment in mysql\nSELECT 1', 'mysql'],
  ['-- a comment elsewhere\nSELECT 1', 'postgres'],
  ['SELECT 1 /* outer /* inner */ still comment */', 'postgres'],
  ['SELECT 1 /* not nested */ ; SELECT 2', 'mysql'],
  ['SELECT \'a\'\'b; c\'; DELETE FROM t', 'postgres'],
  ['SELECT `a;b`, `c``d` FROM t; SELECT 2', 'mysql'],
  ['SELECT "a;b" FROM t; SELECT 2', 'postgres'],
  ['SELECT $$; DELETE FROM orders; $$', 'postgres'],
  ['DO $body$ BEGIN RAISE NOTICE \'%\'; END; $body$;\nSELECT 1', 'postgres'],
  ['SELECT q\'[a;\'b;]\' FROM dual; DELETE FROM t', 'oracle'],
  ['SELECT e\'it\\\'s; ok\'; SELECT 2', 'postgres', 'standard'],
  ['SELECT \'C:\\\'; DROP TABLE t; SELECT \'a\' --\'', 'postgres', 'standard'],
  ['SELECT \'C:\\\'; DROP TABLE t; SELECT \'a\'', 'mysql', 'standard'],
  ['SELECT \'a\\\'b\'; SELECT 2', 'mysql', 'backslash'],
  ['CREATE OR REPLACE PROCEDURE p AS BEGIN DELETE FROM orders; END;', 'oracle'],
  ['CREATE OR REPLACE PROCEDURE p AS BEGIN DELETE FROM orders; END', 'oracle'],
  ['CREATE OR REPLACE PROCEDURE p AS BEGIN DELETE FROM orders; END; SELECT 1', 'oracle'],
  ['CREATE PROCEDURE p() BEGIN DELETE FROM a; END; SELECT 1', 'mysql'],
  ['CREATE TRIGGER tr AFTER INSERT ON a BEGIN DELETE FROM b; END; SELECT 2', 'sqlite'],
  ['BEGIN DELETE FROM orders; END; SELECT 1', 'oracle'],
  ['BEGIN\n  NULL;\nEND;\n/\nSELECT 2 FROM dual', 'oracle'],
  ['CREATE PROCEDURE p IS BEGIN NULL; END;\n/\nSELECT 3 FROM dual', 'oracle'],
  ['BEGIN NULL; END; / SELECT 4 FROM dual', 'oracle'],
  ['DECLARE\n  x NUMBER;\nBEGIN\n  NULL;\nEND;\n/\nSELECT 1 FROM dual;\n/\nSELECT 2 FROM dual', 'oracle'],
  ['SELECT\r\n  1;\r\nSELECT 2;\r\n', 'postgres'],
  ['SELECT (1 + (2 * 3)); SELECT 2', 'postgres'],
  ['INSERT INTO t (a, b) VALUES (1, 2), (3, 4);\nUPDATE t SET a = a + 1 WHERE b > 0;\nDELETE FROM t', 'postgres'],
  ['SELECT 1;; SELECT 2', 'postgres'],
  ['SELECT 1', 'mysql'],
  ['PRAGMA journal_mode = WAL; SELECT 1', 'sqlite'],
  ['SELECT 1 FROM t -- comment with ; inside\nWHERE x = 1; SELECT 2', 'postgres'],
  ['/* only a comment */', 'postgres'],
  ['', 'postgres'],
  ['   \n\t ', 'postgres'],
  ['SELECT * FROM orders FOR UPDATE; SELECT 2', 'postgres'],
  ['EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM orders; SELECT 3', 'postgres'],
]
