import { createRoot } from 'react-dom/client'
import { currentCompletions, startCompletion } from '@codemirror/autocomplete'
import { EditorView } from '@codemirror/view'
import { basicSetup } from 'codemirror'
import { sql } from '@codemirror/lang-sql'
import { EditorState } from '@codemirror/state'
import { SqlEditor } from '../../packages/data-center/src/client/workbench/SqlEditor.tsx'
import type { SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'
import { completionNamespace, type SqlColumnLoader } from '../../packages/data-center/src/client/workbench/sql-completion.ts'
import { dialectFor } from '../../packages/data-center/src/client/workbench/editor-dialects.ts'

interface CompletionHarnessState {
  done: boolean
  phase: string
  errors: string[]
  results: Record<string, string[]>
}

const state: CompletionHarnessState = { done: false, phase: 'boot', errors: [], results: {} }
;(window as unknown as { __dcCompletionE2e: CompletionHarnessState }).__dcCompletionE2e = state
window.addEventListener('error', (event) => { state.errors.push(`error: ${event.message}`) })
window.addEventListener('unhandledrejection', (event) => { state.errors.push(`unhandledrejection: ${String((event as PromiseRejectionEvent).reason)}`) })

const profile = {
  editorLanguageId: 'oracle', identifierQuote: '"', stringQuote: "'", stringEscape: 'standard', supportsDollarQuote: false,
  lineComments: ['--'], blockComments: [{ start: '/*', end: '*/', nested: false }],
} as unknown as SqlAuthoringProfile

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function type(view: EditorView, text: string): Promise<void> {
  const pos = view.state.doc.length
  view.dispatch({
    changes: { from: pos, insert: text },
    selection: { anchor: pos + text.length },
    userEvent: 'input.type',
  })
  await wait(180)
}

async function typeFast(view: EditorView, text: string, waitMs: number): Promise<void> {
  const pos = view.state.doc.length
  view.dispatch({
    changes: { from: pos, insert: text },
    selection: { anchor: pos + text.length },
    userEvent: 'input.type',
  })
  await wait(waitMs)
}

async function backspace(view: EditorView, count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    const pos = view.state.doc.length
    view.dispatch({
      changes: { from: pos - 1, to: pos },
      selection: { anchor: pos - 1 },
      userEvent: 'delete.backward',
    })
  }
  await wait(100)
}

function labels(view: EditorView): string[] {
  return currentCompletions(view.state).map((option) => option.displayLabel ?? option.label)
}

interface Mounted {
  readonly root: ReturnType<typeof createRoot>
  readonly view: EditorView
}

async function mountEditor(
  value: string,
  namespace: Readonly<Record<string, readonly string[]>>,
  loadColumns?: SqlColumnLoader,
): Promise<Mounted> {
  const container = document.createElement('div')
  document.getElementById('root')!.append(container)
  const root = createRoot(container)
  root.render(
    <SqlEditor
      value={value}
      ariaLabel="completion test"
      placeholder=""
      profile={profile}
      namespace={namespace}
      defaultSchema="GAPS"
      loadColumns={loadColumns}
      onChange={() => undefined}
      onSelection={() => undefined}
      onRun={() => undefined}
    />,
  )
  await wait(50)
  const dom = container.querySelector<HTMLElement>('.cm-editor')
  if (dom === null) throw new Error('CodeMirror editor did not mount')
  const view = EditorView.findFromDOM(dom)
  if (view === null) throw new Error('could not find the EditorView')
  return { root, view }
}

async function run(): Promise<void> {
  const sync = await mountEditor('select u. from USERS u where u.', { USERS: ['USER_ID', 'ORDER_ID', 'ID', 'NAME'] })
  state.phase = 'sync'
  await type(sync.view, 'u')
  state.results.afterU = labels(sync.view)
  await type(sync.view, 's')
  state.results.afterUS = labels(sync.view)
  state.results.popupAfterUS = [...document.querySelectorAll<HTMLElement>('.cm-tooltip-autocomplete li')].map((item) => item.textContent ?? '')
  state.results.userIdApply = [String(currentCompletions(sync.view.state).find((option) => option.displayLabel === 'USER_ID')?.apply)]
  await backspace(sync.view, 2)
  await type(sync.view, 'i')
  state.results.afterI = labels(sync.view)
  await type(sync.view, 'd')
  state.results.afterID = labels(sync.view)
  sync.root.unmount()
  await wait(50)

  let releaseColumns: ((columns: readonly string[]) => void) | undefined
  const columnsReady = new Promise<readonly string[]>((resolve) => { releaseColumns = resolve })
  const asyncMount = await mountEditor('select t. from TABLE_25 t where t.', { TABLE_25: [] }, async () => columnsReady)
  state.phase = 'async'
  startCompletion(asyncMount.view)
  await wait(100)
  await typeFast(asyncMount.view, 'i', 25)
  await typeFast(asyncMount.view, 'd', 25)
  releaseColumns?.(['ID', 'USER_ID', 'DATA_ID'])
  await wait(350)
  state.results.asyncAfterID = labels(asyncMount.view)
  state.results.asyncPopupAfterID = [...document.querySelectorAll<HTMLElement>('.cm-tooltip-autocomplete li')].map((item) => item.textContent ?? '')
  asyncMount.root.unmount()
  await wait(50)

  const container = document.createElement('div')
  document.getElementById('root')!.append(container)
  const dialect = dialectFor(profile)
  const namespace = completionNamespace({ USERS: ['USER_ID', 'ORDER_ID', 'ID', 'NAME'] }, profile, dialect)
  const view = new EditorView({
    state: EditorState.create({
      doc: 'select u. from USERS u where u.',
      extensions: [basicSetup, sql({ dialect, schema: namespace, defaultSchema: 'GAPS' })],
    }),
    parent: container,
  })
  await type(view, 'u')
  state.results.builtInAfterU = labels(view)
  await type(view, 's')
  state.results.builtInAfterUS = labels(view)
  await backspace(view, 2)
  await type(view, 'i')
  await type(view, 'd')
  state.results.builtInAfterID = labels(view)
  state.phase = 'done'
  state.done = true
}

void run().catch((error: unknown) => {
  state.errors.push(String(error))
  state.phase = 'done'
  state.done = true
})
