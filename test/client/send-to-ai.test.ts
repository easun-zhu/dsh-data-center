/** 「发给 AI」(M4 round 4, D32): the quote lands in the bound conversation's draft through DSH's input facade, never by sending. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { insertQuoteInto, planQuoteText, quoteTargetOf } from '../../src/client/views/sendToAi.ts'
import type { AiSessionServices } from '../../src/client/stores/index.ts'

test('send to AI: the connection\'s latest bound conversation is the target; no connection or no binding means none', () => {
  const ai = { latestSession: (connectionId: string) => (connectionId === 'c1' ? 's-7' : undefined) }
  assert.deepEqual(quoteTargetOf(ai, 'c1'), { sessionId: 's-7' })
  assert.equal(quoteTargetOf(ai, 'c2'), undefined)
  assert.equal(quoteTargetOf(ai, null), undefined)
})

test('send to AI: the text goes through the session scope\'s conversation input as one quote, CRLF normalised; nothing is sent', () => {
  const calls: { scope: string; text: string }[] = []
  const scopeFor = (sessionId: string) => ({ get: (name: string) => (name === 'conversation' ? { input: { for: (ctx: unknown) => ({ insertQuote: (text: string) => { calls.push({ scope: sessionId, text }); return true } }) } } : undefined) })
  const services = { sessions: { scope: scopeFor } } as unknown as AiSessionServices
  assert.equal(insertQuoteInto(services, { sessionId: 's-1' }, 'SELECT 1;\r\nSELECT 2;\r'), true)
  assert.deepEqual(calls, [{ scope: 's-1', text: 'SELECT 1;\nSELECT 2;\n' }])
  assert.equal(insertQuoteInto(services, { sessionId: 's-1' }, '   '), false, 'blank text is refused before any service is touched')
  assert.equal(insertQuoteInto(undefined, { sessionId: 's-1' }, 'SELECT 1'), false, 'no DSH session services: nothing to quote into')
  assert.equal(insertQuoteInto({ sessions: {} } as unknown as AiSessionServices, { sessionId: 's-1' }, 'SELECT 1'), false, 'no scope lookup: nothing happens')
  const refusing = { sessions: { scope: (sessionId: string) => ({ get: () => ({ input: { for: () => ({ insertQuote: () => false }) } }) }) } } as unknown as AiSessionServices
  assert.equal(insertQuoteInto(refusing, { sessionId: 's-1' }, 'SELECT 1'), false, 'a busy composer refuses and the caller keeps the text')
  assert.equal(calls.length, 1)
})

test('send to AI: a plan quote is the compact tree over the server text, capped', () => {
  assert.equal(planQuoteText(['Seq Scan on orders (rows=120)', '  Index Scan on customers'], 'Seq Scan on orders\n  cost=0.00'), 'Seq Scan on orders (rows=120)\n  Index Scan on customers\n\nSeq Scan on orders\n  cost=0.00')
  assert.equal(planQuoteText([], ''), '')
  const long = planQuoteText(['x'], 'y'.repeat(9000), 100)
  assert.equal(long.startsWith('x\n\n') && long.endsWith('\n…') && long.length < 120, true)
})
