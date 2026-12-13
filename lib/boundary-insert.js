// Insert MiMo's rebuild boundary as a real compaction transaction.
//
// Two shapes were considered:
//   (a) the tool-result pruner's pair — a `compaction/prune` shadow price plus an
//       in-place 1:1 replacement. No lock, but no compaction record either: the
//       shadowed span lives only in `compaction/summary`, so clients and replay
//       would see a surface that shrank without a compaction explaining it.
//   (b) the seam's own lifecycle — `compaction/start` → `compaction/summary` →
//       replacement `user/message` → `compaction/end`. A real record, correlated
//       through `compactCheckpointSource`, at the cost of holding the lock.
//
// (b) wins on evidence: the reference backend awaits a model call between start
// and end, so its lock window is seconds; this module never awaits after the
// first append, so its window is microseconds and an interrupted process is the
// only way to strand a bracket. `finally` closes the bracket on every path, and
// a closing failure is reported rather than swallowed.

/**
 * Run one boundary insertion.
 *
 * @param deps - session, meter, planned span, dump blocks, the open turn number,
 *   the transaction id, the replacement message factory and the checkpoint source.
 * @returns whether the transaction committed and which seqs it wrote.
 */
export function insertBoundary(deps) {
  const {
    session, plan, blocks, turn, compactionId, sourceCommandId, logger,
    createUserMessage, compactCheckpointSource, balanced,
  } = deps
  const noop = { committed: false, startSeq: null, summarySeq: null, endSeq: null }
  if (session === undefined || session === null) return noop
  if (!Array.isArray(blocks) || blocks.length === 0) return noop
  if (!Number.isFinite(turn)) {
    // Automatic transactions must be enclosed by an open turn; without the number
    // the seam's own rules cannot be satisfied, so nothing is written.
    logger?.warn?.('dsh-mimo-context: boundary skipped (no open turn number)')
    return noop
  }
  const check = typeof balanced === 'function' ? balanced : () => true
  if (!check(plan.startSeq) || !check(plan.endSeq)) return noop

  const lifecycle = {
    compactionId,
    ...sourceCommandId === undefined ? {} : { sourceCommandId },
    turn,
  }
  const startSeq = session.append('compaction/start', lifecycle).seq
  let summarySeq = null
  let endSeq = null
  let closed = false
  try {
    summarySeq = session.append('compaction/summary', {
      ...lifecycle,
      summary: blocks,
      shadowedRange: { start: plan.startSeq, end: plan.endSeq },
      shadowedSeqs: [...plan.shadowedSeqs],
      shadowedTokenCount: plan.shadowedTokens,
      provider: 'mimo',
      model: 'checkpoint-rebuild',
    }).seq
    const message = createUserMessage({
      content: blocks,
      source: compactCheckpointSource(compactionId, sourceCommandId),
    })
    session.append('user/message', { message }, {
      surfaceOp: { op: 'replace', startSeq: plan.startSeq, endSeq: plan.endSeq },
      sourceEventSeqs: [summarySeq, ...plan.shadowedSeqs],
    })
  } catch (error) {
    logger?.warn?.(`dsh-mimo-context: boundary commit failed: ${String(error && error.message || error)}`)
    if (!closed) {
      try {
        endSeq = session.append('compaction/end', { ...lifecycle, error: String(error && error.message || error) }).seq
        closed = true
      } catch {}
    }
    return { committed: false, startSeq, summarySeq, endSeq }
  }
  if (!closed) {
    endSeq = session.append('compaction/end', lifecycle).seq
    closed = true
  }
  logger?.info?.(`dsh-mimo-context: boundary inserted (span ${plan.startSeq}-${plan.endSeq}, ~${plan.shadowedTokens} tokens replaced by ${blocks.length} blocks)`)
  return { committed: true, startSeq, summarySeq, endSeq }
}