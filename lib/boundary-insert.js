// Perform one boundary insertion: move the window's start to the checkpoint.
//
// Shape is the tool-result pruner's, because that is the only surface rewrite the
// host documents for a non-engine plugin: for each node, append a
// `compaction/prune` shadow-price event and then re-append the same event type
// with `surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }`. No node is
// added or removed, so every later surface position — and therefore any
// concurrent backend's span-stability check — stays valid.
//
// Everything that can block happens BEFORE the first append: the caller passes a
// span planned from an already-read store, and this function never awaits, so a
// compaction bracket cannot open in the middle of the rewrite.

import { toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import { shrinkMessageText, withDump } from './boundary.js'

/**
 * Insert the boundary described by an already-planned span.
 *
 * @param deps - session, token meter, the planned span and the rendered dump.
 * @returns the number of rewritten nodes, and whether the dump landed.
 */
export function insertBoundary(deps) {
  const { session, meter, plan, dump, logger } = deps
  if (session === undefined || session === null) return { rewritten: 0, placedDump: false }
  let rewritten = 0
  let placedDump = false
  for (const seq of plan.shadowedSeqs) {
    const event = session.eventAt(seq)
    if (event === undefined || event === null) continue
    const original = session.deriveEventMessage(event)
    if (original === undefined || original === null) continue
    // Keep the rewrite inside a balanced span: never strand a tool call.
    if (!toolPairingBalancedBefore(session, seq) || !toolPairingBalancedAfter(session, seq)) continue
    const shrunk = shrinkMessageText(original)
    const carried = !placedDump && typeof dump === 'string' && dump.length > 0
    const message = carried ? withDump(shrunk.message, dump) : shrunk.message
    if (message === original) continue
    const shadowedTokenCount = meter?.estimateMessage?.(original)
    if (!Number.isFinite(shadowedTokenCount)) continue
    // Price first, then replace: the pair is the documented shadow-price protocol.
    session.append('compaction/prune', {
      shadowedRange: { start: seq, end: seq },
      shadowedSeqs: [seq],
      shadowedTokenCount,
    })
    session.append(event.type, { ...event.data, message }, {
      surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
      sourceEventSeqs: [seq],
    })
    rewritten += 1
    if (carried) placedDump = true
  }
  logger?.info?.(`dsh-mimo-context: boundary inserted (${rewritten} nodes collapsed${placedDump ? ', checkpoint placed' : ', no dump available'})`)
  return { rewritten, placedDump }
}