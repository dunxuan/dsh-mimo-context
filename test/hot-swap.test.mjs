// Zero-touch install: patch a live compaction service without touching files.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ENGINE_MARK, hasEngine, installEngine, uninstallEngine, verifyEngine } from '../lib/hot-swap.js'

/** A stand-in for the host's reference backend: a prototype method. */
class FakeBackend {
  constructor() { this.calls = [] }
  async summarize(input) { this.calls.push(input); return { summary: ['backend'] } }
}

const summarizer = async (input, agent, signal, original) => {
  if (input?.messages?.length === 0) return { summary: ['dump'] }
  return original(input, agent, signal)
}

test('installing shadows the prototype method without touching the prototype', async () => {
  const backend = new FakeBackend()
  assert.equal(installEngine(backend, summarizer), true)
  assert.equal(hasEngine(backend), true)
  assert.equal(verifyEngine(backend), true)
  assert.equal(backend.summarize === FakeBackend.prototype.summarize, false)
  // The prototype stays clean for every other instance.
  assert.equal(new FakeBackend().summarize === FakeBackend.prototype.summarize, true)
})

test('the install is idempotent and never double-wraps', async () => {
  const backend = new FakeBackend()
  assert.equal(installEngine(backend, summarizer), true)
  const patched = backend.summarize
  assert.equal(installEngine(backend, summarizer), false, 'a second install must be a no-op')
  assert.equal(backend.summarize, patched)
})

test('uninstall restores the backend method exactly', async () => {
  const backend = new FakeBackend()
  const before = backend.summarize
  installEngine(backend, summarizer)
  assert.equal(uninstallEngine(backend), true)
  assert.equal(hasEngine(backend), false)
  assert.equal(verifyEngine(backend), false)
  // Bound on install, so compare behaviour rather than identity.
  const result = await backend.summarize({ messages: [] })
  assert.deepEqual(result, { summary: ['backend'] })
  void before
})

test('the summarizer can still reach the backend', async () => {
  const backend = new FakeBackend()
  installEngine(backend, summarizer)
  const dump = await backend.summarize({ messages: [] })
  assert.deepEqual(dump, { summary: ['dump'] })
  const fallback = await backend.summarize({ messages: [{ role: 'user' }] })
  assert.deepEqual(fallback, { summary: ['backend'] })
})

test('a service with no summarize is left alone', () => {
  assert.equal(installEngine({}, summarizer), false)
  assert.equal(installEngine(null, summarizer), false)
  assert.equal(hasEngine({}), false)
})
