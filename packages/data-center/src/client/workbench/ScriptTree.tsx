/**
 * SQL script tree in the connection sidebar (DBeaver-style): the configured folder's `.sql` files as
 * a collapsible tree with a folder chooser and a refresh; a click opens a file in a SQL tab and the
 * file bound to the active editor is highlighted. Saving is an editor action (the editor tab strip's
 * button and Ctrl+S); only the save-name dialog is hosted here.
 */
import { useEffect, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import type { ScriptNode } from '../../shared/types.ts'
import { t } from '../i18n.ts'
import { selectActiveDetail, selectActiveSqlTab } from '../store/editorStore.ts'
import { useStoreSelector } from '../store/react.ts'
import { useWorkbench } from './bridge.ts'
import { FolderIcon, ScriptIcon } from './icons.tsx'
import { errorText, Modal, ui } from './ui.tsx'

const FOLDER_COLOR = 'var(--dsw-alias-state-warn-primary)'
/** SQL files share the keyword blue of the editor's syntax highlighting. */
const SCRIPT_COLOR = 'var(--dsw-alias-state-business-primary)'

/** Characters a file name may not carry on some platform; the dialog's default name replaces them. */
const UNSAFE_NAME = /[\\/:*?"<>|\0]/g

/** The dialog's default file name: the tab title made safe, with the `.sql` suffix. */
export function defaultScriptName(title: string): string {
  const base = title.replace(UNSAFE_NAME, '_').trim()
  return `${base === '' ? 'script' : base}.sql`
}

export function ScriptTree({ style }: { readonly style?: CSSProperties }): ReactNode {
  const { stores } = useWorkbench()
  const { scripts, editor, preferences } = stores
  const folder = useStoreSelector(preferences.store, (state) => state.prefs?.preferences.scriptsFolder)
  const tree = useStoreSelector(scripts.store, (state) => state.tree)
  const loading = useStoreSelector(scripts.store, (state) => state.loading)
  const error = useStoreSelector(scripts.store, (state) => state.error)
  const pendingSave = useStoreSelector(scripts.store, (state) => state.pendingSave)
  const saveError = useStoreSelector(scripts.store, (state) => state.saveError)
  const saving = useStoreSelector(scripts.store, (state) => state.saving)
  const activeSqlTab = useStoreSelector(editor.store, selectActiveSqlTab)
  const activeDetail = useStoreSelector(editor.store, selectActiveDetail)
  const collapsed = useStoreSelector(scripts.store, (state) => state.collapsed)
  const [choosing, setChoosing] = useState(false)

  // The tree follows the configured folder: loaded once it is set and again whenever it changes.
  useEffect(() => { void scripts.reload() }, [scripts, folder])

  const choose = async (): Promise<void> => {
    setChoosing(true)
    try {
      const picked = await scripts.chooseFolder()
      if (picked !== null) await scripts.setFolder(picked)
    } finally { setChoosing(false) }
  }
  const toggle = scripts.toggleFolder
  const activePath = activeDetail === undefined ? activeSqlTab?.scriptPath : undefined
  const rootLabel = folder === undefined ? '' : folder.split(/[\\/]/).filter((part) => part !== '').pop() ?? folder
  const hasFolder = folder !== undefined && folder !== ''

  return (
    <div className="dc-panel" style={{ ...style, borderTop: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)' }} data-dc-scripts="">
      <div className="dc-header" style={{ flexWrap: 'wrap' }}>
        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={folder}>{t('SQL 脚本')}</span>
        <button type="button" className="dc-btn dc-btn-ghost" onClick={() => void choose()} disabled={choosing} title={t('选择脚本文件夹')} aria-label={t('选择脚本文件夹')} data-dc-scripts-choose="">
          <FolderIcon style={{ color: FOLDER_COLOR }} />
          {choosing ? t('选择中…') : t('文件夹')}
        </button>
        <button type="button" className="dc-btn dc-btn-ghost" onClick={() => void scripts.reload()} disabled={!hasFolder || loading} title={t('重新加载脚本列表')} aria-label={t('重新加载脚本列表')} data-dc-scripts-refresh="">⟳</button>
      </div>
      <div style={{ ...ui.scroll, padding: '0 4px 6px' }} role="tree" aria-label={t('SQL 脚本')} data-dc-scripts-tree="">
        {!hasFolder ? (
          <div className="dc-muted" style={{ padding: '4px 6px', lineHeight: 1.5 }} data-dc-scripts-empty="">{t('还没有选择脚本文件夹。点「文件夹」选择一个后，这里列出其中的 .sql 文件；Ctrl+S 把当前 SQL 标签保存进去。')}</div>
        ) : error !== undefined ? (
          <div className="dc-error" role="alert" style={{ padding: '4px 6px' }} data-dc-scripts-error="">{errorText(error)}</div>
        ) : tree === undefined || (loading && tree.entries.length === 0) ? (
          <div className="dc-muted" style={{ padding: '4px 6px' }} data-dc-scripts-loading="">{t('正在读取脚本…')}</div>
        ) : tree.entries.length === 0 ? (
          <div className="dc-muted" style={{ padding: '4px 6px' }} data-dc-scripts-none="">{t('该文件夹下没有 .sql 文件。')}</div>
        ) : (
          <TreeRow node={{ name: rootLabel, path: '', kind: 'folder', children: tree.entries }} level={1} collapsed={collapsed} activePath={activePath} onToggle={toggle} onOpen={(path) => void scripts.open(path)} />
        )}
      </div>
      {pendingSave !== undefined && (
        <SaveScriptDialog pending={pendingSave} error={saveError} busy={saving} onSave={(name) => void scripts.saveAs(name)} onCancel={() => scripts.cancelSave()} />
      )}
    </div>
  )
}

function TreeRow({ node, level, collapsed, activePath, onToggle, onOpen }: {
  readonly node: ScriptNode
  readonly level: number
  readonly collapsed: ReadonlySet<string>
  readonly activePath: string | undefined
  readonly onToggle: (path: string) => void
  readonly onOpen: (path: string) => void
}): ReactNode {
  const folder = node.kind === 'folder'
  const expanded = folder && !collapsed.has(node.path)
  const active = !folder && node.path === activePath
  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.nativeEvent.isComposing) return
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    if (folder) onToggle(node.path); else onOpen(node.path)
  }
  const row = (
    <div role="treeitem" aria-level={level} aria-expanded={folder ? expanded : undefined} aria-selected={folder ? undefined : active} tabIndex={0}
      data-dc-script={node.path === '' ? undefined : node.path} data-dc-script-kind={folder ? 'folder' : 'file'} data-dc-script-active={active ? '' : undefined}
      title={folder ? node.name : `${node.name} · ${node.path}`}
      onClick={() => { if (folder) onToggle(node.path); else onOpen(node.path) }} onKeyDown={onKeyDown}
      style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '2px 4px', paddingLeft: 4 + (level - 1) * 14, cursor: 'pointer', borderRadius: 'var(--dsw-radius-sm, 4px)',
        background: active ? 'var(--dsw-alias-interactive-bg-active)' : 'transparent',
        color: active ? 'var(--dsw-alias-brand-primary)' : folder ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)',
        fontWeight: folder ? 600 : 400,
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
      <span aria-hidden="true" style={{ width: 12, flex: 'none', textAlign: 'center', color: 'var(--dsw-alias-label-tertiary)' }}>{folder ? (expanded ? '▾' : '▸') : ''}</span>
      {folder ? <FolderIcon open={expanded} style={{ color: FOLDER_COLOR }} /> : <ScriptIcon style={{ color: active ? 'currentColor' : SCRIPT_COLOR }} />}
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{node.name}</span>
    </div>
  )
  if (!folder || !expanded) return row
  return (
    <>
      {row}
      <div role="group">
        {(node.children ?? []).map((child) => (
          <TreeRow key={child.path} node={child} level={level + 1} collapsed={collapsed} activePath={activePath} onToggle={onToggle} onOpen={onOpen} />
        ))}
      </div>
    </>
  )
}

function SaveScriptDialog({ pending, error, busy, onSave, onCancel }: {
  readonly pending: { readonly tabId: string; readonly title: string }
  readonly error: { readonly code?: string; readonly message?: string } | undefined
  readonly busy: boolean
  readonly onSave: (fileName: string) => void
  readonly onCancel: () => void
}): ReactNode {
  const [name, setName] = useState(() => defaultScriptName(pending.title))
  const submit = (): void => { if (!busy && name.trim() !== '') onSave(name) }
  return (
    <Modal title={t('保存脚本')} onClose={() => { if (!busy) onCancel() }}>
      <div style={{ lineHeight: 1.6 }}>{t('把「{title}」保存到脚本文件夹：', { title: pending.title })}</div>
      <input className="dc-input" data-dc-modal-autofocus="" data-dc-scripts-name="" aria-label={t('文件名')} placeholder={t('文件名（可含子目录，如 reports/daily.sql）')}
        value={name} onChange={(event) => setName(event.target.value)} onFocus={(event) => event.target.select()}
        onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); submit() } }}
        style={{ width: '100%', boxSizing: 'border-box', marginTop: 6 }} />
      <div className="dc-muted" style={{ marginTop: 4, lineHeight: 1.5 }}>{t('文件名相对于脚本文件夹；可含子目录，缺少的目录会自动创建。')}</div>
      {error !== undefined && <div className="dc-error" role="alert" style={{ marginTop: 6 }} data-dc-scripts-save-error="">{errorText(error)}</div>}
      <div style={{ ...ui.row, justifyContent: 'flex-end', gap: 6, marginTop: 10 }}>
        <button type="button" className="dc-btn" onClick={onCancel} disabled={busy} data-dc-scripts-save-cancel="">{t('取消')}</button>
        <button type="button" className="dc-btn dc-btn-primary" onClick={submit} disabled={busy || name.trim() === ''} data-dc-scripts-save-ok="">{t('保存')}</button>
      </div>
    </Modal>
  )
}
