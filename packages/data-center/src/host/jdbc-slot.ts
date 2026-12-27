/**
 * The cordis service the `driver-jdbc` bundle plugs itself into (`ctx.dataCenterJdbc`). Core creates
 * the slot in `apply` — before the controller child opens the runtime kernel — so a bundle that
 * loads earlier than the kernel keeps its provider queued; `bind` hands the queue to the kernel's
 * `JdbcRegistry`, and a later `attach` forwards at once. Architecture rule R2 forbids the core Host
 * from importing a DriverPack, so this hand-over at runtime is the only way the two meet.
 */
import type { JdbcProvider } from '@dsh-data-center/driver-sdk/wire'

export interface JdbcProviderSlot {
  /** Registers the bundle's provider; the returned function detaches it (plugin dispose). */
  attach(provider: JdbcProvider): () => void
  /** The provider currently attached, if any. */
  current(): JdbcProvider | undefined
}

export function createJdbcProviderSlot(): JdbcProviderSlot & { bind(registry: { attach(provider: JdbcProvider): () => void }): void } {
  let provider: JdbcProvider | undefined
  let registry: { attach(provider: JdbcProvider): () => void } | undefined
  let detachFromRegistry: (() => void) | undefined
  const clearRegistryAttachment = (): void => {
    const detach = detachFromRegistry
    detachFromRegistry = undefined
    detach?.()
  }
  const slot = {
    attach(next: JdbcProvider): () => void {
      if (provider !== undefined) throw new Error('A JDBC provider is already attached; the driver-jdbc bundle must be mounted once.')
      provider = next
      detachFromRegistry = registry?.attach(next)
      return () => {
        if (provider !== next) return
        provider = undefined
        clearRegistryAttachment()
      }
    },
    current(): JdbcProvider | undefined { return provider },
    bind(target: { attach(provider: JdbcProvider): () => void }): void {
      if (registry === target) return
      clearRegistryAttachment()
      registry = target
      if (provider !== undefined) detachFromRegistry = registry.attach(provider)
    },
  }
  return slot
}
