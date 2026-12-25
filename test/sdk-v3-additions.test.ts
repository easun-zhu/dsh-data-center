/**
 * SDK v3 additions (the non-breaking half of the apiVersion 3 switch): the `data` error kind and
 * `details`, shared SQLSTATE classification, IEEE specials, `.5` decimals, offset-aware
 * timestamp ordering, the profile-driven scanner upgrades, batch inserts, the sample-table
 * runners and the JSON-lines sidecar client.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  cellValueSchema, columnMetadataSchema, driverErrorSchema, fieldSpecSchema, objectInfoSchema, serverSessionSchema,
  sqlAuthoringProfileSchema, transactionStatusSchema, resultSetSchema, rowsChunkSchema, type CellValue, type DriverManifest, type SqlAuthoringProfile,
} from '@dsh-data-center/driver-sdk/wire'
import { cellMatches, compareCells, compareDecimals, isDecimalText, parseEditText, sortRows } from '@dsh-data-center/driver-sdk/cells'
import {
  DriverFault, asDriverError, buildBatchInsert, buildSimpleEdit, cellToPlainJson, classifyBySqlState,
  hasServerCode, isTruncatedCell, isDriverError, numberCell, parseJsonCell, retryableByKind, SidecarClient, SidecarReplyError,
  temporalInstant, implicitCommitFromProfile, withSqlLexicalOverrides, validateManifest, leadingKeyword, lineCommentRequiresWhitespace, literalOrUndefined,
  type DialectRuntime, type DriverSession, type EditBuildRequest, type ExecuteRequest, type ProductRuntime,
} from '@dsh-data-center/driver-sdk/runtime'
import {
  checkDiagnostics, checkErrorSamples, checkLexicalSamples, checkResultSet, checkTransactionStatus, checkOutcome,
  checkStatementInvariants, checkRowsChunk, checkBatchPlan, sqlPlaceholderTokens,
  runContractSuite, ContractViolationError, type ErrorSample,
} from '@dsh-data-center/driver-sdk/contract'
import {
  executableCommentBody, expandExecutableComments, splitSqlBoundaries, SqlBoundaryError, tokenizeSql,
} from '@dsh-data-center/driver-sdk/sql'

const here = dirname(fileURLToPath(import.meta.url))
const fixture = resolve(here, 'helpers', 'echo-sidecar.ts')

/** The text of a scalar cell (for param order assertions). */
function cellText(cell: CellValue): string {
  if (cell.kind === 'bytes') return cell.base64
  if (cell.kind === 'json') return cell.raw
  if (cell.kind === 'null' || cell.kind === 'array' || cell.kind === 'opaque') return ''
  return String(cell.value)
}

/* -------------------------------------------------------------------------- */
/* Authoring profiles for the scanner                                         */
/* -------------------------------------------------------------------------- */

const base: Omit<SqlAuthoringProfile, 'identifierQuote' | 'lineComments' | 'blockComments' | 'stringEscape' | 'statementCategories' | 'keywords' | 'literals' | 'supportsDollarQuote'> = {
  version: 2, editorLanguageId: 'plain', stringQuote: "'", extraStringQuotes: [], escapeStringPrefixes: [], lineCommentRequiresWhitespace: false,
  executableComments: [], batchTerminator: '', blockOpeners: ['BEGIN', 'CASE', 'LOOP', 'IF', 'REPEAT'],
  lockingReadPatterns: [], writingReadPatterns: [], implicitCommitKeywords: [],
}
const literals = {
  booleanLiteral: 'keywords', bytesLiteral: { kind: 'hex-string' }, arrayLiteral: 'json-text',
  timestampLiteral: 'bare', timestamptzLiteral: 'bare', intervalLiteral: 'unit-text', jsonLiteral: 'text',
} as const
const categories = { SELECT: 'read', INSERT: 'insert', CREATE: 'create' } as const
const plain: SqlAuthoringProfile = {
  ...base, identifierQuote: '"', stringEscape: 'standard', lineComments: ['--'], blockComments: [{ start: '/*', end: '*/', nested: false }],
  statementCategories: categories, keywords: ['SELECT'], literals, supportsDollarQuote: false,
}
const mysql: SqlAuthoringProfile = {
  ...base, identifierQuote: '`', stringEscape: 'backslash', extraStringQuotes: ['"'], lineComments: ['--', '#'],
  lineCommentRequiresWhitespace: true, blockComments: [{ start: '/*', end: '*/', nested: false }], executableComments: ['/*!'],
  blockOpeners: ['BEGIN', 'CASE', 'LOOP', 'IF', 'REPEAT', 'WHILE'], routineObjectKeywords: ['PROCEDURE', 'FUNCTION', 'TRIGGER'],
  lockingReadPatterns: ['\\bFOR\\s+(?:NO\\s+KEY\\s+)?UPDATE\\b'], writingReadPatterns: ['\\bINTO\\s+(?:OUTFILE|DUMPFILE)\\b'],
  implicitCommitKeywords: ['CREATE', 'ALTER', 'DROP', 'TRUNCATE'],
  statementCategories: categories, keywords: ['SELECT'], literals, supportsDollarQuote: false,
}
const postgres: SqlAuthoringProfile = {
  ...base, identifierQuote: '"', stringEscape: 'standard', escapeStringPrefixes: ['E'], lineComments: ['--'],
  blockComments: [{ start: '/*', end: '*/', nested: true }], lockingReadPatterns: ['\\bFOR\\s+(?:NO\\s+KEY\\s+)?(?:UPDATE|SHARE)\\b'],
  statementCategories: categories, keywords: ['SELECT'], literals: { ...literals, intervalLiteral: 'unit-text', timestampLiteral: 'bare', timestamptzLiteral: 'bare' }, supportsDollarQuote: true,
}
const sqlserver: SqlAuthoringProfile = {
  ...base, identifierQuote: '[', stringEscape: 'standard', lineComments: ['--'], blockComments: [{ start: '/*', end: '*/', nested: false }],
  batchTerminator: 'GO', statementCategories: categories, keywords: ['SELECT'], literals, supportsDollarQuote: false,
}
const oracle: SqlAuthoringProfile = {
  ...base, identifierQuote: '"', stringEscape: 'standard', lineComments: ['--'], blockComments: [{ start: '/*', end: '*/', nested: true }],
  batchTerminator: '/', routineObjectKeywords: ['PROCEDURE', 'FUNCTION', 'TRIGGER', 'PACKAGE', 'TYPE'],
  implicitCommitKeywords: ['CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'GRANT', 'REVOKE'],
  literals: { ...literals, timestampLiteral: 'typed', timestamptzLiteral: 'typed', intervalLiteral: 'iso-8601', bytesLiteral: { kind: 'function', name: 'HEXTORAW' } },
  statementCategories: categories, keywords: ['SELECT'], supportsQQuote: true, anonymousBlock: true, supportsDollarQuote: false,
}

const statements = (sql: string, profile: SqlAuthoringProfile): string[] => splitSqlBoundaries(sql, profile).map((range) => range.sql)

/* -------------------------------------------------------------------------- */
/* Error vocabulary                                                           */
/* -------------------------------------------------------------------------- */

test('classifyBySqlState applies the shared SQLSTATE rule with exact refinements and overrides', () => {
  assert.equal(classifyBySqlState('22P02'), 'data')
  assert.equal(classifyBySqlState('22003'), 'data')
  assert.equal(classifyBySqlState('23505'), 'constraint')
  assert.equal(classifyBySqlState('25P02'), 'data')
  assert.equal(classifyBySqlState('40001'), 'transient')
  assert.equal(classifyBySqlState('40P01'), 'transient')
  assert.equal(classifyBySqlState('42601'), 'syntax')
  assert.equal(classifyBySqlState('42P01'), 'not-found', 'undefined table is not a syntax error')
  assert.equal(classifyBySqlState('42P02'), 'not-found')
  assert.equal(classifyBySqlState('42501'), 'permission')
  assert.equal(classifyBySqlState('08006'), 'disconnect')
  assert.equal(classifyBySqlState('57P03'), 'transient', 'cannot_connect_now')
  assert.equal(classifyBySqlState('57014'), 'cancelled', 'query_canceled')
  assert.equal(classifyBySqlState('57P01'), 'disconnect', 'admin_shutdown')
  assert.equal(classifyBySqlState('53100'), 'transient')
  assert.equal(classifyBySqlState('0A000'), 'unsupported')
  assert.equal(classifyBySqlState('28P01'), 'auth')
  assert.equal(classifyBySqlState('P0001'), 'data')
  assert.equal(classifyBySqlState('XX000'), 'unknown')
  assert.equal(classifyBySqlState('ZZ999'), 'unknown')
  assert.equal(classifyBySqlState(undefined), 'unknown')
  assert.equal(classifyBySqlState(''), 'unknown')
  assert.equal(classifyBySqlState('23505', { '23505': 'syntax' }), 'syntax', 'an override wins over the shared rule')
  assert.equal(classifyBySqlState('ZZ999', {}, 'data'), 'data', 'the fallback applies to an unknown class')
})

test('hasServerCode sees numeric and string codes on native errors', () => {
  assert.equal(hasServerCode({ errno: 1054, code: 'ER_BAD_FIELD_ERROR' }), true)
  assert.equal(hasServerCode({ code: '22P02' }), true)
  assert.equal(hasServerCode(new Error('plain')), false)
  assert.equal(hasServerCode({ message: 'x', code: '' }), false, 'an empty code is no code')
  assert.equal(hasServerCode('string'), false)
})

test('DriverFault carries details through toDriverError and asDriverError; the schema accepts them', () => {
  const fault = new DriverFault('constraint', 'duplicate key value violates unique constraint "t_pkey"', {
    driverCode: '23505', sqlState: '23505', details: { constraint: 't_pkey', table: 't', column: 'id' },
  })
  assert.equal(fault.retryable, false)
  assert.deepEqual(fault.toDriverError().details, { constraint: 't_pkey', table: 't', column: 'id' })
  assert.deepEqual(driverErrorSchema.parse(fault.toDriverError()).kind, 'constraint')
  assert.equal(asDriverError({ kind: 'data', message: 'x' })?.retryable, false)
  assert.equal(retryableByKind('timeout'), true)
  assert.equal(retryableByKind('transient'), true)
  assert.equal(retryableByKind('data'), false)
  assert.equal(isDriverError({ kind: 'data', message: 'x' }), true, 'data is a known kind')
})

test('a position detail must be a positive integer', () => {
  assert.equal(driverErrorSchema.safeParse({ kind: 'syntax', message: 'x', retryable: false, details: { position: 0 } }).success, false)
  assert.equal(driverErrorSchema.safeParse({ kind: 'syntax', message: 'x', retryable: false, details: { position: 12, hint: 'h' } }).success, true)
})

/* -------------------------------------------------------------------------- */
/* Cell values                                                                */
/* -------------------------------------------------------------------------- */

test('decimal comparison, filtering and editing accept .5, 1. and -0', () => {
  assert.equal(compareCells({ kind: 'decimal', value: '.5' }, { kind: 'number', value: 0.5 }), 0)
  assert.equal(compareCells({ kind: 'decimal', value: '1.' }, { kind: 'int64', value: '1' }), 0)
  assert.equal(compareCells({ kind: 'decimal', value: '-0' }, { kind: 'int64', value: '0' }), 0)
  assert.equal(compareCells({ kind: 'decimal', value: '.25' }, { kind: 'decimal', value: '.5' }), -1)
  assert.equal(cellMatches({ kind: 'number', value: 0.5 }, '.5', 'number'), true)
  assert.equal(cellMatches({ kind: 'decimal', value: '1.5' }, '1.50', 'decimal'), true)
  assert.equal(cellMatches({ kind: 'decimal', value: '1.5' }, '1.5.2', 'decimal'), false)
  assert.equal(cellMatches({ kind: 'int64', value: '5' }, '5', 'integer'), true)
  assert.deepEqual(parseEditText('.5', { logicalType: 'decimal' }), { kind: 'decimal', value: '.5' })
})

test('float-special cells display, sort, filter and export as their names', () => {
  assert.deepEqual(numberCell(Number.NaN), { kind: 'float-special', value: 'NaN' })
  assert.deepEqual(numberCell(Number.POSITIVE_INFINITY), { kind: 'float-special', value: 'Infinity' })
  assert.deepEqual(numberCell(Number.NEGATIVE_INFINITY), { kind: 'float-special', value: '-Infinity' })
  assert.deepEqual(numberCell(1.5), { kind: 'number', value: 1.5 })
  const cells: readonly CellValue[] = [{ kind: 'float-special', value: 'NaN' }, { kind: 'float-special', value: 'Infinity' }, { kind: 'number', value: 10 }, { kind: 'float-special', value: '-Infinity' }, { kind: 'number', value: -10 }]
  const sorted = sortRows(cells.map((cell) => [cell]), 0, 'asc').map((row) => row[0])
  assert.deepEqual(sorted.map(cellText), ['-Infinity', '-10', '10', 'Infinity', 'NaN'])
  assert.equal(compareCells({ kind: 'float-special', value: 'NaN' }, { kind: 'float-special', value: 'NaN' }), 0)
  assert.equal(cellMatches({ kind: 'float-special', value: 'NaN' }, 'nan'), true)
  assert.equal(cellMatches({ kind: 'float-special', value: 'Infinity' }, '1', 'number'), false, 'a numeric filter never matches a special')
  assert.equal(cellToPlainJson({ kind: 'float-special', value: '-Infinity' }), '-Infinity')
  assert.equal(cellValueSchema.safeParse({ kind: 'float-special', value: '1' }).success, false)
})

test('truncated text/bytes and opaque LOBs are flagged', () => {
  assert.equal(isTruncatedCell({ kind: 'text', value: 'abc', truncated: true }), true)
  assert.equal(isTruncatedCell({ kind: 'text', value: 'abc' }), false)
  assert.equal(isTruncatedCell({ kind: 'bytes', base64: 'AAAA', length: 3, truncated: true }), true)
  assert.equal(isTruncatedCell({ kind: 'opaque', typeName: 'CLOB', display: '…', reason: 'lob-truncated', fullLength: 99 }), true)
  assert.equal(isTruncatedCell({ kind: 'opaque', typeName: 'XMLTYPE', display: '<x/>', reason: 'unsupported-type' }), false)
  assert.equal(cellValueSchema.safeParse({ kind: 'opaque', typeName: 'X', display: 'd', reason: 'other' }).success, false)
  assert.equal(cellValueSchema.safeParse({ kind: 'text', value: 'a', truncated: false }).success, false, 'only the literal true marks a truncation')
})

test('timestamptz ordering normalises offsets to UTC', () => {
  assert.equal(temporalInstant('2024-01-01 10:00:00+08:00'), temporalInstant('2024-01-01T02:00:00Z'))
  assert.equal(temporalInstant('2024-01-01T02:00:00.500Z'), '2024-01-01T02:00:00.500000000')
  assert.equal(temporalInstant('not a timestamp'), undefined)
  const a = { kind: 'temporal' as const, subtype: 'timestamptz' as const, value: '2024-01-01 10:00:00+08:00' }
  const b = { kind: 'temporal' as const, subtype: 'timestamptz' as const, value: '2024-01-01T02:30:00Z' }
  assert.equal(compareCells(a, b), -1, '02:00Z sorts before 02:30Z once both are UTC')
  assert.equal(compareCells(a, { kind: 'temporal', subtype: 'timestamptz', value: '2024-01-01 02:00:00Z' }), 0)
})

test('parseEditText: an empty string is a value only for text columns; JSON must parse', () => {
  assert.deepEqual(parseEditText('', { logicalType: 'text' }), { kind: 'text', value: '' })
  assert.equal(parseEditText('', { logicalType: 'integer' }), undefined)
  assert.equal(parseEditText('', { logicalType: 'json' }), undefined)
  assert.equal(parseEditText('{bad', { logicalType: 'json' }), undefined)
  assert.deepEqual(parseEditText('{"a":1}', { logicalType: 'json' }), { kind: 'json', raw: '{"a":1}' })
  assert.deepEqual(parseEditText('null', { logicalType: 'integer' }), { kind: 'null' })
})

test('json cells keep the server text: big integers never round, parsing is lazy', () => {
  const big = { kind: 'json' as const, raw: '{"id":12345678901234567890}' }
  const parsed = parseJsonCell(big)
  assert.equal(parsed.ok, true)
  if (parsed.ok) assert.notEqual(String((parsed.value as { id: unknown }).id), '12345678901234567890', 'a JSON.parse rounds; the raw text is what copy and export use')
  assert.equal(big.raw, '{"id":12345678901234567890}')
  assert.equal(parseJsonCell({ kind: 'json', raw: '{bad' }).ok, false)
  assert.deepEqual(cellToPlainJson({ kind: 'json', raw: '{bad' }), '{bad')
  assert.equal(cellMatches({ kind: 'json', raw: '{"a":1}' }, '"a"'), true)
})

/* -------------------------------------------------------------------------- */
/* Wire schemas                                                               */
/* -------------------------------------------------------------------------- */

test('object kinds are closed; columns, fields, sessions and statuses accept the v3 additions', () => {
  assert.equal(objectInfoSchema.safeParse({ name: 's', kind: 'sequence' }).success, true)
  assert.equal(objectInfoSchema.safeParse({ name: 's', kind: 'package-body' }).success, true)
  assert.equal(objectInfoSchema.safeParse({ name: 'x', kind: 'whatever' }).success, false)
  assert.equal(objectInfoSchema.safeParse({ name: 't', kind: 'table', details: { engine: 'InnoDB' } }).success, true)
  assert.equal(columnMetadataSchema.safeParse({
    name: 'c', ordinal: 0, nativeType: 'DECIMAL', logicalType: 'decimal', nullable: false, editable: true, generated: false, identity: false,
    precision: 10, scale: 2, length: 255, unsigned: true, defaultValue: '0', comment: 'money', label: 'c', source: { table: 't', column: 'c' },
  }).success, true)
  assert.equal(fieldSpecSchema.safeParse({ key: 'charset', label: 'Charset', kind: 'text', role: 'charset', sensitive: false }).success, true)
  assert.equal(fieldSpecSchema.safeParse({ key: 'tz', label: 'TZ', kind: 'text', role: 'timezone' }).success, true)
  assert.equal(fieldSpecSchema.safeParse({ key: 'vars', label: 'Vars', kind: 'keyValue', role: 'sessionVariables' }).success, true)
  assert.equal(serverSessionSchema.safeParse({ id: 7, waitEvent: 'Lock', blockedBy: [3, '4'] }).success, true)
  assert.equal(serverSessionSchema.safeParse({ id: 7, waitEvent: null }).success, true)
  assert.equal(transactionStatusSchema.safeParse({ state: 'open', aborted: true, isolation: 'serializable' }).success, true)
  assert.equal(transactionStatusSchema.safeParse({ state: 'open', aborted: 'yes' }).success, false)
  assert.equal(transactionStatusSchema.safeParse({ state: 'ended', disposition: 'error-rollback' }).success, true)
  assert.equal(transactionStatusSchema.safeParse({ state: 'ended', disposition: 'unknown' }).success, false, 'unknown needs a reason')
  assert.equal(sqlAuthoringProfileSchema.safeParse(plain).success, true)
  assert.equal(sqlAuthoringProfileSchema.safeParse({ ...plain, version: 1 }).success, false, 'version 1 profiles are refused with apiVersion 3')
  assert.equal(sqlAuthoringProfileSchema.safeParse({ ...plain, batchTerminator: undefined }).success, false)
  for (const profile of [mysql, postgres, sqlserver, oracle]) assert.equal(sqlAuthoringProfileSchema.safeParse(profile).success, true)
})

test('a status result always carries affectedRows; a rows result with hasMore needs columns', () => {
  assert.equal(resultSetSchema.safeParse({ kind: 'status', commandTag: 'INSERT', affectedRows: 3, warnings: [] }).success, true)
  assert.equal(resultSetSchema.safeParse({ kind: 'status', commandTag: 'INSERT', warnings: [] }).success, false)
  assert.equal(resultSetSchema.safeParse({ kind: 'status', commandTag: 'INSERT', affectedRows: -1, warnings: [] }).success, false)
  assert.deepEqual(checkResultSet({ kind: 'status', commandTag: 'INSERT', affectedRows: 3, warnings: [] }), [])
  assert.deepEqual(checkResultSet({ kind: 'rows', columns: [], rows: [], hasMore: true, commandTag: 'SELECT', warnings: [] }), ['result set: hasMore is true without columns'])
  assert.deepEqual(checkResultSet({ kind: 'rows', columns: [{ name: 'a', ordinal: 0, nativeType: 'INT', logicalType: 'integer', nullable: false, editable: false, generated: false, identity: false }], rows: [[{ kind: 'number', value: 1 }, { kind: 'number', value: 2 }]], hasMore: false, commandTag: 'SELECT', warnings: [] }), ['result set: row 0 has 2 cells; expected 1'])
  assert.deepEqual(checkDiagnostics([{ level: 'notice', message: 'x' }]), [])
  assert.equal(checkDiagnostics([{ level: 'verbose', message: 'x' }]).length, 1)
  assert.deepEqual(checkTransactionStatus({ state: 'none' }), [])
  assert.deepEqual(checkTransactionStatus({ state: 'ended', disposition: 'rolled-back' }), [])
  assert.equal(checkTransactionStatus({ open: false, aborted: false }).length, 1, 'the ambiguous boolean shape is rejected')
})

/* -------------------------------------------------------------------------- */
/* Scanner                                                                    */
/* -------------------------------------------------------------------------- */

test('MySQL profile: double-quoted strings, "-- " needs whitespace, executable comments stay inside, WHILE…END WHILE is one block', () => {
  assert.deepEqual(statements('SELECT "a;b" AS x; SELECT 1', mysql), ['SELECT "a;b" AS x', 'SELECT 1'])
  assert.deepEqual(statements('SELECT 5--3; SELECT 1', mysql), ['SELECT 5--3', 'SELECT 1'], '5--3 is arithmetic, not a comment')
  assert.deepEqual(statements('SELECT 1 -- comment; still comment\n; SELECT 2', mysql), ['SELECT 1 -- comment; still comment', 'SELECT 2'])
  assert.deepEqual(statements('SELECT 1 # hash; comment\n; SELECT 2', mysql), ['SELECT 1 # hash; comment', 'SELECT 2'])
  assert.deepEqual(statements('SELECT 1 /*! FOR UPDATE */; SELECT 2', mysql), ['SELECT 1 /*! FOR UPDATE */', 'SELECT 2'])
  assert.equal(executableCommentBody(mysql, '/*!50000 SELECT 1 */', 0), 'SELECT 1')
  assert.equal(executableCommentBody(plain, '/*! x */', 0), undefined)
  assert.deepEqual(statements('CREATE PROCEDURE p() BEGIN WHILE x DO SET x = x - 1; END WHILE; END; SELECT 1', mysql), ['CREATE PROCEDURE p() BEGIN WHILE x DO SET x = x - 1; END WHILE; END', 'SELECT 1'])
  assert.deepEqual(statements('SELECT 1;\n/*!40001 SET @a=1 */;\nSELECT 2', mysql), ['SELECT 1', '/*!40001 SET @a=1 */', 'SELECT 2'])
})

test('PostgreSQL profile: E-strings take backslash escapes, block comments nest, dollar quotes hold semicolons', () => {
  assert.deepEqual(statements("SELECT E'a\\'; DELETE FROM t WHERE \\'1\\'=\\'1'; SELECT 2", postgres), ["SELECT E'a\\'; DELETE FROM t WHERE \\'1\\'=\\'1'", 'SELECT 2'])
  assert.deepEqual(statements('SELECT /* outer /* inner */ still outer */ 1; SELECT 2', postgres), ['SELECT /* outer /* inner */ still outer */ 1', 'SELECT 2'])
  assert.deepEqual(statements('SELECT $$a;b$$; SELECT 2', postgres), ['SELECT $$a;b$$', 'SELECT 2'])
  assert.equal(statements('SELECT 1 -- comment; here\n; SELECT 2', postgres).length, 2, 'a plain -- is a comment for PG')
  assert.throws(() => statements('SELECT /* outer /* inner */', postgres), SqlBoundaryError, 'a nested comment left open is an error')
})

test('SQL Server profile: [bracketed;identifiers] and GO (with count) end statements', () => {
  assert.deepEqual(statements('SELECT [a;b] FROM [t]; SELECT 2', sqlserver), ['SELECT [a;b] FROM [t]', 'SELECT 2'])
  assert.deepEqual(statements('SELECT [a]]b] FROM t\nGO\nSELECT 2\nGO 5\nSELECT 3', sqlserver), ['SELECT [a]]b] FROM t', 'SELECT 2', 'SELECT 3'])
  assert.deepEqual(statements('SELECT 1\nGOES\nSELECT 2', sqlserver), ['SELECT 1\nGOES\nSELECT 2'], 'GOES is not a terminator')
  assert.deepEqual(statements('SELECT a / b FROM t; SELECT 2', sqlserver), ['SELECT a / b FROM t', 'SELECT 2'])
})

test('Oracle profile: a lone / line ends a PL/SQL block and is not part of it', () => {
  assert.deepEqual(statements('BEGIN NULL; END;\n/\nSELECT 1 FROM dual', oracle), ['BEGIN NULL; END', 'SELECT 1 FROM dual'], 'a trailing ; is never part of a statement')
  assert.deepEqual(statements("SELECT q'[a;b]' FROM dual; SELECT 2", oracle), ["SELECT q'[a;b]' FROM dual", 'SELECT 2'])
  assert.deepEqual(statements('CREATE PACKAGE BODY p AS PROCEDURE x IS BEGIN NULL; END; END;\n/\nSELECT 1', oracle), ['CREATE PACKAGE BODY p AS PROCEDURE x IS BEGIN NULL; END; END', 'SELECT 1'])
  assert.deepEqual(statements('SELECT a / b FROM dual; SELECT 2', oracle), ['SELECT a / b FROM dual', 'SELECT 2'], 'a division is not a terminator')
})

test('version 1 rules no longer exist: every profile declares its openers and terminator', () => {
  assert.deepEqual(statements('SELECT "a;b" AS x; SELECT 1', plain), ['SELECT "a;b" AS x', 'SELECT 1'], 'a double quote is an identifier here')
  assert.deepEqual(statements('SELECT /* a /* b */ 1; SELECT 2', plain), ['SELECT /* a /* b */ 1', 'SELECT 2'], 'no nesting unless declared')
  assert.deepEqual(statements('SELECT 1 WHILE x DO y; END WHILE;', plain), ['SELECT 1 WHILE x DO y', 'END WHILE'], 'WHILE is not an opener unless declared')
  const tokens = tokenizeSql(plain, 'SELECT a; GO')
  assert.equal(tokens.filter((token) => token.kind === 'semi').length, 1)
})

test('implicitCommitFromProfile follows the profile list', () => {
  const rule = implicitCommitFromProfile(mysql)
  assert.equal(rule('CREATE', ''), true)
  assert.equal(rule('SELECT', ''), false)
  assert.equal(rule('select', ''), false, 'the leading keyword arrives upper-cased')
})

test('checkLexicalSamples reports count and text differences', () => {
  assert.deepEqual(checkLexicalSamples(mysql, [{ sql: 'SELECT 1; SELECT 2', statements: ['SELECT 1', 'SELECT 2'] }]), [])
  const problems = checkLexicalSamples(mysql, [{ sql: 'SELECT "a;b"; SELECT 2', statements: ['SELECT "a', 'b"; SELECT 2'] }])
  assert.equal(problems.length, 1)
  assert.match(problems[0]!, /expected/)
  assert.equal(checkLexicalSamples(postgres, [{ sql: 'SELECT /* open', statements: [] }]).length, 1)
})

test('checkErrorSamples: kind mismatches, pinned facts, and coded failures that fall to unknown', () => {
  const classifier: ProductRuntime['classifyError'] = (error) => {
    const native = error as { errno?: number; sqlState?: string; message?: string; constraint?: string }
    if (native.errno === 1062) return new DriverFault('constraint', native.message ?? '', { driverCode: '1062', sqlState: '23000', details: { constraint: native.constraint } }).toDriverError()
    if (native.sqlState !== undefined) return { kind: classifyBySqlState(native.sqlState), sqlState: native.sqlState, message: native.message ?? '', retryable: false }
    return { kind: 'unknown', message: native.message ?? '', retryable: false }
  }
  const samples: readonly ErrorSample[] = [
    { label: 'dup', error: { errno: 1062, sqlState: '23000', message: 'dup', constraint: 't_pkey' }, kind: 'constraint', retryable: false, sqlState: '23000', details: { constraint: 't_pkey' } },
    { label: 'conv', error: { sqlState: '22P02', message: 'bad int' }, kind: 'data' },
    { label: 'plain', error: new Error('socket hang up'), kind: 'unknown' },
  ]
  assert.deepEqual(checkErrorSamples(classifier, samples), [])
  assert.deepEqual(checkErrorSamples(classifier, [{ ...samples[0]!, kind: 'data' }]), ['error samples[dup]: expected kind data, got constraint'])
  assert.deepEqual(checkErrorSamples(classifier, [{ ...samples[0]!, retryable: true }]), ['error samples[dup]: expected retryable true'])
  assert.deepEqual(checkErrorSamples(classifier, [{ ...samples[0]!, details: { table: 't' } }]), ['error samples[dup]: expected details.table "t", got undefined'])
  assert.deepEqual(checkErrorSamples(classifier, [{ label: 'coded', error: { errno: 1054, message: 'no col' }, kind: 'unknown' }]),
    ['error samples[coded]: a failure with a server code must never be unknown'])
  assert.equal(checkErrorSamples(() => { throw new Error('boom') }, [{ label: 'x', error: {}, kind: 'unknown' }]).length, 1)
  assert.equal(checkErrorSamples(() => ({ kind: 'nope' } as never), [{ label: 'x', error: {}, kind: 'unknown' }]).length, 1)
})

/* -------------------------------------------------------------------------- */
/* Edit builder                                                               */
/* -------------------------------------------------------------------------- */

const hooks: Parameters<typeof buildSimpleEdit>[1] = {
  quoteIdentifier: (name) => `"${name}"`, qualify: (ref) => `"${ref.name}"`, placeholder: (index) => `$${index}`,
  literal: (cell) => cell.kind === 'text' ? `'${cell.value}'` : cell.kind === 'opaque' ? undefined : cell.kind === 'null' ? 'NULL' : cellText(cell),
}
const columns: EditBuildRequest['columns'] = [
  { name: 'id', ordinal: 0, nativeType: 'INT', logicalType: 'integer', nullable: false, editable: true, generated: false, identity: false },
  { name: 'name', ordinal: 1, nativeType: 'TEXT', logicalType: 'text', nullable: true, editable: true, generated: false, identity: false },
  { name: 'doc', ordinal: 2, nativeType: 'XML', logicalType: 'unknown', nullable: true, editable: true, generated: false, identity: false },
]
const table = { namespace: ['public'], name: 't' }
const identity = { columns: ['id'], kind: 'primary-key' as const }

test('buildBatchInsert: one multi-row INSERT, placeholders = columns × rows, table-column order', () => {
  const request = (id: string, name: string): EditBuildRequest => ({ table, rowIdentity: identity, columns, operation: { kind: 'insert', values: { name: { kind: 'text', value: name }, id: { kind: 'int64', value: id } } } })
  const plan = buildBatchInsert([request('1', 'a'), request('2', 'b')], hooks)
  assert.equal(plan.statements.length, 1)
  const statement = plan.statements[0]!
  assert.equal(statement.sql, 'INSERT INTO "t" ("id", "name") VALUES ($1, $2), ($3, $4)')
  assert.deepEqual(statement.params.map(cellText), ['1', 'a', '2', 'b'])
  assert.equal(statement.preview, 'INSERT INTO "t" ("id", "name") VALUES (1, \'a\'), (2, \'b\')')
  assert.equal(statement.summary, 'INSERT INTO "t" (2 rows, 2 columns)')
})

test('buildBatchInsert refuses empty batches, other tables, non-inserts and ragged column sets', () => {
  const request = (name: string): EditBuildRequest => ({ table, rowIdentity: identity, columns, operation: { kind: 'insert', values: { name: { kind: 'text', value: name } } } })
  assert.throws(() => buildBatchInsert([], hooks), /at least one insert/)
  assert.throws(() => buildBatchInsert([request('a'), { ...request('b'), table: { namespace: ['public'], name: 'u' } }], hooks), /another table/)
  assert.throws(() => buildBatchInsert([request('a'), { ...request('b'), operation: { kind: 'delete', key: { id: { kind: 'int64', value: '1' } } } }], hooks), /not an insert/)
  assert.throws(() => buildBatchInsert([request('a'), { ...request('b'), operation: { kind: 'insert', values: { name: { kind: 'text', value: 'b' }, doc: { kind: 'null' } } } }], hooks), /other columns/)
})

test('expected predicates skip opaque cells; an unrenderable preview value shows its placeholder', () => {
  const plan = buildSimpleEdit({
    table, rowIdentity: identity, columns,
    operation: { kind: 'update', key: { id: { kind: 'int64', value: '1' } }, values: { name: { kind: 'text', value: 'n' } }, expected: { doc: { kind: 'opaque', typeName: 'XML', display: '<x/>' }, name: { kind: 'text', value: 'old' } } },
  }, hooks)
  const statement = plan.statements[0]!
  assert.equal(statement.sql, 'UPDATE "t" SET "name" = $1 WHERE "id" = $2 AND "name" = $3')
  assert.equal(statement.params.length, 3, 'the opaque cell binds nothing')
  const preview = buildSimpleEdit({ table, rowIdentity: identity, columns, operation: { kind: 'insert', values: { doc: { kind: 'opaque', typeName: 'XML', display: '<x/>' } } } }, hooks).statements[0]!
  assert.equal(preview.preview, 'INSERT INTO "t" ("doc") VALUES ($1)')
  assert.equal(preview.params.length, 1)
})

/* -------------------------------------------------------------------------- */
/* Sidecar client                                                             */
/* -------------------------------------------------------------------------- */

function spawnFixture(options: Partial<ConstructorParameters<typeof SidecarClient>[0]> = {}): SidecarClient {
  return new SidecarClient({ spawn: { command: process.execPath, args: ['--no-warnings', '--experimental-strip-types', fixture] }, label: 'echo sidecar', ...options })
}

test('sidecar: request/reply round trip, error replies, timeouts and id matching', async () => {
  const sidecar = spawnFixture()
  await sidecar.start()
  try {
    const echo = await sidecar.request<{ kind: string; echoed: { n: number } }>({ kind: 'echo', n: 1 })
    assert.equal(echo.kind, 'echo')
    assert.deepEqual(echo.echoed, { n: 1 }, 'the reply body is everything but id/ok')
    const [slow, fast] = await Promise.all([
      sidecar.request<{ kind: string }>({ kind: 'sleep', ms: 60 }),
      sidecar.request<{ kind: string }>({ kind: 'sleep', ms: 5 }),
    ])
    assert.deepEqual(slow, { kind: 'slept' })
    assert.deepEqual(fast, { kind: 'slept' })
    await assert.rejects(sidecar.request({ kind: 'fail' }), (error: unknown) => error instanceof SidecarReplyError && error.message === 'the sidecar refused' && error.reply.code === 'DC_FIXTURE')
    assert.equal(sidecar.dead, false, 'an error reply leaves the sidecar usable')
    await assert.rejects(sidecar.request({ kind: 'sleep', ms: 200 }, { timeoutMs: 30 }), (error: unknown) => isDriverError(error) && error.kind === 'timeout')
    assert.equal(sidecar.dead, false, 'a request timeout does not kill the process; the driver decides')
    assert.deepEqual(await sidecar.request({ kind: 'echo', n: 2 }), { kind: 'echo', echoed: { n: 2 } })
  } finally {
    await sidecar.close()
  }
  assert.equal(sidecar.dead, true)
  await assert.rejects(sidecar.request({ kind: 'echo' }), (error: unknown) => isDriverError(error) && error.kind === 'disconnect')
})

test('sidecar: a crash rejects pending requests with disconnect and notifies the session', async () => {
  const sidecar = spawnFixture()
  let notified: unknown
  sidecar.onUnexpectedExit = (fault) => { notified = fault }
  await sidecar.start()
  await assert.rejects(
    sidecar.request({ kind: 'crash' }),
    (error: unknown) => isDriverError(error) && error.kind === 'disconnect' && /exited unexpectedly \(code 7/.test(error.message),
  )
  assert.ok(isDriverError(notified) && notified.kind === 'disconnect')
  assert.equal(sidecar.dead, true)
  assert.equal(sidecar.pendingCount, 0)
})

test('sidecar: an idle sidecar exits by itself and later requests are refused', async () => {
  const sidecar = spawnFixture({ idleMs: 80 })
  await sidecar.start()
  await sidecar.request({ kind: 'echo' })
  await new Promise((resolve) => { setTimeout(resolve, 400) })
  assert.equal(sidecar.dead, true)
  assert.equal(sidecar.idleExited, true)
  assert.match(String(sidecar.failure?.message), /without a request/)
})

test('sidecar: an oversized frame is a protocol failure; a request before start is too', async () => {
  const sidecar = spawnFixture({ maxFrameBytes: 256 })
  await assert.rejects(sidecar.request({ kind: 'echo' }), (error: unknown) => isDriverError(error) && error.kind === 'protocol')
  await sidecar.start()
  await assert.rejects(sidecar.request({ kind: 'oversize', bytes: 1000 }), (error: unknown) => isDriverError(error) && error.kind === 'protocol' && /larger than 256 bytes/.test(error.message))
  assert.equal(sidecar.dead, true)
  const small = spawnFixture({ maxFrameBytes: 4096 })
  await small.start()
  try { assert.deepEqual(await small.request({ kind: 'oversize', bytes: 1000 }, { timeoutMs: 5000 }), { kind: 'oversize', filler: 'x'.repeat(1000) }) } finally { await small.close() }
})

test('sidecar: kill stops the process at once; close is idempotent', async () => {
  const sidecar = spawnFixture()
  await sidecar.start()
  const pending = sidecar.request({ kind: 'sleep', ms: 10_000 })
  // The rejection fires the moment kill() runs, so the assertion is attached first.
  const rejected = assert.rejects(pending, (error: unknown) => isDriverError(error) && error.kind === 'cancelled')
  await new Promise((resolve) => { setTimeout(resolve, 50) })
  await sidecar.kill(new DriverFault('cancelled', 'stop'))
  await rejected
  assert.equal(sidecar.dead, true)
  assert.equal(sidecar.pendingCount, 0)
  await sidecar.close()
  await sidecar.close()
  const unstarted = spawnFixture()
  await unstarted.close()
  assert.equal(unstarted.dead, true)
})

test('a dialect whose literal returns undefined is a valid DialectRuntime', () => {
  const dialect: DialectRuntime = { ...hooks, placeholder: (index) => `?${index}` }
  assert.equal(dialect.literal({ kind: 'opaque', typeName: 'X', display: 'x' }), undefined)
})

/* -------------------------------------------------------------------------- */
/* Review regressions: SQL scanner                                             */
/* -------------------------------------------------------------------------- */

test('PostgreSQL escape-string prefixes are ASCII case-insensitive; Oracle WITH local functions stay one block', () => {
  const sql = "SELECT e'a\\'; DROP TABLE victim; --'; SELECT 2"
  assert.deepEqual(statements(sql, postgres), ["SELECT e'a\\'; DROP TABLE victim; --'", 'SELECT 2'])
  assert.deepEqual(statements("SELECT E'a\\'; DROP TABLE victim; --'; SELECT 2", postgres), ["SELECT E'a\\'; DROP TABLE victim; --'", 'SELECT 2'])
  const withFunction = "WITH FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END; SELECT f FROM dual; SELECT 2 FROM dual"
  assert.deepEqual(statements(withFunction, oracle), ['WITH FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END; SELECT f FROM dual', 'SELECT 2 FROM dual'])
  assert.deepEqual(statements("WITH PROCEDURE p IS BEGIN NULL; END; SELECT 1 FROM dual", oracle), ['WITH PROCEDURE p IS BEGIN NULL; END; SELECT 1 FROM dual'])
})

test('executable comments are tokenized as code at original offsets and split fragments stay executable', () => {
  const standalone = '/*!50000 DROP TABLE victim */'
  assert.deepEqual(statements(standalone, mysql), [standalone])
  assert.deepEqual(tokenizeSql(mysql, standalone).map((token) => token.upper), ['DROP', 'TABLE', 'VICTIM'])
  assert.equal(leadingKeyword(standalone, mysql), 'DROP')
  assert.equal(leadingKeyword('/*!50000 */ SELECT 1', mysql), 'SELECT')
  assert.equal(leadingKeyword('/*!   */ SELECT 1', mysql), 'SELECT')
  const expanded = expandExecutableComments(mysql, standalone)
  assert.equal(expanded.length, standalone.length)
  assert.match(expanded, /^\s+DROP TABLE victim\s+$/)
  assert.deepEqual(statements('/*!50000 SELECT 1; SELECT 2 */;', mysql), ['/*!50000 SELECT 1 */', '/*!50000 SELECT 2 */'])
  assert.deepEqual(statements('SELECT 1 # not a comment under this test profile', mysql), ['SELECT 1 # not a comment under this test profile'])
})

test('line-comment whitespace is configurable per marker; a dynamic lexical profile changes MySQL escaping', () => {
  const markerProfile: SqlAuthoringProfile = { ...mysql, lineCommentWhitespaceMarkers: ['--'] }
  assert.deepEqual(statements("SELECT 1 # a;b'c\n; SELECT 2 -- ; still comment\n; SELECT 3", markerProfile), ["SELECT 1 # a;b'c", 'SELECT 2 -- ; still comment', 'SELECT 3'])
  assert.deepEqual(statements('SELECT 1 # ; ignore\n; SELECT 2', markerProfile), ['SELECT 1 # ; ignore', 'SELECT 2'])
  assert.equal(lineCommentRequiresWhitespace(markerProfile, '--'), true)
  assert.equal(lineCommentRequiresWhitespace(markerProfile, '#'), false)
  const payload = "SELECT 'a\\' INTO OUTFILE '/tmp/x' -- '"
  assert.equal(tokenizeSql(mysql, payload).some((token) => token.upper === 'OUTFILE'), false)
  const effective = withSqlLexicalOverrides(mysql, { stringEscape: 'standard' })
  assert.equal(tokenizeSql(effective, payload).some((token) => token.upper === 'OUTFILE'), true)
  assert.equal(tokenizeSql(mysql, payload).some((token) => token.upper === 'OUTFILE'), false, 'override is pure')
  assert.equal(mysql.stringEscape, 'backslash')
  assert.equal(sqlAuthoringProfileSchema.safeParse(markerProfile).success, true)
  assert.deepEqual(statements('SELECT 1\ngo 2\nSELECT 2', { ...sqlserver, batchTerminator: 'GO' }), ['SELECT 1', 'SELECT 2'])
  assert.deepEqual(statements('SELECT 1; -- tail\nSELECT 2 /* tail ; */;', markerProfile), ['SELECT 1', '-- tail\nSELECT 2 /* tail ; */'])
})

/* -------------------------------------------------------------------------- */
/* Review regressions: values, invariants, manifest, contract                 */
/* -------------------------------------------------------------------------- */

test('decimal comparison handles exponent-form negative zero and extreme exponents without allocation', () => {
  for (const zero of ['-0', '-0.0', '-0e1', '-0.0e2', '-0.00e3', '-000e10']) {
    assert.equal(compareDecimals(zero, '0'), 0, zero)
    assert.equal(compareCells({ kind: 'decimal', value: zero }, { kind: 'number', value: 0 }), 0, zero)
  }
  assert.equal(compareDecimals('1.2', '1.19'), 1)
  assert.equal(compareDecimals('19', '19.1'), -1)
  assert.equal(compareDecimals('-1.2', '-1.19'), -1)
  assert.equal(compareDecimals('1.2e-3', '0.0012'), 0)
  assert.equal(isDecimalText('1e1000000000'), false)
  assert.equal(parseEditText('1e1000000000', { logicalType: 'decimal' }), undefined)
  assert.equal(cellValueSchema.safeParse({ kind: 'decimal', value: '1e1000000000' }).success, false)
  assert.doesNotThrow(() => compareDecimals('1e1000000000', '1'))
  assert.equal(compareDecimals('1e1000000000', '1'), 1)
  assert.equal(compareDecimals('1e-1000000000', '0'), 1)
})

test('buildBatch skips every truncated/opaque expected value and rejects empty insert shapes', () => {
  const plan = buildSimpleEdit({
    table, rowIdentity: identity, columns,
    operation: {
      kind: 'update', key: { id: { kind: 'int64', value: '1' } }, values: { name: { kind: 'text', value: 'new' } },
      expected: { name: { kind: 'text', value: 'old', truncated: true }, doc: { kind: 'bytes', base64: 'AAAA', length: 3, truncated: true } },
    },
  }, hooks)
  assert.equal(plan.statements[0]!.sql, 'UPDATE "t" SET "name" = $1 WHERE "id" = $2')
  assert.equal(plan.statements[0]!.params.length, 2)
  assert.throws(() => buildBatchInsert([{ table, rowIdentity: identity, columns, operation: { kind: 'insert', values: {} } }], hooks), /at least one column/)
})

test('literalOrUndefined recursively turns opaque/truncated/non-finite/unrenderable cells into undefined', () => {
  const text = (value: string): string => `'${value}'`
  assert.equal(literalOrUndefined({ kind: 'text', value: 'x' }, () => text('x')), "'x'")
  assert.equal(literalOrUndefined({ kind: 'opaque', typeName: 'X', display: 'x' }, () => { throw new Error('must not run') }), undefined)
  assert.equal(literalOrUndefined({ kind: 'text', value: 'prefix', truncated: true }, () => text('prefix')), undefined)
  assert.equal(literalOrUndefined({ kind: 'array', value: [{ kind: 'number', value: 1 }, { kind: 'opaque', typeName: 'X', display: 'x' }] }, () => '[1]'), undefined)
  assert.equal(literalOrUndefined({ kind: 'number', value: Number.POSITIVE_INFINITY }, () => '1e999'), undefined)
  assert.equal(literalOrUndefined({ kind: 'int64', value: '1' }, () => { throw new RangeError('no literal') }), undefined)
  assert.equal(literalOrUndefined({ kind: 'json', raw: '{"a":1}' }, () => "'{\"a\":1}'"), "'{\"a\":1}'")
})

test('bytes length is enforced by the cell schema/outcome/contract and nested invariants; warnings are required', () => {
  const badBytes = { kind: 'bytes' as const, base64: 'AAAA', length: 999, truncated: true as const }
  assert.equal(cellValueSchema.safeParse(badBytes).success, false)
  const column = { name: 'a', ordinal: 0, nativeType: 'BLOB', logicalType: 'bytes' as const, nullable: false, editable: false, generated: false, identity: false }
  const outcome = { results: [{ kind: 'rows' as const, columns: [column], rows: [[badBytes]], hasMore: false, commandTag: 'SELECT', warnings: [] }] }
  assert.ok(checkOutcome(outcome).length > 0)
  assert.ok(checkStatementInvariants(outcome).length > 0)
  assert.equal(checkRowsChunk({ rows: [[]], hasMore: false }).length, 1, 'warnings is required')
  assert.equal(rowsChunkSchema.safeParse({ rows: [[]], hasMore: false }).success, false)
  assert.deepEqual(checkRowsChunk({ rows: [], hasMore: false, warnings: [] }), [])
  const nested = { kind: 'array' as const, value: [{ kind: 'array' as const, value: [badBytes] }] }
  const out = { results: [{ kind: 'rows' as const, columns: [], rows: [], hasMore: false, commandTag: 'SELECT', warnings: [] }], outParams: { p1: nested } }
  assert.ok(checkStatementInvariants(out).some((problem) => problem.includes('outParams.p1')))
})

test('buildBatch plan checks placeholder occurrences, numbering and parameter order', () => {
  const request = (id: string, name: string): EditBuildRequest => ({ table, rowIdentity: identity, columns, operation: { kind: 'insert', values: { name: { kind: 'text', value: name }, id: { kind: 'int64', value: id } } } })
  const requests = [request('1', 'a'), request('2', 'b'), request('3', 'c')]
  const good = buildBatchInsert(requests, hooks)
  assert.deepEqual(checkBatchPlan(good, requests), [])
  assert.deepEqual(sqlPlaceholderTokens("SELECT '$1', ? -- ?\n AND x=:2 AND y=$3 AND z='?' /* ? */"), ['?', ':2', '$3'])
  const badSql = { statements: [{ ...good.statements[0]!, sql: 'INSERT INTO "t" ("id", "name") VALUES ($1, $1), ($1, $1), ($1, $1)' }] }
  assert.ok(checkBatchPlan(badSql, requests).some((problem) => problem.includes('placeholder')))
  const wrongOrder = { statements: [{ ...good.statements[0]!, params: [...good.statements[0]!.params].reverse() }] }
  assert.ok(checkBatchPlan(wrongOrder, requests).some((problem) => problem.includes('order')))
})

test('manifest validation rejects unknown fields, unmatched namespaces, unknown limit fields and undeclared whitespace markers', () => {
  const authoring: SqlAuthoringProfile = { ...plain, lineComments: ['--', '#'], lineCommentWhitespaceMarkers: ['--'] }
  const features = {
    'query.execute': { available: true }, 'query.cancel': { available: true, limits: { mode: 'protocol' as const } },
    'transaction.managed': { available: true, limits: { isolations: ['read-committed' as const], savepoints: false, readOnlyBegin: false } },
  }
  const manifest = (patch: Record<string, unknown> = {}): DriverManifest => ({
    apiVersion: 3, id: 'probe' as never, version: '1.0.0', label: 'Probe',
    products: [{
      id: 'p' as never, label: 'P', namespaces: [{ key: 'database', label: 'DB' }],
      fields: [{ key: 'database', label: 'DB', kind: 'text', role: 'database' }], secretSlots: [], authoring, features,
      ...patch,
    }],
  })
  const known = new Set(Object.keys(features))
  assert.deepEqual(validateManifest(manifest(), known), [])
  assert.ok(validateManifest(manifest({ fields: [] }), known).some((issue) => issue.message.includes('no corresponding field')))
  assert.ok(validateManifest(manifest({ fields: [{ key: 'database', label: 'DB', kind: 'text', role: 'user' }] }), known).some((issue) => issue.message.includes('database or service')))
  assert.ok(validateManifest(manifest({ extra: true }), known).some((issue) => issue.path === 'products.0'))
  assert.ok(validateManifest(manifest({ authoring: { ...authoring, bogus: true } }), known).some((issue) => issue.path.includes('authoring')))
  assert.ok(validateManifest(manifest({ authoring: { ...authoring, lineCommentWhitespaceMarkers: ['#', 'NOPE'] } }), known).some((issue) => issue.message.includes('not declared')))
  const badLimits = { ...features, 'transaction.managed': { available: true, limits: { isolations: ['read-committed'], savepoints: false, readOnlyBegin: false, readonly: true } } }
  assert.ok(validateManifest(manifest({ features: badLimits, fields: [{ key: 'database', label: 'DB', kind: 'text', role: 'database' }] }), known).some((issue) => issue.path.includes('limits')))
  assert.ok(validateManifest(manifest({ features: { ...features, 'session.list': { available: true, limits: { nonsense: true } } } }), new Set([...known, 'session.list'])).some((issue) => issue.path.includes('limits')))
})

test('sidecar reserves id/ok and start rejects missing executables and dead instances', async () => {
  const sidecar = spawnFixture()
  await sidecar.start()
  try {
    await assert.rejects(sidecar.request({ id: 999, kind: 'echo' }), (error: unknown) => isDriverError(error) && error.driverCode === 'DC_SIDECAR_RESERVED_FIELD')
    await assert.rejects(sidecar.request({ ok: true, kind: 'echo' }), (error: unknown) => isDriverError(error) && error.driverCode === 'DC_SIDECAR_RESERVED_FIELD')
    assert.deepEqual(await sidecar.request({ kind: 'echo', n: 1 }), { kind: 'echo', echoed: { n: 1 } })
  } finally { await sidecar.close() }
  await assert.rejects(sidecar.start(), (error: unknown) => isDriverError(error) && error.kind === 'disconnect')
  const missing = new SidecarClient({ spawn: { command: 'dsh-no-such-sidecar-command-zz' }, label: 'missing' })
  await assert.rejects(missing.start(), (error: unknown) => isDriverError(error) && error.kind === 'disconnect' && error.driverCode === 'DC_SIDECAR_ERROR')
  assert.equal(missing.dead, true)
  await assert.rejects(missing.start(), (error: unknown) => isDriverError(error) && error.kind === 'disconnect')
  await missing.close()
})

test('strict contract mode exercises real cancel/warning paths and reports missing samples instead of passing them', async () => {
  const column = { name: 'n', ordinal: 0, nativeType: 'INTEGER', logicalType: 'integer' as const, nullable: false, editable: false, generated: false, identity: false }
  const features = {
    'query.execute': { available: true }, 'query.cancel': { available: true, limits: { mode: 'protocol' as const } },
    'transaction.managed': { available: true, limits: { isolations: ['read-committed' as const], savepoints: false, readOnlyBegin: false } },
  }
  const manifest: DriverManifest = {
    apiVersion: 3, id: 'sdk-probe' as never, version: '1.0.0', label: 'SDK probe',
    products: [{ id: 'sdk-probe' as never, label: 'Probe', namespaces: [], fields: [], secretSlots: [], authoring: plain, features }],
  }
  const makeSession = (): DriverSession => {
    let open = false
    let ended: 'committed' | 'rolled-back' | undefined
    let rejectActive: ((error: unknown) => void) | undefined
    const dialect: DialectRuntime = { ...hooks, qualify: (ref) => `"${ref.name}"` }
    const transaction = {
      begin: async () => { open = true; ended = undefined },
      commit: async () => { open = false; ended = 'committed'; return { commandTag: 'COMMIT' as const } },
      rollback: async () => { open = false; ended = 'rolled-back' },
      status: async () => open
        ? { state: 'open' as const, aborted: false }
        : ended === undefined ? { state: 'none' as const } : { state: 'ended' as const, disposition: ended },
    }
    return {
      dialect, authoring: plain, facets: { transaction },
      probe: async () => ({
        serverVersion: '1', facts: { readOnlyEnforcement: 'policy-only' as const, stringEscapes: 'standard' as const },
        features: {
          'query.execute': { state: 'supported' as const }, 'query.cancel': { state: 'supported' as const, limits: { mode: 'protocol' } },
          'transaction.managed': { state: 'supported' as const, limits: { isolations: ['read-committed'], savepoints: false, readOnlyBegin: false } },
        },
      }),
      execute: async (request: ExecuteRequest) => {
        if (request.sql === 'FAIL') throw new DriverFault('data', 'expected failure')
        if (request.sql === 'BLOCK') return await new Promise((_, reject) => { rejectActive = reject })
        const warnings = request.sql === 'WARN' ? [{ level: 'warning' as const, message: 'warning' }] : []
        return { results: [{ kind: 'rows' as const, columns: [column], rows: [[{ kind: 'int64' as const, value: '1' }]], hasMore: false, commandTag: 'SELECT', warnings }] }
      },
      cancel: async () => { const reject = rejectActive; rejectActive = undefined; reject?.(new DriverFault('cancelled', 'cancelled by test')) },
      close: async () => undefined,
    }
  }
  const runtime = { classifyError: (error: unknown) => ({ kind: 'unknown' as const, message: String(error), retryable: false }) }
  const contribution = { manifest, load: async () => runtime }
  const samples = {
    warning: { sql: 'WARN' }, cancel: { sql: 'BLOCK' }, failingStatement: 'FAIL', failingStatementAborts: false,
  }
  const errorSamples: readonly ErrorSample[] = [{ label: 'plain', error: new Error('plain'), kind: 'unknown' }]
  const lexicalSamples = [{ sql: 'SELECT 1; SELECT 2', statements: ['SELECT 1', 'SELECT 2'] }]
  const report = await runContractSuite(contribution as never, { connect: async () => makeSession(), samples, errorSamples, lexicalSamples, strict: true })
  assert.equal(report[0]?.features.find((feature) => feature.id === 'query.cancel')?.exercised, true)
  await assert.rejects(
    runContractSuite(contribution as never, { connect: async () => makeSession(), samples: {}, errorSamples, lexicalSamples, strict: true }),
    (error: unknown) => error instanceof ContractViolationError && error.problems.some((problem) => problem.includes('samples.cancel')) && error.problems.some((problem) => problem.includes('samples.warning')) && error.problems.some((problem) => problem.includes('samples.failingStatement')),
  )
  const legacy = await runContractSuite(contribution as never, { connect: async () => makeSession(), samples: {}, errorSamples, lexicalSamples })
  assert.equal(legacy[0]?.features.find((feature) => feature.id === 'query.execute')?.exercised, true)
})
