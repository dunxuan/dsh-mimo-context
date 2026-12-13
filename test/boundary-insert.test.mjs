// Boundary insertion writes a real compaction transaction.

import assert from 'node:assert/strict'
import test from 'node:test'

import { insertBoundary } from '../lib/boundary-insert.js'

function fakeSession() {
  const appended = []
  let seq = 0
  return {
    appended,
    append(type, data, options) {
      appended.push({ type, data, options, seq })
      return { seq: seq++ }
    },
  }
}

const deps = session => ({
  session,
  plan: { startSeq: 10, endSeq: 20, shadowedSeqs: [10, 15, 20], shadowedTokens: 5000 },
  blocks: [{ type: 'text', text: 'CHECKPOINT' }],
  turn: 7,
  compactionId: 'cid-1',
  createUserMessage: ({ content, source }) => ({ role: 'user', content, source }),
  compactCheckpointSource: id => ({ kind: 'compact-checkpoint', compactionId: id }),
  balanced: () => true,
})

test('the transaction is start, summary, replacement, end', () => {
  const session = fakeSession()
  const result = insertBoundary(deps(session))
  assert.equal(result.committed, true)
  assert.deepEqual(session.appended.map(entry => entry.type), [
    'compaction/start', 'compaction/summary', 'user/message', 'compaction/end',
  ])
})

test('the summary carries the shadowed span and marks itself as a template', () => {
  const session = fakeSession()
  insertBoundary(deps(session))
  const summary = session.appended.find(entry => entry.type === 'compaction/summary')
  assert.deepEqual(summary.data.shadowedRange, { start: 10, end: 20 })
  assert.deepEqual(summary.data.shadowedSeqs, [10, 15, 20])
  assert.equal(summary.data.shadowedTokenCount, 5000)
  assert.equal(summary.data.provider, 'mimo')
  // No model call produced this summary, so the seam must not see a marked call.
  assert.equal('llmStreamCall' in summary.data, false)
})

test('the replacement is correlated through the checkpoint source', () => {
  const session = fakeSession()
  insertBoundary(deps(session))
  const replacement = session.appended.find(entry => entry.type === 'user/message')
  assert.deepEqual(replacement.data.message.source, { kind: 'compact-checkpoint', compactionId: 'cid-1' })
  assert.deepEqual(replacement.options.surfaceOp, { op: 'replace', startSeq: 10, endSeq: 20 })
})

test('the bracket closes even when the commit throws', () => {
  const session = fakeSession()
  const broken = {
    appended: session.appended,
    append(type, data, options) {
      if (type === 'user/message') throw new Error('surface rejected')
      return session.append(type, data, options)
    },
  }
  const result = insertBoundary(deps(broken))
  assert.equal(result.committed, false)
  assert.deepEqual(session.appended.map(entry => entry.type), [
    'compaction/start', 'compaction/summary', 'compaction/end',
  ])
  assert.match(session.appended[2].data.error, /surface rejected/)
})

test('nothing is written without an open turn or usable blocks', () => {
  const noTurn = fakeSession()
  insertBoundary({ ...deps(noTurn), turn: undefined })
  assert.equal(noTurn.appended.length, 0)
  const noBlocks = fakeSession()
  insertBoundary({ ...deps(noBlocks), blocks: [] })
  assert.equal(noBlocks.appended.length, 0)
  const unbalanced = fakeSession()
  insertBoundary({ ...deps(unbalanced), balanced: () => false })
  assert.equal(unbalanced.appended.length, 0)
})