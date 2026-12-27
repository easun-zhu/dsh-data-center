import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DriverCatalog } from '../../packages/data-center/src/host/catalog.ts'
import { createFeatureRegistry } from '../../packages/data-center/src/host/features/index.ts'
import { DEFAULT_RUNTIME_CONFIG, type Config, type RuntimeConfig } from '../../packages/data-center/src/host/config.ts'
import { RuntimeKernel } from '../../packages/data-center/src/host/kernel.ts'
import { MemoryCredentialStore } from '../../packages/data-center/src/host/storage/credentials.ts'
import { MemoryStorageDomain } from './memory-storage.ts'
import { createFakeDriver, type FakeBehavior, type FakeDriverState } from './fake-driver.ts'

export interface TestKernel {
  readonly kernel: RuntimeKernel
  readonly catalog: DriverCatalog
  readonly storage: MemoryStorageDomain
  readonly credentials: MemoryCredentialStore
  readonly driver: FakeDriverState
  readonly config: Config
  readonly dir: string
  setRuntime(patch: Partial<RuntimeConfig>): void
  close(): Promise<void>
}

export async function createTestKernel(options: { behavior?: FakeBehavior; productId?: string; config?: Partial<RuntimeConfig>; storage?: MemoryStorageDomain } = {}): Promise<TestKernel> {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-dc-test-'))
  // A storage handed in from a closed kernel models a host restart (the in-memory domain survives close/open).
  const storage = options.storage ?? new MemoryStorageDomain()
  const credentials = new MemoryCredentialStore()
  const catalog = new DriverCatalog(createFeatureRegistry())
  const driver = createFakeDriver(options.productId ?? 'fake', options.behavior ?? {})
  await catalog.register(driver.contribution)
  const runtime: RuntimeConfig = { ...DEFAULT_RUNTIME_CONFIG, ...(options.config ?? {}) }
  // The production Config schema validates ranges; tests need very short timers, so use the same
  // volatile reference shape directly.
  const config = { runtime: { get: () => runtime } } as unknown as Config
  const ctx = {
    storageDomain: storage,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    get(name: string) {
      if (name === 'credentials') return credentials
      if (name === 'dshHomePath') return (...parts: string[]) => join(dir, ...parts)
      return undefined
    },
    on(event: string, listener: (value: string) => void) {
      if (event === 'credentials/record-updated') return credentials.onRecordUpdated(listener)
      if (event === 'credentials/reference-updated') return credentials.onReferenceUpdated(listener)
      return () => undefined
    },
  }
  const kernel = await RuntimeKernel.open(ctx as never, config, catalog)
  return {
    kernel, catalog, storage, credentials, driver, config, dir,
    setRuntime(patch) {
      Object.assign(runtime, patch)
    },
    async close() {
      await kernel.shutdown().catch(() => undefined)
      await catalog.shutdown().catch(() => undefined)
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
