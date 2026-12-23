/** React binding for on-demand client chunks: loading/error/retry state for one chunk. */
import { useCallback, useEffect, useState } from 'react'
import { loadChunk, type ChunkName, type ClientChunks } from './chunk-loader.ts'

export interface ChunkState<T> {
  readonly module: T | undefined
  readonly loading: boolean
  readonly error: string | undefined
  retry(): void
}

export function useChunk<K extends ChunkName>(name: K, enabled = true): ChunkState<ClientChunks[K]> {
  const [state, setState] = useState<{ readonly module?: ClientChunks[K]; readonly error?: string; readonly attempt: number }>({ attempt: 0 })
  const [loading, setLoading] = useState(false)
  useEffect(() => {
    if (!enabled || state.module !== undefined) return
    let alive = true
    setLoading(true)
    void loadChunk(name).then((module) => {
      if (!alive) return
      setState((current) => ({ ...current, module, error: undefined }))
      setLoading(false)
    }, (cause: unknown) => {
      if (!alive) return
      setState((current) => ({ ...current, error: cause instanceof Error ? cause.message : String(cause) }))
      setLoading(false)
    })
    return () => { alive = false }
  }, [name, enabled, state.attempt, state.module])
  const retry = useCallback(() => {
    setState((current) => ({ module: undefined, error: undefined, attempt: current.attempt + 1 }))
  }, [])
  return { module: state.module, loading, error: state.error, retry }
}
