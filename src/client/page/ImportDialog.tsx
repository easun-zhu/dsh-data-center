/**
 * Import connections from an export file (design §4 菜单：导入). The file is read and judged in the
 * browser with the shared parser and rules (`shared/connection-export.ts`, `connection-rules.ts`); the
 * summary names every entry as 新增 / 覆盖同名 / 无效 before anything is saved, and the Host still
 * re-checks each definition on save. Passwords never travel in the file: a connection that ends up
 * without its credential says so in the list (credentialMissing), and the user edits it.
 */
import { useRef, useState, type ReactNode } from 'react'
import type { ConnectionInput } from '../../shared/index.ts'
import { connectionTarget, parseConnectionsExport, type ConnectionsExportParseError, type ConnectionsImport, type ImportEntry } from '../../shared/index.ts'
import { errorText, toErrorInfo, useStore } from '../stores/index.ts'
import { ui, type Translate } from '../views/index.ts'
import { useWorkbench } from './context.tsx'
import { connectionIssueText } from './ConnectionPanel.tsx'
import { Modal } from './Modal.tsx'

type Status = 'new' | 'overwrite' | 'invalid'

interface Result {
  readonly imported: readonly string[]
  readonly failed: readonly { readonly name: string; readonly error: string }[]
}

export function ImportDialog(props: { readonly t: Translate; readonly onClose: () => void }): ReactNode {
  const { t, onClose } = props
  const workbench = useWorkbench()
  const connections = useStore(workbench.connections)
  const [imported, setImported] = useState<ConnectionsImport | null>(null)
  const [fileError, setFileError] = useState<ConnectionsExportParseError | null>(null)
  const [fileName, setFileName] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<Result | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)

  const statusOf = (entry: ImportEntry): Status => {
    if (entry.input === undefined) return 'invalid'
    return connections.items.some((item) => item.name === entry.input?.name) ? 'overwrite' : 'new'
  }
  const counts = (entries: readonly ImportEntry[]) => ({
    total: entries.length,
    added: entries.filter((entry) => statusOf(entry) === 'new').length,
    overwritten: entries.filter((entry) => statusOf(entry) === 'overwrite').length,
    invalid: entries.filter((entry) => statusOf(entry) === 'invalid').length,
  })
  const planned = imported === null ? [] : imported.entries.filter((entry) => statusOf(entry) !== 'invalid')

  const readFile = async (file: File): Promise<void> => {
    setResult(null)
    setFileName(file.name)
    const parsed = parseConnectionsExport(await file.text())
    if (!parsed.ok) { setImported(null); setFileError(parsed.error); return }
    setFileError(null)
    setImported(parsed.imported)
  }
  const run = async (): Promise<void> => {
    if (imported === null) return
    setBusy(true)
    const importedNames: string[] = []
    const failed: Result['failed'][number][] = []
    for (const entry of imported.entries) {
      if (entry.input === undefined || statusOf(entry) === 'invalid') continue
      const existing = connections.items.find((item) => item.name === entry.input?.name)
      const input: ConnectionInput = { ...entry.input, ...(existing === undefined ? {} : { id: existing.id }) }
      try {
        await workbench.connections.save(input)
        importedNames.push(entry.input.name)
      } catch (error) {
        failed.push({ name: entry.input.name, error: errorText(toErrorInfo(error)) })
      }
    }
    setBusy(false)
    setResult({ imported: importedNames, failed })
  }

  const fileErrorText = (error: ConnectionsExportParseError): string => {
    switch (error) {
      case 'not-json': return t('connections.importBadJson')
      case 'not-connections-file': return t('connections.importInvalidFile')
      case 'unsupported-version': return t('connections.importVersion')
    }
  }

  return (
    <Modal title={t('connections.importTitle')} onClose={onClose}>
      <input ref={fileInput} type="file" accept="application/json,.json" style={{ display: 'none' }} data-dc-import-file=""
        onChange={(event) => { const file = event.target.files?.[0]; if (file !== undefined) void readFile(file); event.target.value = '' }} />
      <div style={ui.muted}>{t('connections.importPasswordNote')}</div>
      {result === null && (
        <button type="button" style={ui.button} onClick={() => fileInput.current?.click()} disabled={busy} data-dc-import-pick="">
          {fileName ?? t('connections.importPick')}
        </button>
      )}
      {fileError !== null && <div style={ui.error} data-dc-import-error="">{fileErrorText(fileError)}</div>}
      {imported !== null && result === null && (() => {
        const c = counts(imported.entries)
        return (
          <>
            <div data-dc-import-summary="">{t('connections.importSummary', c)}</div>
            <div style={{ ...ui.scroll, maxHeight: 260, border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 6 }} data-dc-import-entries="">
              {imported.entries.map((entry) => {
                const status = statusOf(entry)
                return (
                  <div key={entry.index} data-dc-import-entry="" data-dc-import-status={status}
                    style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 8, padding: '3px 8px', borderBottom: '1px solid var(--dsw-alias-border-l1)', fontSize: 12 }}>
                    <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      <span style={ui.monospace}>{entry.name}</span>
                      {entry.input !== undefined && <span style={ui.muted}> · {connectionTarget(entry.input)}</span>}
                    </div>
                    <span style={status === 'invalid' ? ui.error : ui.muted}>{t(`connections.importStatus.${status}`)}</span>
                    {status === 'invalid' && (
                      <div style={{ ...ui.error, gridColumn: '1 / -1' }} data-dc-import-issues="">{entry.issues.map((issue) => connectionIssueText(t, issue)).join('；')}</div>
                    )}
                  </div>
                )
              })}
            </div>
            <div style={{ ...ui.row, justifyContent: 'flex-end', gap: 6, marginTop: 8 }}>
              <button type="button" style={ui.button} onClick={onClose} disabled={busy}>{t('connections.cancel')}</button>
              <button type="button" style={ui.button} onClick={() => fileInput.current?.click()} disabled={busy}>{t('connections.importPick')}</button>
              <button type="button" style={ui.buttonPrimary} onClick={() => { void run() }} disabled={busy || planned.length === 0} data-dc-import-run="">
                {t('connections.importRun', { n: planned.length })}
              </button>
            </div>
          </>
        )
      })()}
      {result !== null && (
        <div data-dc-import-result="">
          <div>{t('connections.importDone', { n: result.imported.length })}{result.failed.length > 0 ? ` · ${t('connections.importFailed', { n: result.failed.length })}` : ''}</div>
          {result.failed.map((failure) => <div key={failure.name} style={ui.error} data-dc-import-failure="">{failure.name}: {failure.error}</div>)}
          <div style={{ ...ui.row, justifyContent: 'flex-end', gap: 6, marginTop: 8 }}>
            <button type="button" style={ui.buttonPrimary} onClick={onClose}>{t('connections.close')}</button>
          </div>
        </div>
      )}
    </Modal>
  )
}
