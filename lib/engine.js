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
import { fitsWithin, renderSpanDigest, summaryResultFromBlocks, textOnlyBlocks } from './engine-summary.js'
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
   * Delegate to the shared rebuild-first summarizer. One implementation serves
   * both the mounted engine and the zero-touch install, so the two paths cannot
   * drift apart.
   * @param input - replayed conversation prefix, used to price the span.
   * @param agent - agent whose memory supplies the checkpoint.
   * @param signal - cancellation forwarded to the inherited summarizer.
   * @returns the rebuild dump, or the inherited LLM summary.
   */
  async summarize(input, agent, signal) {
    return this.rebuildSummarizer(input, agent, signal, super.summarize.bind(this))
  }
}


/**
 * Build the rebuild-first summarizer used by both the mounted backend and the
 * zero-touch installer. Kept as a factory so the same logic serves a subclass
 * override and an own-property install.
 * @param deps - store, resolved MiMo config, token meter and a logger.
 * @returns a summarizer that falls back to its `original` argument on every miss.
 */
export function createRebuildSummarizer(deps) {
  const { store, config, meter, logger } = deps

  function estimateMessages(messages) {
    let total = 0
    for (const message of Array.isArray(messages) ? messages : []) {
      try {
        const measured = meter?.estimateMessage?.(message)
        total += Number.isFinite(measured) ? measured : Math.ceil(JSON.stringify(message).length / 4)
      } catch {
        total += Math.ceil(JSON.stringify(message).length / 4)
      }
    }
    return total
  }

  function estimateFramed(blocks) {
    try {
      const message = createUserMessage({ content: blocks })
      const measured = meter?.estimateMessage?.(message)
      if (Number.isFinite(measured)) return measured
    } catch {}
    return Math.ceil(blocks.map(block => block.text).join('\n').length / 4) + 200
  }

  function noteFallback(scope, reason) {
    try {
      const meta = store.meta(scope)
      store.setMeta(scope, {
        engineFallbacks: (meta.engineFallbacks ?? 0) + 1,
        lastEngineFallbackAt: new Date().toISOString(),
        lastEngineFallbackReason: String(reason).slice(0, 200),
      })
    } catch {}
  }

  return async function rebuildSummarizer(input, agent, signal, original) {
    signal?.throwIfAborted?.()
    const session = agent?.session
    let scope = null
    // One exit for the backend summarizer. If it also fails, serve a synthetic
    // fixed summary pointing at the memory tools instead of failing the whole
    // compaction (MiMo buildOverflowSummaryFallback: a stuck window is worse
    // than a lossy one the model can recover from via history search).
    const serveOriginal = async () => {
      try {
        return await original(input, agent, signal)
      } catch (error) {
        if (signal?.aborted) throw error
        let checkpointPath = null
        try {
          if (scope !== null) checkpointPath = store.paths(scope)?.checkpoint ?? null
        } catch {}
        const pointer = checkpointPath
          ? `the session checkpoint at ${checkpointPath} (read it with mimo_memory_read file=checkpoint)`
          : 'the session checkpoint file'
        const synthetic = [
          'Earlier conversation could not be summarized automatically and no lossless rebuild was available.',
          `Before continuing, call mimo_history_search with a query about the earlier work, or read ${pointer}, so prior decisions and user instructions are not lost.`,
          `Backend failure: ${String(error && error.message || error)}`,
        ].join(' ')
        if (scope !== null) noteFallback(scope, `backend summary failed: ${String(error && error.message || error)}`)
        logger?.warn?.(`dsh-mimo-context: backend summarizer failed (${String(error && error.message || error)}); serving the synthetic history-pointer summary`)
        const fallback = summaryResultFromBlocks([{ type: 'text', text: synthetic }])
        if (fallback !== null) return fallback
        throw error
      }
    }
    try {
      if (session !== null && session !== undefined) {
        scope = { cwd: session.header?.cwd ?? session.cwd ?? process.cwd(), sessionId: session.id }
      }
      if (scope !== null && config.checkpointEnabled) {
        // Coverage guard: a dump is only as good as the checkpoint behind it. No
        // successful writer means no watermark, and the store would render a
        // template — which must never replace real history.
        const meta = store.meta(scope)
        const covered = Number.isFinite(meta.writerCalls) && meta.writerCalls > 0
          && meta.lastCheckpointSeq !== undefined && meta.lastCheckpointSeq !== null
        const SCALED_KEYS = ['focusTask', 'tasksLedger', 'actorLedger', 'memoryTitles', 'global', 'memory', 'notes', 'recentUser', 'recentUserPerMsg']
        const renderBase = (cfg) => {
          const rendered = covered ? buildRebuildBlocks(store, scope, cfg, { agent }) : null
          return rendered === null ? [] : textOnlyBlocks(rendered.blocks)
        }
        let base = renderBase(config)
        // Carry the span tail the watermark cannot cover; without it a dump would
        // silently drop everything newer than the last successful writer.
        const spanTokens = estimateMessages(input?.messages)
        // Lossless-or-nothing: the checkpoint's watermark and the replaced span
        // follow different policies, so anything past the watermark only survives
        // because the digest carries it. If the span is bigger than the digest
        // budget, some facts would vanish — prefer a lossy backend summary.
        const carried = spanTokens <= (config.spanDigestTokens ?? 24000)
        const digest = carried ? renderSpanDigest(input?.messages, (config.spanDigestTokens ?? 24000) * 4) : null
        if (!carried && base.length > 0) {
          noteFallback(scope, `span ~${spanTokens} tok exceeds the digest budget; backend summary preferred`)
          return serveOriginal()
        }
        let blocks = digest === null ? base : [...base, digest]
        let result = summaryResultFromBlocks(blocks)
        // MiMo shrink-then-serve: when the dump cannot shrink the span, scale
        // only the non-checkpoint caps and re-render before handing the window
        // to the lossy backend summarizer (same SCALED_KEYS policy as the
        // boundary path; the checkpoint § structure is never scaled).
        for (let pass = 0; pass < 2 && result !== null; pass += 1) {
          const replacementTokens = estimateFramed(result.summary)
          if (fitsWithin(replacementTokens, spanTokens)) break
          const scale = Math.max(0.05, Math.min(0.75, (spanTokens * 0.9) / Math.max(1, replacementTokens)))
          const caps = { ...(config.pushCaps ?? {}) }
          for (const key of SCALED_KEYS) {
            if (typeof caps[key] === 'number') caps[key] = Math.max(0, Math.floor(caps[key] * scale))
          }
          base = renderBase({ ...config, pushCaps: caps })
          if (base.length === 0) break
          blocks = digest === null ? base : [...base, digest]
          result = summaryResultFromBlocks(blocks)
          logger?.info?.(`dsh-mimo-context: rebuild dump over budget; scaled non-checkpoint caps ×${scale.toFixed(2)} and re-rendered (pass ${pass + 1})`)
        }
        if (result !== null) {
          const replacementTokens = estimateFramed(result.summary)
          if (fitsWithin(replacementTokens, spanTokens)) {
            logger?.info?.(`dsh-mimo-context: compaction summary served from the rebuild dump (${result.summary.length} blocks, ~${replacementTokens} tok vs span ~${spanTokens})`)
            return result
          }
          noteFallback(scope, `dump too large (~${replacementTokens} vs ~${spanTokens})`)
          logger?.info?.(`dsh-mimo-context: rebuild dump does not shrink the span (~${replacementTokens} >= 90% of ~${spanTokens}); using the backend summarizer`)
        }
      }
    } catch (error) {
      if (scope !== null) noteFallback(scope, `read failed: ${String(error && error.message || error)}`)
      logger?.warn?.(`dsh-mimo-context: rebuild dump unavailable (${String(error && error.message || error)}); using the backend summarizer`)
    }
    return serveOriginal()
  }
}


export default MimoCompactionEngine
