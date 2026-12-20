/**
 * Performance probes (M4 round 10, D33): a few `performance.mark`s on the browser half's own timeline —
 * the client entry's `apply`, the workbench page's first mount — measured with `performance.measure`
 * and written to the Host's diagnostics ring as `perf` records (the M2 finding 22 mechanism, via
 * `clientTrace`), so a trial on the user's machine can be read afterwards from
 * `storages/dsh_data_center/diagnostics`. Best effort: no `performance` (Node tests), nothing happens.
 */

export const PERF = {
  applyStart: 'dc:apply-start',
  applyEnd: 'dc:apply-end',
  pageMounted: 'dc:page-mounted',
} as const

export type PerfMark = (typeof PERF)[keyof typeof PERF]

export function markPerf(name: PerfMark): void {
  try {
    performance.mark(name)
  } catch {
    /* no User Timing: nothing to read later */
  }
}

/** The exact duration between two marks that both exist (not "until now"); null otherwise. */
export function betweenPerf(start: PerfMark, end: PerfMark): number | null {
  try {
    const starts = performance.getEntriesByName(start)
    const ends = performance.getEntriesByName(end)
    const from = starts[starts.length - 1]
    const to = ends[ends.length - 1]
    if (from === undefined || to === undefined) return null
    return to.startTime - from.startTime
  } catch {
    return null
  }
}

const fmt = (ms: number | null): string => (ms === null ? 'n/a' : `${ms.toFixed(1)}ms`)

/** One line for the diagnostics record: which half of the budget was spent where. */
export function perfSummary(): string {
  const apply = betweenPerf(PERF.applyStart, PERF.applyEnd)
  const page = betweenPerf(PERF.applyEnd, PERF.pageMounted)
  const total = betweenPerf(PERF.applyStart, PERF.pageMounted)
  return `apply=${fmt(apply)} page=${fmt(page)} total=${fmt(total)}`
}

/** Writes the summary once per page load (the marks do not change afterwards). */
let recorded = false
export function recordPerf(trace: (kind: string, detail: string) => Promise<unknown>): void {
  if (recorded) return
  recorded = true
  void trace('perf', perfSummary()).catch(() => undefined)
}

/** Test hook: forget that a record was written. */
export function resetPerfRecording(): void {
  recorded = false
}
