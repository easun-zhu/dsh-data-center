/** Plan text helpers for the plan view (M3 计划树), pure so they are testable without React. */

/** MySQL's EXPLAIN ANALYZE text and PostgreSQL's JSON pretty-printed; anything unparsable is shown as it came. */
export function prettyPlan(format: 'json' | 'text', plan: string): string {
  if (format !== 'json') return plan
  try {
    return JSON.stringify(JSON.parse(plan), null, 2)
  } catch {
    return plan
  }
}

/** Indentation by depth: two spaces per level, like a tree drawn in text; capped so a runaway plan cannot widen the column. */
export function indentOf(depth: number): string {
  return '  '.repeat(Math.max(0, Math.min(Math.trunc(depth), 16)))
}
