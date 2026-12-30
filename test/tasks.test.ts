import test from 'node:test'
import assert from 'node:assert/strict'
import type { CellValue, ColumnMetadata, LogicalType } from '@dsh-data-center/driver-sdk/wire'
import { DEFAULT_RUNTIME_CONFIG } from '../packages/data-center/src/host/config.ts'
import { createExportWriter, exportColumnNames } from '../packages/data-center/src/host/runtime/export-writer.ts'
import type { TaskArtifact } from '../packages/data-center/src/shared/types.ts'
import { createTestKernel } from './helpers/kernel.ts'

async function waitTask(env: Awaited<ReturnType<typeof createTestKernel>>, id: string) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const view = env.kernel.tasks.get(id as never).task
    if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(view.state)) return view
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('task did not finish')
}

test('export task streams from a continuation, writes an artifact, and can be downloaded and deleted', async () => {
  const env = await createTestKernel({ behavior: { rows: 12_000 } })
  try {
    const saved = await env.kernel.connectionService.save({ name: '导出库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const started = await env.kernel.tasks.startExport({ target: { connectionId: saved.id }, sql: 'SELECT MANY', format: 'csv', filename: 'numbers.csv' })
    assert.equal(started.state === 'queued' || started.state === 'running', true)
    const done = await waitTask(env, started.id)
    assert.equal(done.state, 'succeeded')
    assert.equal(done.counters.rows, 12_000)
    const artifacts = env.kernel.tasks.artifacts(started.id)
    assert.equal(artifacts.length, 1)
    const artifact = artifacts[0]!
    assert.equal(artifact.filename, 'numbers.csv')
    assert.equal(artifact.state, 'ready')
    assert.ok(artifact.bytes > 0)
    let text = ''
    const controller = new AbortController()
    const owner = { kind: 'user', id: 'local' } as const
    await assert.rejects(() => (async () => { for await (const _ of env.kernel.tasks.download({ artifactId: artifact.id }, { kind: 'user', id: 'someone-else' }, controller.signal)) { /* empty */ } })(), (error: { code?: string }) => error.code === 'database/permission-denied', 'another owner cannot download the artifact')
    for await (const chunk of env.kernel.tasks.download({ artifactId: artifact.id }, owner, controller.signal)) {
      text += Buffer.from(chunk.base64, 'base64').toString('utf8')
    }
    const lines = text.split('\r\n')
    // CSV carries a UTF-8 BOM and CRLF line endings: Excel on Windows reads it as UTF-8.
    assert.equal(lines.length, 12_002)
    assert.equal(lines[0], '\uFEFFn')
    assert.equal(lines.at(-2), '11999')
    assert.equal(lines.at(-1), '')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)

    await env.kernel.tasks.deleteArtifact(artifact.id)
    assert.equal(env.kernel.tasks.artifacts(started.id).length, 0)
    await assert.rejects(() => (async () => { for await (const _ of env.kernel.tasks.download({ artifactId: artifact.id }, owner, controller.signal)) { /* empty */ } })(), (error: { code?: string }) => error.code === 'database/artifact-not-found')
  } finally { await env.close() }
})

async function downloadText(env: Awaited<ReturnType<typeof createTestKernel>>, artifact: TaskArtifact): Promise<string> {
  let text = ''
  for await (const chunk of env.kernel.tasks.download({ artifactId: artifact.id }, { kind: 'user', id: 'local' }, new AbortController().signal)) text += Buffer.from(chunk.base64, 'base64').toString('utf8')
  return text
}

test('export formats: json array, grouped INSERT statements through the dialect literal, and insert needs a table', async () => {
  const env = await createTestKernel({ behavior: { rows: 5 } })
  try {
    const saved = await env.kernel.connectionService.save({ name: '导出库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id }
    await assert.rejects(() => env.kernel.tasks.startExport({ target, sql: 'SELECT MANY', format: 'insert' }), (error: { code?: string }) => error.code === 'database/bad-request')

    const json = await env.kernel.tasks.startExport({ target, sql: 'SELECT MANY', format: 'json' })
    assert.equal((await waitTask(env, json.id)).state, 'succeeded')
    const jsonArtifact = env.kernel.tasks.artifacts(json.id)[0]!
    assert.equal(jsonArtifact.mime, 'application/json;charset=utf-8')
    assert.ok(jsonArtifact.filename.endsWith('.json'))
    const parsed = JSON.parse(await downloadText(env, jsonArtifact)) as { n: { kind: string; value: string } }[]
    assert.equal(parsed.length, 5)
    assert.deepEqual(parsed[0], { n: '0' }, 'plain values; int64 stays a string so no precision is lost')
    assert.match(await downloadText(env, jsonArtifact), /^\[\n  \{\n    "n": "0"\n  \},\n  \{\n    "n": "1"\n  \}/)

    const insert = await env.kernel.tasks.startExport({ target, sql: 'SELECT MANY', format: 'insert', table: 'nums', rowsPerInsert: 3 })
    assert.equal((await waitTask(env, insert.id)).state, 'succeeded')
    const sql = await downloadText(env, env.kernel.tasks.artifacts(insert.id)[0]!)
    assert.equal(sql, '-- 3 row(s) per statement\nINSERT INTO nums ("n") VALUES\n(0),\n(1),\n(2);\nINSERT INTO nums ("n") VALUES\n(3),\n(4);\n')

    const qualified = await env.kernel.tasks.startExport({ target, sql: 'SELECT ONE', format: 'insert', table: 'shop.app.items' })
    assert.equal((await waitTask(env, qualified.id)).state, 'succeeded')
    const qualifiedSql = await downloadText(env, env.kernel.tasks.artifacts(qualified.id)[0]!)
    assert.equal(qualifiedSql, '-- 100 row(s) per statement\nINSERT INTO shop.app.items ("n") VALUES\n(0);\n')
  } finally { await env.close() }
})

test('INSERT export rejects empty table identifier parts before writing rows', () => {
  const dialect = { quoteIdentifier: (name: string) => `"${name}"`, literal: () => '0' }
  for (const table of ['app..items', '.items', 'app.', 'app. .items']) {
    assert.throws(
      () => createExportWriter('insert', dialect, { table }).head([]),
      (error: { code?: string }) => error.code === 'database/bad-request',
      table,
    )
  }
})

test('INSERT export uses the session authoring facts for minimal, dialect-correct identifier quotes', () => {
  const writerFor = (identifierStyle: { readonly identifierQuote: '"' | '`'; readonly identifierFolding: 'upper' | 'lower' | 'case-insensitive'; readonly keywords: readonly string[] }, table: string, names: readonly string[]) => {
    const writer = createExportWriter('insert', {
      quoteIdentifier: (name) => identifierStyle.identifierQuote === '`' ? `\`${name}\`` : `"${name}"`,
      literal: () => '0',
      identifierStyle,
    }, { table })
    const columns = names.map((name, ordinal): ColumnMetadata => ({
      name, ordinal, nativeType: 'TEXT', logicalType: 'text', nullable: true, editable: false, generated: false, identity: false,
    }))
    return writer.head(columns) + writer.row(columns.map(() => ({ kind: 'null' as const })), columns, 0) + writer.tail(1)
  }
  assert.equal(
    writerFor({ identifierQuote: '"', identifierFolding: 'upper', keywords: ['ORDER'] }, 'gaps.t_order', ['ID', 'NAME', 'ORDER']),
    '-- 100 row(s) per statement\nINSERT INTO gaps.t_order (ID, NAME, "ORDER") VALUES\n(NULL, NULL, NULL);\n',
  )
  assert.equal(
    writerFor({ identifierQuote: '"', identifierFolding: 'upper', keywords: ['ORDER'] }, '"Mixed"."Order.Table"', ['ID']),
    '-- 100 row(s) per statement\nINSERT INTO "Mixed"."Order.Table" (ID) VALUES\n(NULL);\n',
  )
  assert.equal(
    writerFor({ identifierQuote: '"', identifierFolding: 'lower', keywords: ['ORDER'] }, 'public.users', ['id', 'Mixed']),
    '-- 100 row(s) per statement\nINSERT INTO public.users (id, "Mixed") VALUES\n(NULL, NULL);\n',
  )
  assert.equal(
    writerFor({ identifierQuote: '`', identifierFolding: 'case-insensitive', keywords: ['ORDER'] }, 'shop.order', ['id', 'ORDER']),
    '-- 100 row(s) per statement\nINSERT INTO shop.`order` (id, `ORDER`) VALUES\n(NULL, NULL);\n',
  )
})

test('export formats: markdown, HTML and XML stream the same rows as text artifacts', async () => {
  const env = await createTestKernel({ behavior: { rows: 3 } })
  try {
    const saved = await env.kernel.connectionService.save({ name: '导出库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id }
    const exportText = async (format: 'markdown' | 'html' | 'xml'): Promise<string> => {
      const task = await env.kernel.tasks.startExport({ target, sql: 'SELECT MANY', format })
      assert.equal((await waitTask(env, task.id)).state, 'succeeded', format)
      const artifact = env.kernel.tasks.artifacts(task.id)[0]!
      assert.equal(artifact.mime, { markdown: 'text/markdown;charset=utf-8', html: 'text/html;charset=utf-8', xml: 'application/xml;charset=utf-8' }[format])
      assert.ok(artifact.filename.endsWith(`.${{ markdown: 'md', html: 'html', xml: 'xml' }[format]}`))
      return downloadText(env, artifact)
    }
    assert.equal(await exportText('markdown'), '| n |\n| --- |\n| 0 |\n| 1 |\n| 2 |\n')
    const html = await exportText('html')
    assert.ok(html.startsWith('<!DOCTYPE html>\n<html lang="en">\n<head>'), html.slice(0, 80))
    assert.ok(html.includes('<caption>SELECT MANY · '), 'the caption names the exported statement')
    assert.ok(html.includes('<th scope="col">n <small>INTEGER</small></th>'))
    assert.equal(html.match(/^  <tr>/gm)?.length, 4, 'one header row plus three data rows')
    assert.ok(html.endsWith('  <tr><td>2</td></tr>\n</tbody></table></body></html>\n'))
    const xml = await exportText('xml')
    assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<result columns="1">\n  <column name="n" type="INTEGER"/>\n  <row>\n    <cell type="string">0</cell>\n'))
    assert.equal(xml.match(/<cell type="string">/g)?.length, 3)
    assert.ok(xml.endsWith('    <cell type="string">2</cell>\n  </row>\n</result>\n'))
  } finally { await env.close() }
})

test('markdown / HTML / XML writers escape markup and keep typed cells', () => {
  const column = (name: string, nativeType: string, logicalType: LogicalType, ordinal: number): ColumnMetadata =>
    ({ name, ordinal, nativeType, logicalType, nullable: true, editable: false, generated: false, identity: false })
  const columns = [column('a|b', 'INTEGER', 'integer', 0), column('c<d>&"e"', 'TEXT', 'text', 1), column('f', 'BOOLEAN', 'bool', 2), column('g', 'REAL', 'number', 3), column('h', 'TEXT', 'text', 4)]
  const rows: readonly (readonly CellValue[])[] = [[{ kind: 'number', value: 1.5 }, { kind: 'text', value: 'x<y>&"|"\n' }, { kind: 'bool', value: true }, { kind: 'null' }]]
  const write = (format: 'markdown' | 'html' | 'xml'): string => {
    const writer = createExportWriter(format, { quoteIdentifier: (name) => `"${name}"`, literal: () => '0' }, { statement: 'SELECT 1\n-- more', now: new Date(0) })
    return writer.head(columns) + writer.row(rows[0]!, columns, 0) + writer.tail(1)
  }
  // A short row reads its missing cells as NULL; markdown escapes pipes and turns line breaks into <br>.
  assert.equal(write('markdown'), '| a\\|b | c<d>&"e" | f | g | h |\n| --- | --- | --- | --- | --- |\n| 1.5 | x<y>&"\\|"<br> | true |  |  |\n')
  const html = write('html')
  assert.ok(html.includes('<caption>SELECT 1 · 1970-01-01T00:00:00.000Z</caption>'), 'the first statement line captions the table')
  assert.ok(html.includes('<th scope="col">c&lt;d&gt;&amp;&quot;e&quot; <small>TEXT</small></th>'))
  assert.ok(html.includes('<td class="dc-num">1.5</td><td>x&lt;y&gt;&amp;&quot;|&quot;\n</td><td>true</td><td class="dc-null" title="NULL"></td>'))
  const xml = write('xml')
  assert.ok(xml.includes('<result columns="5">'))
  assert.ok(xml.includes('  <column name="c&lt;d&gt;&amp;&quot;e&quot;" type="TEXT"/>'))
  assert.ok(xml.includes('    <cell type="number">1.5</cell>\n    <cell type="string">x&lt;y&gt;&amp;&quot;|&quot;\n</cell>\n    <cell type="boolean">true</cell>\n    <cell null="true"/>\n    <cell null="true"/>'))
})

test('an INSERT export with an empty table part fails the task and releases its slot', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '导出库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const started = await env.kernel.tasks.startExport({ target: { connectionId: saved.id }, sql: 'SELECT ONE', format: 'insert', table: 'app..items' })
    const done = await waitTask(env, started.id)
    assert.equal(done.state, 'failed')
    assert.equal(done.error?.code, 'database/bad-request')
    assert.equal(env.kernel.taskCenter.activeCount(), 0)
    assert.equal(env.kernel.taskCenter.counters().failed, 1)
  } finally { await env.close() }
})

test('export rejects non-read statements before creating a task', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '导出库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    await assert.rejects(() => env.kernel.tasks.startExport({ target: { connectionId: saved.id }, sql: 'DELETE FROM t', format: 'csv' }), (error: { code?: string }) => error.code === 'database/permission-denied')
    assert.equal(env.kernel.tasks.list().tasks.length, 0)
  } finally { await env.close() }
})

const SHAPED_COLUMNS: ColumnMetadata[] = [
  { name: 'id', ordinal: 0, nativeType: 'INTEGER', logicalType: 'integer', nullable: false, editable: false, generated: false, identity: false },
  { name: 'id', ordinal: 1, nativeType: 'INTEGER', logicalType: 'integer', nullable: false, editable: false, generated: false, identity: false },
  { name: 'id_2', ordinal: 2, nativeType: 'INTEGER', logicalType: 'integer', nullable: false, editable: false, generated: false, identity: false },
  { name: 'doc', ordinal: 3, nativeType: 'JSONB', logicalType: 'json', nullable: true, editable: false, generated: false, identity: false },
  { name: 'note', ordinal: 4, nativeType: 'TEXT', logicalType: 'text', nullable: true, editable: false, generated: false, identity: false },
  { name: 'flag', ordinal: 5, nativeType: 'BOOLEAN', logicalType: 'bool', nullable: true, editable: false, generated: false, identity: false },
]
const SHAPED_ROW: CellValue[] = [
  { kind: 'int64', value: '1' }, { kind: 'int64', value: '2' }, { kind: 'int64', value: '3' },
  { kind: 'json', raw: '{"big":12345678901234567890,"small":1.50,"list":[1,2]}' },
  { kind: 'text', value: '=SUM(A1:A9)' }, { kind: 'null' },
]
const QUOTING_DIALECT = {
  quoteIdentifier: (name: string) => `"${name}"`,
  literal: (cell: CellValue) => cell.kind === 'null' ? 'NULL' : cell.kind === 'json' ? `'${cell.raw}'` : cell.kind === 'text' ? `'${cell.value}'` : String((cell as { value: string | number }).value),
}

test('JSON / JSONL exports embed JSON cells as the server text (big integers stay exact) and make repeated column names unique', () => {
  const row = [SHAPED_ROW]
  const jsonl = createExportWriter('jsonl', QUOTING_DIALECT)
  assert.equal(jsonl.head(SHAPED_COLUMNS) + jsonl.row(row[0]!, SHAPED_COLUMNS, 0) + jsonl.tail(1),
    '{"id":"1","id_3":"2","id_2":"3","doc":{"big":12345678901234567890,"small":1.50,"list":[1,2]},"note":"=SUM(A1:A9)","flag":null}\n')
  assert.equal(String((JSON.parse(jsonl.row(row[0]!, SHAPED_COLUMNS, 0)) as { doc: { big: number } }).doc.big), '12345678901234567000',
    'a JSON.parse of the same text rounds the integer: only the verbatim text keeps it exact')
  const json = createExportWriter('json', QUOTING_DIALECT)
  assert.equal(json.head(SHAPED_COLUMNS) + json.row(row[0]!, SHAPED_COLUMNS, 0) + json.tail(1),
    '[\n  {\n    "id": "1",\n    "id_3": "2",\n    "id_2": "3",\n    "doc": {"big":12345678901234567890,"small":1.50,"list":[1,2]},\n    "note": "=SUM(A1:A9)",\n    "flag": null\n  }\n]\n')
  // JSON text that is not a JSON value is kept as a string, never emitted as a bare fragment.
  const broken: CellValue[] = [{ kind: 'json', raw: '{not json' }]
  const brokenColumns: ColumnMetadata[] = [SHAPED_COLUMNS[3]!]
  assert.equal(jsonl.row(broken, brokenColumns, 0), '{"doc":"{not json"}\n')
})

test('CSV export guards formula-like text with a leading apostrophe, leaves plain numbers alone, and spells NULL as configured', () => {
  const row: CellValue[] = [
    { kind: 'int64', value: '-5' }, { kind: 'number', value: -1.5 }, { kind: 'decimal', value: '-2.5' },
    { kind: 'text', value: '=1+1' }, { kind: 'text', value: '@cmd' }, { kind: 'text', value: '\t=1' }, { kind: 'text', value: '\r=1' },
    { kind: 'text', value: '-5' }, { kind: 'text', value: '+5' }, { kind: 'text', value: '-1+1' }, { kind: 'text', value: '-abc' }, { kind: 'text', value: '+SUM(A1)' },
    { kind: 'null' }, { kind: 'bool', value: true }, { kind: 'temporal', subtype: 'date', value: '2024-01-01' }, { kind: 'float-special', value: '-Infinity' },
  ]
  const columns: ColumnMetadata[] = row.map((_cell, index) => ({ name: `c${String(index)}`, ordinal: index, nativeType: 'TEXT', logicalType: 'text', nullable: true, editable: false, generated: false, identity: false }))
  // Numeric cells (int64, number, decimal, specials) are never touched; text starting with `=`, `@`,
  // tab or CR always is; `+` / `-` only when the whole cell is not a plain number (`-1+1` is a formula).
  assert.equal(createExportWriter('csv', QUOTING_DIALECT, { csvFormulaGuard: true, csvNullText: 'NULL' }).row(row, columns, 0),
    "-5,-1.5,-2.5,'=1+1,'@cmd,'\t=1,\"'\r=1\",-5,+5,'-1+1,'-abc,'+SUM(A1),NULL,true,2024-01-01,-Infinity\r\n")
  assert.equal(createExportWriter('csv', QUOTING_DIALECT, { csvFormulaGuard: false }).row(row, columns, 0),
    '-5,-1.5,-2.5,=1+1,@cmd,\t=1,"\r=1",-5,+5,-1+1,-abc,+SUM(A1),,true,2024-01-01,-Infinity\r\n', 'the switch off writes text verbatim and the default NULL text keeps an empty cell')
  // Repeated names take the smallest unused suffix without renaming a later original `id_2`.
  assert.equal(createExportWriter('csv', QUOTING_DIALECT).head(SHAPED_COLUMNS), '\uFEFFid,id_3,id_2,doc,note,flag\r\n')
  assert.deepEqual(exportColumnNames([...SHAPED_COLUMNS, { ...SHAPED_COLUMNS[0]!, name: 'id_2' }].slice(0, 3)),
    ['id', 'id_3', 'id_2'], 'all original names are reserved before suffixes are allocated')
  assert.deepEqual(exportColumnNames(['id', 'id_2', 'id'].map((name, ordinal) => ({ ...SHAPED_COLUMNS[0]!, name, ordinal }))),
    ['id', 'id_2', 'id_3'], 'a later duplicate skips originals and names already allocated')
  assert.equal(createExportWriter('csv', QUOTING_DIALECT).row([{ kind: 'text', value: 'a,b"c' }], [SHAPED_COLUMNS[4]!], 0), '"a,b""c"\r\n')
})

test('CSV formula guard covers headers, leading whitespace/newlines, and the configured NULL marker', () => {
  const column = (name: string): ColumnMetadata => ({ ...SHAPED_COLUMNS[4]!, name })
  const csv = createExportWriter('csv', QUOTING_DIALECT, { csvFormulaGuard: true, csvNullText: 'NULL' })
  assert.equal(csv.head([column(' =HYPERLINK("http://example.invalid")'), column('plain')]),
    '\uFEFF"\' =HYPERLINK(""http://example.invalid"")",plain\r\n',
    'a formula-looking header is neutralised even with ignored leading whitespace')
  const columns = ['a', 'b', 'c', 'd'].map(column)
  assert.equal(csv.row([
    { kind: 'text', value: '   =1+1' }, { kind: 'text', value: '\n=1' },
    { kind: 'text', value: '\tplain' }, { kind: 'text', value: ' +SUM(A1)' },
  ], columns, 0), '\'   =1+1,"\'\n=1",\'\tplain,\' +SUM(A1)\r\n')
  assert.equal(csv.row([{ kind: 'text', value: '- 5' }, { kind: 'text', value: '  -5' }, { kind: 'null' }, { kind: 'text', value: 'ok' }], columns, 0),
    '\'- 5,  -5,NULL,ok\r\n', 'a whitespace-text value is guarded, a whitespace-padded plain number is not a formula')

  const marker = createExportWriter('csv', QUOTING_DIALECT, { csvFormulaGuard: true, csvNullText: '=NULL' })
  assert.equal(marker.head(columns), '\uFEFFa,b,c,d\r\n')
  assert.equal(marker.row([
    { kind: 'null' }, { kind: 'text', value: '=NULL' },
    { kind: 'text', value: "'=NULL" }, { kind: 'text', value: '\\=NULL' },
  ], columns, 0), "'=NULL,\\=NULL,\\'=NULL,\\\\=NULL\r\n",
  'guarded NULL marker and literal lookalikes stay distinct')
})

test('a non-empty CSV NULL marker is reversible for literal text; CSV quoting still applies when the guard is off', () => {
  const column = (name: string): ColumnMetadata => ({ ...SHAPED_COLUMNS[4]!, name })
  const columns = ['a', 'b', 'c', 'd'].map(column)
  const csv = createExportWriter('csv', QUOTING_DIALECT, { csvFormulaGuard: true, csvNullText: 'NULL' })
  const raw = csv.row([
    { kind: 'null' }, { kind: 'text', value: 'NULL' }, { kind: 'text', value: '\\NULL' }, { kind: 'text', value: 'a,b"c' },
  ], columns, 0)
  assert.equal(raw, 'NULL,\\NULL,\\\\NULL,"a,b""c"\r\n')
  const parsed = raw.slice(0, -2).match(/(?:^|,)(?:"(?:[^"]|"")*"|[^,]*)/g)!.map((part) => part.replace(/^,/, ''))
  const unquote = (cell: string): string => cell.startsWith('"') ? cell.slice(1, -1).replaceAll('""', '"') : cell
  assert.deepEqual(parsed.map(unquote).map((cell) => cell === 'NULL' ? null : cell.startsWith('\\') ? cell.slice(1) : cell),
    [null, 'NULL', '\\NULL', 'a,b"c'], 'one leading backslash reverses the literal escape after CSV parsing')
  const unguarded = createExportWriter('csv', QUOTING_DIALECT, { csvFormulaGuard: false, csvNullText: 'NULL' })
  assert.equal(unguarded.row([{ kind: 'text', value: '=1+1' }, { kind: 'null' }, { kind: 'text', value: 'NULL' }, { kind: 'text', value: 'a,b' }], columns, 0),
    '=1+1,NULL,\\NULL,"a,b"\r\n', 'turning the formula guard off retains CSV quoting and NULL disambiguation')
})

test('Markdown and INSERT exports share the unique names and the NULL text; INSERT keeps the dialect literal', () => {
  const markdown = createExportWriter('markdown', QUOTING_DIALECT, { csvNullText: '∅' })
  assert.equal(markdown.head(SHAPED_COLUMNS), '| id | id_3 | id_2 | doc | note | flag |\n| --- | --- | --- | --- | --- | --- |\n')
  assert.equal(markdown.row([SHAPED_ROW[0]!, { kind: 'null' }, SHAPED_ROW[2]!, SHAPED_ROW[3]!, SHAPED_ROW[4]!, { kind: 'null' }], SHAPED_COLUMNS, 0),
    '| 1 | ∅ | 3 | {"big":12345678901234567890,"small":1.50,"list":[1,2]} | =SUM(A1:A9) | ∅ |\n')
  const insert = createExportWriter('insert', QUOTING_DIALECT, { table: 't', rowsPerInsert: 10 })
  assert.equal(insert.head(SHAPED_COLUMNS) + insert.row(SHAPED_ROW, SHAPED_COLUMNS, 0) + insert.tail(1),
    '-- 10 row(s) per statement\nINSERT INTO "t" ("id", "id_3", "id_2", "doc", "note", "flag") VALUES\n(1, 2, 3, \'{"big":12345678901234567890,"small":1.50,"list":[1,2]}\', \'=SUM(A1:A9)\', NULL);\n')
})

test('INSERT treats a throwing literal as unrenderable, counts it, and pads a short row with NULL', () => {
  const column = (name: string, ordinal: number): ColumnMetadata => ({ name, ordinal, nativeType: 'TEXT', logicalType: 'text', nullable: true, editable: false, generated: false, identity: false })
  const columns = [column('a', 0), column('b', 1), column('c', 2)]
  const dialect = {
    quoteIdentifier: (name: string) => `"${name}"`,
    literal: (cell: CellValue): string => {
      if (cell.kind === 'text' && cell.value === 'boom') throw new Error('value has no SQL literal')
      return QUOTING_DIALECT.literal(cell)
    },
  }
  const insert = createExportWriter('insert', dialect, { table: 't' })
  const text = insert.head(columns) + insert.row([{ kind: 'text', value: 'boom' }, { kind: 'text', value: 'ok' }], columns, 0) + insert.tail(1)
  assert.equal(text, '-- 100 row(s) per statement\nINSERT INTO "t" ("a", "b", "c") VALUES\n(NULL, \'ok\', NULL);\n-- a: 1 value(s) had no literal form and were written as NULL\n')
  assert.deepEqual(insert.notes?.(), ['column "a": 1 value(s) had no literal form and were written as NULL'])
})

test('INSERT writer reports every column that had values without a literal form through notes(); other formats have none', () => {
  const column = (name: string, ordinal: number): ColumnMetadata => ({ name, ordinal, nativeType: 'TEXT', logicalType: 'text', nullable: true, editable: false, generated: false, identity: false })
  const columns = [column('id', 0), column('c', 1), column('c', 2), column('d', 3)]
  // `c` repeats, so the exported names are `c` and `c_2`; only the second one and `d` are opaque.
  const opaque = (display: string): CellValue => ({ kind: 'opaque', typeName: 'XML', display })
  const rows: CellValue[][] = [
    [{ kind: 'int64', value: '1' }, { kind: 'text', value: 'ok' }, opaque('<a/>'), { kind: 'null' }],
    [{ kind: 'int64', value: '2' }, { kind: 'null' }, opaque('<b/>'), opaque('<c/>')],
  ]
  const dialect = { quoteIdentifier: (name: string) => `"${name}"`, literal: (cell: CellValue) => cell.kind === 'opaque' ? undefined : QUOTING_DIALECT.literal(cell) }
  const insert = createExportWriter('insert', dialect, { table: 't' })
  assert.deepEqual(insert.notes?.(), [], 'nothing was rendered as NULL before the first row')
  const text = insert.head(columns) + rows.map((row, index) => insert.row(row, columns, index)).join('') + insert.tail(rows.length)
  assert.equal(text, '-- 100 row(s) per statement\nINSERT INTO "t" ("id", "c", "c_2", "d") VALUES\n(1, \'ok\', NULL, NULL),\n(2, NULL, NULL, NULL);\n-- c_2: 2 value(s) had no literal form and were written as NULL\n-- d: 1 value(s) had no literal form and were written as NULL\n')
  assert.deepEqual(insert.notes?.(), [
    'column "c_2": 2 value(s) had no literal form and were written as NULL',
    'column "d": 1 value(s) had no literal form and were written as NULL',
  ], 'one line per affected column, in first-seen order, with the exported (unique) name')
  const clean = createExportWriter('insert', QUOTING_DIALECT, { table: 't' })
  clean.row(SHAPED_ROW, SHAPED_COLUMNS, 0)
  assert.deepEqual(clean.notes?.(), [], 'a dialect that renders every value leaves no note')
  for (const format of ['csv', 'json', 'jsonl', 'markdown', 'html', 'xml'] as const) {
    assert.equal(createExportWriter(format, QUOTING_DIALECT).notes, undefined, `${format} never substitutes values`)
  }
})

test('an INSERT export logs one warning per column written as NULL and counts the columns in its message', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '导出库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id }
    const started = await env.kernel.tasks.startExport({ target, sql: 'SELECT OPAQUE', format: 'insert', table: 'docs' })
    const done = await waitTask(env, started.id)
    assert.equal(done.state, 'succeeded')
    assert.equal(done.message, 'Exported 2 rows; 1 column(s) had values written as NULL')
    const status = env.kernel.tasks.get(started.id as never)
    const types = status.events.map((event) => event.type)
    assert.ok(types.indexOf('task/artifact') < types.indexOf('task/log'), 'artifact first, then the warnings')
    assert.equal(types.at(-1), 'task/terminal', 'the terminal event still closes the log')
    const logs = status.events.filter((event) => event.type === 'task/log')
    assert.deepEqual(logs.map((event) => event.type === 'task/log' ? [event.level, event.text] : undefined), [
      ['warn', 'column "doc": 2 value(s) had no literal form and were written as NULL'],
    ])
    assert.equal(await downloadText(env, env.kernel.tasks.artifacts(started.id)[0]!),
      '-- 100 row(s) per statement\nINSERT INTO docs ("id", "doc") VALUES\n(1, NULL),\n(2, NULL);\n-- doc: 2 value(s) had no literal form and were written as NULL\n')
  } finally { await env.close() }
})

test('an INSERT export whose dialect renders every value keeps its message and logs no warning', async () => {
  const env = await createTestKernel({ behavior: { rows: 5 } })
  try {
    const saved = await env.kernel.connectionService.save({ name: '导出库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const started = await env.kernel.tasks.startExport({ target: { connectionId: saved.id }, sql: 'SELECT MANY', format: 'insert', table: 'nums' })
    const done = await waitTask(env, started.id)
    assert.equal(done.state, 'succeeded')
    assert.equal(done.message, 'Exported 5 rows')
    const events = env.kernel.tasks.get(started.id as never).events
    assert.equal(events.some((event) => event.type === 'task/log'), false)
    assert.equal(await downloadText(env, env.kernel.tasks.artifacts(started.id)[0]!), '-- 100 row(s) per statement\nINSERT INTO nums ("n") VALUES\n(0),\n(1),\n(2),\n(3),\n(4);\n')
  } finally { await env.close() }
})

test('export settings come from the deployment config: CSV formula guard and NULL text reach the artifact; a multi-result statement is reported', async () => {
  const env = await createTestKernel({ config: { ...DEFAULT_RUNTIME_CONFIG, exports: { csvFormulaGuard: true, csvNullText: 'NULL' } } })
  try {
    const saved = await env.kernel.connectionService.save({ name: '导出形状', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id }
    const csv = await env.kernel.tasks.startExport({ target, sql: 'SELECT CELLS', format: 'csv' })
    const done = await waitTask(env, csv.id)
    assert.equal(done.state, 'succeeded')
    const text = await downloadText(env, env.kernel.tasks.artifacts(csv.id)[0]!)
    assert.equal(text,
      '\uFEFFid,id_2,doc,note,flag\r\n1,10,"{""big"":12345678901234567890,""i"":1}",-5,NULL\r\n2,20,"{""big"":12345678901234567890,""i"":2}",\'=SUM(A1:A9),NULL\r\n',
      'the JSON text is quoted like any CSV cell (its quotes doubled), the formula-like text gets its apostrophe, NULL reads as configured')

    const multi = await env.kernel.tasks.startExport({ target, sql: 'SELECT MULTISETS', format: 'jsonl' })
    const multiDone = await waitTask(env, multi.id)
    assert.equal(multiDone.state, 'succeeded')
    assert.equal(multiDone.message, 'Exported 2 rows (the statement returned 2 result sets; only the first was exported)')
    assert.equal(await downloadText(env, env.kernel.tasks.artifacts(multi.id)[0]!), '{"a":"1"}\n{"a":"2"}\n')
  } finally { await env.close() }

  const off = await createTestKernel({ config: { ...DEFAULT_RUNTIME_CONFIG, exports: { csvFormulaGuard: false, csvNullText: '' } } })
  try {
    const saved = await off.kernel.connectionService.save({ name: '导出形状', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const csv = await off.kernel.tasks.startExport({ target: { connectionId: saved.id }, sql: 'SELECT CELLS', format: 'csv' })
    assert.equal((await waitTask(off, csv.id)).state, 'succeeded')
    assert.equal(await downloadText(off, off.kernel.tasks.artifacts(csv.id)[0]!),
      '\uFEFFid,id_2,doc,note,flag\r\n1,10,"{""big"":12345678901234567890,""i"":1}",-5,\r\n2,20,"{""big"":12345678901234567890,""i"":2}",=SUM(A1:A9),\r\n')
  } finally { await off.close() }
})
