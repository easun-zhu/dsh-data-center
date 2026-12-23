/**
 * Append-only event log with chunked persistence. Appending copies only the last chunk and the chunk
 * list (O(n / CHUNK)), not the whole event history, so a long-running stream never degrades
 * quadratically while every snapshot stays immutable.
 */
const CHUNK = 128

export interface EventLog<E> {
  readonly chunks: readonly (readonly E[])[]
  readonly length: number
  readonly last: E | undefined
}

export function emptyLog<E>(): EventLog<E> {
  return { chunks: [], length: 0, last: undefined }
}

export function appendLog<E>(log: EventLog<E>, event: E): EventLog<E> {
  const tail = log.chunks[log.chunks.length - 1]
  if (tail === undefined || tail.length >= CHUNK) return { chunks: [...log.chunks, [event]], length: log.length + 1, last: event }
  return { chunks: [...log.chunks.slice(0, -1), [...tail, event]], length: log.length + 1, last: event }
}

export function logToArray<E>(log: EventLog<E>): readonly E[] {
  if (log.chunks.length === 1) return log.chunks[0]!
  const out: E[] = []
  for (const chunk of log.chunks) out.push(...chunk)
  return out
}

/** The last event matching `predicate`, scanning newest chunks first. */
export function logFindLast<E>(log: EventLog<E>, predicate: (event: E) => boolean): E | undefined {
  for (let index = log.chunks.length - 1; index >= 0; index -= 1) {
    const chunk = log.chunks[index]!
    for (let position = chunk.length - 1; position >= 0; position -= 1) {
      const event = chunk[position]!
      if (predicate(event)) return event
    }
  }
  return undefined
}
