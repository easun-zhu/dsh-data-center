/**
 * Connection import / export file (design §4 菜单：导入 导出). A JSON document carrying connection
 * definitions only — never passwords: a record names a credential reference whose value lives in DSH's
 * credential store or the launch environment (design §11), so an export carries the reference and the
 * recipient enters the secret again (or shares the environment variable). The parser is shared so the
 * file shape is judged the same way wherever it is read; the Host stays authoritative on save.
 */
import { CONNECTION_COLORS, type ConnectionColor, type ConnectionInput } from './contracts.ts'
import { CONNECTION_ENGINES, CONNECTION_FLAVORS, CONNECTION_TLS_MODES, connectionIssues, normalizeEnvironment, type ConnectionIssue } from './connection-rules.ts'

export const CONNECTIONS_EXPORT_FORMAT = 'dsh-data-center/connections'
export const CONNECTIONS_EXPORT_VERSION = 1

export interface ConnectionsExport {
  readonly format: typeof CONNECTIONS_EXPORT_FORMAT
  readonly version: typeof CONNECTIONS_EXPORT_VERSION
  readonly exportedAt: string
  readonly connections: readonly ConnectionInput[]
}

export type ConnectionsExportParseError = 'not-json' | 'not-connections-file' | 'unsupported-version'

export interface ImportEntry {
  readonly index: number
  /** The name as written in the file, for the summary of an entry. */
  readonly name: string
  /** The definition reduced to its known fields; undefined when it fails the shared rules or has no recognisable shape. */
  readonly input: ConnectionInput | undefined
  /** What the shared rules object to; empty for a valid entry. */
  readonly issues: readonly ConnectionIssue[]
}

export interface ConnectionsImport {
  readonly exportedAt: string | null
  readonly entries: readonly ImportEntry[]
}

/**
 * A definition reduced to the fields a record may carry: the id and every runtime or storage field are
 * dropped, and so is a stray `password`. Only for entries that already passed the shared rules; anything
 * without a recognisable engine / flavor / TLS / auth shape answers undefined.
 */
export function toConnectionInput(value: unknown): ConnectionInput | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const source = value as Readonly<Record<string, unknown>>
  const { engine, flavor, tls } = source
  const auth = source.auth as { readonly kind?: unknown; readonly passwordRef?: unknown } | undefined
  const kind = auth?.kind
  if (!CONNECTION_ENGINES.includes(engine as ConnectionInput['engine'])) return undefined
  if (!CONNECTION_FLAVORS.includes(flavor as ConnectionInput['flavor'])) return undefined
  if (!CONNECTION_TLS_MODES.includes(tls as ConnectionInput['tls'])) return undefined
  if (kind !== 'none' && kind !== 'env') return undefined
  return {
    name: typeof source.name === 'string' ? source.name : '',
    engine: engine as ConnectionInput['engine'],
    flavor: flavor as ConnectionInput['flavor'],
    host: typeof source.host === 'string' ? source.host : '',
    port: typeof source.port === 'number' ? source.port : Number.NaN,
    user: typeof source.user === 'string' ? source.user : '',
    ...(typeof source.database === 'string' && source.database !== '' ? { database: source.database } : {}),
    auth: kind === 'env' ? { kind: 'env', passwordRef: typeof auth?.passwordRef === 'string' ? auth.passwordRef : '' } : { kind: 'none' },
    tls: tls as ConnectionInput['tls'],
    ...(typeof source.readOnly === 'boolean' ? { readOnly: source.readOnly } : {}),
    // D27 fields ride along when present; files from before them carry neither (version stays 1).
    ...(normalizeEnvironment(source.environment) !== '' ? { environment: normalizeEnvironment(source.environment) } : {}),
    ...(CONNECTION_COLORS.includes(source.color as ConnectionColor) ? { color: source.color as ConnectionColor } : {}),
  }
}

/** The export document as text (pretty JSON, trailing newline); `exportedAt` makes files sortable and diffable. */
export function serializeConnections(connections: readonly ConnectionInput[], exportedAt: Date = new Date()): string {
  const document: ConnectionsExport = {
    format: CONNECTIONS_EXPORT_FORMAT,
    version: CONNECTIONS_EXPORT_VERSION,
    exportedAt: exportedAt.toISOString(),
    connections: connections.flatMap((connection) => {
      const input = toConnectionInput(connection)
      return input === undefined ? [] : [input]
    }),
  }
  return `${JSON.stringify(document, null, 2)}\n`
}

/** Reads a file: every entry is judged by the shared rules and keeps its position, so the summary can name it. */
export function parseConnectionsExport(text: string): { readonly ok: true; readonly imported: ConnectionsImport } | { readonly ok: false; readonly error: ConnectionsExportParseError } {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, error: 'not-json' }
  }
  if (parsed === null || typeof parsed !== 'object') return { ok: false, error: 'not-connections-file' }
  const document = parsed as Readonly<Record<string, unknown>>
  if (document.format !== CONNECTIONS_EXPORT_FORMAT || !Array.isArray(document.connections)) return { ok: false, error: 'not-connections-file' }
  if (document.version !== CONNECTIONS_EXPORT_VERSION) return { ok: false, error: 'unsupported-version' }
  const entries: ImportEntry[] = document.connections.map((raw, index) => {
    const name = raw !== null && typeof raw === 'object' && typeof (raw as { readonly name?: unknown }).name === 'string'
      ? (raw as { readonly name: string }).name
      : `#${index + 1}`
    const issues = connectionIssues(raw)
    const input = issues.length === 0 ? toConnectionInput(raw) : undefined
    if (issues.length === 0 && input === undefined) return { index, name, input: undefined, issues: [{ field: 'connection', rule: 'required' as const }] }
    return { index, name, input, issues }
  })
  return { ok: true, imported: { exportedAt: typeof document.exportedAt === 'string' ? document.exportedAt : null, entries } }
}
