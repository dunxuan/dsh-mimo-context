// Unit tests for the MiMo compaction backend helpers and its source contract.
//
// The engine module imports `@deepseek-ai/dsh-compaction-basic`, which is not
// installed here (it ships with the host), so its behaviour is pinned by the
// pure helpers below plus source assertions — the same style the tool-schema
// suite already uses for host-coupled code.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import {
  MIMO_SUMMARY_MODEL,
  MIMO_SUMMARY_PROVIDER,
  fitsWithin,
  summaryResultFromBlocks,
  textOnlyBlocks,
  usableSummaryBlocks,
} from '../lib/engine-summary.js'

const engineSource = readFileSync(new URL('../lib/engine.js', import.meta.url), 'utf8')
const engineCode = engineSource
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1')

const textBlock = { type: 'text', text: 'checkpoint body' }

test('one text block is a usable replacement', () => {
  assert.equal(usableSummaryBlocks([textBlock]), true)
})

test('an empty or malformed block list is not usable', () => {
  assert.equal(usableSummaryBlocks([]), false)
  assert.equal(usableSummaryBlocks(undefined), false)
  assert.equal(usableSummaryBlocks([{}]), false, 'a block without a type cannot be replaced in')
  assert.equal(usableSummaryBlocks([null]), false)
})

test('the summary result is marked as an unmarked template result', () => {
  const result = summaryResultFromBlocks([textBlock])
  assert.equal(result.provider, MIMO_SUMMARY_PROVIDER)
  assert.equal(result.model, MIMO_SUMMARY_MODEL)
  assert.deepEqual(result.summary, [textBlock])
  // No model call produced this text, so the seam must not see a marked call.
  assert.equal('llmStreamCall' in result, false)
  assert.equal('rawOutput' in result, false)
})

test('unusable blocks yield null so the caller can fall back', () => {
  assert.equal(summaryResultFromBlocks([]), null)
})

test('the engine overrides the documented sole hook and inherits the rest', () => {
  assert.match(engineCode, /class MimoCompactionEngine extends BasicCompactionEngine/)
  assert.match(engineCode, /async summarize\(input, agent, signal\)/)
  // The seam owns policy: no threshold, headroom, or retention arithmetic here.
  for (const forbidden of ['0\.8', '65536', 'thresholdRatio', 'retainRatio', 'compaction/start']) {
    assert.equal(engineCode.includes(forbidden), false, `engine must not own policy: ${forbidden}`)
  }
})

test('every failure path falls back to the inherited summarizer', () => {
  // One exit: the try can only reach the inherited call by falling through, and
  // the catch swallows the error instead of rethrowing, so no memory read can
  // block a compaction.
  const fallbacks = [...engineCode.matchAll(/return super\.summarize\(input, agent, signal\)/g)].length
  assert.equal(fallbacks, 1, 'a single shared exit keeps every path falling back')
  assert.match(engineCode, /catch \(error\) \{[\s\S]*?logger\?\.warn\?\.\([\s\S]*?\}\s*return super\.summarize/)
  assert.equal(/throw error/.test(engineCode), false, 'a memory failure must never propagate out of summarize()')
})

test('the replacement must actually shrink the span', () => {
  // The host compares the framed replacement with the route-priced span AFTER
  // this hook returns, and that comparison has no recovery path.
  assert.equal(fitsWithin(100, 1000), true)
  assert.equal(fitsWithin(1000, 1000), false)
  assert.equal(fitsWithin(950, 1000), false, '90% is the ceiling, not the target')
  assert.equal(fitsWithin(100, 0), false, 'an empty span cannot be replaced')
  assert.equal(fitsWithin(Number.NaN, 1000), false)
  assert.equal(fitsWithin(100, Number.POSITIVE_INFINITY), false)
})

test('a checkpoint carries text only', () => {
  const kept = textOnlyBlocks([
    { type: 'text', text: 'a' },
    { type: 'image', source: 'x' },
    { type: 'text', text: '' },
    null,
  ])
  assert.deepEqual(kept, [{ type: 'text', text: 'a' }])
  assert.deepEqual(textOnlyBlocks(undefined), [])
})

test('the engine refuses a too-large dump before the host guard can fail it', () => {
  assert.match(engineCode, /fitsWithin\(replacementTokens, shadowedTokens\)/)
  assert.match(engineCode, /estimateFramed\(/)
  assert.match(engineCode, /estimateMessages\(input\?\.messages\)/)
  assert.match(engineCode, /textOnlyBlocks\(built\.blocks\)/)
  assert.match(engineCode, /signal\?\.throwIfAborted\?\.\(\)/)
})

test('the plugin stands down when the engine owns the window', () => {
  const indexPath = new URL('../index.js', import.meta.url)
  const source = readFileSync(indexPath, 'utf8')
  // No configuration needed: the plugin asks the preset registry whether the
  // mounted `compaction` service is this package's engine.
  assert.match(source, /function engineOwnsWindow\(agent\)/)
  assert.match(source, /serviceFor\?\.\(agent, 'compaction'\)/)
  assert.match(source, /const engineOwned = config\.engine \|\| engineOwnsWindow\(agent\)/)
  assert.match(source, /const cooldownActive = engineOwned \|\| Date\.now\(\) - state\.lastRebuildAt/)
  assert.match(source, /if \(config\.engine \|\| engineOwnsWindow\(payload\?\.agent\)\) return next\(\)/)
})
