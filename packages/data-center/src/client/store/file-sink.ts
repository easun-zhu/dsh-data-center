/**
 * Client-side destination for artifact downloads.
 *
 * A streaming sink writes each downloaded chunk directly to the chosen file (File System Access
 * API), so even a 1 GiB artifact never accumulates in memory. When the environment has no
 * streaming sink, only small artifacts may use the buffered Blob fallback; TaskStore refuses
 * larger artifacts before starting the RPC stream.
 */
import type { TaskArtifact } from '../../shared/types.ts'

export interface FileSink {
  write(chunk: Uint8Array): Promise<void>
  close(): Promise<void>
  abort(): Promise<void>
}

export type FileSinkTarget = Pick<TaskArtifact, 'filename' | 'mime' | 'bytes'>

export interface FileSinkFactory {
  /** True when chunks are written as they arrive, without buffering the whole artifact. */
  readonly streaming: boolean
  /** Opens the destination before the first chunk is downloaded. */
  open(target: FileSinkTarget): Promise<FileSink>
}

/** Without a streaming sink, artifacts larger than this are refused before any bytes are read. */
export const MAX_BUFFERED_DOWNLOAD_BYTES = 64 * 1024 * 1024

interface WritableLike {
  write(chunk: Uint8Array): Promise<void>
  close(): Promise<void>
  abort?(): Promise<void>
}
interface FileHandleLike { createWritable(): Promise<WritableLike> }
interface PickerWindow { showSaveFilePicker?(options: { readonly suggestedName: string }): Promise<FileHandleLike> }

function bufferedSink(target: FileSinkTarget, doc: Document): FileSink {
  const parts: Uint8Array[] = []
  return {
    write: async (chunk) => { parts.push(chunk) },
    close: async () => {
      const url = URL.createObjectURL(new Blob(parts as BlobPart[], { type: target.mime }))
      const anchor = doc.createElement('a')
      anchor.href = url
      anchor.download = target.filename
      anchor.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      parts.length = 0
    },
    abort: async () => { parts.length = 0 },
  }
}

/**
 * Browser factory: streams through the File System Access API when the environment provides
 * `showSaveFilePicker`; otherwise the destination buffers and saves a Blob on close (TaskStore
 * allows that only for artifacts up to MAX_BUFFERED_DOWNLOAD_BYTES).
 */
export function createBrowserFileSinkFactory(environment: { readonly window?: unknown; readonly document?: unknown } = {}): FileSinkFactory {
  const win = (environment.window ?? (typeof window === 'undefined' ? undefined : window)) as PickerWindow | undefined
  const doc = (environment.document ?? (typeof document === 'undefined' ? undefined : document)) as Document | undefined
  const picker = typeof win?.showSaveFilePicker === 'function' ? win.showSaveFilePicker.bind(win) : undefined
  return {
    streaming: picker !== undefined,
    async open(target) {
      if (picker !== undefined) {
        const handle = await picker({ suggestedName: target.filename })
        const writable = await handle.createWritable()
        return {
          write: async (chunk) => { await writable.write(chunk) },
          close: async () => { await writable.close() },
          abort: async () => { try { await writable.abort?.() } catch { /* best effort */ } },
        }
      }
      if (doc === undefined) throw new Error('No file destination is available in this environment.')
      return bufferedSink(target, doc)
    },
  }
}
