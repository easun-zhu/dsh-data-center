/**
 * The spike's Remote service. Every method is also a probe: results and caller facts are
 * appended to a log file so the browser half's calls can be verified from disk.
 *
 * Deliberately no generated ./typert artifact: this is the SRC-mode path (the Gateway
 * parses parameter names and accepts JSON-safe values). See the S0 record for the
 * generated (strict) path.
 *
 * S4 part: the approval policy lives in a storage domain (D10), not in Config, so a change
 * applies on the next prepare without any plugin reload.
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { defineDomain, domainTable, type Domain } from '@deepseek-ai/dsh-storage-domain'
import z from 'zod'

export interface SpikeReply {
  readonly text: string
  readonly received: string
  /** JSON of the calling Peer's principal; `{ kind: 'owner' }` for the browser owner. */
  readonly principal: string
  readonly node: string
  readonly electron: string
}

export interface SpikeTick {
  readonly index: number
  readonly at: number
}

export interface SpikeReport {
  readonly step: string
  readonly detail: string
}

export interface SpikePolicy {
  readonly revision: number
  readonly requireApprovalForWrites: boolean
  readonly maxRows: number
}

export interface SpikePolicyPatch {
  readonly requireApprovalForWrites?: boolean
  readonly maxRows?: number
}

export interface NonOwnerProbe {
  readonly outcome: 'allowed' | 'denied' | 'error'
  readonly code?: string
  readonly reason?: string
  readonly message?: string
  readonly value?: unknown
}

const LOG_DIR = join(homedir(), '.dsh-data-center-s0')
export const LOG_FILE = join(LOG_DIR, 'spike.log')

function log(line: string): void {
  try {
    mkdirSync(LOG_DIR, { recursive: true })
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`)
  } catch {
    /* the log is a probe, never a failure */
  }
}

const policyRecord = z.object({
  revision: z.number().int().nonnegative(),
  requireApprovalForWrites: z.boolean(),
  maxRows: z.number().int().positive(),
})
const policySpec = defineDomain({
  name: 'dc_spike_policy',
  version: 1,
  tables: {
    policy: domainTable(policyRecord),
    // S2: the workbench Session id survives Host restarts too (D15: one workbench, one bound session).
    workbench: domainTable(z.object({ sessionId: z.string() })),
  },
})
const POLICY_KEY = 'default'
const DEFAULT_POLICY: SpikePolicy = { revision: 0, requireApprovalForWrites: true, maxRows: 1000 }

export class SpikeService extends TypertRemoteService {
  static inject = ['storageDomain', 'connection', 'typertGateway', 'commands']

  private domain: Domain<typeof policySpec> | undefined
  private readonly ready: Promise<void>
  private constructions = 0
  /** S7: `/db <connection>` bindings, keyed by the session the command ran in. */
  private readonly bindings = new Map<string, string>()

  constructor(ctx: Context) {
    super(ctx, 'dcSpike')
    this.constructions += 1
    log(`host: service constructed (#${this.constructions})`)
    // The disposer is registered synchronously; the handle arrives asynchronously.
    ctx.effect(() => () => {
      void this.domain?.close()
      this.domain = undefined
    }, 'dc-spike: policy domain')
    ctx.effect(() => () => log('host: service disposed'), 'dc-spike: log')
    // S7: a human command registered in the Host scope, so every ordinary session can bind with `/db`.
    ctx.effect(() => (ctx as unknown as { commands: { register(definition: unknown): () => void } }).commands.register({
      name: 'db',
      description: 'Bind this session to a database connection by name (S0 spike).',
      input: { hint: 'connection name' },
      handler: (invocation: { agent: { id: string }; rawInput: string }) => {
        const name = invocation.rawInput.trim()
        if (name === '') return { kind: 'error', text: 'usage: /db <connection>' }
        this.bindings.set(invocation.agent.id, name)
        log(`host: /db ${name} → session ${invocation.agent.id}`)
        return { kind: 'success', text: `bound to "${name}"` }
      },
    }), 'dc-spike: /db command')
    this.ready = this.openPolicyDomain()
  }

  /** The `/db` binding of one session (plain Host method, read by the preset's tools entry). */
  bindingOf(sessionId: string): string | undefined {
    return this.bindings.get(sessionId)
  }

  /** S2: remember the workbench Session so the next mount retains it. */
  @Remote
  async recordWorkbench(sessionId: string): Promise<{ readonly sessionId: string }> {
    await this.ready
    await this.domain!.table('workbench').put(POLICY_KEY, { sessionId })
    log(`host: workbench session recorded ${sessionId}`)
    return { sessionId }
  }

  @Remote
  async workbench(): Promise<{ readonly sessionId: string | null }> {
    await this.ready
    const sessionId = this.domain!.table('workbench').get(POLICY_KEY)?.sessionId ?? null
    log(`host: workbench lookup → ${sessionId ?? '(none)'}`)
    return { sessionId }
  }

  private async openPolicyDomain(): Promise<void> {
    const domain = await this.ctx.storageDomain.open(policySpec)
    this.domain = domain
    const table = domain.table('policy')
    if (table.get(POLICY_KEY) === undefined) await table.put(POLICY_KEY, DEFAULT_POLICY)
    log(`host: policy domain open; ${JSON.stringify(table.get(POLICY_KEY))}`)
  }

  private async currentPolicy(): Promise<SpikePolicy> {
    await this.ready
    return this.domain!.table('policy').get(POLICY_KEY)!
  }

  /** Unary probe: echoes the text and names the caller's principal. */
  @Remote
  ping(text: string): SpikeReply {
    const invocation = this.ctx.invocation
    const principal = JSON.stringify(invocation?.peer.principal ?? null)
    log(`host: ping(${JSON.stringify(text)}) principal=${principal}`)
    return {
      text: `pong: ${text}`,
      received: text,
      principal,
      node: process.versions.node,
      electron: process.versions.electron ?? '-',
    }
  }

  /** Stream probe: yields `count` ticks, honouring cancellation. */
  @Remote({ mode: 'stream' })
  async *watch(count: number, signal: AbortSignal): AsyncIterable<SpikeTick> {
    log(`host: watch(${count}) opened`)
    try {
      for (let index = 1; index <= count; index += 1) {
        if (signal.aborted) {
          log(`host: watch cancelled at ${index - 1}`)
          return
        }
        await new Promise((resolve) => setTimeout(resolve, 150))
        yield { index, at: Date.now() }
      }
      log(`host: watch(${count}) completed`)
    } finally {
      if (signal.aborted) log('host: watch finally after abort')
    }
  }

  /** The browser half reports its probe results here; the file is the evidence. */
  @Remote
  report(step: string, detail: string): SpikeReport {
    log(`client: ${step} ${detail}`)
    return { step, detail }
  }

  /** A failing Remote: the browser must see a RemoteError with this code. */
  @Remote
  refuse(): never {
    throw new RemoteError('dc-spike/refused', 'this Remote always refuses', { purpose: 'probe' })
  }

  /** S4: the policy as the domain holds it right now. */
  @Remote
  async policy(): Promise<SpikePolicy> {
    const policy = await this.currentPolicy()
    log(`host: policy → ${JSON.stringify(policy)}`)
    return policy
  }

  /** S4: durable write through the storage domain; revision bumps, no reload. */
  @Remote
  async setPolicy(patch: SpikePolicyPatch): Promise<SpikePolicy> {
    await this.ready
    const table = this.domain!.table('policy')
    await table.update(POLICY_KEY, (record) => ({
      ...record,
      ...(patch.requireApprovalForWrites === undefined ? {} : { requireApprovalForWrites: patch.requireApprovalForWrites }),
      ...(patch.maxRows === undefined ? {} : { maxRows: patch.maxRows }),
      revision: record.revision + 1,
    }))
    const policy = table.get(POLICY_KEY)!
    log(`host: setPolicy(${JSON.stringify(patch)}) → ${JSON.stringify(policy)}`)
    return policy
  }

  /** S4: what the "next prepare" would read — straight from the domain, same process object. */
  @Remote
  async prepare(): Promise<{ readonly policy: SpikePolicy; readonly generation: number }> {
    const policy = await this.currentPolicy()
    log(`host: prepare → ${JSON.stringify(policy)} constructionCount=${this.constructions}`)
    return { policy, generation: this.constructions }
  }

  /**
   * S4: a non-owner Peer calling a Remote through the Gateway. With no remote-access policy
   * for its principal kind the Gateway must refuse (`remote-access/denied`, reason `no-allow`)
   * before the business method runs.
   */
  @Remote
  async probeNonOwner(): Promise<NonOwnerProbe> {
    const connection = this.ctx.connection as { createPeer(options: { principal: unknown; interactions: 'none' }): { ctx: { dispose?(): void } } }
    const gateway = this.ctx.typertGateway as { invoke(request: unknown): Promise<unknown> }
    const peer = connection.createPeer({ principal: { kind: 'spike-guest' }, interactions: 'none' })
    try {
      const value = await gateway.invoke({ namespace: 'dcSpike', method: 'ping', args: { text: 'as-guest' }, peer })
      const outcome: NonOwnerProbe = { outcome: 'allowed', value: value as unknown }
      log(`host: probeNonOwner → ALLOWED ${JSON.stringify(value)}`)
      return outcome
    } catch (error) {
      const err = error as { code?: string; message?: string; details?: { reason?: string } }
      const outcome: NonOwnerProbe = { outcome: 'denied', code: err.code, reason: err.details?.reason, message: err.message }
      log(`host: probeNonOwner → ${err.code ?? 'error'} reason=${err.details?.reason ?? '-'} ${err.message ?? ''}`)
      return outcome
    } finally {
      peer.ctx.dispose?.()
    }
  }
}
