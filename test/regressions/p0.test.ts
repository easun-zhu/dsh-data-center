/**
 * Regression: the review's P0 counterexample and the "no second road to a driver" rule.
 *
 *   P0: `SELECT 'C:\'; DROP TABLE t; SELECT 'a' --'` — under backslash semantics the splitter sees one
 *   read (the server rejects the whole text, S5), under standard semantics it sees three statements and
 *   the DROP is visible to the classifier; the agent policy denies it. Either way nothing is re-printed:
 *   the driver receives the exact slices.
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'
import { DEFAULT_AI_POLICY, analyzeSql, decideAgent } from '../../src/host/domain/index.ts'
import { callerFromAuthenticatedPeer } from '../../src/host/domain/index.ts'
import { makeHarness, rows, collect, runAll } from '../helpers/fakes.ts'

export const P0_COUNTEREXAMPLE = "SELECT 'C:\\'; DROP TABLE t; SELECT 'a' --'"

test('P0: backslash semantics — one statement, executed as the exact slice, nothing else reaches the driver', async () => {
  const { service, adapter } = await makeHarness({ script: [rows([['v', 'VAR_STRING']], [['C:\\']])], caps: { stringEscapes: 'backslash' } })
  const owner = callerFromAuthenticatedPeer({ principal: { kind: 'owner' } })
  const events = await runAll(service, owner, { connectionId: 'c1', sql: P0_COUNTEREXAMPLE })
  assert.equal(events.at(-1)?.type, 'run/completed')
  assert.deepEqual(adapter.connections[0]!.executed, [P0_COUNTEREXAMPLE])
})

test('P0: standard semantics on a dialect where `--` always comments — three statements, the DROP is visible, the agent policy denies the batch', () => {
  const statements = analyzeSql(P0_COUNTEREXAMPLE, 'postgres', { stringEscapes: 'standard' })
  assert.equal(statements.length, 3)
  assert.deepEqual(statements.map((statement) => [...statement.categories]), [['read'], ['drop'], ['read']])
  const decision = decideAgent(statements, { readOnly: false }, DEFAULT_AI_POLICY)
  assert.equal(decision.outcome, 'deny')
  if (decision.outcome === 'deny') {
    assert.ok(decision.reasons.some((reason) => reason.category === 'drop' && reason.switch === 'allowDrop'))
  }
})

test('P0: MySQL + standard semantics — `--\'` is no comment (MySQL needs whitespace after --), so the text fails closed as split-error and nothing executes', async () => {
  const { service, adapter } = await makeHarness({
    caps: { stringEscapes: 'standard' },
  })
  const owner = callerFromAuthenticatedPeer({ principal: { kind: 'owner' } })
  const events = await runAll(service, owner, { connectionId: 'c1', sql: P0_COUNTEREXAMPLE }).catch((error: { code?: string }) => error.code)
  assert.equal(events, 'database/split-error')
  assert.equal(adapter.connections[0]!.executed.length, 0)
  assert.equal(adapter.connections[0]!.closed, true)
})

test('no second road: only the runner may call Connection.execute()', () => {
  const root = join(process.cwd(), 'src', 'host')
  const offenders: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry)
      if (statSync(full).isDirectory()) { walk(full); continue }
      if (!/\.tsx?$/.test(entry)) continue
      const rel = relative(root, full).replaceAll('\\', '/')
      if (rel === 'domain/runner.ts' || rel.startsWith('adapters/')) continue
      const text = readFileSync(full, 'utf8')
      if (/\b(connection|leased\.connection|leased)\.execute\(/.test(text)) offenders.push(rel)
    }
  }
  walk(root)
  assert.deepEqual(offenders, [], `Connection.execute() called outside the runner: ${offenders.join(', ')}`)
})
