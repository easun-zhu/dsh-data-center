import test from 'node:test'
import assert from 'node:assert/strict'
import type { TaskStatusView } from '../packages/data-center/src/shared/types.ts'
import { taskWarningCount } from '../packages/data-center/src/client/workbench/view-model.ts'

const status = (events: TaskStatusView['events'][number][]): TaskStatusView =>
  ({ task: { id: 'task-1', kind: 'export', state: 'succeeded' }, events, minSeq: 0, nextSeq: events.length, resyncRequired: false }) as unknown as TaskStatusView
const log = (seq: number, level: 'info' | 'warn' | 'error', text: string) => ({ seq, taskId: 'task-1' as never, at: 0, traceId: 't', type: 'task/log' as const, level, text })

test('the task card warning badge counts only warn-level task/log events', () => {
  assert.equal(taskWarningCount(undefined), 0, 'no log loaded yet')
  assert.equal(taskWarningCount(status([])), 0)
  assert.equal(taskWarningCount(status([
    { seq: 0, taskId: 'task-1' as never, at: 0, traceId: 't', type: 'task/state', state: 'running', message: 'Running', progress: 0 },
    log(1, 'info', 'opened'),
    log(2, 'warn', 'column "doc": 2 value(s) had no literal form and were written as NULL'),
    log(3, 'warn', 'column "c": 1 value(s) had no literal form and were written as NULL'),
    log(4, 'error', 'boom'),
  ])), 2, 'info and error lines are not warnings; state events are not log lines')
})
