/**
 * Plan-tree accumulation shared by the EXPLAIN parsers. The server-specific traversal stays in the
 * driver; the caps, the table de-duplication and the "empty means no tree" rule live here.
 */
import type { PlanNode, PlanTable, PlanTree } from './wire.ts'

/** A finite number from a plan cell: numbers pass through, numeric text is parsed, everything else is unknown. */
export function numberish(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

export interface PlanAccumulator {
  readonly nodes: PlanNode[]
  /** Appends a node; returns false once the node cap is reached, telling the traversal to stop. */
  addNode(node: PlanNode): boolean
  /** Appends a table unless its name was already seen or the table cap is reached. */
  addTable(table: PlanTable): void
  /** True when no more nodes are accepted. */
  isFull(): boolean
  /** The tree, or undefined when nothing was recognised. */
  tree(): PlanTree | undefined
}

export function planNormalizer(maxNodes = 60, maxTables = 30): PlanAccumulator {
  const nodes: PlanNode[] = []
  const tables: PlanTable[] = []
  const seen = new Set<string>()
  return {
    nodes,
    addNode(node) {
      if (nodes.length >= maxNodes) return false
      nodes.push(node)
      return true
    },
    addTable(table) {
      if (seen.has(table.name) || tables.length >= maxTables) return
      seen.add(table.name)
      tables.push(table)
    },
    isFull: () => nodes.length >= maxNodes,
    tree: () => (nodes.length === 0 ? undefined : { nodes, tables }),
  }
}
