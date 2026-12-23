import test from 'node:test'
import assert from 'node:assert/strict'
import { EventJournal } from '../packages/data-center/src/host/runtime/event-journal.ts'

interface Entry { readonly seq: number; readonly at: number; readonly kind: string }

test('EventJournal bounds entries, bytes and TTL while preserving protected terminal entries', () => {
  let now = 0
  const journal = new EventJournal<Entry>(() => now)
  const limits = { maxEntries: 2, maxBytes: 200, ttlMs: 10, keep: (event: Entry) => event.kind === 'terminal' }
  journal.append((seq, at) => ({ seq, at, kind: 'a' }), limits)
  journal.append((seq, at) => ({ seq, at, kind: 'problem' }), { maxEntries: 2, maxBytes: 20 })
  now = 20
  const terminal = journal.append((seq, at) => ({ seq, at, kind: 'terminal' }), limits)
  journal.trim(limits)
  assert.deepEqual(journal.read(0).events.map((event) => event.kind), ['terminal'])
  assert.equal(journal.read(0).resyncRequired, true)
  assert.equal(journal.read(terminal.seq - 1).resyncRequired, false)
})

test('EventJournal waiter closes on append, abort and close without leaking a subscription', async () => {
  const journal = new EventJournal<Entry>(() => 0)
  const controller = new AbortController()
  const waiter = journal.wait(controller.signal)
  journal.append((seq, at) => ({ seq, at, kind: 'wake' }), { maxEntries: 10 })
  await waiter.promise
  controller.abort()
  const closed = journal.wait(new AbortController().signal)
  journal.close()
  await closed.promise
})
