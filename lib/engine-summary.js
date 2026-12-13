// Pure helpers for the MiMo compaction backend.
//
// Deliberately dependency-free: the engine module imports the host's
// `@deepseek-ai/dsh-compaction-basic`, which is not resolvable from this
// repository, so everything testable lives here instead.

/** Recorded on `compaction/summary` so a consumer can tell a template result from an LLM call. */
export const MIMO_SUMMARY_PROVIDER = 'mimo'
/** Second half of the same marker; no model was called for this summary. */
export const MIMO_SUMMARY_MODEL = 'checkpoint-rebuild'

/** Whether a built rebuild result can stand in for a summarizer result. */
export function usableSummaryBlocks(blocks) {
  return Array.isArray(blocks)
    && blocks.length > 0
    && blocks.every(block => block !== null && typeof block === 'object' && typeof block.type === 'string')
}

/**
 * Build the `SummaryResult` the seam expects, marked as an unmarked template
 * result: `llmStreamCall` stays absent because no `ctx.llm.stream()` call
 * produced it, and `rawOutput` is omitted for the same reason.
 * @param blocks - content blocks rendered from the session checkpoint.
 * @returns a summary result, or `null` when the blocks cannot stand in.
 */
export function summaryResultFromBlocks(blocks) {
  if (!usableSummaryBlocks(blocks)) return null
  return {
    summary: blocks,
    provider: MIMO_SUMMARY_PROVIDER,
    model: MIMO_SUMMARY_MODEL,
  }
}

/**
 * Whether the replacement is small enough to land. The host's own guard
 * (`dsh-compaction-basic` region) compares the framed replacement against the
 * route-priced span AFTER this hook returns, and that comparison is not
 * recoverable by `compaction/summary-error` — a too-large replacement fails the
 * whole compaction instead of falling back. So the backend must refuse the
 * replacement itself while it still can.
 * @param replacementTokens - estimated framed tokens of the replacement.
 * @param shadowedTokens - route-priced tokens of the span being replaced.
 * @param ratio - the fraction of the shadowed span the replacement may keep.
 * @returns whether the replacement leaves the request smaller.
 */
export function fitsWithin(replacementTokens, shadowedTokens, ratio = 0.9) {
  if (!Number.isFinite(replacementTokens) || !Number.isFinite(shadowedTokens)) return false
  if (shadowedTokens <= 0 || replacementTokens < 0) return false
  return replacementTokens < shadowedTokens * ratio
}

/**
 * Drop anything a checkpoint cannot carry. The seam frames the summary as a
 * text-only user message, so images would be silently mispriced by the guard
 * that follows.
 * @param blocks - rendered rebuild blocks.
 * @returns text blocks only.
 */
export function textOnlyBlocks(blocks) {
  if (!Array.isArray(blocks)) return []
  return blocks.filter(block => block !== null && typeof block === 'object'
    && block.type === 'text' && typeof block.text === 'string' && block.text.length > 0)
}
