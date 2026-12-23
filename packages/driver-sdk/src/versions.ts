/**
 * Dotted numeric version comparison for minimum-version gates. Suffixes are ignored; missing parts are zero.
 */
export function parseVersion(version: string): readonly number[] {
  const match = /^\s*v?(\d+(?:\.\d+)*)/.exec(version)
  if (match === null) return []
  return match[1]!.split('.').map((part) => Number(part))
}

/** Negative when `a` is older than `b`, zero when equal, positive when newer. */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a)
  const right = parseVersion(b)
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}
