// MiMo's boundary insertion: pick a span, collapse its prose, keep structure.

import assert from 'node:assert/strict'
import test from 'node:test'

import { DEFAULT_TAIL_MIN_TOKENS, hasOpenCompaction, planBoundary, shrinkMessageText, withDump } from '../lib/boundary.js'

const entries = [
  { seq: 1, tokens: 500, system: true },
  { seq: 2, tokens: 4000 },
  { seq: 3, tokens: 4000 },
  { seq: 4, tokens: 2000 },
  { seq: 5, tokens: 9000 },
]

test('the span ends at the watermark and never covers the tail', () => {
  const plan = planBoundary(entries, 5, 8000)
  assert.deepEqual(plan.shadowedSeqs, [2, 3, 4])
  assert.equal(plan.startSeq, 2)
  assert.equal(plan.endSeq, 4)
  assert.equal(plan.tailTokens, 9000, 'everything newer than the watermark stays')
})

test('a system head is never replaced', () => {
  const plan = planBoundary(entries, 3, 1000)
  assert.deepEqual(plan.shadowedSeqs, [2], 'only the non-system node before the watermark')
})

test('no plan when the kept tail would be too short', () => {
  // A watermark at the last node leaves no tail at all.
  assert.equal(planBoundary(entries, 5, DEFAULT_TAIL_MIN_TOKENS), null)
})

test('no plan when the watermark predates the surface', () => {
  assert.equal(planBoundary(entries, 0, 100), null)
  assert.equal(planBoundary([], 3, 100), null)
  assert.equal(planBoundary(entries, Number.NaN, 100), null)
})

test('an open compaction bracket blocks insertion', () => {
  assert.equal(hasOpenCompaction([{ type: 'compaction/start' }]), true)
  assert.equal(hasOpenCompaction([{ type: 'compaction/start' }, { type: 'compaction/end' }]), false)
  assert.equal(hasOpenCompaction([{ type: 'turn/start' }]), false)
  assert.equal(hasOpenCompaction(undefined), false)
})

test('only prose collapses; tool blocks and structure survive', () => {
  const message = {
    role: 'assistant',
    content: [
      { type: 'text', text: 'x'.repeat(500) },
      { type: 'tool_use', id: 'call-1', name: 'read', input: { file: 'a' } },
    ],
  }
  const { message: shrunk, freed } = shrinkMessageText(message)
  assert.ok(freed > 0)
  assert.equal(shrunk.role, 'assistant', 'the role is preserved')
  assert.equal(shrunk.content[1].type, 'tool_use', 'tool calls are never dropped')
  assert.deepEqual(shrunk.content[1].input, { file: 'a' })
  assert.ok(shrunk.content[0].text.length < 500)
})

test('a message with nothing to shrink is returned untouched', () => {
  const message = { role: 'user', content: [{ type: 'text', text: 'short' }] }
  const result = shrinkMessageText(message)
  assert.equal(result.freed, 0)
  assert.equal(result.message, message)
})

test('the dump rides on the first node as an extra block', () => {
  const message = { role: 'user', content: [{ type: 'text', text: 'hi' }] }
  const out = withDump(message, 'CHECKPOINT')
  assert.equal(out.content.length, 2)
  assert.equal(out.content[0].text, 'CHECKPOINT')
  assert.equal(out.content[1].text, 'hi')
  assert.equal(withDump(message, ''), message)
})

test('the watermark node itself is never replaced: coverage is strictly before it', () => {
  // lastCheckpointSeq is the first RETAINED node; replacing it would drop content
  // the checkpoint does not contain — the one silent loss this design forbids.
  const plan = planBoundary(entries, 5, 1000)
  assert.equal(plan.endSeq, 4, 'seq 5 is the watermark and stays')
  assert.ok(plan.shadowedSeqs.every(seq => seq < 5))
})
