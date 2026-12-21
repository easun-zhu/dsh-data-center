/**
 * The result grid's 续取 affordances (M4 round 14) in jsdom: an open source offers 「下一页」 and 「查看全部」
 * and names the offset road; scrolling near the end asks for the next batch; 查看全部 shows its progress
 * and 停止 aborts it; a spent or cut source offers nothing; a closed source is a notice, not an error.
 */
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EMPTY_VIEW } from '../../src/client/grid/index.ts'
import type { Workbench } from '../../src/client/stores/index.ts'
import type { ResultTab, ResultsStore } from '../../src/client/stores/results.ts'
import { DataGrid } from '../../src/client/views/DataGrid.tsx'

const t = (key: string, params?: Record<string, string | number>): string => (params === undefined ? key : `${key}:${Object.values(params).join(',')}`)

afterEach(cleanup)

const byAttr = (name: string): HTMLElement | null => document.querySelector(`[${name}]`)

function tab(patch: Partial<ResultTab> = {}): ResultTab {
  return {
    key: 'run-1:r1', kind: 'data', runId: 'run-1', resultId: 'r1', statementIndex: 0, title: '结果 1', ordinal: 1,
    columns: [{ name: 'n', type: 'INT' }], rows: [['1'], ['2']], nextCursor: null, bufferedRows: 2, truncated: false, loadingMore: false, error: null,
    hasMore: false, fetchingAll: false, sourceNotice: null, view: EMPTY_VIEW, ...patch,
  }
}

function workbenchWith(results: Record<string, unknown>): Workbench {
  return { results, connections: { getSnapshot: () => ({ items: [] }) } } as unknown as Workbench
}

describe('DataGrid 续取', () => {
  it('an open source offers 下一页 and 查看全部, names the offset road, and scrolling near the end asks for the next batch', () => {
    const fetchNext = vi.fn().mockResolvedValue(undefined)
    const fetchAll = vi.fn().mockResolvedValue(undefined)
    const { getByText } = render(<DataGrid tab={tab({ hasMore: true, continuation: 'offset' })} run={undefined} t={t} workbench={workbenchWith({ fetchNext, fetchAll })} contextMenu={undefined} />)
    expect(getByText('results.fetchedRows:2')).toBeTruthy()
    expect(getByText('results.moreAvailable')).toBeTruthy()
    expect(getByText('results.more.offsetShort')).toBeTruthy()
    expect(byAttr('data-dc-grid-fetch-next')).toBeTruthy()
    expect(byAttr('data-dc-grid-fetch-all')).toBeTruthy()
    fireEvent.click(getByText('results.more.continue'))
    expect(fetchNext).toHaveBeenCalledWith('run-1:r1')
    fireEvent.scroll(byAttr('data-dc-grid-virtual')!)
    expect(fetchNext, 'the viewport came near the end (jsdom has no layout: every scroll counts)').toHaveBeenCalledTimes(2)
  })

  it('查看全部 runs with a controller and 停止 aborts it while the progress line counts the rows', () => {
    const fetchAll = vi.fn((_key: string, _signal?: AbortSignal) => new Promise<never>(() => undefined))
    const { getByText } = render(<DataGrid tab={tab({ hasMore: true, continuation: 'cursor' })} run={undefined} t={t} workbench={workbenchWith({ fetchNext: vi.fn(), fetchAll })} contextMenu={undefined} />)
    fireEvent.click(getByText('results.more.all'))
    expect(fetchAll).toHaveBeenCalledTimes(1)
    const signal = fetchAll.mock.calls[0]![1]!
    expect(signal.aborted).toBe(false)
    expect(byAttr('data-dc-grid-fetching')?.textContent).toContain('results.more.fetching:2')
    expect((byAttr('data-dc-grid-fetch-next') as HTMLButtonElement).disabled, 'the buttons wait while the fetch runs').toBe(true)
    fireEvent.click(getByText('results.more.stop'))
    expect(signal.aborted).toBe(true)
    expect(byAttr('data-dc-grid-offset-hint'), 'a cursor road is not named').toBeNull()
  })

  it('a spent or cut source offers nothing; the cut is the warning; a closed source is a notice, not an error', () => {
    const fetchNext = vi.fn()
    const cut = render(<DataGrid tab={tab({ truncated: true, truncationReason: 'rows' })} run={undefined} t={t} workbench={workbenchWith({ fetchNext })} contextMenu={undefined} />)
    expect(byAttr('data-dc-grid-fetch-next')).toBeNull()
    expect(cut.getByText('results.truncated')).toBeTruthy()
    cleanup()
    const closed = render(<DataGrid tab={tab({ hasMore: false, sourceNotice: { code: 'database/result-source-closed', message: 'closed', details: {} } })} run={undefined} t={t} workbench={workbenchWith({ fetchNext })} contextMenu={undefined} />)
    expect(byAttr('data-dc-grid-fetch-all')).toBeNull()
    expect(closed.getByText('results.more.sourceClosed')).toBeTruthy()
    expect(byAttr('data-dc-grid-fetching')).toBeNull()
  })
})
