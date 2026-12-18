/**
 * Version floor arithmetic shared by the Host (capability gating) and the Client (banners).
 */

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
