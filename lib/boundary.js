// MiMo's `insertRebuildBoundary` as a surface operation.
//
// MiMo does not summarise and hope: it moves the window's START to the last
// durable checkpoint, so the next request is derived from memory and the recent
// tail stays verbatim. DSH exposes the same primitive a plain plugin can use —
// the tool-result pruner lands a durable replacement with a `compaction/prune`
// shadow-price event plus a `surfaceOp: replace` — so this module inserts the
// boundary without owning the compaction service.
//
// The span is chosen to end AT the checkpoint watermark, never past it: that is
// what makes the operation lossless by construction. Everything newer than the
// watermark stays in the surface verbatim, and everything older is already
// inside the checkpoint, so nothing falls between two policies.
//
// Concurrent compaction is respected, not raced: without the seam's lock we
// cannot hold one, so a session with an unmatched `compaction/start` is left
// alone for this step and revisited on the next one.

/** Default kept-tail floor, matching the writer's own tail policy. */
export const DEFAULT_TAIL_MIN_TOKENS = 10_000

/**
 * Choose the span a boundary insertion would replace.
 *
 * The returned span ends at the last surface node at or before `watermark`, so
 * the retained tail is exactly the coverage gap between memory and the live
 * conversation. A leading system message never belongs to the span.
 *
 * @param entries - surface nodes in order, each with its seq and priced tokens.
 * @param watermark - last checkpoint seq; the span may not extend past it.
 * @param tailMinTokens - minimum tokens that must remain after the span.
 * @returns the span, or null when no safe span exists.
 */
export function planBoundary(entries, watermark, tailMinTokens = DEFAULT_TAIL_MIN_TOKENS) {
  const list = Array.isArray(entries) ? entries : []
  if (list.length === 0 || !Number.isFinite(watermark)) return null
  // `lastCheckpointSeq` is the FIRST RETAINED node, so the checkpoint covers
  // strictly before it: the span must end at watermark - 1, not at watermark.
  let cut = -1
  for (let index = 0; index < list.length; index += 1) {
    if (list[index].seq < watermark) cut = index
    else break
  }
  if (cut < 0) return null
  // A system head is replaced by the backend's own system message; keep it.
  let first = 0
  while (first <= cut && list[first].system === true) first += 1
  if (first > cut) return null
  // The kept tail must stay useful, or the boundary would amputate the session.
  let tail = 0
  for (let index = cut + 1; index < list.length; index += 1) tail += list[index].tokens ?? 0
  if (tail < tailMinTokens) return null
  const span = list.slice(first, cut + 1)
  const shadowedSeqs = span.map(entry => entry.seq)
  if (shadowedSeqs.length === 0) return null
  const shadowedTokens = span.reduce((total, entry) => total + (entry.heuristicTokens ?? entry.tokens ?? 0), 0)
  if (shadowedTokens <= 0) return null
  return {
    startSeq: span[0].seq,
    endSeq: span[span.length - 1].seq,
    shadowedSeqs,
    shadowedTokens,
    tailTokens: tail,
  }
}

/**
 * Whether a session currently holds an unfinished compaction bracket.
 * Without the seam's lock a boundary insertion must not start inside one: the
 * backend would then commit against a surface that moved under it.
 * @param events - the session's events, oldest first.
 * @returns whether an unmatched `compaction/start` is the latest bracket event.
 */
export function hasOpenCompaction(events) {
  let open = false
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type === 'compaction/start') open = true
    else if (event?.type === 'compaction/end') open = false
  }
  return open
}

/**
 * Shrink one message's text without touching its structure.
 *
 * The boundary moves the window's start, but it must not delete nodes: a removed
 * span moves every later surface position, which is exactly what makes a
 * concurrent compaction fail its span-stability check. So each node stays in
 * place and only its prose collapses; tool calls and tool results keep their
 * blocks, so call/result pairing survives by construction.
 *
 * @param message - the message projected from one surface event.
 * @param stub - replacement text for each collapsed block.
 * @returns the rewritten message and the characters it freed.
 */
export function shrinkMessageText(message, stub = '[earlier conversation — captured in the session checkpoint]') {
  if (message === null || typeof message !== 'object' || !Array.isArray(message.content)) {
    return { message, freed: 0 }
  }
  let freed = 0
  const content = message.content.map((block) => {
    if (block === null || typeof block !== 'object') return block
    // Only prose collapses; tool calls, results and images keep their payload.
    if (block.type !== 'text' || typeof block.text !== 'string') return block
    if (block.text.length <= stub.length) return block
    freed += block.text.length - stub.length
    return { ...block, text: stub }
  })
  if (freed === 0) return { message, freed: 0 }
  return { message: { ...message, content }, freed }
}

/**
 * Prepend the checkpoint dump to a message as one extra text block.
 * @param message - the message that will carry the boundary statement.
 * @param dump - rendered checkpoint text.
 * @returns the rewritten message.
 */
export function withDump(message, dump) {
  if (typeof dump !== 'string' || dump.length === 0) return message
  const blocks = Array.isArray(message?.content) ? message.content : []
  return { ...message, content: [{ type: 'text', text: dump }, ...blocks] }
}
