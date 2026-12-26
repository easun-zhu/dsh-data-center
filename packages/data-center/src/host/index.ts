import type { Context } from '@deepseek-ai/cordis'
import { DriverCatalog } from './catalog.ts'
import { createFeatureRegistry, FEATURE_MODULES } from './features/index.ts'
import { Config } from './config.ts'
import { DatabaseController } from './remote/generated-controller.ts'
import { agentToolsMount } from './agent-tools-mount.ts'
import { databasePreset } from './preset/registrar.ts'

export { Config }
export const name = 'dsh-data-center'

export function apply(ctx: Context, config: Config): void {
  const features = createFeatureRegistry(FEATURE_MODULES)
  const catalog = new DriverCatalog(features)
  ctx.effect(() => () => catalog.shutdown(), 'database: DriverCatalog shutdown')
  ;(ctx as unknown as { provide(name: string, value: unknown): void }).provide('dataCenterDrivers', catalog)
  ;(ctx as unknown as { provide(name: string, value: unknown): void }).provide('dataCenterCatalog', catalog)
  ;(ctx as unknown as { plugin(plugin: unknown, config?: unknown): unknown }).plugin(DatabaseController, config)
  ;(ctx as unknown as { plugin(plugin: unknown, config?: unknown): unknown }).plugin(agentToolsMount)
  ;(ctx as unknown as { plugin(plugin: unknown, config?: unknown): unknown }).plugin(databasePreset)
}

export type { DatabaseController }
