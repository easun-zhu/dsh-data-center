/** Shared workspace layout helpers: every packages/driver-* directory is a DriverPack, no script names one. */
import { readdirSync } from 'node:fs'

export function discoverDriverDirs() {
  return readdirSync('packages', { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('driver-') && entry.name !== 'driver-sdk')
    .map((entry) => entry.name)
    .sort()
}

export function discoverDrivers() {
  return discoverDriverDirs().map((dir) => dir.slice('driver-'.length))
}
