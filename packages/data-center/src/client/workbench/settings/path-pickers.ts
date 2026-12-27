/**
 * Native path choosers for the settings dialogs, through the two narrow bridges the DSH Desktop
 * preload exposes on the application document (`lib/preload-app.cjs`):
 * `__DSH_DIRECTORY_PICKER__.pick()` opens the OS folder chooser and resolves the absolute path
 * (null when cancelled); `__DSH_HOST_PATHS__.pathFor(file)` reports the harness-host path of a
 * file the user picked through an `<input type="file">`. It is the pair the workspace directory
 * flow and the conversation's `@path` chips rely on, so nothing here reaches the Host.
 *
 * A served Web page has neither bridge: the typed path then stays the only way in, which is why
 * every picker button renders only while `canPickDirectory()` / `canPickFiles()` is true.
 */

export interface DirectoryPickerBridge {
  pick(): Promise<string | null>
}

export interface HostPathsBridge {
  /** Absolute harness-host path of one picked file, or empty when the shell has none for it. */
  pathFor(file: File): string
}

function directoryBridge(): DirectoryPickerBridge | undefined {
  return (globalThis as { __DSH_DIRECTORY_PICKER__?: DirectoryPickerBridge }).__DSH_DIRECTORY_PICKER__
}

function hostPathsBridge(): HostPathsBridge | undefined {
  return (globalThis as { __DSH_HOST_PATHS__?: HostPathsBridge }).__DSH_HOST_PATHS__
}

export function canPickDirectory(): boolean {
  return typeof directoryBridge()?.pick === 'function'
}

export function canPickFiles(): boolean {
  return typeof hostPathsBridge()?.pathFor === 'function'
}

/**
 * Opens the OS folder chooser. Call it from the click that asked for it (the chooser is modal
 * to the window); resolves undefined when the user cancels or the bridge is absent.
 */
export async function pickDirectory(): Promise<string | undefined> {
  const bridge = directoryBridge()
  if (bridge === undefined) return undefined
  const picked = await bridge.pick()
  return picked === null || picked === '' ? undefined : picked
}

/**
 * Lets the user choose files through a throw-away `<input type="file">` and resolves their
 * harness-host paths; files the shell has no path for are dropped. The promise settles when the
 * chooser reports a selection, or when the window regains focus without one (cancel); a shell
 * that opens no chooser at all leaves it pending, which costs nothing.
 */
export function pickFiles(options: { readonly accept?: string; readonly multiple?: boolean } = {}): Promise<string[]> {
  const bridge = hostPathsBridge()
  if (bridge === undefined) return Promise.resolve([])
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.style.display = 'none'
    input.setAttribute('data-dc-path-input', 'files')
    input.setAttribute('aria-hidden', 'true')
    input.tabIndex = -1
    if (options.accept !== undefined) input.accept = options.accept
    input.multiple = options.multiple === true
    let settled = false
    const finish = (paths: string[]): void => {
      if (settled) return
      settled = true
      window.removeEventListener('focus', onFocus)
      input.remove()
      resolve(paths)
    }
    // The chooser takes the focus away from the window; getting it back without a change means cancel.
    const onFocus = (): void => { window.setTimeout(() => finish([]), 500) }
    input.addEventListener('change', () => {
      const paths = [...(input.files ?? [])].map((file) => bridge.pathFor(file)).filter((path) => path !== '')
      finish(paths)
    }, { once: true })
    window.addEventListener('focus', onFocus)
    document.body.appendChild(input)
    input.click()
  })
}

/** The text area's lines plus the picked paths, without duplicates, blank lines dropped. */
export function mergePathLines(existing: string, added: readonly string[]): string {
  const lines = existing.split('\n').map((line) => line.trim()).filter((line) => line !== '')
  for (const path of added) if (!lines.includes(path)) lines.push(path)
  return lines.join('\n')
}
