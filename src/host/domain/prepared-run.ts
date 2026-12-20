import { createHash } from 'node:crypto'
import { requireAgent, type Caller } from './authorization.ts'
import { DomainError } from '../../shared/index.ts'
import { decideAgent, type AiPolicy, type PolicyDecision, type PolicyReason } from './policy.ts'
import type { SqlCategory } from './sql-risk.ts'

export interface PreparedStatementInput {
  readonly rawSql: string
  readonly categories: readonly SqlCategory[]
  readonly noWhere: boolean
  readonly locks?: boolean
}

export interface PreparedConnection {
  readonly id: string
  readonly revision: number
  readonly readOnly: boolean
  readonly supported: boolean
  /** Shown on the approval card; never a secret. */
  readonly displayName?: string
  /** The user's environment label (`prod`, `uat`…; D27): leads the card's one line so a production target reads first. */
  readonly environment?: string
}

export interface PreparedStatement extends PreparedStatementInput {
  readonly index: number
}

/**
 * An immutable manifest of exactly what one Agent run will execute. DSH binds
 * an approval to one tool call (`allowed-once` for that callId), so no
 * cross-call ticket store is needed: prepare is pure, the approval card shows
 * this manifest, and execute re-derives it and compares the digest.
 */
export interface PreparedRun {
  readonly digest: string
  readonly connectionId: string
  readonly connectionRevision: number
  readonly policyRevision: number
  readonly statements: readonly PreparedStatement[]
  readonly decision: PolicyDecision
  /** Localized text for the native approval card, built from the frozen manifest. */
  readonly displayReason: { readonly zh: string; readonly en: string }
}

export type PrepareResult =
  | { readonly ok: false; readonly decision: PolicyDecision }
  | { readonly ok: true; readonly prepared: PreparedRun }

export interface CurrentFacts {
  readonly connectionId: string
  readonly connectionRevision: number
  readonly policyRevision: number
}

/** Exactly the outcomes DSH `approval.request` can return; `allowed-once` is the only grant. */
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/** The session's DSH approval policy; `never` rejects every request without prompting. */
export type SessionApprovalPolicy = 'ask' | 'never'

const DISPLAY_LINE_LIMIT = 200

function deepFreezeStatements(statements: readonly PreparedStatementInput[]): readonly PreparedStatement[] {
  return Object.freeze(statements.map((statement, index) => {
    if (typeof statement.rawSql !== 'string' || statement.rawSql.length === 0) {
      throw new DomainError('database/invalid-request', 'A prepared statement needs its exact SQL slice.', { field: 'sql' })
    }
    if (!Array.isArray(statement.categories) || statement.categories.length === 0) {
      throw new DomainError('database/invalid-request', 'Every statement needs at least one conservative category.', {
        field: 'categories',
      })
    }
    return Object.freeze({
      rawSql: statement.rawSql,
      categories: Object.freeze([...statement.categories]),
      noWhere: Boolean(statement.noWhere),
      locks: Boolean(statement.locks),
      index,
    })
  }))
}

function canonical(input: {
  readonly connectionId: string
  readonly connectionRevision: number
  readonly policyRevision: number
  readonly statements: readonly PreparedStatement[]
}): string {
  return JSON.stringify({
    connectionId: input.connectionId,
    connectionRevision: input.connectionRevision,
    policyRevision: input.policyRevision,
    statements: input.statements.map((s) => [s.rawSql, s.categories, s.noWhere, s.locks]),
  })
}

function manifestDigest(input: Parameters<typeof canonical>[0]): string {
  return createHash('sha256').update(canonical(input)).digest('hex')
}

/** Recompute the digest of a manifest; a mismatch means the manifest was rebuilt from different facts. */
export function preparedRunDigest(prepared: PreparedRun): string {
  return manifestDigest(prepared)
}

function preview(sql: string): string {
  const line = sql.replace(/\s+/g, ' ').trim()
  return line.length > DISPLAY_LINE_LIMIT ? `${line.slice(0, DISPLAY_LINE_LIMIT - 1)}…` : line
}

export function describePolicyReasons(reasons: readonly PolicyReason[]): { zh: string; en: string } {
  const zh: string[] = []
  const en: string[] = []
  for (const reason of reasons) {
    switch (reason.code) {
      case 'switch-off':
        zh.push(`关闭的开关：${reason.switch ?? reason.category ?? 'unknown'}`)
        en.push(`switch off: ${reason.switch ?? reason.category ?? 'unknown'}`)
        break
      case 'connection-readonly':
        zh.push('连接为只读')
        en.push('the connection is read-only')
        break
      case 'confirmation-no-where':
        zh.push('无 WHERE 的 UPDATE/DELETE 需要确认')
        en.push('UPDATE/DELETE without WHERE needs confirmation')
        break
      case 'confirmation-required':
        zh.push('允许的写操作仍需确认')
        en.push('allowed writes still need confirmation')
        break
      case 'locking-read':
        zh.push('锁定读会阻塞其他会话，需要确认')
        en.push('locking reads block other sessions and need confirmation')
        break
      default:
        zh.push('原始事务控制语句不能走普通执行入口')
        en.push('raw transaction control cannot use the normal run path')
    }
  }
  return { zh: zh.join('；'), en: en.join('; ') }
}

/**
 * The text the approval card shows — deliberately ONE line: DSH's approval card renders the
 * reason in a `<p>` without `white-space`, so newlines collapse (S0/S7). It names the target,
 * the statement count, the risk tags, the first write, and why confirmation is needed; the
 * full statement list is rendered by the tool view from the frozen manifest.
 */
export function buildDisplayReason(input: {
  readonly connection: PreparedConnection
  readonly statements: readonly PreparedStatement[]
  readonly decision: PolicyDecision
}): { zh: string; en: string } {
  const target = input.connection.displayName ?? input.connection.id
  const statements = input.statements
  const isWrite = (s: PreparedStatement): boolean => s.categories.some((category) => category !== 'read')
  const writes = statements.filter(isWrite)
  const tags = [...new Set(statements.flatMap((s) => [
    ...s.categories.filter((category) => category !== 'read'),
    s.noWhere ? 'no WHERE' : '',
    s.locks ? 'locks' : '',
  ]).filter(Boolean))]
  const suffix = (zh: string, en: string): { zh: string; en: string } => (input.decision.outcome === 'ask'
    ? { zh: `${zh} · 需要确认：${describePolicyReasons(input.decision.reasons).zh}`, en: `${en} · Needs confirmation: ${describePolicyReasons(input.decision.reasons).en}` }
    : { zh, en })
  const firstWrite = writes[0]
  const first = firstWrite === undefined
    ? { zh: '', en: '' }
    : { zh: ` · 首条写：${preview(firstWrite.rawSql)}`, en: ` · first write: ${preview(firstWrite.rawSql)}` }
  const tagText = tags.length === 0 ? '' : ` [${tags.join(',')}]`
  // D27: the environment label leads the line (`prod · orders · 1 条写语句`) — the one thing on the
  // approval card that tells a production target from a test one before anything else is read.
  const environmentText = input.connection.environment === undefined || input.connection.environment === '' ? '' : `${input.connection.environment} · `
  return suffix(
    `${environmentText}${target}${input.connection.readOnly ? '（只读）' : ''} · ${statements.length} 条语句 · ${writes.length === 0 ? '只读' : `${writes.length} 条写`}${tagText}${first.zh}`,
    `${environmentText}${target}${input.connection.readOnly ? ' (read-only)' : ''} · ${statements.length} statement(s) · ${writes.length === 0 ? 'read-only' : `${writes.length} write(s)`}${tagText}${first.en}`,
  )
}

/**
 * Pure prepare: freeze the exact slices, decide, and digest the manifest.
 * Only Agent callers prepare Agent runs; owner execution never goes through here.
 */
export function prepareRun(
  caller: Caller,
  request: { readonly statements: readonly PreparedStatementInput[] },
  snapshot: { readonly policy: Readonly<AiPolicy>; readonly connection: PreparedConnection },
): PrepareResult {
  requireAgent(caller)
  if (!snapshot.connection.supported) {
    throw new DomainError('database/version-unsupported', 'This database version or product is not supported.', {
      connectionId: snapshot.connection.id,
    })
  }
  if (!Array.isArray(request.statements) || request.statements.length === 0) {
    throw new DomainError('database/invalid-request', 'There is no statement to prepare.', { field: 'sql' })
  }

  const statements = deepFreezeStatements(request.statements)
  const decision = decideAgent(statements, snapshot.connection, snapshot.policy)
  if (decision.outcome === 'deny') return Object.freeze({ ok: false, decision })

  const facts = {
    connectionId: snapshot.connection.id,
    connectionRevision: snapshot.connection.revision,
    policyRevision: snapshot.policy.revision,
    statements,
  }
  return Object.freeze({
    ok: true,
    prepared: Object.freeze({
      digest: manifestDigest(facts),
      connectionId: facts.connectionId,
      connectionRevision: facts.connectionRevision,
      policyRevision: facts.policyRevision,
      statements,
      decision,
      displayReason: Object.freeze(buildDisplayReason({ connection: snapshot.connection, statements, decision })),
    }),
  })
}

/**
 * Before asking the human: a session whose approval policy is `never` rejects
 * every request silently, so say that instead of letting the model read a
 * rejection as the user's decision.
 */
export function requireConfirmable(prepared: PreparedRun, sessionPolicy: SessionApprovalPolicy): void {
  if (prepared.decision.outcome === 'ask' && sessionPolicy === 'never') {
    throw new DomainError(
      'database/approval-policy-never',
      "This session's approval policy is 'never', so the confirmation this run needs cannot be asked. Switch the session permission preset to ask, or lower the confirmation rules in the database settings.",
      { preparedDigest: prepared.digest },
    )
  }
}

/** After asking: only `allowed-once` proceeds; every other outcome is reported as what it was. */
export function settleApproval(prepared: PreparedRun, outcome: ApprovalOutcome): void {
  if (prepared.decision.outcome !== 'ask') return
  if (outcome === 'allowed-once') return
  throw new DomainError(
    'database/approval-required',
    outcome === 'rejected'
      ? 'The user rejected this database run.'
      : outcome === 'cancelled'
        ? 'The confirmation was cancelled before the user answered.'
        : 'No approval answerer was available, so the run failed closed.',
    { outcome, preparedDigest: prepared.digest },
  )
}

/**
 * Execute-time re-check: the facts the manifest was built from must still be
 * the facts now, and a re-derived manifest must carry the same digest.
 */
export function assertPreparedRunUnchanged(prepared: PreparedRun, current: CurrentFacts): void {
  if (
    current.connectionId !== prepared.connectionId
    || current.connectionRevision !== prepared.connectionRevision
    || current.policyRevision !== prepared.policyRevision
    || preparedRunDigest(prepared) !== prepared.digest
  ) {
    throw new DomainError('database/approval-stale', 'The connection or policy changed after this run was prepared.', {
      preparedDigest: prepared.digest,
    })
  }
}

export function decisionSummary(decision: PolicyDecision): string {
  if (decision.outcome === 'allow') return `allow${decision.requiresScriptLease ? ':script-lease' : ''}`
  return `${decision.outcome}:${decision.reasons.map((r) => `${r.code}/${r.category ?? '-'}`).join(',')}`
}
