// Turn the MiMo compaction backend on (or off) for every agent preset that
// mounts the host's reference backend.
//
// Why a preset edit is unavoidable: `ctx.compaction` is a service, a preset can
// isolate that service into an entry-local realm (`isolate: { compaction: true }`),
// and the shipped presets mount `@deepseek-ai/dsh-compaction-basic` inside that
// realm. A package installed into a profile cannot reach into a preset's realm,
// so the row that provides the service has to name this package instead. This
// module does that edit for the user, with a backup, and never touches a file it
// cannot parse back.

import { copyFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** The package name this module swaps in. */
export const ENGINE_SPECIFIER = 'dsh-mimo-context/engine'
/** The host's reference backend this module swaps out. */
export const BASIC_SPECIFIER = '@deepseek-ai/dsh-compaction-basic'

/** A package row's `name:` value on one line, with its quoting preserved. */
const NAME_LINE = /^(\s*(?:-\s*)?name:\s*)(['"]?)([^'"\s#]+)\2(.*)$/

/**
 * Whether a line names the given package as a row's module.
 * @param line - one line of a composition file.
 * @param specifier - package name to match.
 * @returns whether the line's `name:` value is exactly that package.
 */
export function lineNamesPackage(line, specifier) {
  const match = NAME_LINE.exec(line)
  return match !== null && match[3] === specifier
}

/**
 * Rewrite every row that names one package to name another, preserving
 * indentation, quoting, and trailing comments.
 * @param text - composition file contents.
 * @param from - package the row currently names.
 * @param to - package the row should name.
 * @returns the rewritten text and how many rows changed.
 */
export function replaceRowPackage(text, from, to) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  let changed = 0
  const lines = text.split(/\r?\n/).map((line) => {
    const match = NAME_LINE.exec(line)
    if (match === null || match[3] !== from) return line
    changed += 1
    return `${match[1]}${match[2]}${to}${match[2]}${match[4]}`
  })
  return { text: lines.join(eol), changed }
}

/**
 * Every preset composition file under a DSH home.
 * @param home - DSH home directory.
 * @returns absolute paths, in directory order.
 */
export function presetFiles(home) {
  const root = join(home, '.agent-presets')
  if (!existsSync(root)) return []
  const files = []
  for (const entry of readdirSync(root)) {
    const file = join(root, entry, 'agent.cordis.yml')
    try {
      if (statSync(file).isFile()) files.push(file)
    } catch {}
  }
  return files
}

/**
 * Report which presets mount which backend without changing anything.
 * @param home - DSH home directory.
 * @returns one entry per preset file.
 */
export function inspectPresets(home) {
  return presetFiles(home).map((file) => {
    const text = readFileSync(file, 'utf8')
    return {
      file,
      engine: text.split(/\r?\n/).some(line => lineNamesPackage(line, ENGINE_SPECIFIER)),
      basic: text.split(/\r?\n/).some(line => lineNamesPackage(line, BASIC_SPECIFIER)),
    }
  })
}

/**
 * Switch every preset from one backend to the other, backing up each file it
 * rewrites.
 * @param home - DSH home directory.
 * @param enable - true to mount this package's engine, false to restore the reference backend.
 * @param stamp - backup suffix, so repeated runs never overwrite an older copy.
 * @returns per-file results.
 */
export function setEngine(home, enable, stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)) {
  const from = enable ? BASIC_SPECIFIER : ENGINE_SPECIFIER
  const to = enable ? ENGINE_SPECIFIER : BASIC_SPECIFIER
  return inspectPresets(home).map((entry) => {
    if (enable ? !entry.basic : !entry.engine) return { file: entry.file, changed: 0, skipped: true }
    const text = readFileSync(entry.file, 'utf8')
    const result = replaceRowPackage(text, from, to)
    if (result.changed === 0) return { file: entry.file, changed: 0, skipped: true }
    copyFileSync(entry.file, `${entry.file}.bak-engine-${stamp}`)
    writeFileSync(entry.file, result.text, 'utf8')
    return { file: entry.file, changed: result.changed, skipped: false, backup: `${entry.file}.bak-engine-${stamp}` }
  })
}

/** The DSH home this install uses, matching the rest of the plugin. */
export function dshHome() {
  const configured = process.env.DSH_HOME
  return typeof configured === 'string' && configured.length > 0 ? configured : join(homedir(), '.dsh')
}

/**
 * Explain how this installation declares its presets, because the switch works
 * differently per declaration style.
 *
 * DSH 0.3 no longer reads `$DSH_HOME/.agent-presets/<id>/` from the host: that
 * directory is the pre-declaration convention, and it stays live only when a
 * plugin (for example a preset manager) re-registers it. A preset declared by a
 * bundle row (`@deepseek-ai/dsh-agent-preset` with `config.plugins`) can only be
 * changed by overriding that row, which means restating its whole plugin list.
 * @param home - DSH home directory.
 * @returns which mechanism applies and the rows found.
 */
export function presetMechanism(home) {
  const entries = inspectPresets(home)
  const legacy = entries.filter(entry => entry.engine || entry.basic).length
  return {
    legacy,
    declarationOnly: legacy === 0,
    hint: legacy === 0
      ? [
          'No legacy preset directory names a compaction backend, so this install most likely declares presets as bundle rows.',
          'Override the declaring row in your profile cordis.patch.yml instead, restating the full plugin list with the engine in place:',
          '',
          '- id: preset-<your preset>     # the row id list_plugins shows',
          "  name: '@deepseek-ai/dsh-agent-preset'",
          '  config:',
          '    id: <preset id>',
          '    order: <keep the original>',
          '    plugins:',
          '      # the shipped list, with:',
          "      #   - id: compaction-basic",
          "      #     name: 'dsh-mimo-context/engine'",
        ].join('\n')
      : '',
  }
}
