// Hardening added in 0.12.5 (writer input alignment, coverage guard,
// validation retry, writer-child self-trigger guard, writer timeout logging,
// fallback tool-result shrink). checkpoint.js and fallback-compaction.js import
// host modules that are not installed here, so their pure functions are
// extracted from source and exercised for real; the host-coupled wiring is
// pinned with source assertions in the same style as engine.test.mjs.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { estimateTokens } from '../lib/util.js'

const checkpointSource = readFileSync(new URL('../lib/checkpoint.js', import.meta.url), 'utf8')
const fallbackSource = readFileSync(new URL('../lib/fallback-compaction.js', import.meta.url), 'utf8')
const indexSource = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
const engineSource = readFileSync(new URL('../lib/engine.js', import.meta.url), 'utf8')

/** Pull a top-level function out of host-coupled source and instantiate it. */
function extractFn(source, header, deps) {
  const escaped = header.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = source.match(new RegExp(`${escaped}[\\s\\S]*?\\n\\}`))
  assert.ok(match, `function not found: ${header}`)
  const names = Object.keys(deps)
  const factory = new Function(...names, `${match[0].replace('export ', '')}\nreturn ${header.match(/function (\w+)/)[1]}`)
  return factory(...names.map((name) => deps[name]))
}

const messageText = extractFn(checkpointSource, 'function messageText(message)', {})
const trimWriterMessages = extractFn(checkpointSource, 'export function trimWriterMessages(messages, budgetTokens)', { messageText, estimateTokens })
const shrinkLimit = Number(fallbackSource.match(/TOOL_RESULT_SHRINK_TOKENS = (\d+)/)?.[1] ?? NaN)
assert.ok(Number.isFinite(shrinkLimit) && shrinkLimit > 0, 'shrink limit must be a real constant')
const shrinkLargeToolResults = extractFn(fallbackSource, 'function shrinkLargeToolResults(messages)', { estimateTokens, TOOL_RESULT_SHRINK_TOKENS: shrinkLimit })

const sys = { role: 'system', content: [{ type: 'text', text: 'system head' }] }
const user = (tag) => ({ role: 'user', content: [{ type: 'text', text: tag }] })
const assistant = (tag, chars) => ({ role: 'assistant', content: [{ type: 'text', text: tag + 'x'.repeat(chars) }] })

test('the writer input starts at a user message, not mid-turn', () => {
  const messages = [
    sys,
    user('u1'),
    assistant('a1', 100),
    user('u2'),
    assistant('a2', 100),
  ]
  const kept = trimWriterMessages(messages, 40)
  // The budget cut lands on the trailing assistant message; alignment must walk
  // back to the user message that opens the turn instead of starting mid-turn.
  assert.equal(kept[0], sys)
  assert.equal(kept[1].role, 'user')
  assert.equal(kept[1].content[0].text, 'u2')
})

test('alignment never blows the budget it just applied', () => {
  const messages = [
    sys,
    user('u1'),
    assistant('expensive', 1000),
    assistant('a2', 100),
    assistant('a3', 100),
  ]
  const kept = trimWriterMessages(messages, 40)
  // Walking back to the user would cost far more than the 25% slack; staying on
  // the assistant message is the correct bounded trade-off.
  assert.equal(kept[0], sys)
  assert.equal(kept[1].role, 'assistant')
})

test('giant tool results are shrunk before the fallback summary call', () => {
  const big = { role: 'tool', content: [{ type: 'tool-result', name: 'run_code', content: 'x'.repeat(33000) }] }
  const small = { role: 'tool', content: [{ type: 'tool-result', name: 'read', content: 'tiny' }] }
  const textMsg = { role: 'assistant', content: [{ type: 'text', text: 'keep me' }] }
  const [shrunkBig, keptSmall, keptText] = shrinkLargeToolResults([big, small, textMsg])
  const placeholder = shrunkBig.content[0].content
  assert.match(placeholder, /Tool result omitted during compaction: \d+ tokens/)
  assert.match(placeholder, /Re-run "run_code" if this result is needed/)
  assert.equal(small.content[0], keptSmall.content[0], 'small results stay verbatim')
  assert.equal(textMsg.content[0], keptText.content[0], 'non tool-result blocks stay verbatim')
})

test('trimming never drops material the last checkpoint has not covered', () => {
  // buildWriterMessages re-trims from the anchor when the budget would cut into
  // the uncovered region — coverage wins over prefix-cache reuse.
  assert.match(checkpointSource, /const anchorSeq = store\.meta\(scope\)\.lastCheckpointSeq/)
  assert.match(checkpointSource, /keptIdx > anchorIdx/)
  assert.match(checkpointSource, /re-trimming from the last checkpoint \(prefix cache sacrificed\)/)
})

test('a structurally bad writer output gets one feedback retry', () => {
  // MiMo checkpoint-retry: violations are fed back instead of consuming the
  // threshold on the first structural miss.
  assert.match(checkpointSource, /VALIDATION FEEDBACK: your previous attempt was rejected/)
  assert.match(checkpointSource, /retrying once with feedback/)
  assert.match(checkpointSource, /candidate = validateWriterText\(text, state\)/)
})

test('the writer child never runs its own checkpoint ladder', () => {
  // MiMo servesCheckpoint excludes the writer/dream/distill hosts.
  assert.match(checkpointSource, /pluginChildSessions\.add\(activation\.childId\)/)
  assert.match(indexSource, /if \(pluginChildSessions\.has\(agent\.session\.id\)\) return next\(\)/)
})

test('a stuck writer is logged, not swallowed', () => {
  assert.match(indexSource, /checkpoint writer still running after \$\{ms\}ms; continuing without it/)
})

test('the engine rescales caps before giving up on the dump', () => {
  assert.match(engineSource, /SCALED_KEYS = \['focusTask', 'tasksLedger', 'actorLedger', 'memoryTitles', 'global', 'memory', 'notes', 'recentUser', 'recentUserPerMsg'\]/)
  assert.match(engineSource, /pass < 2 && result !== null/)
})
