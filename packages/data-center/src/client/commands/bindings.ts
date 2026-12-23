/** Session-binding commands for the embedded AI conversation panel. */
import type { SessionBindingInput, SessionBindingRecord } from '../../shared/types.ts'
import type { DatabaseApi } from '../generated-api.ts'

export interface BindingCommands {
  list(sessionId: string): Promise<readonly SessionBindingRecord[]>
  bind(input: SessionBindingInput): Promise<SessionBindingRecord>
  remove(sessionId: string, connectionId: string): Promise<void>
}

export function createBindingCommands(deps: {
  readonly api: Pick<DatabaseApi, 'listSessionBindings' | 'bindSession' | 'removeSessionBinding'>
}): BindingCommands {
  return {
    list: (sessionId) => deps.api.listSessionBindings(sessionId),
    bind: (input) => deps.api.bindSession(input),
    remove: (sessionId, connectionId) => deps.api.removeSessionBinding(sessionId, connectionId),
  }
}
