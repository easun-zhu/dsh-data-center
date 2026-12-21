import type { Context } from '@deepseek-ai/cordis'
import { DriverCatalog } from './catalog.ts'
import { createFeatureRegistry } from './features.ts'
import { Config } from './config.ts'
import { DatabaseController } from './remote/generated-controller.ts'

export { Config }
export const name = 'dsh-data-center'

export function apply(ctx: Context, config: Config): void {
  const features = createFeatureRegistry()
  const catalog = new DriverCatalog(features)
  ctx.effect(() => () => catalog.shutdown(), 'database: DriverCatalog shutdown')
  ;(ctx as unknown as { provide(name: string, value: unknown): void }).provide('dataCenterDrivers', catalog)
  ;(ctx as unknown as { provide(name: string, value: unknown): void }).provide('dataCenterCatalog', catalog)
  ;(ctx as unknown as { plugin(plugin: unknown, config?: unknown): unknown }).plugin(DatabaseController, config)
}

export type { DatabaseController }
