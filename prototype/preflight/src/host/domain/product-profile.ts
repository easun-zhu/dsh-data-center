import { DomainError } from './errors.ts'

export const ENGINES = ['mysql', 'postgres', 'sqlite', 'oracle'] as const
export type Engine = (typeof ENGINES)[number]
export type Flavor = 'native' | 'oceanbase'

export interface FlavorProfile {
  readonly displayName: string
  /** Parseable lower bound (major[.minor[.patch]]); compare with compareVersions. */
  readonly minimumVersion: string
  readonly capabilityNotes: string
  /**
   * `deferred`: modelled but not open for connections until its verification
   * environment exists (currently OceanBase in Oracle mode). `requireProduct`
   * refuses it; `resolveProduct` still returns it so the UI can explain why.
   */
  readonly status: 'available' | 'deferred'
  readonly deferredReason?: string
}

/**
 * One entry per engine, not per commercial product. Both OceanBase tenant
 * modes reuse their protocol engine's adapter and only select a capability
 * profile; this prevents a second copy of metadata/execute/tx code.
 */
export interface EngineAdapterDefinition {
  readonly engine: Engine
  readonly driver: 'mysql2' | 'pg' | 'node:sqlite' | 'oracledb-thin'
  readonly flavors: Readonly<Partial<Record<Flavor, FlavorProfile>>>
}

const ADAPTERS: Readonly<Record<Engine, EngineAdapterDefinition>> = Object.freeze({
  mysql: Object.freeze({
    engine: 'mysql' as const,
    driver: 'mysql2' as const,
    flavors: Object.freeze({
      native: Object.freeze({
        displayName: 'MySQL',
        minimumVersion: '8.0',
        capabilityNotes: 'MySQL baseline; EXPLAIN ANALYZE is a dynamic capability from 8.0.18.',
        status: 'available' as const,
      }),
      oceanbase: Object.freeze({
        displayName: 'OceanBase (MySQL mode)',
        minimumVersion: '4.1',
        capabilityNotes: 'Reuse the MySQL protocol adapter; disable MySQL-8-only probes/statements via the flavor capability profile.',
        status: 'available' as const,
      }),
    }),
  }),
  postgres: Object.freeze({
    engine: 'postgres' as const,
    driver: 'pg' as const,
    flavors: Object.freeze({
      native: Object.freeze({
        displayName: 'PostgreSQL',
        minimumVersion: '14',
        capabilityNotes: 'pg_catalog metadata and EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON).',
        status: 'available' as const,
      }),
    }),
  }),
  sqlite: Object.freeze({
    engine: 'sqlite' as const,
    driver: 'node:sqlite' as const,
    flavors: Object.freeze({
      native: Object.freeze({
        displayName: 'SQLite',
        minimumVersion: '3.45',
        capabilityNotes: 'Synchronous built-in driver runs in a worker thread; no sessions/procedures.',
        status: 'available' as const,
      }),
    }),
  }),
  oracle: Object.freeze({
    engine: 'oracle' as const,
    driver: 'oracledb-thin' as const,
    flavors: Object.freeze({
      native: Object.freeze({
        displayName: 'Oracle',
        minimumVersion: '19',
        capabilityNotes: 'Oracle baseline via the thin driver.',
        status: 'available' as const,
      }),
      oceanbase: Object.freeze({
        displayName: 'OceanBase (Oracle mode)',
        minimumVersion: '4.1',
        capabilityNotes: 'Reuse the Oracle protocol adapter; discovered capabilities decide whether a DBMS_XPLAN/management feature is available.',
        status: 'deferred' as const,
        deferredReason: 'No OceanBase Oracle-mode environment is available to verify the thin driver; reopen once S5 can run against one.',
      }),
    }),
  }),
})

export interface ProductProfile extends FlavorProfile {
  readonly key: string
  readonly engine: Engine
  readonly flavor: Flavor
  readonly adapter: EngineAdapterDefinition
}

export function productKey(engine: Engine, flavor: Flavor): string {
  return `${engine}+${flavor}`
}

/**
 * Built from the four engine adapters. The six entries are four engines plus
 * two OceanBase compatibility modes; no adapter object is copied per flavor.
 * One of them (oracle+oceanbase) is deferred, not removed, so reopening it is
 * a one-line change once a verification environment exists.
 */
export const PRODUCT_PROFILES: readonly ProductProfile[] = Object.freeze(
  ENGINES.flatMap((engine) => {
    const adapter = ADAPTERS[engine]
    return (Object.entries(adapter.flavors) as [Flavor, FlavorProfile][]).map(([flavor, details]) =>
      Object.freeze({
        ...details,
        key: productKey(engine, flavor),
        engine,
        flavor,
        adapter,
      }),
    )
  }),
)

export const AVAILABLE_PRODUCT_PROFILES: readonly ProductProfile[] = Object.freeze(
  PRODUCT_PROFILES.filter((profile) => profile.status === 'available'),
)

const PROFILES_BY_KEY = new Map(PRODUCT_PROFILES.map((profile) => [profile.key, profile]))

export function getEngineAdapter(engine: Engine): EngineAdapterDefinition {
  return ADAPTERS[engine]
}

/** Returns deferred profiles too; callers that open connections use requireProduct. */
export function resolveProduct(engine: Engine, flavor: Flavor): ProductProfile | undefined {
  return PROFILES_BY_KEY.get(productKey(engine, flavor))
}

/** The only way a connection obtains its profile: fails closed on unknown and on deferred products. */
export function requireProduct(engine: Engine, flavor: Flavor): ProductProfile {
  const profile = resolveProduct(engine, flavor)
  if (!profile) {
    throw new DomainError('database/unsupported', 'This engine/flavor combination is not a supported product profile.', {
      engine,
      flavor,
    })
  }
  if (profile.status === 'deferred') {
    throw new DomainError('database/unsupported', `${profile.displayName} is not open for connections yet: ${profile.deferredReason ?? ''}`.trim(), {
      engine,
      flavor,
      status: 'deferred',
    })
  }
  return profile
}

/** "19c", "8.0.34", "8.0.0-commercial", "PostgreSQL 16.3" → numeric parts; trailing letters are ignored. */
export function parseVersion(version: string): readonly number[] {
  const match = /(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(version)
  if (!match) return []
  return match.slice(1).filter((part): part is string => part !== undefined).map(Number)
}

/** -1 when a < b, 0 when equal on the known parts, 1 when a > b. Missing parts count as 0. */
export function compareVersions(a: readonly number[], b: readonly number[]): -1 | 0 | 1 {
  const length = Math.max(a.length, b.length)
  for (let i = 0; i < length; i += 1) {
    const left = a[i] ?? 0
    const right = b[i] ?? 0
    if (left < right) return -1
    if (left > right) return 1
  }
  return 0
}

/** A detected server version against the profile's floor; an unparsable version is unsupported. */
export function isSupportedVersion(profile: ProductProfile, detectedVersion: string): boolean {
  const detected = parseVersion(detectedVersion)
  if (detected.length === 0) return false
  return compareVersions(detected, parseVersion(profile.minimumVersion)) >= 0
}
