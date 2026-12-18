// Throwaway probe: does a command registered from a Host-root `ctx.inject([...])` scope land in the
// GLOBAL layer of the real dsh-commands registry (rc.4), and does `list(agent)` return it for an
// unrelated agent? Uses the exact runtime packages from the installed ASAR.
const base = 'D:/Program Files/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/'
const url = (pkg, file) => new URL('file:///' + base + pkg + '/' + file).href

const { Context } = await import(url('cordis', 'lib/index.js'))
const commandsMod = await import(url('dsh-commands', 'lib/index.js'))
const CommandRuntime = commandsMod.default

const ctx = new Context()
ctx.plugin(CommandRuntime)
await new Promise((resolve) => setTimeout(resolve, 50))
console.log('commands service present:', typeof ctx.commands?.register)

// Stand-ins for the two other deps of the real inject (dsh-data-center Host entry).
for (const key of ['database', 'tools']) ctx.provide(key)
ctx.set('database', { domain: Promise.resolve({}) })
ctx.set('tools', { getAll: () => [] })

let fired = 0
ctx.inject(['database', 'commands', 'tools'], (scope) => {
  fired += 1
  console.log('inject fired; scopeOf-like tags: own symbols on scope =', Object.getOwnPropertySymbols(scope).length)
  scope.effect(() => scope.commands.register({
    name: 'db',
    description: 'Bind this conversation to a database connection',
    input: { hint: '<connection name>' },
    handler: () => ({ kind: 'success', text: 'ok' }),
  }), 'database: /db command')
})
await new Promise((resolve) => setTimeout(resolve, 100))
console.log('inject fired count:', fired)
const agent = { id: 'agent-1' }
const list = ctx.commands.list(agent)
console.log('list(agent-1) names:', list.map((c) => c.name))
console.log('find(agent-1, "db"):', ctx.commands.find(agent, 'db')?.name)
