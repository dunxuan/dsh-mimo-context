// Load smoke test: the plugin must at least import and mount.
//
// This exists because 0.12.2 shipped with a missing import in index.js
// (createRebuildSummarizer, and several others): \`node --check\` only parses,
// so the bundle loaded fine in CI and failed in the real host as
// "createRebuildSummarizer is not defined".

import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

const repo = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

function writeStub(root, pkg, source) {
  const dir = join(root, 'node_modules', '@deepseek-ai', pkg)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/' + pkg, version: '0.0.0', type: 'module', main: 'index.js' }))
  writeFileSync(join(dir, 'index.js'), source)
}

test('the plugin imports and mounts against the host module names', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mimo-load-'))
  try {
    cpSync(join(repo, 'index.js'), join(root, 'index.js'))
    cpSync(join(repo, 'lib'), join(root, 'lib'), { recursive: true })
    cpSync(join(repo, 'package.json'), join(root, 'package.json'))
    writeStub(root, 'dsh-llm', "export const CONTEXT_WINDOW_EXCEEDED_CODE = 'CONTEXT_WINDOW_EXCEEDED'\nexport const createUserMessage = (o = {}) => ({ role: 'user', ...o })\nexport const createAssistantMessage = (o = {}) => ({ role: 'assistant', ...o })\nexport const createToolResultMessage = (o = {}) => ({ role: 'tool', ...o })\nexport const errorChain = (e) => String((e && e.message) || e)\nexport class LlmError extends Error {}\nexport const contentHasImage = () => false\nexport class BlockAssembler {\n  constructor() { this._blocks = []; this.finish = 'stop'; this.usage = {} }\n  push() {}\n  blocks() { return this._blocks }\n}\n")
    writeStub(root, 'dsh-compaction', "export const CompactionId = (s) => s\nexport class ManualCompactionError extends Error {}\nexport const compactCheckpointSource = (compactionId) => ({ compactionId })\nexport const toolPairingBalancedBefore = () => true\nexport const toolPairingBalancedAfter = () => true\n")
    writeStub(root, 'dsh-session', "export const SessionSeq = (n) => n\n")
    writeStub(root, 'dsh-compaction-basic', "export class BasicCompactionEngine {\n  static inject = []\n  static Config = {}\n  constructor(ctx, config = {}) { this.ctx = ctx; this.config = config }\n  async summarize() { return { summary: [] } }\n}\nexport default BasicCompactionEngine\n")

    const mod = await import(pathToFileURL(join(root, 'index.js')).href)
    assert.equal(typeof mod.apply, 'function')

    const handlers = new Map()
    const warnings = []
    const ctx = {
      logger: { info() {}, warn(m) { warnings.push(String(m)) }, debug() {}, error() {} },
      get() { return undefined },
      on(name, fn) { handlers.set(name, fn); return () => {} },
      effect(fn) { try { return fn() } catch { return () => {} } },
      agents: { list: () => [] },
    }
    await mod.apply(ctx, {})
    assert.ok(handlers.has('agent/created'), 'agent/created registered')
    assert.ok(handlers.has('agent/pre-step'), 'agent/pre-step registered')
    assert.ok(handlers.has('agent/request-error'), 'agent/request-error registered')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
