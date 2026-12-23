/**
 * On-demand client chunk loader.
 *
 * The main `lib/client.js` stays a single `window.__ModuleLoader__.load` registration (the DSH
 * plugin contract). Optional code is built as classic scripts under `lib/client-chunks/<name>.js`
 * that register a factory on `globalThis.__dshDcRuntime.factories[name]`; the shell captures its
 * own script URL at evaluation time so chunk URLs resolve next to it (preserving cache-busting
 * query parameters). Factories receive the module loader's `require`, so React stays external.
 */

export interface ClientChunks {
  readonly workbench: typeof import('./workbench/Workbench.tsx')
  readonly editor: typeof import('./workbench/SqlEditor.tsx')
  readonly 'i18n-en': typeof import('./chunks/i18n-en.ts')
  readonly exporters: typeof import('./workbench/exporters.ts')
}
export type ChunkName = keyof ClientChunks

type RequireFn = (id: string) => unknown
type ChunkFactory = (require: RequireFn) => unknown

interface ChunkHost {
  require?: RequireFn
  baseUrl: string
  factories: Partial<Record<ChunkName, ChunkFactory>>
  loaded: Partial<Record<ChunkName, unknown>>
  loading: Partial<Record<ChunkName, Promise<unknown>>>
}

declare global {
  // eslint-disable-next-line no-var -- the classic client script banner initialises this global
  var __dshDcRuntime: ChunkHost | undefined
}

function host(): ChunkHost {
  const global = globalThis as typeof globalThis & { __dshDcRuntime?: Partial<ChunkHost> }
  const current = global.__dshDcRuntime
  const runtime: ChunkHost = {
    ...(current ?? {}), baseUrl: current?.baseUrl ?? '',
    factories: current?.factories ?? {}, loaded: current?.loaded ?? {}, loading: current?.loading ?? {},
  }
  global.__dshDcRuntime = runtime
  return runtime
}

function missingRequire(id: string): never {
  throw new Error(`Client chunk requested module "${id}" without a module loader context.`)
}

/** Registers one chunk factory. Chunk scripts call this shape via the global runtime; tests use it directly. */
export function registerChunk(name: ChunkName, factory: ChunkFactory): void {
  host().factories[name] = factory
}

/** Absolute URL of a chunk next to the client script; query parameters (HMR/cache busting) are preserved. */
export function chunkUrl(name: ChunkName, baseUrl: string): string {
  if (baseUrl === '') throw new Error(`Cannot locate client chunk "${name}": the client script URL is unknown.`)
  const fallbackBase = typeof document === 'undefined' ? undefined : document.baseURI
  const base = new URL(baseUrl, fallbackBase)
  const url = new URL(`client-chunks/${name}.js`, base)
  if (base.search !== '') url.search = base.search
  return url.href
}

function loadScript(name: ChunkName, runtime: ChunkHost): Promise<void> {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return Promise.reject(new Error(`Client chunk "${name}" is not registered in this environment.`))
  }
  const url = chunkUrl(name, runtime.baseUrl)
  return new Promise<void>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = url
    script.async = true
    script.onload = () => { resolve() }
    script.onerror = () => {
      script.remove?.()
      reject(new Error(`Failed to load client chunk "${name}" from ${url}.`))
    }
    document.head.appendChild(script)
  })
}

/**
 * Loads (once) and returns a chunk's exports. Concurrent callers share one in-flight promise;
 * a failed load is not cached so a later retry can try again.
 */
export function loadChunk<K extends ChunkName>(name: K): Promise<ClientChunks[K]> {
  const runtime = host()
  if (runtime.loaded[name] !== undefined) return Promise.resolve(runtime.loaded[name] as ClientChunks[K])
  const pending = runtime.loading[name]
  if (pending !== undefined) return pending as Promise<ClientChunks[K]>
  const promise = (async (): Promise<ClientChunks[K]> => {
    let factory = runtime.factories[name]
    if (factory === undefined) {
      await loadScript(name, runtime)
      factory = runtime.factories[name]
    }
    if (factory === undefined) throw new Error(`Client chunk "${name}" did not register a factory.`)
    const value = factory(runtime.require ?? missingRequire)
    runtime.loaded[name] = value
    return value as ClientChunks[K]
  })().finally(() => { delete runtime.loading[name] })
  runtime.loading[name] = promise
  return promise
}
