// Human-facing slash commands. They never become model messages; they run
// against the invoking agent and render their result in the command surface.

import { startCheckpointWriter } from './checkpoint.js'
import { runDistill, runDream, searchMemory } from './memory.js'
import { runFallbackCompaction } from './fallback-compaction.js'
import { resolveCheckpointLadder } from './config.js'
import { measure } from './compaction.js'
import { estimateTokens } from './util.js'
import { ENGINE_SPECIFIER, dshHome, inspectPresets, presetMechanism, setEngine } from './engine-install.js'

function success(text) {
  return { kind: 'success', text: String(text) }
}

function failure(text) {
  return { kind: 'error', text: String(text) }
}

export function registerCommands(runtime) {
  const commands = runtime.ctx.get('commands')
  if (!commands) {
    runtime.logger.warn('dsh-mimo-context: commands service unavailable; slash commands not registered')
    return
  }

  const scopeFor = async (agent) => ({ cwd: await runtime.ensureCwd(agent), sessionId: agent.session.id })

  commands.register({
    name: 'mimo-engine',
    description: 'Show or switch the MiMo compaction backend: /mimo-engine [status|enable|disable]. Enable rewrites the preset rows (with backups) so this package provides ctx.compaction.',
    input: { hint: '[status|enable|disable]' },
    handler: async ({ agent, rawInput }) => {
      const action = String(rawInput ?? '').trim().toLowerCase() || 'status'
      const home = dshHome()
      let presets = []
      try {
        presets = inspectPresets(home)
      } catch (error) {
        return failure(`cannot read presets under ${home}: ${String(error && error.message || error)}`)
      }
      if (action === 'verify') {
        const scopes = []
        try {
          const service = runtime.ctx.get('agentPresets')?.serviceFor?.(agent, 'compaction')
          scopes.push(`engine mounted: ${service?.constructor?.name === 'MimoCompactionEngine' ? 'yes' : 'no (' + (service?.constructor?.name ?? 'none') + ')'}`)
        } catch (error) {
          scopes.push(`engine mounted: unknown (${String(error && error.message || error)})`)
        }
        scopes.push(`preset rows: ${presets.filter(entry => entry.engine).length} engine / ${presets.filter(entry => entry.basic).length} host backend`)
        try {
          const scope = await scopeFor(agent)
          runtime.store.ensure(scope)
          const read = runtime.store.read(scope)
          const meta = runtime.store.meta(scope)
          const tokens = estimateTokens(read.checkpoint ?? '')
          scopes.push(`checkpoint: ${tokens} tok, generation ${String(read.generation).slice(0, 12)}, writer calls ${meta.writerCalls ?? 0}`)
          scopes.push(`usable: ${meta.lastCheckpointSeq !== undefined && meta.lastCheckpointSeq !== null ? 'yes (watermark advanced)' : 'no (no successful writer yet)'}`)
          let pressure = 'unknown'
          try {
            const window = await runtime.getWindow(agent)
            const measured = measure(runtime.ctx, agent.session).totalTokens
            pressure = `${measured} / rebuildAt ${window.rebuildAt}`
          } catch {}
          scopes.push(`pressure: ${pressure}`)
          scopes.push(tokens > 0 ? 'verdict: a rebuild can replace the window with this checkpoint' : 'verdict: no checkpoint yet — the engine will fall back to the inherited LLM summarizer')
        } catch (error) {
          scopes.push(`checkpoint: unreadable (${String(error && error.message || error)})`)
        }
        return success(scopes.join('\n'))
      }

      if (action === 'status') {
        const hotSwapped = (() => {
          try {
            const service = runtime.ctx.get('agentPresets')?.serviceFor?.(agent, 'compaction')
            return service?.[Symbol.for('dsh-mimo.engine')] !== undefined
          } catch {
            return false
          }
        })()
        const owns = (() => {
          try {
            const service = runtime.ctx.get('agentPresets')?.serviceFor?.(agent, 'compaction')
            return service?.constructor?.name === 'MimoCompactionEngine'
          } catch {
            return false
          }
        })()
        return success([
          'mimo compaction backend',
          ...(presets.length === 0
            ? [`no preset composition found under ${home}`]
            : presets.map(entry => `${entry.file}: ${entry.engine ? 'mimo engine' : entry.basic ? 'host reference backend' : 'no compaction row'}`)),
          `this session: ${owns ? 'engine owns the window' : hotSwapped ? 'hot-swapped (hot:on)' : 'host summarizer (hot:off)'}`,
          presetMechanism(home).declarationOnly ? presetMechanism(home).hint : 'switch with /mimo-engine enable or /mimo-engine disable',
        ].join('\n'))
      }
      if (action !== 'enable' && action !== 'disable') return failure('usage: /mimo-engine [status|enable|disable]')
      const enable = action === 'enable'
      let results = []
      try {
        results = setEngine(home, enable)
      } catch (error) {
        return failure(`rewrite failed: ${String(error && error.message || error)}`)
      }
      const changed = results.filter(result => result.changed > 0)
      if (changed.length === 0) {
        const mechanism = presetMechanism(home)
        return success(mechanism.declarationOnly
          ? `nothing to edit: ${mechanism.hint}`
          : `nothing to do: no preset still mounts ${enable ? 'the host reference backend' : 'the MiMo engine'}`)
      }
      return success([
        `${enable ? 'enabled' : 'disabled'} the MiMo compaction backend in ${changed.length} preset(s):`,
        ...changed.map(result => `  ${result.file} (${result.changed} row)`),
        `backups: ${changed.map(result => result.backup).join(', ')}`,
        `restart DSH to apply; the row now names ${enable ? ENGINE_SPECIFIER : 'the host reference backend'}.`,
      ].join('\n'))
    },
  })

  commands.register({
    name: 'mimo-status',
    description: 'Show MiMo infinite-context status (pressure, triggers, memory files, rebuild count).',
    handler: async ({ agent }) => {
      if (!agent) return failure('no agent')
      const scope = await scopeFor(agent)
      const stats = runtime.store.stats(scope)
      const state = runtime.states.for(agent.session.id)
      const meta = runtime.store.meta(scope)
      const engineLine = meta.lastEngineFallbackAt === undefined
        ? 'engine: no fallback recorded'
        : `engine: ${meta.engineFallbacks ?? 0} fallback(s), last ${meta.lastEngineFallbackAt} — ${meta.lastEngineFallbackReason ?? 'unknown'}`
      let windowLine = 'window: unavailable'
      let thresholdLine = 'thresholds: n/a'
      try {
        const window = await runtime.getWindow(agent)
        windowLine = `window=${window.window} outputReserve=${window.output} nativeTrigger=${window.nativeTrigger ?? 'n/a'} rebuildAt=${window.rebuildAt}`
        thresholdLine = `thresholds: ${resolveCheckpointLadder(runtime.config, window.rebuildAt).join(', ')}`
      } catch (error) {
        windowLine = `window: ${String(error && error.message || error)}`
      }
      return success([
        `session: ${agent.session.id}`,
        `pressure: ${state.lastPressure ?? 0} tokens`,
        windowLine,
        thresholdLine,
        engineLine,
        `session dir: ${stats.dir}; project dir: ${stats.projectDir}; watermark: ${stats.watermark ?? 'none'}`,
        `checkpoint=${stats.checkpointTokens} tok projectMemory=${stats.memoryTokens} tok globalMemory=${stats.globalMemoryTokens} tok notes=${stats.notesTokens} tok tasks=${stats.tasks} skills=${stats.skills}`,
        `writerCalls=${stats.writerCalls} rebuilds=${stats.rebuilds} generation=${stats.generation.slice(0, 12)}`,
      ].join('\n'))
    },
  })

  commands.register({
    name: 'mimo-checkpoint',
    description: 'Force a checkpoint write now.',
    handler: async ({ agent, rawInput }) => {
      if (!agent) return failure('no agent')
      if (!runtime.config.checkpointEnabled) return failure('checkpointing is disabled (checkpointEnabled=false)')
      if (!runtime.config.memoryWrite) return failure('memory writing is disabled (memoryWrite=false)')
      const scope = await scopeFor(agent)
      try {
        const result = await startCheckpointWriter(runtime.ctx, {
          agent,
          store: runtime.store,
          scope,
          config: runtime.config,
          state: runtime.states.for(agent.session.id),
          reason: String(rawInput ?? '').trim() || 'manual command',
        })
        return success(`checkpoint written (generation ${result.generation.slice(0, 12)}); checkpoint=${estimateTokens(result.checkpoint)} tok, memory=${estimateTokens(result.memory)} tok`)
      } catch (error) {
        return failure(`checkpoint failed: ${String(error && error.message || error)}`)
      }
    },
  })

  commands.register({
    name: 'mimo-rebuild',
    description: 'Queue a context rebuild for the next model request.',
    handler: ({ agent, rawInput }) => {
      if (!agent) return failure('no agent')
      const state = runtime.states.for(agent.session.id)
      state.pendingRebuild = true
      state.pendingRebuildReason = String(rawInput ?? '').trim() || 'command'
      return success('rebuild queued; it runs at the next pre-step before the next model request')
    },
  })

  commands.register({
    name: 'mimo-memory',
    description: 'Show MiMo memory files, or search: /mimo-memory search <query>.',
    handler: async ({ agent, rawInput }) => {
      if (!agent) return failure('no agent')
      const scope = await scopeFor(agent)
      const input = String(rawInput ?? '').trim()
      if (input.toLowerCase().startsWith('search ')) {
        const query = input.slice(7).trim()
        if (!query) return failure('usage: /mimo-memory search <query>')
        try {
          const hits = await searchMemory(runtime.store, scope, query, { limit: 12 })
          return success(hits.length === 0 ? 'no hits' : hits.map((hit, index) => `${index + 1}. ${hit.label}:${hit.line} — ${hit.text.trim()}`).join('\n'))
        } catch (error) {
          return failure(`search failed: ${String(error && error.message || error)}`)
        }
      }
      const stats = runtime.store.stats(scope)
      return success([
        `session dir: ${stats.dir}; project dir: ${stats.projectDir}`,
        `checkpoint.md: ${stats.checkpointTokens} tokens`,
        `MEMORY.md: ${stats.memoryTokens} tokens`,
        `notes.md: ${stats.notesTokens} tokens`,
        `tasks: ${stats.tasks}; skills: ${stats.skills}`,
        'usage: /mimo-memory search <query>',
      ].join('\n'))
    },
  })

  commands.register({
    name: 'mimo-compact',
    description: 'Run MiMo ordinary compaction now (5-part continuation summary + files-touched manifest; lossy by construction).',
    handler: async ({ agent }) => {
      if (!agent) return failure('no agent')
      const scope = await scopeFor(agent)
      const state = runtime.states.for(agent.session.id)
      try {
        const result = await runFallbackCompaction(runtime.ctx, { agent, config: runtime.config, trigger: 'manual' })
        state.rebuildCount += 1
        state.lastRebuildAt = Date.now()
        state.crossed?.clear?.()
        return success(`ordinary compaction committed (${result.shadowedTokenCount} tokens shadowed, ${result.files.length} files in manifest)`)
      } catch (error) {
        return failure(`compaction failed: ${String(error && error.message || error)}`)
      }
    },
  })

  commands.register({
    name: 'mimo-history',
    description: 'Search durable DSH session history: /mimo-history [all] <query>.',
    handler: async ({ agent, rawInput }) => {
      if (!agent) return failure('no agent')
      const input = String(rawInput ?? '').trim()
      if (!input) return failure('usage: /mimo-history [all] <query>')
      const sessionQuery = runtime.ctx.get('sessionQuery')
      if (!sessionQuery) return failure('session query service unavailable in this profile')
      const all = input.startsWith('all ') || input === 'all'
      const query = all ? input.slice(3).trim() : input
      if (!query) return failure('usage: /mimo-history [all] <query>')
      try {
        if (all) {
          const page = await sessionQuery.searchSessions({ query, limit: 10 })
          return success(page.items?.length
            ? page.items.map((hit, index) => `${index + 1}. session=${hit.id}: ${hit.bestMatch?.snippet ?? ''}`).join('\n')
            : 'no history matches')
        }
        const page = await sessionQuery.searchEvents({ sessionId: agent.session.id, query, limit: 10 })
        return success(page.items?.length
          ? page.items.map((hit, index) => `${index + 1}. seq=${hit.seq} ${hit.type}: ${hit.snippet ?? ''}`).join('\n')
          : 'no history matches')
      } catch (error) {
        return failure(`history search failed: ${String(error && error.message || error)}`)
      }
    },
  })

  commands.register({
    name: 'mimo-dream',
    description: 'Consolidate MEMORY.md from the current checkpoint, notes and tasks.',
    handler: async ({ agent }) => {
      if (!agent) return failure('no agent')
      if (!runtime.config.memoryWrite) return failure('memory writing is disabled (memoryWrite=false)')
      const scope = await scopeFor(agent)
      try {
        const result = await runDream(runtime.ctx, { agent, store: runtime.store, scope, config: runtime.config })
        return success(`MEMORY.md consolidated (${estimateTokens(result.memory)} tokens)`)
      } catch (error) {
        return failure(`dream failed: ${String(error && error.message || error)}`)
      }
    },
  })

  commands.register({
    name: 'mimo-distill',
    description: 'Distill a repeated workflow into a skill file: /mimo-distill [focus].',
    handler: async ({ agent, rawInput }) => {
      if (!agent) return failure('no agent')
      if (!runtime.config.memoryWrite) return failure('memory writing is disabled (memoryWrite=false)')
      const scope = await scopeFor(agent)
      try {
        const result = await runDistill(runtime.ctx, { agent, store: runtime.store, scope, config: runtime.config, focus: String(rawInput ?? '').trim() || undefined })
        return success(`skill written: ${result.file}`)
      } catch (error) {
        return failure(`distill failed: ${String(error && error.message || error)}`)
      }
    },
  })

  runtime.logger.info?.('dsh-mimo-context: slash commands registered (/mimo-status, /mimo-checkpoint, /mimo-rebuild, /mimo-compact, /mimo-memory, /mimo-history, /mimo-dream, /mimo-distill)')
}

