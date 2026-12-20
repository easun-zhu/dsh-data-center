/**
 * Performance probes (M4 round 10, D33): the marks exist, the summary reads them once, and the record is
 * written to the diagnostics ring exactly once per page load.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { betweenPerf, markPerf, PERF, perfSummary, recordPerf, resetPerfRecording } from '../../src/client/views/perf.ts'

test('perf: marks round-trip through performance, the summary names both windows, and the record is written once', async () => {
  performance.clearMarks()
  performance.clearMeasures()
  resetPerfRecording()
  assert.equal(betweenPerf(PERF.applyStart, PERF.applyEnd), null, 'nothing to read before the marks')
  assert.equal(perfSummary(), 'apply=n/a page=n/a total=n/a')
  markPerf(PERF.applyStart)
  await new Promise((resolve) => { setTimeout(resolve, 5) })
  markPerf(PERF.applyEnd)
  await new Promise((resolve) => { setTimeout(resolve, 5) })
  markPerf(PERF.pageMounted)
  const apply = betweenPerf(PERF.applyStart, PERF.applyEnd)
  const total = betweenPerf(PERF.applyStart, PERF.pageMounted)
  assert.ok(apply !== null && apply >= 4, `apply ${String(apply)}`)
  assert.ok(total !== null && total >= apply, 'total spans both windows')
  const summary = perfSummary()
  assert.match(summary, /^apply=[\d.]+ms page=[\d.]+ms total=[\d.]+ms$/)
  const records: string[] = []
  const trace = async (kind: string, detail: string): Promise<void> => { assert.equal(kind, 'perf'); records.push(detail) }
  recordPerf(trace)
  recordPerf(trace)
  await new Promise((resolve) => { setTimeout(resolve, 0) })
  assert.equal(records.length, 1, 'one record per page load, however often the page remounts')
  assert.equal(records[0], summary)
  resetPerfRecording()
  recordPerf(trace)
  await new Promise((resolve) => { setTimeout(resolve, 0) })
  assert.equal(records.length, 2, 'the reset hook lets a test (or a reload) record again')
})
