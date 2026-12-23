import type { RuntimeEnvironment } from '../runtime/environment.ts'

/** Arms one abort deadline through the injected scheduler and always clears its timer. */
export async function withRuntimeDeadline<T>(
  environment: Pick<RuntimeEnvironment, 'scheduler'>,
  timeoutMs: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  const timer = environment.scheduler.setTimeout(() => abortWithReason(controller), Math.max(1, timeoutMs))
  try {
    return await work(controller.signal)
  } finally {
    timer.clear()
  }
}

function abortWithReason(controller: AbortController): void {
  const error = new Error('The operation deadline elapsed.')
  error.name = 'TimeoutError'
  controller.abort(error)
}
