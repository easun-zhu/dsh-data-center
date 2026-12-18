// Throwaway probe (M2 finding 22/26): run the STAGED Host bundle's `apply` against a real Cordis Context
// with the real dsh-commands registry from the installed ASAR, a fake storage domain and a fake caller
// for the Remote. Answers: does `ctx.inject(['commands'])` fire from inside the plugin's own fiber, does
// the command land in the registry, and does the diagnostics table get the `command-registered` row?
const stage = 'E:/workspaces/github/dsh-data-center/stage/dsh-data-center/lib/index.js'
const asar = 'D:/Program Files/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/'
const url = (pkg, file) => new URL('file:///' + asar + pkg + '/' + file).href

const { Context } = await import(url('cordis', 'lib/index.js'))
const commandsMod = await import(url('dsh-commands', 'lib/index.js'))
const bundle = await import(new URL('file:///' + stage).href)

// In-memory storage domain with per-table KvTables.
function kv() {
  const data = new Map()
  return {
    get: (k) => data.get(k),
    entries: () => data.entries(),
    keys: () => data.keys(),
    get size() { return data.size },
    put: async (k, v) => { data.set(k, structuredClone(v)) },
    delete: async (k) => data.delete(k),
    update: async (k, fn) => { const next = fn(data.get(k)); data.set(k, next); return next },
  }
}
const tables = new Map()
const domain = {
  name: 'dsh_data_center',
  table: (name) => { if (!tables.has(name)) tables.set(name, kv()); return tables.get(name) },
  global: { get: () => ({ lastConnectionId: null }), set: async () => {} },
  close: async () => {},
}

const ctx = new Context()
ctx.provide('storageDomain')
ctx.set('storageDomain', { open: async () => domain })
ctx.plugin(commandsMod.default)
await new Promise((resolve) => setTimeout(resolve, 50))

const fiber = ctx.plugin({ name: 'dsh-data-center', apply: bundle.apply })
await new Promise((resolve) => setTimeout(resolve, 300))
console.log('plugin fiber state (2 = active):', fiber.state ?? fiber.fiber?.state, 'error:', fiber.error ?? fiber.fiber?.error?.message ?? fiber.fiber?._error?.message)
const agent = { id: 'agent-x' }
console.log('list(agent-x):', ctx.commands.list(agent).map((c) => c.name))
const diag = [...(tables.get('diagnostics')?.entries() ?? [])].map(([, r]) => r)
console.log('diagnostics:', JSON.stringify(diag))
