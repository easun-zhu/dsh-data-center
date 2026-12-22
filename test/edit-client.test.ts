import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import type { CellValue, ColumnMetadata } from '@dsh-data-center/driver-sdk/wire'

/**
 * TableDataEditor.tsx is JSX, which Node's type stripping cannot import directly. Transpile the
 * module in memory with the project's own TypeScript, with inert stubs for its UI imports, to
 * exercise the exported pure helper against the real source.
 */
function expectedCellValueOf(): (cell: CellValue | undefined, column: Pick<ColumnMetadata, 'logicalType'>) => CellValue | undefined {
  const source = readFileSync(new URL('../packages/data-center/src/client/workbench/TableDataEditor.tsx', import.meta.url), 'utf8')
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText
  const loaded = { exports: {} as Record<string, unknown> }
  new Function('require', 'module', 'exports', output)(() => ({}), loaded, loaded.exports)
  const helper = loaded.exports.expectedCellValue
  assert.equal(typeof helper, 'function')
  return helper as (cell: CellValue | undefined, column: Pick<ColumnMetadata, 'logicalType'>) => CellValue | undefined
}

test('client expected map keeps only round-trippable scalar cells for scalar columns', () => {
  const expectedCellValue = expectedCellValueOf()
  const text: CellValue = { kind: 'text', value: 'old' }
  assert.equal(expectedCellValue(text, { logicalType: 'text' }), text)
  assert.deepEqual(expectedCellValue({ kind: 'null' }, { logicalType: 'text' }), { kind: 'null' })
  assert.deepEqual(expectedCellValue({ kind: 'int64', value: '9007199254740993' }, { logicalType: 'integer' }), { kind: 'int64', value: '9007199254740993' })
  assert.deepEqual(expectedCellValue({ kind: 'decimal', value: '12.30' }, { logicalType: 'decimal' }), { kind: 'decimal', value: '12.30' })
  assert.deepEqual(expectedCellValue({ kind: 'bool', value: true }, { logicalType: 'bool' }), { kind: 'bool', value: true })
  assert.deepEqual(expectedCellValue({ kind: 'number', value: 1.5 }, { logicalType: 'number' }), { kind: 'number', value: 1.5 })
  const temporal: CellValue = { kind: 'temporal', subtype: 'timestamp', value: '2026-12-21 19:52:05.123456' }
  assert.equal(expectedCellValue(temporal, { logicalType: 'timestamp' }), temporal)

  // Values whose display form is not a faithful bind value never enter `expected`.
  assert.equal(expectedCellValue({ kind: 'bytes', base64: 'AQID', length: 3 }, { logicalType: 'text' }), undefined)
  assert.equal(expectedCellValue({ kind: 'opaque', typeName: 'X', display: 'x' }, { logicalType: 'text' }), undefined)
  assert.equal(expectedCellValue({ kind: 'json', value: { a: 1 } }, { logicalType: 'text' }), undefined)
  assert.equal(expectedCellValue({ kind: 'array', value: [text] }, { logicalType: 'text' }), undefined)
  assert.equal(expectedCellValue(text, { logicalType: 'json' }), undefined)
  assert.equal(expectedCellValue({ kind: 'json', value: { a: 1 } }, { logicalType: 'json' }), undefined)
  assert.equal(expectedCellValue({ kind: 'array', value: [text] }, { logicalType: 'array' }), undefined)
  assert.equal(expectedCellValue(text, { logicalType: 'bytes' }), undefined)
  assert.equal(expectedCellValue(text, { logicalType: 'unknown' }), undefined)
  assert.equal(expectedCellValue(undefined, { logicalType: 'text' }), undefined)
})
