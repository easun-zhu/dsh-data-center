// Probes the bundled SQLite runner (lib/sqlite-runner.js) the way the adapter forks it: open, query, close.
import { fork } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const dir = mkdtempSync(join(tmpdir(), 'dc-runner-probe-'))
const path = join(dir, 'probe.sqlite')
const setup = new DatabaseSync(path)
setup.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t (v) VALUES (\'hi\')')
setup.close()
const child = fork(new URL('../../../lib/sqlite-runner.js', import.meta.url), [], { execArgv: ['--no-warnings'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
const ask = (payload) => new Promise((resolve) => { child.on('message', function on(m) { if (m.id === payload.id) { child.off('message', on); resolve(m) } }); child.send(payload) })
console.log('open  ', JSON.stringify(await ask({ id: 1, kind: 'open', path, readOnly: false })))
console.log('query ', JSON.stringify(await ask({ id: 2, kind: 'query', sql: 'SELECT * FROM t', params: [] })))
console.log('tx    ', JSON.stringify(await ask({ id: 3, kind: 'transaction' })))
console.log('close ', JSON.stringify(await ask({ id: 4, kind: 'close' })))
await new Promise((resolve) => child.on('exit', resolve))
rmSync(dir, { recursive: true, force: true })
console.log('runner exited cleanly; temp removed')
