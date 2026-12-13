// Unit tests for the preset switch helpers.
//
// These pin the edit that used to be a manual YAML change: a user installing
// the package should be able to run /mimo-engine enable instead.

import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  BASIC_SPECIFIER,
  ENGINE_SPECIFIER,
  inspectPresets,
  lineNamesPackage,
  replaceRowPackage,
  presetMechanism,
  setEngine,
} from '../lib/engine-install.js'

const PRESET = [
  '- id: compaction',
  '  name: cordis:group',
  '  group: true',
  '  isolate:',
  '    compaction: true',
  '  config:',
  '    - id: compaction-basic',
  "      name: '@deepseek-ai/dsh-compaction-basic'",
  '',
  '    - id: tool-result-pruner',
  "      name: '@deepseek-ai/dsh-compaction-tool-result-pruner'",
  '',
].join('\n')

test('a row line is recognized by exact package name only', () => {
  assert.equal(lineNamesPackage("      name: '@deepseek-ai/dsh-compaction-basic'", BASIC_SPECIFIER), true)
  assert.equal(lineNamesPackage('      name: "@deepseek-ai/dsh-compaction-basic"', BASIC_SPECIFIER), true)
  assert.equal(lineNamesPackage('      name: dsh-mimo-context/engine', ENGINE_SPECIFIER), true)
  // A longer package that merely starts with the same text is a different row.
  assert.equal(lineNamesPackage("      name: '@deepseek-ai/dsh-compaction-basic/extra'", BASIC_SPECIFIER), false)
  assert.equal(lineNamesPackage('      description: not a name', BASIC_SPECIFIER), false)
})

test('swapping the row keeps quoting, indentation and neighbours', () => {
  const result = replaceRowPackage(PRESET, BASIC_SPECIFIER, ENGINE_SPECIFIER)
  assert.equal(result.changed, 1)
  assert.match(result.text, /      name: 'dsh-mimo-context\/engine'/)
  // The pruner row must survive untouched.
  assert.match(result.text, /@deepseek-ai\/dsh-compaction-tool-result-pruner/)
  assert.equal(result.text.includes(BASIC_SPECIFIER), false)
})

test('swapping is reversible and idempotent', () => {
  const on = replaceRowPackage(PRESET, BASIC_SPECIFIER, ENGINE_SPECIFIER).text
  const off = replaceRowPackage(on, ENGINE_SPECIFIER, BASIC_SPECIFIER).text
  assert.equal(off, PRESET)
  const again = replaceRowPackage(on, BASIC_SPECIFIER, ENGINE_SPECIFIER)
  assert.equal(again.changed, 0, 'a second enable must not double-edit')
})

test('a preset directory is found, inspected, switched and backed up', () => {
  const home = mkdtempSync(join(tmpdir(), 'mimo-engine-'))
  const dir = join(home, '.agent-presets', 'standard')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'agent.cordis.yml'), PRESET, 'utf8')

  const before = inspectPresets(home)
  assert.equal(before.length, 1)
  assert.equal(before[0].basic, true)
  assert.equal(before[0].engine, false)

  const results = setEngine(home, true, 'TESTSTAMP')
  assert.equal(results.length, 1)
  assert.equal(results[0].changed, 1)
  assert.match(results[0].backup, /bak-engine-TESTSTAMP$/)
  assert.match(readFileSync(results[0].file, 'utf8'), /dsh-mimo-context\/engine/)
  // The backup still holds the original row, so the switch can always be undone.
  assert.match(readFileSync(results[0].backup, 'utf8'), /@deepseek-ai\/dsh-compaction-basic/)

  const after = inspectPresets(home)
  assert.equal(after[0].engine, true)
  assert.equal(after[0].basic, false)

  const reverted = setEngine(home, false, 'TESTSTAMP2')
  assert.equal(reverted[0].changed, 1)
  assert.equal(inspectPresets(home)[0].basic, true)
})

test('a preset without the reference row is left alone', () => {
  const home = mkdtempSync(join(tmpdir(), 'mimo-engine-none-'))
  const dir = join(home, '.agent-presets', 'minimal')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'agent.cordis.yml'), '- id: persona\n  name: "@deepseek-ai/dsh-persona"\n', 'utf8')
  const results = setEngine(home, true, 'X')
  assert.equal(results[0].skipped, true)
  assert.equal(results[0].changed, 0)
})

test('the mechanism is reported honestly for a bundle-declared install', () => {
  const home = mkdtempSync(join(tmpdir(), 'mimo-engine-decl-'))
  mkdirSync(join(home, '.agent-presets'), { recursive: true })
  const mechanism = presetMechanism(home)
  assert.equal(mechanism.legacy, 0)
  assert.equal(mechanism.declarationOnly, true)
  // A declaration-based install cannot be switched by editing a directory;
  // the command must say so and hand over the override template instead.
  assert.match(mechanism.hint, /preset-<your preset>/)
  assert.match(mechanism.hint, /dsh-mimo-context\/engine/)
})

test('a legacy install reports the editable row', () => {
  const home = mkdtempSync(join(tmpdir(), 'mimo-engine-legacy-'))
  const dir = join(home, '.agent-presets', 'standard')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'agent.cordis.yml'), PRESET, 'utf8')
  const mechanism = presetMechanism(home)
  assert.equal(mechanism.legacy, 1)
  assert.equal(mechanism.declarationOnly, false)
  assert.equal(mechanism.hint, '')
})
