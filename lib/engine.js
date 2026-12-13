// MiMo's "infinite context" as a first-class DSH compaction backend.
//
// DSH 0.3 exposes `ctx.compaction` through the `CompactionEngine` seam, and
// `@deepseek-ai/dsh-compaction-basic` is one implementation of it. Its own
// source comments call `summarize()` "the sole hook" to override "for a
// template or remote summarizer" — so this module inherits everything else
// (trigger registration, thresholds, retained-tail policy, overflow recovery,
// `compaction/start|summary|end` marker pair, the durable lock, balanced-range
// selection, tool-result pruning, `compaction/summary-error` waterfall) and
// replaces only the content that goes into the replacement node.
//
// Why inherit instead of reimplement: the previous MiMo path computed its own
// trigger line by copying this package's defaults
// (`min(window * 0.8, window - output - 65536)`) and mirrored its durable
// transaction. Copied internals drift silently; an override cannot.
//
// Fail-open is the whole safety story here. This class is the compaction single
// point: a throw from `summarize()` fails one compaction (the seam records
// `compaction/end` with an error), while a *stuck* implementation would hold
// the lock and freeze the session's window. So every failure path falls back to
// the inherited LLM summarizer rather than propagating.

import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { DEFAULTS, normalizeConfig } from './config.js'
import { fitsWithin, summaryResultFromBlocks, textOnlyBlocks } from './engine-summary.js'
import { buildRebuildBlocks } from './rebuild-context.js'
import { Store } from './storage.js'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

/**
 * Where the engine keeps its own copy of the MiMo memory store. The engine row
 * cannot carry MiMo settings: the inherited `resolveConfig()` rejects keys it
 * does not know, so the row holds basic's options only and this backend reads
 * the default MiMo layout (the same `~/.dsh/mimo-context` the main plugin uses).
 * `DSH_MIMO_CONTEXT_ROOT` overrides it for a relocated store.
 * @returns the normalized MiMo configuration used for reads.
 */
function engineConfig() {
  const root = process.env.DSH_MIMO_CONTEXT_ROOT
  if (typeof root !== 'string' || root.length === 0) return normalizeConfig({})
  return normalizeConfig({ storage: { ...DEFAULTS.storage, root } })
}

/** The MiMo compaction backend: rebuild-first content over the inherited policy. */
export class MimoCompactionEngine extends BasicCompactionEngine {
  /**
   * @param ctx - owning context; the seam registers `ctx.compaction`.
   * @param config - basic's options (thresholds, retention, summarization route).
   */
  constructor(ctx, config = {}) {
    super(ctx, config)
    this.mimoConfig = engineConfig()
    this.mimoStore = new Store(this.mimoConfig, ctx.logger)
  }

  /**
   * Resolve the memory scope for one agent without touching the session surface.
   * @param agent - agent whose session supplies the key and working directory.
   * @returns the scope, or `null` when the session is unreadable.
   */
  scopeOf(agent) {
    const session = agent?.session
    if (session === undefined || session === null) return null
    const cwd = session.header?.cwd ?? session.cwd ?? process.cwd()
    return { cwd, sessionId: session.id }
  }

  /**
   * Record why a rebuild did not serve the compaction, so the fallback stops
   * being invisible: `/mimo-status` reads these fields off the store meta.
   * @param scope - memory scope of the session being compacted.
   * @param reason - short machine-readable cause.
   */
  noteFallback(scope, reason) {
    try {
      const meta = this.mimoStore.meta(scope)
      this.mimoStore.setMeta(scope, {
        engineFallbacks: (meta.engineFallbacks ?? 0) + 1,
        lastEngineFallbackAt: new Date().toISOString(),
        lastEngineFallbackReason: String(reason).slice(0, 200),
      })
    } catch {}
  }
  /**
   * Estimate one message list's route-priced size, falling back to a character
   * heuristic so a meter failure cannot decide the outcome.
   * @param messages - replayed prefix of the span being condensed.
   * @returns estimated tokens.
   */
  estimateMessages(messages) {
    let total = 0
    for (const message of Array.isArray(messages) ? messages : []) {
      try {
        const measured = this.ctx.tokenMeter?.estimateMessage?.(message)
        total += Number.isFinite(measured) ? measured : Math.ceil(JSON.stringify(message).length / 4)
      } catch {
        total += Math.ceil(JSON.stringify(message).length / 4)
      }
    }
    return total
  }

  /**
   * Estimate the framed replacement exactly as the host's guard will price it.
   * @param blocks - text-only replacement content.
   * @returns estimated framed tokens.
   */
  estimateFramed(blocks) {
    try {
      const message = createUserMessage({ content: blocks })
      const measured = this.ctx.tokenMeter?.estimateMessage?.(message)
      if (Number.isFinite(measured)) return measured
    } catch {}
    const text = blocks.map(block => block.text).join('\n')
    return Math.ceil(text.length / 4) + 200
  }

  /**
   * Replace the LLM summary with the MiMo rebuild dump when it is both usable
   * and small enough to land, and defer to the inherited summarizer otherwise.
   *
   * The size check is not optional: the host compares the framed replacement
   * against the route-priced span after this hook returns, and that comparison
   * is not recoverable. Refusing here turns a dead compaction into a normal
   * fallback, including the model-switch and overflow paths.
   *
   * @param input - replayed conversation prefix, used to price the span.
   * @param agent - agent whose memory supplies the checkpoint.
   * @param signal - cancellation forwarded to the inherited summarizer.
   * @returns the rebuild dump, or the inherited LLM summary.
   */
  async summarize(input, agent, signal) {
    signal?.throwIfAborted?.()
    try {
      const scope = this.scopeOf(agent)
      if (scope !== null && this.mimoConfig.checkpointEnabled) {
        const built = buildRebuildBlocks(this.mimoStore, scope, this.mimoConfig, { ctx: this.ctx, agent })
        const blocks = built === null ? [] : textOnlyBlocks(built.blocks)
        const result = summaryResultFromBlocks(blocks)
        if (result !== null) {
          const replacementTokens = this.estimateFramed(result.summary)
          const shadowedTokens = this.estimateMessages(input?.messages)
          if (fitsWithin(replacementTokens, shadowedTokens)) {
            this.ctx.logger?.info?.(
              `dsh-mimo-context: compaction summary served from the rebuild dump (${result.summary.length} blocks, ~${replacementTokens} tokens vs span ~${shadowedTokens}, generation ${String(built.generation).slice(0, 12)})`,
            )
            return result
          }
          // The dump is bigger than the span it would replace: the host would
          // reject it outside this hook, with no recovery path. Fall back here.
          this.noteFallback(scope, `dump too large (~${replacementTokens} vs span ~${shadowedTokens})`)
          this.ctx.logger?.info?.(
            `dsh-mimo-context: rebuild dump does not shrink the span (~${replacementTokens} >= 90% of ~${shadowedTokens}); using the inherited LLM summarizer`,
          )
        }
      }
    } catch (error) {
      if (this.mimoStore !== undefined) {
        try { this.noteFallback(this.scopeOf(agent), `read failed: ${String(error && error.message || error)}`) } catch {}
      }
      // Never let a memory read decide whether the window can be freed.
      this.ctx.logger?.warn?.(
        `dsh-mimo-context: rebuild dump unavailable (${String(error && error.message || error)}); using the inherited LLM summarizer`,
      )
    }
    return super.summarize(input, agent, signal)
  }
}

export default MimoCompactionEngine
