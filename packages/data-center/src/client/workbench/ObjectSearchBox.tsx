/** Object-name search hits for the selected connection (needs a session, a target snapshot and `catalog.search`). */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ObjectInfo } from '@dsh-data-center/driver-sdk/wire'
import { toUiError, type UiError } from '../api.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'
import { t } from '../i18n.ts'
import { useStoreSelector } from '../store/react.ts'
import { useWorkbench } from './bridge.ts'
import { useTargetSnapshot } from './catalog-hooks.ts'
import { groupObjectHits, isSupported, objectFactText, objectKindGlyph, objectKindLabel, synonymJumpOf, targetFromConnection, targetKey } from './helpers.ts'
import { errorText } from './ui.tsx'

const SEARCH_DEBOUNCE_MS = 300
const MIN_QUERY = 2
const HIT_LIMIT = 100

interface HitInfo { readonly loading: boolean; readonly maybeMore?: boolean; readonly error?: UiError; readonly text?: string }
const IDLE: HitInfo = { loading: false }

/**
 * Arrow-key target for a roving-focus option list. With no active option, Down selects the first
 * and Up the last; otherwise movement is clamped at both ends (no wrap-around).
 */
export function nextActiveIndex(current: number, delta: -1 | 1, length: number): number {
  if (length <= 0) return -1
  if (current < 0) return delta > 0 ? 0 : length - 1
  return Math.min(length - 1, Math.max(0, current + delta))
}

export function ObjectSearchBox({ query, connectionId }: { readonly query: string; readonly connectionId: string }): ReactNode | null {
  const { commands, stores } = useWorkbench()
  const connection = useStoreSelector(stores.connections.store, (state) => state.connections.find((candidate) => candidate.id === connectionId))
  const drivers = useStoreSelector(stores.connections.store, (state) => state.drivers)
  const session = useStoreSelector(stores.connections.store, (state) => (connectionId === '' ? undefined : state.sessions[connectionId]))
  const target = useMemo(() => (connection === undefined ? undefined : targetFromConnection(connection, drivers)), [connection, drivers])
  const snapshot = useTargetSnapshot(target)
  const [hits, setHits] = useState<readonly ObjectInfo[]>([])
  const [active, setActive] = useState(-1)
  const [info, setInfo] = useState<HitInfo>(IDLE)
  const optionRefs = useRef<Array<HTMLDivElement | null>>([])
  const objectQuery = query.trim()
  const canSearch = objectQuery.length >= MIN_QUERY && target !== undefined && session !== undefined && snapshot !== undefined && isSupported(snapshot.capabilities, FEATURE_SLICES.catalog.search)
  const targetKeyText = target === undefined ? '' : targetKey(target)
  const generation = snapshot?.generationId
  const epoch = snapshot?.catalogEpoch

  useEffect(() => {
    setHits([]); setInfo(IDLE)
    setActive(-1)
    if (!canSearch || target === undefined) return
    let cancelled = false
    setInfo({ loading: true, text: objectQuery })
    const timer = setTimeout(() => {
      void commands.catalog.searchObjects(target, objectQuery, HIT_LIMIT).then((result) => {
        if (cancelled) return
        setHits(result.items)
        setInfo({ loading: false, maybeMore: result.maybeMore, text: objectQuery })
      }).catch((cause) => { if (!cancelled) setInfo({ loading: false, error: toUiError(cause), text: objectQuery }) })
    }, SEARCH_DEBOUNCE_MS)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [commands, canSearch, objectQuery, targetKeyText, generation, epoch, target])

  // Roving focus: the highlighted option is the focused option, so aria-selected and the keyboard
  // target never disagree. Setting active is the only way arrows move the selection.
  useEffect(() => {
    if (active >= 0) optionRefs.current[active]?.focus()
  }, [active])

  if (objectQuery === '') return null
  const open = (hit: ObjectInfo, section: 'columns' | 'data'): void => {
    const jump = synonymJumpOf(hit, hits)
    if (jump?.kind === 'dblink') { stores.ui.notify(t('指向数据库链路，无法跳转')); return }
    const target = jump?.kind === 'object' ? jump.object : hit
    stores.editor.openObjectDetail(connectionId, target, section, target.schema === undefined || target.schema === '' ? undefined : target.schema)
  }
  const groups = groupObjectHits(hits)
  const flat = groups.flatMap((group) => group.hits)
  return (
    <div style={{ borderTop: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)' }} data-dc-object-search="" data-dc-object-search-connection={connectionId}>
      <div className="dc-header" style={{ padding: '6px 10px 2px' }} data-dc-object-search-title="">
        <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {objectQuery.length < MIN_QUERY ? t('对象搜索：再输入至少 2 个字符') : info.loading ? t('正在搜索对象「{query}」…', { query: objectQuery }) : t('对象搜索：{query}', { query: objectQuery })}
        </span>
        {info.loading && <span className="dc-muted">{t('正在读取…')}</span>}
        {info.maybeMore === true && !info.loading && <span className="dc-muted" title={t('只返回前 {limit} 个命中，请输入更精确的名称', { limit: HIT_LIMIT })}>{t('结果已截断')}</span>}
      </div>
      {objectQuery.length >= MIN_QUERY && !info.loading && !canSearch && (
        <div className="dc-muted" style={{ padding: '2px 10px 6px' }}>
          {connection === undefined ? t('请先选择一个连接。') : snapshot === undefined ? t('等待当前连接的读取/能力探测完成后可搜索对象。') : t('当前驱动未声明 catalog.search，无法搜索对象。')}
        </div>
      )}
      {info.error !== undefined && <div className="dc-error" role="alert" style={{ padding: '2px 10px' }} data-dc-object-search-error="">{errorText(info.error)}</div>}
      {canSearch && !info.loading && info.error === undefined && info.text === objectQuery && hits.length === 0 && <div className="dc-muted" style={{ padding: '2px 10px 6px' }} data-dc-object-search-empty="">{t('没有匹配的对象。')}</div>}
      {hits.length > 0 && (
        <div role="listbox" aria-label={t('对象搜索结果：{query}', { query: objectQuery })} data-dc-object-search-results=""
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              setActive((current) => nextActiveIndex(current, event.key === 'ArrowDown' ? 1 : -1, flat.length))
              return
            }
            if ((event.key === 'Enter' || event.key === ' ') && active >= 0 && flat[active] !== undefined) {
              event.preventDefault()
              open(flat[active]!, event.altKey || event.metaKey ? 'data' : 'columns')
            }
          }}>
          {groups.map((group) => (
            <div key={group.namespace} data-dc-object-search-group={group.namespace}>
              {group.namespace !== '' && <div className="dc-muted dc-mono" style={{ padding: '2px 10px', fontSize: '0.9em' }} aria-hidden="true">{group.namespace}</div>}
              {group.hits.map((hit) => {
                const index = flat.indexOf(hit)
                const hitLabel = hit.schema === undefined || hit.schema === '' ? hit.name : `${hit.schema}.${hit.name}`
                // A synonym's target, a trigger's table, a sequence's numbers: the driver's one line of facts.
                const fact = objectFactText(hit)
                return (
              <div key={`${hit.schema ?? ''}.${hit.kind}.${hit.name}`} role="option" aria-selected={index === active} tabIndex={index === active || (active < 0 && index === 0) ? 0 : -1}
                ref={(element) => { optionRefs.current[index] = element }}
                data-dc-hit-active={index === active ? '' : undefined}
                data-dc-hit={`${hit.schema ?? ''}.${hit.kind}.${hit.name}`} data-dc-object-kind={hit.kind} data-dc-object-name={hit.name} data-dc-object-target={hit.kind === 'synonym' && fact !== undefined ? fact : undefined}
                title={t('{label} · {kind} · 点击查看结构，Alt / ⌘+点击查看数据', { label: hitLabel, kind: objectKindLabel(hit.kind) })}
                onClick={(event) => open(hit, event.altKey || event.metaKey ? 'data' : 'columns')}
                onFocus={() => setActive(index)}
                style={{ padding: '2px 10px 2px 18px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 6, background: index === active ? 'var(--dsw-alias-interactive-bg-hover)' : undefined }}>
                <span className="dc-muted dc-mono" style={{ width: 10 }} aria-hidden="true">{objectKindGlyph(hit.kind)}</span>
                <span className="dc-mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{hitLabel}</span>
                {fact !== undefined && <span className="dc-muted" style={{ marginLeft: 'auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={fact}>{fact}</span>}
                <span className="dc-muted" style={{ marginLeft: fact === undefined ? 'auto' : undefined, whiteSpace: 'nowrap' }}>{objectKindLabel(hit.kind)}</span>
              </div>
            )
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
