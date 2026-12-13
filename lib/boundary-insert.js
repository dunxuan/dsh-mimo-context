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
    createUserMessage, compactCheckpointSource, balanced, errorChain,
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
  // The seam's `assertStable` runs inside the backend; generating the dump before
  // the transaction forfeits it, so the same question is asked here: is the span
  // still the one that was planned?
  const expected = Array.isArray(deps.surfaceSnapshot) ? deps.surfaceSnapshot : null
  if (expected !== null) {
    const current = typeof deps.readSurface === 'function' ? deps.readSurface() : null
    if (current === null || current.length !== expected.length || current.some((seq, index) => seq !== expected[index])) {
      logger?.info?.('dsh-mimo-context: boundary skipped (surface changed while the dump was built)')
      return noop
    }
  }

  const lifecycle = {
    compactionId,
    ...sourceCommandId === undefined ? {} : { sourceCommandId },
    turn,
  }
  // Coverage by construction: the planner ends the span at the watermark, so every
  // replaced node is already inside the checkpoint.
  if (Number.isFinite(deps.watermark) && plan.endSeq >= deps.watermark) {
    logger?.warn?.('dsh-mimo-context: boundary skipped (span extends past the checkpoint watermark)')
    return noop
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
      for (let attempt = 0; attempt < 2 && !closed; attempt += 1) {
        try {
          const described = typeof errorChain === 'function' ? errorChain(error) : String(error && error.message || error)
          endSeq = session.append('compaction/end', { ...lifecycle, error: described }).seq
          closed = true
        } catch (closeError) {
          // A lost close leaves an unmatched start, which the host treats as a
          // lock. Report it loudly instead of pretending the step succeeded.
          logger?.warn?.(`dsh-mimo-context: could not close the compaction bracket (attempt ${attempt + 1}): ${String(closeError && closeError.message || closeError)}`)
        }
      }
      if (!closed) throw error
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
/**
 * Close a MiMo boundary bracket this plugin left behind.
 *
 * A start without an end is the seam's intentional busy signal, but nothing but a
 * new `session/end-seed` ever clears it — so a crash mid-transaction would freeze
 * this session's compaction permanently. Only brackets this plugin opened are
 * considered, and only when they are no longer the current turn's, so another
 * backend's bracket is never touched.
 *
 * @param deps - session, events observed this step, current turn, logger.
 * @returns whether a stale bracket was closed.
 */
export function healStaleBoundary(deps) {
  const { session, events, turn, logger } = deps
  if (session === undefined || session === null || !Array.isArray(events)) return false
  let open = null
  for (const event of events) {
    if (event?.type === 'compaction/start') open = event
    else if (event?.type === 'compaction/end') open = null
  }
  if (open === null) return false
  const id = String(open.data?.compactionId ?? '')
  if (!id.startsWith('mimo-')) return false
  if (Number.isFinite(turn) && open.data?.turn === turn) return false
  try {
    session.append('compaction/end', {
      compactionId: open.data.compactionId,
      ...(open.data.sourceCommandId === undefined ? {} : { sourceCommandId: open.data.sourceCommandId }),
      turn: open.data.turn ?? null,
      error: 'stale MiMo boundary bracket closed by recovery',
    })
    logger?.warn?.(`dsh-mimo-context: closed a stale boundary bracket (${id})`)
    return true
  } catch (error) {
    logger?.warn?.(`dsh-mimo-context: could not close the stale bracket (${id}): ${String(error && error.message || error)}`)
    return false
  }
}
