/**
 * Object search results (M4 round 6, D28): the hits of the connection list's search box, pushed down to
 * the server by the Host (`searchObjects`: tables, views, procedures and functions by name, ≤ 200). They
 * show under the connection rows while the box holds two or more characters and a working connection is
 * selected — the search runs against that connection. Grouped by database, a list box with its own
 * roaming: ↑ / ↓ move, ↑ on the first hit returns to the search box, Enter opens. A click opens the
 * object's detail in its connection's tab (plain = the structure, Alt / ⌘ = the data section); the
 * position goes through the detail-nav store, so it lands whether that tab is mounted or not. Hits count as
 * listed tables for completion (`sqlNamespaceOf`), so a found table completes at once.
 */
import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react'
import type { ObjectHit } from '../../shared/index.ts'
import { isPlainKey, rovingIndex, type Translate } from '../views/index.ts'
import type { ConnectionBrowse } from '../stores/index.ts'
import { groupHits, hitKey } from './searchModel.ts'

const KIND_GLYPH: Record<ObjectHit['kind'], string> = { table: 'T', view: 'V', procedure: 'P', function: 'F' }

export interface ObjectSearchResultsProps {
  readonly t: Translate
  readonly search: ConnectionBrowse['search']
  readonly connectionId: string
  readonly engine: string
  readonly onOpen: (hit: ObjectHit, event: { readonly altKey: boolean; readonly metaKey: boolean }) => void
  /** Focus goes back to the search box (↑ on the first hit). */
  readonly onBackToSearch: () => void
}

export function ObjectSearchResults(props: ObjectSearchResultsProps): ReactNode {
  const { t, search, connectionId, engine, onOpen, onBackToSearch } = props
  const list = useRef<HTMLDivElement>(null)

  useEffect(() => {
    // A fresh result starts with no stop but the first: the DOM focus stays where the user left it.
    list.current?.querySelectorAll<HTMLElement>('[role="option"]').forEach((option, index) => { option.tabIndex = index === 0 ? 0 : -1 })
  }, [search])

  if (search === null) return null
  const keydown = (event: KeyboardEvent<HTMLElement>): void => {
    if (!isPlainKey(event)) return
    const options = [...list.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? []]
    const index = options.indexOf(event.currentTarget)
    if (event.key === 'ArrowUp' && index === 0) { event.preventDefault(); onBackToSearch(); return }
    if (event.key === 'Enter') {
      const hit = search.hits.find((candidate) => hitKey(candidate) === event.currentTarget.dataset.dcHit)
      if (hit !== undefined) { event.preventDefault(); onOpen(hit, event) }
      return
    }
    const next = rovingIndex(event.key, index, options.length, { axis: 'vertical' })
    if (next === null) return
    event.preventDefault()
    options.forEach((option, position) => { option.tabIndex = position === next ? 0 : -1 })
    options[next]?.focus()
  }

  return (
    <div style={{ borderTop: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)' }} data-dc-object-search="" data-dc-object-search-connection={connectionId}>
      <div className="dc-header" style={{ padding: '6px 10px 2px' }} data-dc-object-search-title="">
        <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t('search.objectsTitle', { text: search.text })}</span>
        {search.loading && <span className="dc-muted">{t('status.loading')}</span>}
        {search.maybeMore && !search.loading && <span className="dc-muted" title={t('search.moreHint')}>{t('search.more')}</span>}
      </div>
      {engine === 'postgres' && <div className="dc-muted" style={{ padding: '0 10px 4px' }}>{t('search.pgNote')}</div>}
      {search.error !== null && <div className="dc-error" style={{ padding: '2px 10px' }} role="alert" data-dc-object-search-error="">{search.error.message}</div>}
      {!search.loading && search.error === null && search.hits.length === 0 && <div className="dc-muted" style={{ padding: '2px 10px 6px' }}>{t('search.none')}</div>}
      <div ref={list} role="listbox" aria-label={t('search.objectsTitle', { text: search.text })}>
        {groupHits(search.hits).map((group) => (
          <div key={group.database} role="group" aria-label={group.database}>
            <div className="dc-muted dc-mono" style={{ padding: '4px 10px 1px' }} aria-hidden="true">{group.database}</div>
            {group.hits.map((hit) => {
              const label = hit.schema === undefined ? hit.name : `${hit.schema}.${hit.name}`
              return (
                <div key={hitKey(hit)} role="option" aria-selected={false} data-dc-hit={hitKey(hit)} data-dc-object-kind={hit.kind} data-dc-object-name={hit.name}
                  tabIndex={-1} title={`${label} · ${t(`search.kind.${hit.kind}`)}`}
                  onMouseDown={(event) => { event.preventDefault(); onOpen(hit, event) }}
                  onKeyDown={keydown}
                  style={{ padding: '2px 10px 2px 18px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span className="dc-muted dc-mono" style={{ width: 10 }} aria-hidden="true">{KIND_GLYPH[hit.kind]}</span>
                  <span className="dc-mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
                  <span className="dc-muted" style={{ marginLeft: 'auto', whiteSpace: 'nowrap' }}>{t(`search.kind.${hit.kind}`)}</span>
                </div>
              )
            })}
          </div>
        ))}
      </div>
    </div>
  )
}
