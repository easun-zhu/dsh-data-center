/**
 * User-defined order of the connection cards. The sidebar layout is local UI state, so the ordered
 * id list lives in `preferences.layout` rather than on the Host's connection records.
 */

export const CONNECTION_ORDER_LAYOUT_KEY = 'connectionsOrder'

/** Parse a persisted id list and discard malformed, duplicate or empty entries. */
export function parseConnectionOrder(raw: string | undefined): readonly string[] {
  if (raw === undefined || raw === '') return []
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return [] }
  if (!Array.isArray(parsed)) return []
  const seen = new Set<string>()
  const order: string[] = []
  for (const value of parsed) {
    if (typeof value !== 'string' || value === '' || seen.has(value)) continue
    seen.add(value)
    order.push(value)
  }
  return order
}

export function serializeConnectionOrder(ids: readonly string[]): string {
  return JSON.stringify(ids)
}

/**
 * Put saved ids first in their chosen order, then append connections that appeared after the order
 * was saved (or whose old ids are gone). Keeps the original array identity when nothing changes.
 */
export function orderConnections<T extends { readonly id: string }>(items: readonly T[], raw: string | undefined): readonly T[] {
  const saved = parseConnectionOrder(raw)
  if (saved.length === 0 || items.length < 2) return items
  const byId = new Map(items.map((item) => [item.id, item] as const))
  const placed = new Set<string>()
  const ordered: T[] = []
  for (const id of saved) {
    const item = byId.get(id)
    if (item === undefined || placed.has(id)) continue
    placed.add(id)
    ordered.push(item)
  }
  for (const item of items) {
    if (placed.has(item.id)) continue
    placed.add(item.id)
    ordered.push(item)
  }
  return ordered.every((item, index) => item === items[index]) ? items : ordered
}

/**
 * Move one id relative to another. `after` places it below the target, otherwise above it. The
 * target is resolved after removing the dragged id, so adjacent moves are stable under repeated
 * dragover events.
 */
export function moveConnectionOrder(ids: readonly string[], draggedId: string, targetId: string, after: boolean): readonly string[] {
  if (draggedId === targetId || !ids.includes(draggedId) || !ids.includes(targetId)) return ids
  const sourceIndex = ids.indexOf(draggedId)
  const originalTarget = ids.indexOf(targetId)
  if (after ? sourceIndex === originalTarget + 1 : sourceIndex === originalTarget - 1) return ids
  const next = ids.filter((id) => id !== draggedId)
  const targetIndex = next.indexOf(targetId)
  if (targetIndex < 0) return ids
  next.splice(targetIndex + (after ? 1 : 0), 0, draggedId)
  return next.every((id, index) => id === ids[index]) ? ids : next
}

/** Keyboard move by one slot. Returns the original array when already at the edge. */
export function moveConnectionByOffset(ids: readonly string[], id: string, offset: -1 | 1): readonly string[] {
  const from = ids.indexOf(id)
  const to = from + offset
  if (from < 0 || to < 0 || to >= ids.length) return ids
  const next = [...ids]
  next.splice(from, 1)
  next.splice(to, 0, id)
  return next
}
