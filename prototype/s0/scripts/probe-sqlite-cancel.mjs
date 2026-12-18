// Throwaway probe: does Worker.terminate() return promptly while node:sqlite is inside a long sqlite3_step loop?
import { Worker } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'

const url = new URL('../smoke/sqlite/sqlite-runner.ts', import.meta.url)
const startedAt = Date.now()
const worker = new Worker(url, { workerData: { path: ':memory:' } })
worker.on('message', (message) => console.log(`[${Date.now() - startedAt}ms] message`, JSON.stringify(message).slice(0, 120)))
worker.on('error', (error) => console.log(`[${Date.now() - startedAt}ms] error`, error.message))
worker.on('exit', (code) => console.log(`[${Date.now() - startedAt}ms] exit`, code))

worker.postMessage({ id: 1, sql: 'SELECT sqlite_version() AS v', params: [] })
await new Promise((resolve) => setTimeout(resolve, 200))
const bound = Number(process.argv[2] ?? 200000000)
worker.postMessage({ id: 2, sql: `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${bound}) SELECT count(*) AS n FROM c`, params: [] })
await new Promise((resolve) => setTimeout(resolve, 200))
const terminateStarted = Date.now()
const exitCode = await worker.terminate()
console.log(`[${Date.now() - startedAt}ms] terminate() resolved after ${Date.now() - terminateStarted}ms with exit code ${exitCode}`)

// How long does the same query take uninterrupted, directly?
const directStarted = Date.now()
const db = new DatabaseSync(':memory:')
db.prepare(`WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${bound}) SELECT count(*) AS n FROM c`).get()
console.log(`uninterrupted direct query took ${Date.now() - directStarted}ms`)
