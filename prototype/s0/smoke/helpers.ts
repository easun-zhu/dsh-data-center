/**
 * S0 spike helpers: environment-driven targets, reachability probe, URL parsing.
 * Smoke tests skip (never fail) when a server is not reachable, so the suite stays
 * green on machines without the S5 containers.
 */
import net from 'node:net'
import type { TestContext } from 'node:test'

export function env(name: string, fallback: string): string {
  const value = process.env[name]
  return value === undefined || value === '' ? fallback : value
}

export interface Target {
  readonly url: string
  readonly user: string
  readonly password: string
  readonly host: string
  readonly port: number
  readonly database: string
}

const DEFAULT_PORTS: Readonly<Record<string, number>> = { 'mysql:': 3306, 'postgres:': 5432, 'oracle:': 1521 }

export function parseTarget(url: string): Target {
  const parsed = new URL(url)
  return {
    url,
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    host: parsed.hostname,
    port: Number(parsed.port || DEFAULT_PORTS[parsed.protocol] || 0),
    database: parsed.pathname.replace(/^\//, ''),
  }
}

export function canConnect(port: number, host = '127.0.0.1', timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host })
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

/** Returns true (and marks the test skipped) when the target is not reachable. */
export async function skipUnless(t: TestContext, label: string, port: number, host = '127.0.0.1'): Promise<boolean> {
  if (await canConnect(port, host)) return false
  t.skip(`${label} is not reachable on ${host}:${port}; start the S5 container or point DC_SMOKE_* at a server`)
  return true
}

/** Resolves to the error instead of throwing, so a rejection never sits unhandled while we cancel it. */
export function outcome<T>(promise: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  return promise.then(
    (value) => ({ ok: true, value }),
    (error: unknown) => ({ ok: false, error }),
  )
}

export function elapsedMs(startedAt: number): number {
  return Date.now() - startedAt
}
