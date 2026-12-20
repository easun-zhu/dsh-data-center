// What client bundle does the running Host serve for dsh-data-center right now? (M4 round 1 follow-up)
// Read-only: fetches the GUI document and the module graph the document points at, then the plugin's
// bundle URL, and reports whether the served bytes contain the two toolbar buttons.
import { createHash } from 'node:crypto'

const base = process.argv[2] ?? 'http://127.0.0.1:51542'
const get = async (path) => {
  const response = await fetch(`${base}${path}`, { redirect: 'manual' })
  return { status: response.status, type: response.headers.get('content-type') ?? '', cache: response.headers.get('cache-control') ?? '', text: await response.text() }
}

const root = await get('/')
console.log(`GET / -> ${root.status} ${root.type} (${root.text.length} chars)`)
const scripts = [...root.text.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1])
console.log('scripts:', scripts.slice(0, 6))
const graphRef = root.text.match(/["']([^"']*\/(?:graph|boot|modules)[^"']*)["']/)
console.log('graph ref in html:', graphRef?.[1] ?? '(none)')
// Try the common boot graph routes.
for (const path of ['/api/client-modules/graph', '/api/client-modules', '/__dsh/graph', '/api/web/boot', '/api/client/graph']) {
  const r = await get(path)
  console.log(`GET ${path} -> ${r.status} ${r.type.slice(0, 30)} ${r.text.length}`)
  if (r.status === 200 && r.text.includes('dsh-data-center')) {
    const row = r.text.match(/\{[^{}]*"id":"dsh-data-center"[^{}]*\}/)
    console.log('row:', row?.[0] ?? '(not found as flat object)')
    const url = row?.[0]?.match(/"url":"([^"]+)"/)?.[1]
    if (url !== undefined) {
      const bundle = await get(url)
      console.log(`GET ${url} -> ${bundle.status} ${bundle.type} cache=${bundle.cache} bytes=${bundle.text.length}`)
      console.log('sha1', createHash('sha1').update(bundle.text).digest('hex').slice(0, 12))
      for (const needle of ['toolbar.runAll', 'dc-run-all', 'dc-cm-statement', 'kind:"selection"']) console.log(`  has ${needle}:`, bundle.text.includes(needle))
    }
    break
  }
}
