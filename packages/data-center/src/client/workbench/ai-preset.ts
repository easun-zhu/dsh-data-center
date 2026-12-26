/**
 * The workbench AI conversation runs under one Agent preset: the DBA preset mounts the `db_*` tools
 * and the persona that names the bound connection. A session under any other preset has neither, so
 * every path that hands the panel a session settles it under this preset first.
 */
export const DBA_PRESET = 'database-dba'

/** The preset projection of one listed session, as `sessions.list` carries it. */
export interface SessionPresetView {
  /** The preset the session's log records; null when it records none. */
  readonly agentPreset: string | null
  /** Whether the Host still accepts a preset change: no turn has started under the recorded one. */
  readonly selectable: boolean
}

/** What the panel does with a session that is not (or may no longer be) under the DBA preset. */
export type PresetDecision = 'reuse' | 'reselect' | 'replace'

/**
 * Decide how a session may serve the workbench conversation.
 *
 * - `reuse`: already the DBA preset.
 * - `reselect`: still selectable, so the Host can switch it back.
 * - `replace`: a turn already started under another preset, which fixes its tools for good, or the
 *   session is not listed at all (a stale hint); only a new session serves.
 */
export function decideSessionPreset(view: SessionPresetView | undefined, preset: string = DBA_PRESET): PresetDecision {
  if (view === undefined) return 'replace'
  if (view.agentPreset === preset) return 'reuse'
  return view.selectable ? 'reselect' : 'replace'
}

/** The session services the preset settlement needs; the panel's `AiSessionServices` supplies them. */
export interface PresetServices {
  /** The listed preset projection of a session; undefined while the list does not carry it. */
  presetOf?(sessionId: string): SessionPresetView | undefined
  /** Switch a still-selectable session to a preset; rejects when the Host refuses or the remote is absent. */
  selectPreset?(sessionId: string, agentPreset: string): Promise<void>
  /** Re-read a session's projections from its log; listed values can lag an unclean Host exit. */
  refreshProjections?(sessionId: string): Promise<void>
}

/**
 * Settle a remembered session under the DBA preset before the panel binds it: reused as is, switched
 * back while still selectable, or given up (`undefined`) so the caller creates a fresh session. A
 * refused switch also gives the session up: its tools would not be the DBA ones.
 */
export async function settleSessionPreset(services: PresetServices, sessionId: string): Promise<string | undefined> {
  if (services.refreshProjections !== undefined) await services.refreshProjections(sessionId).catch(() => undefined)
  const decision = decideSessionPreset(services.presetOf?.(sessionId))
  if (decision === 'reuse') return sessionId
  if (decision !== 'reselect' || services.selectPreset === undefined) return undefined
  try {
    await services.selectPreset(sessionId, DBA_PRESET)
    return sessionId
  } catch {
    return undefined
  }
}

/**
 * Keep a held session under the DBA preset while the Host still allows a change: the main view's
 * preset chip may switch a blank session that the panel also shows. One attempt per drifted state, so
 * a refusal is not retried on every list change; a started turn fixes the preset and ends the watch.
 */
export function watchSessionPreset(
  services: PresetServices,
  sessionId: string,
  subscribe: (listener: () => void) => () => void,
  report: (message: string) => void,
): () => void {
  let attempted: string | null | undefined
  let busy = false
  const check = (): void => {
    if (busy) return
    const view = services.presetOf?.(sessionId)
    if (decideSessionPreset(view) !== 'reselect' || services.selectPreset === undefined) return
    const drifted = view?.agentPreset ?? null
    if (attempted === drifted) return
    attempted = drifted
    busy = true
    void services.selectPreset(sessionId, DBA_PRESET)
      .catch((cause: unknown) => { report(cause instanceof Error ? cause.message : String(cause)) })
      .finally(() => { busy = false })
  }
  check()
  return subscribe(check)
}
