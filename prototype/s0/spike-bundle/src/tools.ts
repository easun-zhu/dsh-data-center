/**
 * Subpath tool entry (`./tools`): the shape a preset row mounts so that `db_*` tools exist
 * only in sessions composed with that preset. One harmless tool for the spike.
 *
 * Contract (dsh-tools contracts.ts): `execute(args, exec)` returns the canonical JSON value
 * that `output.schema` declares; `output.render(args, value)` projects it to content blocks.
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'

export const name = 'dsh-data-center-s0-spike/tools'
export const inject = ['tools', 'approval', 'dcSpike']

const LOG_DIR = `${process.env.USERPROFILE ?? process.env.HOME}/.dsh-data-center-s0`
const LOG_FILE = `${LOG_DIR}/spike.log`

function log(line: string): void {
  try {
    mkdirSync(LOG_DIR, { recursive: true })
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`)
  } catch {
    /* probe only */
  }
}

export function apply(ctx: Context): void {
  ctx.tools.register({
    name: 'db_spike_ping',
    description: 'S0 spike tool: echoes text and reports the call identity the Host supplies (callId, agent id, signal). Exists only in sessions whose preset mounts the tools entry.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', description: 'text to echo' } },
      required: [],
    },
    output: {
      // Tool output schemas are the tool-schema subset: single type strings only, no type arrays.
      schema: {
        type: 'object',
        properties: {
          echo: { type: 'string' },
          callId: { type: 'string', description: 'empty when the Host supplied none' },
          agent: { type: 'string', description: 'session id, empty when the Host supplied none' },
          hasSignal: { type: 'boolean' },
        },
        required: ['echo', 'callId', 'agent', 'hasSignal'],
      },
      render(args: { text?: string }, value: { echo: string; callId: string; agent: string; hasSignal: boolean }) {
        return [{ type: 'text', text: `db_spike_ping: ${args.text ?? ''} callId=${value.callId || '-'} agent=${value.agent || '-'} signal=${value.hasSignal ? 'yes' : 'no'}` }]
      },
    },
    async execute(args: { text?: string }, exec: { callId?: string; agent?: { id: string }; signal?: AbortSignal }) {
      const value = { echo: args.text ?? '', callId: exec.callId ?? '', agent: exec.agent?.id ?? '', hasSignal: exec.signal !== undefined }
      log(`tool: db_spike_ping callId=${value.callId ?? '-'} agent=${value.agent ?? '-'} hasSignal=${value.hasSignal}`)
      return value
    },
  })
  log('tools: entry activated (preset scope) — db_spike_ping registered')

  // S7: the tool reads the `/db` binding of ITS OWN session, as the Host recorded it.
  const spike = (ctx as unknown as { dcSpike: { bindingOf(sessionId: string): string | undefined } }).dcSpike
  ctx.tools.register({
    name: 'db_spike_target',
    description: 'S0 spike tool: reports the database connection this session is bound to through /db.',
    parameters: { type: 'object', properties: {}, required: [] },
    output: {
      schema: { type: 'object', properties: { target: { type: 'string', description: 'empty when this session has no /db binding' } }, required: ['target'] },
      render(_args: unknown, value: { target: string }) {
        return [{ type: 'text', text: `db_spike_target: ${value.target || '(no /db binding in this session)'}` }]
      },
    },
    async execute(_args: unknown, exec: { callId?: string; agent?: { id: string } }) {
      const target = exec.agent ? spike.bindingOf(exec.agent.id) ?? '' : ''
      log(`tool: db_spike_target session=${exec.agent?.id ?? '-'} → ${target || '(none)'}`)
      return { target }
    },
  })

  // S7: the approval path. The tool reports the session policy it sees and the outcome of
  // ctx.approval.request(); the multi-line displayReason is what the approval card must render.
  const approval = (ctx as unknown as { approval: {
    overrideOf(session: unknown): string | undefined
    request(request: { agent: unknown; toolName: string; callId?: string; reason?: string; displayReason?: { en: string; zh: string }; signal?: AbortSignal }): Promise<string>
  } }).approval
  ctx.tools.register({
    name: 'db_spike_ask',
    description: 'S0 spike tool: asks the user for approval with a multi-line display reason and reports the outcome, so the approval card and the session policy can be verified.',
    parameters: {
      type: 'object',
      properties: { target: { type: 'string', description: 'connection name shown in the approval' } },
      required: ['target'],
    },
    output: {
      schema: {
        type: 'object',
        properties: { policy: { type: 'string', description: 'session approval policy, "default" when none is set' }, outcome: { type: 'string' } },
        required: ['policy', 'outcome'],
      },
      render(_args: unknown, value: { policy: string; outcome: string }) {
        return [{ type: 'text', text: `db_spike_ask: policy=${value.policy} outcome=${value.outcome}` }]
      },
    },
    async execute(args: { target: string }, exec: { callId?: string; agent?: { id: string; session?: unknown }; signal?: AbortSignal }) {
      const policy = exec.agent?.session === undefined ? 'default' : approval.overrideOf(exec.agent.session) ?? 'default'
      const outcome = await approval.request({
        agent: exec.agent,
        toolName: 'db_spike_ask',
        callId: exec.callId,
        reason: 'S0 spike: verify the approval card',
        displayReason: {
          en: `Run on connection "${args.target}":\n  1. SELECT * FROM dc_s5_probe\n  2. UPDATE dc_s5_probe SET v = 'x'   ← write\nThe second statement changes data.`,
          zh: `在连接「${args.target}」上执行：\n  1. SELECT * FROM dc_s5_probe\n  2. UPDATE dc_s5_probe SET v = 'x'   ← 写操作\n第二条语句会修改数据。`,
        },
        signal: exec.signal,
      })
      const value = { policy: policy ?? null, outcome }
      log(`tool: db_spike_ask policy=${policy} outcome=${outcome}`)
      return value
    },
  })
}
