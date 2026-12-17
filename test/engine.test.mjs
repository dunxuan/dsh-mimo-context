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
  renderSpanDigest,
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

test('every failure path falls back to the backend summarizer', () => {
  // One implementation serves the mounted engine and the zero-touch install, and
  // every miss funnels through serveOriginal — the single wrapper around the
  // `original` summarizer bound by the caller.
  assert.match(engineCode, /export function createRebuildSummarizer\(deps\)/)
  const exits = [...engineCode.matchAll(/return serveOriginal\(\)/g)].length
  assert.ok(exits >= 2, 'every miss must reach the backend summarizer wrapper')
  assert.match(engineCode, /return await original\(input, agent, signal\)/)
  // Lossless-or-nothing: a span the digest cannot carry falls back before serving.
  assert.match(engineCode, /const carried = spanTokens <= \(config\.spanDigestTokens \?\? 24000\)/)
  assert.match(engineCode, /catch \(error\) \{[\s\S]*?logger\?\.warn\?\.\(/)
  // A memory failure must never propagate out of summarize() — the only rethrows
  // are an aborted signal and an unreachable null-fallback guard.
  const rethrows = [...engineCode.matchAll(/throw error/g)].length
  assert.equal(rethrows, 2, 'only the abort guard and the null-fallback guard may rethrow')
  assert.match(engineCode, /if \(signal\?\.aborted\) throw error/)
  // The class must delegate, so the two entry points cannot drift apart.
  assert.match(engineCode, /return this\.rebuildSummarizer\(input, agent, signal, super\.summarize\.bind\(this\)\)/)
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
  assert.match(engineCode, /fitsWithin\(replacementTokens, spanTokens\)/)
  assert.match(engineCode, /estimateFramed\(/)
  assert.match(engineCode, /estimateMessages\(input\?\.messages\)/)
  assert.match(engineCode, /textOnlyBlocks\(rendered\.blocks\)/)
  assert.match(engineCode, /signal\?\.throwIfAborted\?\.\(\)/)
  // Shrink-then-serve: an over-budget dump rescales the non-checkpoint caps and
  // re-renders (at most twice) before the lossy backend summarizer is used.
  assert.match(engineCode, /for \(let pass = 0; pass < 2 && result !== null; pass \+= 1\)/)
  assert.match(engineCode, /scaled non-checkpoint caps/)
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

test('the span digest carries what the watermark cannot cover', () => {
  const messages = [
    { role: 'user', content: 'oldest request' },
    { role: 'assistant', content: [{ type: 'text', text: 'an answer' }, { type: 'tool_use', id: 'x' }] },
    { role: 'user', content: 'newest request' },
  ]
  const digest = renderSpanDigest(messages, 2000)
  assert.equal(digest.type, 'text')
  // Oldest first, and both roles survive; non-text blocks are ignored, not fatal.
  assert.match(digest.text, /\[user\] oldest request/)
  assert.match(digest.text, /\[assistant\] an answer/)
  assert.match(digest.text, /\[user\] newest request/)
  assert.equal(digest.text.includes('tool_use'), false)
})

test('the digest respects its budget and skips empty spans', () => {
  const big = [{ role: 'user', content: 'x'.repeat(500) }]
  const digest = renderSpanDigest(big, 100)
  assert.ok(digest.text.length < 700, 'must stay near the budget')
  assert.match(digest.text, /…/)
  assert.equal(renderSpanDigest([]), null)
  assert.equal(renderSpanDigest(undefined), null)
  assert.equal(renderSpanDigest([{ role: 'user', content: [] }]), null)
})

test('a dump without a successful writer is never served', () => {
  // The store would render a template, which must not replace real history.
  assert.match(engineCode, /const covered = Number\.isFinite\(meta\.writerCalls\) && meta\.writerCalls > 0/)
  assert.match(engineCode, /const rendered = covered \? buildRebuildBlocks/)
})

test('a failed backend summary degrades to a history-pointer summary', () => {
  // MiMo buildOverflowSummaryFallback: the window must never be left
  // uncompacted because the summarizer itself failed.
  assert.match(engineCode, /serving the synthetic history-pointer summary/)
  assert.match(engineCode, /mimo_history_search with a query about the earlier work/)
  assert.match(engineCode, /summaryResultFromBlocks\(\[\{ type: 'text', text: synthetic \}\]\)/)
  // An aborted signal is not a failure to mask.
  assert.match(engineCode, /if \(signal\?\.aborted\) throw error/)
})

test('the writer replays the session prefix and its tool schemas', () => {
  const checkpoint = readFileSync(new URL('../lib/checkpoint.js', import.meta.url), 'utf8')
  // Prefix-cache reuse needs the same system prompt, tools and message prefix the
  // request carried; a text-only call without them is a fresh, cache-missing call.
  assert.match(checkpoint, /session\.requestHeader\?\.\(\)\?\.tools/)
  assert.match(checkpoint, /\.\.\.\(tools === undefined \? \{\} : \{ tools \}\)/)
  // A model that ignores the instruction must not kill the checkpoint.
  assert.match(checkpoint, /block\.type === 'tool-call'/)
  assert.match(checkpoint, /delete withoutTools\.tools/)
})

test('subagents follow the per-actor policy instead of being skipped outright', () => {
  const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.match(index, /isSubagentAgent\(agent\) && \(config\.mainOnly \|\| !config\.perActor\)/)
  const config = readFileSync(new URL('../lib/config.js', import.meta.url), 'utf8')
  assert.match(config, /perActor: false/)
})
