/**
 * `@<connection>[/<database>]` — the composer mention source (design D21): the user picks a saved
 * connection (Tab / the row chevron drills into its databases) and the pick does two things: it inserts
 * the mention into the draft, and it puts that connection into the conversation's target set on the
 * Host (`addSessionConnection`: the primary when the conversation has none, else a read-only
 * comparison connection). The model sees the mention serialized with the connection's coordinates, and
 * names it back through the tools' `target` argument. Pure helpers first (tested in Node), the DSH
 * `InputTriggerSource` adapter last; nothing here talks to a driver.
 */
import { connectionTarget, type ConnectionView, type SessionBinding } from '../../shared/index.ts'
import type {
  CandidateRequest, ClientSessionContext, HeaderRequest, InputTriggerCandidate, InputTriggerPick, InputTriggerSource, PickOutcome,
} from '@deepseek-ai/dsh-client-ui-input-trigger/client'

/** The `ReferenceInsert.source` name: references of this source are routed back here on preview / restore. */
export const MENTION_SOURCE = 'dsh-data-center'

export type MentionTranslate = (key: string, params?: Record<string, string | number>) => string

/** The text the draft shows and the clipboard keeps; names with whitespace use DSH's quoted `@"…"` grammar. */
export function mentionText(name: string, database: string | null = null): string {
  const label = /\s/u.test(name) ? `@"${name}` : `@${name}`
  return database === null ? label : `${label}/${database}`
}

/** The pick payload and reference id: `<connectionId>` or `<connectionId>/<database>` (ids contain no slash). */
export function mentionRef(connectionId: string, database: string | null = null): string {
  return database === null ? connectionId : `${connectionId}/${database}`
}

export function parseMentionRef(ref: string): { readonly connectionId: string; readonly database: string | null } {
  const at = ref.indexOf('/')
  return at === -1 ? { connectionId: ref, database: null } : { connectionId: ref.slice(0, at), database: ref.slice(at + 1) }
}

/** What the user typed after `@`: `ua` → { name: 'ua' }, `uat/ap` → { name: 'uat', database: 'ap' }. */
export function parseMentionQuery(query: string): { readonly name: string; readonly database: string | undefined } {
  const at = query.indexOf('/')
  return at === -1 ? { name: query, database: undefined } : { name: query.slice(0, at), database: query.slice(at + 1) }
}

function matches(text: string, needle: string): boolean {
  return needle === '' || text.toLowerCase().includes(needle.toLowerCase())
}

export interface MentionCandidatesDeps {
  readonly connections: readonly ConnectionView[]
  /** The databases listed for a connection, or null while they are not loaded yet. */
  readonly databasesOf: (connectionId: string) => readonly string[] | null
  readonly bindingOf: (sessionId: string, connectionId: string) => SessionBinding | undefined
  readonly t: MentionTranslate
}

/**
 * The menu rows for a query: connection rows (each drillable into its databases) while the query names
 * no database, else the databases of the connection the query names. A connection already in the
 * conversation's set says so instead of looking like a fresh add.
 */
export function connectionMentionCandidates(deps: MentionCandidatesDeps, sessionId: string, query: string): readonly InputTriggerCandidate[] {
  const { name, database } = parseMentionQuery(query.trim())
  const needle = name.replace(/^""/u, '')
  if (database === undefined) {
    return deps.connections
      .filter((connection) => matches(connection.name, needle))
      .map((connection) => {
        const binding = deps.bindingOf(sessionId, connection.id)
        const role = binding === undefined ? '' : binding.role === 'primary' ? deps.t('mention.role.primary') : deps.t('mention.role.comparison')
        return {
          name: connection.name,
          label: mentionText(connection.name),
          description: `${connection.engine} ${connectionTarget(connection)}`,
          value: mentionRef(connection.id),
          drill: true,
          section: deps.t('mention.section'),
          ...(role === '' ? {} : { hint: role }),
        }
      })
  }
  const connection = deps.connections.find((candidate) => candidate.name.toLowerCase() === needle.toLowerCase())
    ?? deps.connections.find((candidate) => matches(candidate.name, needle))
  if (connection === undefined) return []
  const databases = deps.databasesOf(connection.id)
  if (databases === null) return []
  return databases
    .filter((candidate) => matches(candidate, database))
    .map((candidate) => {
      const binding = deps.bindingOf(sessionId, connection.id)
      return {
        name: candidate,
        label: mentionText(connection.name, candidate),
        value: mentionRef(connection.id, candidate),
        section: deps.t('mention.section.database', { name: connection.name }),
        hint: binding?.database === candidate ? deps.t('mention.role.current') : undefined,
      }
    })
}

/** What the model reads in place of the mention: the name plus enough coordinates to know which server it is. */
export function serializeMention(connections: readonly ConnectionView[], ref: string): string {
  const { connectionId, database } = parseMentionRef(ref)
  const connection = connections.find((candidate) => candidate.id === connectionId)
  if (connection === undefined) return parseMentionRef(ref).connectionId
  const scope = database ?? (connection.database === '' ? null : connection.database)
  // Servers: engine host:port (the database follows as `database X`); SQLite: the file.
  const where = connection.engine === 'sqlite' ? connection.database : `${connection.host}:${connection.port}`
  return `${mentionText(connection.name, database)} — database connection "${connection.name}" (${connection.engine} ${where}${scope === null ? '' : `, database ${scope}`}). Use it through the database tools' \`target\` argument.`
}

export interface ConnectionMentionDeps {
  /** Live reads: the saved connections and the bindings as the stores hold them now. */
  readonly connections: () => readonly ConnectionView[]
  readonly bindingOf: (sessionId: string, connectionId: string) => SessionBinding | undefined
  readonly databasesOf: (connectionId: string) => readonly string[] | null
  /** Loads the database list of a connection once (the browse store's ensureDatabases). */
  readonly ensureDatabases: (connectionId: string) => Promise<void>
  /** The Host call behind a pick: the connection joins the conversation's target set. */
  readonly addTarget: (sessionId: string, connectionId: string, database: string | null) => Promise<unknown>
  readonly report: (message: string) => void
  readonly t: MentionTranslate
}

/** The DSH input-trigger source (`ctx.inputTriggers.registerSource`), built over the workbench stores. */
export function createConnectionMentionSource(deps: ConnectionMentionDeps): InputTriggerSource {
  const snapshot = (): MentionCandidatesDeps => ({ connections: deps.connections(), databasesOf: deps.databasesOf, bindingOf: deps.bindingOf, t: deps.t })
  const connectionById = (connectionId: string): ConnectionView | undefined => deps.connections().find((candidate) => candidate.id === connectionId)
  const mentionTextOf = (ref: string): string => {
    const { connectionId, database } = parseMentionRef(ref)
    const connection = connectionById(connectionId)
    return connection === undefined ? ref : mentionText(connection.name, database)
  }
  return {
    trigger: '@',
    name: MENTION_SOURCE,
    order: 5,
    showGroupTitle: false,
    async candidates(session: ClientSessionContext, req: CandidateRequest): Promise<readonly InputTriggerCandidate[]> {
      const { name, database } = parseMentionQuery(req.query.trim())
      if (database !== undefined) {
        const connection = connectionById(name) ?? deps.connections().find((candidate) => matches(candidate.name, name.replace(/^""/u, '')))
        if (connection === undefined || deps.databasesOf(connection.id) !== null) return connectionMentionCandidates(snapshot(), session.sessionId, req.query)
        await deps.ensureDatabases(connection.id)
        if (req.signal.aborted) return []
      }
      return connectionMentionCandidates(snapshot(), session.sessionId, req.query)
    },
    header(_session: ClientSessionContext, req: HeaderRequest) {
      const { database } = parseMentionQuery(req.query.trim())
      if (database === undefined || !req.drilled) return undefined
      const { name } = parseMentionQuery(req.query.trim())
      const connection = deps.connections().find((candidate) => candidate.name.toLowerCase() === name.replace(/^""/u, '').toLowerCase())
      return [
        { label: deps.t('mention.section'), value: '' },
        { label: connection?.name ?? name, value: '', current: true },
      ]
    },
    onPick({ candidate, session, action }: InputTriggerPick): PickOutcome {
      const ref = candidate.value ?? ''
      // The header's first crumb (value '') returns to the connection list.
      if (ref === '') return { text: '@', continue: true }
      if (action === 'drill') {
        const connection = connectionById(ref)
        return connection === undefined ? undefined : { text: `${mentionText(connection.name)}/`, continue: true }
      }
      const { connectionId, database } = parseMentionRef(ref)
      const connection = connectionById(connectionId)
      if (connection === undefined) return undefined
      void deps.addTarget(session.sessionId, connectionId, database).catch((error: unknown) => deps.report(error instanceof Error ? error.message : String(error)))
      return { insert: { source: MENTION_SOURCE, ref, label: mentionText(connection.name, database), clipboardText: mentionText(connection.name, database) } }
    },
    lexicon() {
      return deps.connections().map((connection) => connection.name)
    },
    codec: {
      // The clipboard / persisted spelling of a reference is the draft text (`@uat`, `@uat/app`), not the id.
      clipboardText: (ref) => mentionTextOf(ref),
      serialize: (ref) => Promise.resolve(serializeMention(deps.connections(), ref)),
    },
  }
}
