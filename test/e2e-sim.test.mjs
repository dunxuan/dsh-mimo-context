// End-to-end simulation of the boundary path, without a host.
//
// This is what can be proven locally: a real Store on a temp directory, a real
// checkpoint written through it, the real planner, and the real transaction, all
// against a fake Session that records appends. What it cannot prove is the host
// accepting the surface replacement — that needs a restarted DSH.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { planBoundary } from '../lib/boundary.js'
import { insertBoundary } from '../lib/boundary-insert.js'
import { normalizeConfig } from '../lib/config.js'
import { Store } from '../lib/storage.js'

/** A Session stand-in: append-only log, surface nodes, message projection. */
function fakeSession(messages) {
  const events = new Map()
  const appended = []
  let seq = messages.length
  messages.forEach((entry, index) => events.set(index, { type: entry.type, data: { message: entry.message }, seq: index }))
  return {
    appended,
    surface: { nodes: messages.map((_, index) => index) },
    eventAt: position => events.get(position),
    deriveEventMessage: event => event?.data?.message,
    append(type, data, options) {
      appended.push({ type, data, options, seq })
      const event = { type, data, seq }
      events.set(seq, event)
      return { seq: seq++ }
    },
  }
}

const text = (chars) => [{ type: 'text', text: 'x'.repeat(chars) }]

test('a checkpointed session can move its window start without losing the tail', () => {
  const home = mkdtempSync(join(tmpdir(), 'mimo-e2e-'))
  try {
    const config = normalizeConfig({ storage: { ...undefined, root: home } })
    const store = new Store(config, {})
    const scope = { cwd: home, sessionId: 'session-e2e' }
    store.ensure(scope)

    // A writer has run: the checkpoint exists and the watermark names the first
    // retained node (seq 4), so the checkpoint covers seqs 0..3.
    store.writeCheckpoint(scope, '# Session checkpoint\n\n## 1. Active intent\nrebuild the window', '# Memory', {
      sessionId: 'session-e2e',
      writerCalls: 1,
      lastCheckpointSeq: 4,
    })
    const meta = store.meta(scope)
    assert.equal(meta.lastCheckpointSeq, 4)

    const session = fakeSession([
      { type: 'system/message', message: { role: 'system', content: text(200) } },
      { type: 'user/message', message: { role: 'user', content: text(4000) } },
      { type: 'assistant/message', message: { role: 'assistant', content: text(4000) } },
      { type: 'user/message', message: { role: 'user', content: text(4000) } },
      { type: 'assistant/message', message: { role: 'assistant', content: text(9000) } },
    ])

    const entries = [
      { seq: 0, tokens: 200, heuristicTokens: 200, system: true },
      { seq: 1, tokens: 4000, heuristicTokens: 4000 },
      { seq: 2, tokens: 4000, heuristicTokens: 4000 },
      { seq: 3, tokens: 4000, heuristicTokens: 4000 },
      { seq: 4, tokens: 9000, heuristicTokens: 9000 },
    ]
    const plan = planBoundary(entries, meta.lastCheckpointSeq, 8000)
    assert.deepEqual(plan.shadowedSeqs, [1, 2, 3], 'the system head and the retained tail stay')
    assert.ok(plan.endSeq < meta.lastCheckpointSeq, 'coverage is strictly before the watermark')

    const result = insertBoundary({
      session,
      plan,
      blocks: [{ type: 'text', text: 'CHECKPOINT DUMP' }],
      turn: 1,
      compactionId: 'mimo-e2e',
      watermark: meta.lastCheckpointSeq,
      surfaceSnapshot: [...session.surface.nodes],
      readSurface: () => [...session.surface.nodes],
      createUserMessage: ({ content, source }) => ({ role: 'user', content, source }),
      compactCheckpointSource: id => ({ compactionId: id }),
      balanced: () => true,
    })

    assert.equal(result.committed, true)
    assert.deepEqual(session.appended.map(entry => entry.type), [
      'compaction/start', 'compaction/summary', 'user/message', 'compaction/end',
    ])
    const replacement = session.appended.find(entry => entry.type === 'user/message')
    assert.deepEqual(replacement.options.surfaceOp, { op: 'replace', startSeq: 1, endSeq: 3 })
    // The dump carries the memory, and the retained tail (seq 4) is untouched.
    assert.equal(replacement.data.message.content[0].text, 'CHECKPOINT DUMP')
    const summary = session.appended.find(entry => entry.type === 'compaction/summary')
    assert.deepEqual(summary.data.shadowedSeqs, [1, 2, 3])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('without a successful writer nothing is replaced', () => {
  const home = mkdtempSync(join(tmpdir(), 'mimo-e2e-empty-'))
  try {
    const config = normalizeConfig({ storage: { root: home } })
    const store = new Store(config, {})
    const scope = { cwd: home, sessionId: 's' }
    store.ensure(scope)
    const meta = store.meta(scope)
    assert.equal(meta.lastCheckpointSeq, undefined, 'no watermark before a writer runs')
    const plan = planBoundary(
      [{ seq: 0, tokens: 100 }, { seq: 1, tokens: 9000 }],
      meta.lastCheckpointSeq,
      1000,
    )
    assert.equal(plan, null)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})