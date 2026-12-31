/**
 * On-demand client chunk loader built on DSH's package-local module loader.
 *
 * The main `lib/client.js` and each optional `lib/client.<name>.js` are ordinary
 * `window.__ModuleLoader__.load(...)` registrations. DSH resolves package-local chunks from its
 * boot graph, including the package artifact revision and HMR replacement; our code only asks
 * the scoped `require.async("./client.<name>.js")` for the chunk it needs.
 */

export interface ClientChunks {
  readonly workbench: typeof import('./workbench/Workbench.tsx')
  readonly settings: typeof import('./workbench/settings/SettingsDialogs.tsx')
  readonly editor: typeof import('./workbench/SqlEditor.tsx')
  readonly 'result-edit': typeof import('./workbench/ResultEditor.tsx')
  readonly 'i18n-en': typeof import('./chunks/i18n-en.ts')
}
export type ChunkName = keyof ClientChunks

type RequireFn = (id: string) => unknown
interface ChunkRequire extends RequireFn {
  async(specifier: string, options?: { readonly deps?: readonly string[] }): Promise<unknown>
}

declare global {
  // The generated DSH client factory assigns the scoped module-loader require before user code runs.
  // eslint-disable-next-line no-var
  var __dshDataCenterRequire: ChunkRequire | undefined
}

function loaderRequire(): ChunkRequire {
  const scoped = globalThis.__dshDataCenterRequire
  if (scoped === undefined || typeof scoped.async !== 'function') {
    throw new Error('The DSH client module loader did not provide require.async for package-local chunks.')
  }
  return scoped
}

/**
 * Loads a chunk through DSH. Caching, concurrent requests, revision selection and retries after
 * an HMR invalidation remain owned by the host module system rather than duplicated here.
 */
export function loadChunk<K extends ChunkName>(name: K): Promise<ClientChunks[K]> {
  return loaderRequire().async(`./client.${name}.js`) as Promise<ClientChunks[K]>
}
