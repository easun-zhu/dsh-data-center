/**
 * 「发给 AI」(M4 round 4, D32): the workbench's SQL or plan goes into the bound conversation's draft as
 * an atomic quote (`insertQuote`, the contract the composer's own "quote selection" uses): the sent message
 * carries it as a Markdown blockquote, the composer shows the text itself, nothing is sent and no Agent is
 * woken — the question is the user's to write. The path is DSH's: the session scope's `conversation`
 * service resolves the per-session input facade, which refuses while the composer is busy (then `false`).
 */
import type { AiSessionServices } from '../stores/index.ts'

export interface QuoteTarget {
  readonly sessionId: string
}

/** The conversation to quote into: the connection's most recently bound primary session, else none. */
export function quoteTargetOf(ai: { latestSession(connectionId: string): string | undefined }, connectionId: string | null): QuoteTarget | undefined {
  if (connectionId === null) return undefined
  const sessionId = ai.latestSession(connectionId)
  return sessionId === undefined ? undefined : { sessionId }
}

/** Puts `text` into the session's draft as a quote; false when there is no draft to edit (services missing, session gone, composer busy). */
export function insertQuoteInto(services: AiSessionServices | undefined, target: QuoteTarget, text: string): boolean {
  if (services === undefined || text.trim() === '') return false
  const scope = services.sessions.scope?.(target.sessionId)
  if (scope === undefined) return false
  const conversation = scope.get('conversation') as { input: { for(ctx: unknown): { insertQuote(text: string): boolean } } } | undefined
  if (conversation === undefined) return false
  return conversation.input.for(scope).insertQuote(text.replace(/\r\n?/g, '\n'))
}

/** What a plan tab quotes: the compact tree first, the server's text below, capped so the draft stays editable. */
export function planQuoteText(tree: readonly string[], raw: string, cap = 8000): string {
  const head = tree.length === 0 ? '' : `${tree.join('\n')}\n\n`
  const body = raw.length > cap ? `${raw.slice(0, cap)}\n…` : raw
  return `${head}${body}`.trimEnd()
}
