/**
 * Client chunk runtime: factories load once, concurrent callers share one load, browser scripts
 * are fetched next to the client bundle (preserving query parameters) with the loader's `require`,
 * and the built shell/chunks satisfy their registration contracts.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { runInThisContext } from 'node:vm'
import { loadChunk, registerChunk, chunkUrl } from '../packages/data-center/src/client/chunk-loader.ts'

test('chunkUrl resolves chunks next to the client script and preserves cache-busting parameters', () => {
  assert.equal(
    chunkUrl('editor', 'https://dsh.example/plugins/dsh-data-center/lib/client.js?hash=abc123'),
    'https://dsh.example/plugins/dsh-data-center/lib/client-chunks/editor.js?hash=abc123',
  )
  assert.throws(() => chunkUrl('editor', ''), /client script URL is unknown/)
})

test('loadChunk registers once, caches the module and deduplicates concurrent loads', async () => {
  let calls = 0
  registerChunk('exporters', () => {
    calls += 1
    return { exportRows: () => 'rows', marker: calls }
  })
  const [first, second] = await Promise.all([loadChunk('exporters'), loadChunk('exporters')]) as unknown as [{ marker: number }, { marker: number }]
  assert.equal(calls, 1)
  assert.equal(first, second)
  assert.equal(first.marker, 1)
  const third = await loadChunk('exporters') as unknown as { marker: number }
  assert.equal(third, first)
  assert.equal(calls, 1)
})

test('loadChunk injects a script relative to the client bundle and passes the module require', async () => {
  const injected: { src?: string; async?: boolean; onload?: () => void; onerror?: () => void }[] = []
  const runtime = {
    baseUrl: 'https://dsh.example/plugins/dsh-data-center/lib/client.js?hash=v2',
    require: (id: string) => ({ module: id }),
    factories: {} as Record<string, (require: (id: string) => unknown) => unknown>,
    loaded: {}, loading: {},
  }
  const globals = globalThis as unknown as Record<string, unknown>
  const previousRuntime = globals.__dshDcRuntime
  const previousDocument = globals.document
  globals.__dshDcRuntime = runtime
  globals.document = {
    baseURI: 'https://dsh.example/',
    createElement: () => {
      const script: { src?: string; async?: boolean; onload?: () => void; onerror?: () => void; remove?: () => void } = {}
      injected.push(script)
      return script
    },
    head: {
      appendChild: (script: { src?: string; onload?: () => void }) => {
        // Simulate the browser executing client-chunks/editor.js and firing onload.
        runtime.factories.editor = (require) => ({ editorLoadedWith: require('react'), src: script.src })
        script.onload?.()
      },
    },
  }
  try {
    const loaded = await loadChunk('editor')
    assert.equal(injected.length, 1)
    assert.equal(injected[0]!.src, 'https://dsh.example/plugins/dsh-data-center/lib/client-chunks/editor.js?hash=v2')
    assert.equal(injected[0]!.async, true)
    assert.deepEqual((loaded as unknown as { editorLoadedWith: unknown }).editorLoadedWith, { module: 'react' })
  } finally {
    if (previousRuntime === undefined) delete globals.__dshDcRuntime
    else globals.__dshDcRuntime = previousRuntime
    if (previousDocument === undefined) delete globals.document
    else globals.document = previousDocument
  }
})

test('built client chunks exist and register their factories when evaluated as classic scripts', () => {
  const names = ['workbench', 'editor', 'i18n-en', 'exporters'] as const
  const shell = 'packages/data-center/lib/client.js'
  assert.ok(existsSync(shell), 'npm run build must run before the chunk build test')
  const runtime = { factories: {} as Record<string, unknown>, loaded: {}, loading: {}, baseUrl: '' }
  const globals = globalThis as unknown as Record<string, unknown>
  const previous = globals.__dshDcRuntime
  globals.__dshDcRuntime = runtime
  try {
    for (const name of names) {
      const file = `packages/data-center/lib/client-chunks/${name}.js`
      assert.ok(existsSync(file), `missing built chunk ${file}`)
      const text = readFileSync(file, 'utf8')
      assert.ok(text.startsWith('(function(){var h=globalThis.__dshDcRuntime='), `${name}: registration banner`)
      runInThisContext(text)
      assert.equal(typeof runtime.factories[name], 'function', `${name}: factory registered`)
    }
  } finally {
    if (previous === undefined) delete globals.__dshDcRuntime
    else globals.__dshDcRuntime = previous
  }
})
