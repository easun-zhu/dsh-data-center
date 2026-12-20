// How long does the shared splitter take on scripts of realistic sizes? (M4 round 1: limits for the highlight)
import { performance } from 'node:perf_hooks'
import { splitStatements } from '../../../src/shared/index.ts'

const statement = "SELECT o.id, o.total, c.name FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.created_at > '2026-01-01' AND o.total > 100 /* filter */ -- note\n;"
function script(target) {
  const parts = []
  let size = 0
  let n = 0
  while (size < target) { const s = `${statement.replace('WHERE', `WHERE /* ${n} */`)}\n`; parts.push(s); size += s.length; n += 1 }
  return [parts.join(''), n]
}
for (const target of [10_000, 50_000, 200_000, 1_000_000]) {
  const [sql, count] = script(target)
  // warm up, then best of five
  let best = Infinity
  for (let i = 0; i < 5; i += 1) {
    const t0 = performance.now()
    const n = splitStatements(sql, 'postgres', { stringEscapes: 'standard' }).length
    const ms = performance.now() - t0
    if (n !== count) throw new Error(`split ${n} != ${count}`)
    if (ms < best) best = ms
  }
  console.log(`${String(sql.length).padStart(8)} chars, ${String(count).padStart(5)} statements: ${best.toFixed(1)} ms`)
}
