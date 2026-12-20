// Throwaway probe (M3 finding 51): the STAGED Host bundle against the REAL per-record unit of the
// installed DSH — storage hub, json backend and domain facility all from the ASAR, under DSH's own
// Electron in Node mode — in a temp root. The earlier probes gave the bundle a fake storage domain,
// which is exactly how `<sessionId>::<connectionId>` reached the user. This one walks the user's path
// through the Remote methods (saveConnection → bindSession → addSessionConnection) with a caller bound
// the way the Gateway binds it, then reads the unit directory back.
//
//   & .\prototype\s0\scripts\electron-node.ps1 --no-warnings prototype/s0/scripts/probe-per-record-bindings.mjs
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'

const asar = 'D:/Program Files/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/'
const url = (pkg, file) => new URL('file:///' + asar + pkg + '/' + file).href
const stage = 'F:/workspaces/github/dsh-data-center/stage/dsh-data-center/lib/index.js'

const { Context } = await import(url('cordis', 'lib/index.js'))
const storageMod = await import(url('dsh-storage', 'lib/index.js'))
const storageJsonMod = await import(url('dsh-storage-json', 'lib/index.js'))
const storageDomainMod = await import(url('dsh-storage-domain', 'lib/index.js'))
const bundle = await import(new URL('file:///' + stage).href)

const root = await mkdtemp(join(tmpdir(), 'dc-probe-per-record-'))
console.log('electron', process.versions.electron, 'node', process.versions.node, 'root', root)

const ctx = new Context()
ctx.plugin(storageMod.default)
ctx.plugin(storageJsonMod, { root })
ctx.plugin(storageDomainMod, { backend: 'json' })
const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
await settle(200)
ctx.plugin({ name: 'dsh-data-center', apply: bundle.apply })
await settle(600)

const controller = ctx.database
console.log('controller:', controller?.constructor?.name, 'fiber active:', controller !== undefined)
const service = await controller.domain
console.log('service ready:', service !== undefined)

// The Gateway invokes Remote methods with `this.ctx` reading the invocation's peer (owner = the local UI).
const guest = ctx.extend({ invocation: { kind: 'direct', peer: { principal: { kind: 'owner', id: 'probe' } } } })
const asGateway = (target) => new Proxy(target, {
  get(object, property) {
    if (property === 'ctx') return guest
    const value = object[property]
    return typeof value === 'function' ? value.bind(proxyOf(object)) : value
  },
})
const proxies = new WeakMap()
const proxyOf = (target) => {
  let proxy = proxies.get(target)
  if (proxy === undefined) { proxy = asGateway(target); proxies.set(target, proxy) }
  return proxy
}
const remote = proxyOf(controller)

const SESSION = 'session-1b40d56d-3e9a-4986-9080-51b0f4b2ce8c'
const input = {
  name: 'probe', engine: 'mysql', flavor: 'native', host: '127.0.0.1', port: 3308, user: 'root', database: 'test',
  auth: { kind: 'none' }, tls: 'disabled', readOnly: true,
}
const saved = await remote.saveConnection(input)
console.log('saveConnection →', saved.id)
const CONNECTION = saved.id

// 1. The user's path: the workbench opens its session on the connection it just saved.
const bound = await remote.bindSession(SESSION, CONNECTION, null)
console.log('bindSession →', JSON.stringify(bound))

// 2. The rule that rejected the first D21 key, exercised on the real unit the controller owns.
const unit = controller.storageDomain
try {
  await unit.table('ai_sessions').put(`${SESSION}::${CONNECTION}`, bound)
  console.log('OLD KEY: accepted (unexpected)')
} catch (error) {
  console.log('OLD KEY refused by the real unit:', error.message)
}

// 3. Foreign ids: dash-less, prefixed, unsafe characters, astral.
for (const [sessionId, database] of [['session1b40d56d3e9a4986908051b0f4b2ce8c', null], ['webhook-1', null], ['a:b/../x', null], ['会话 😀', null]]) {
  const added = await remote.addSessionConnection(sessionId, CONNECTION, database)
  console.log('addSessionConnection', JSON.stringify(sessionId), '→', added.role)
}

const tree = async (dir, depth = 0) => {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) { console.log('  '.repeat(depth) + entry.name + '/'); await tree(path, depth + 1) }
    else console.log('  '.repeat(depth) + entry.name + `  (${(await stat(path)).size} B)`)
  }
}
console.log('--- unit tree under', root, '---')
await tree(root)
const rows = (await readdir(join(root, 'dsh_data_center', 'ai_sessions'))).sort()
console.log('ai_sessions keys:', JSON.stringify(rows.map((file) => file.replace(/\.json$/, ''))))
console.log('binding row:', await readFile(join(root, 'dsh_data_center', 'ai_sessions', rows[0]), 'utf8'))
console.log('bindings in memory:', JSON.stringify(service.sessionBindings().map(({ sessionId, connectionId, role }) => ({ sessionId, connectionId, role }))))

// 4. Editor persistence (M3 round 11): the strip goes into the same unit's `preferences` record, and the
//    real domain re-reads it through the zod schema at open — a wrong schema would fail the whole domain.
const strip = { tabs: [{ kind: 'sql', id: 's1', title: 'SQL 1', text: 'SELECT 1', database: { connectionId: CONNECTION, name: 'app' } }, { kind: 'connection', id: 'd', title: 'probe', connectionId: CONNECTION }], activeId: 's1' }
await remote.saveEditorLayout(strip)
console.log('preferences/default.json:', await readFile(join(root, 'dsh_data_center', 'preferences', 'default.json'), 'utf8'))
const tooMany = { tabs: Array.from({ length: 101 }, (_, index) => ({ kind: 'sql', id: `t${index}`, title: 'SQL', text: '', database: null })), activeId: null }
await remote.saveEditorLayout(tooMany).then(() => console.log('oversized strip: accepted (unexpected)'), (error) => console.log('oversized strip refused:', error.code, error.message))
await controller.storageDomain.close()
await controller.open() // private at the type level, a plain method at runtime: reopens through the real facility
await controller.ready
console.log('editorLayout after reopen:', JSON.stringify(await remote.editorLayout()))

// Cleanup: only the temp root this probe created.
if (basename(root).startsWith('dc-probe-per-record-') && root.startsWith(tmpdir())) {
  await rm(root, { recursive: true, force: true })
  console.log('cleaned', root)
}
process.exit(0)
