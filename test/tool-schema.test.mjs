// Regression tests for tool parameter schemas.
//
// Background: DSH `tools.register()` stores `definition.parameters` verbatim, so a
// bare author property map reaches the provider as-is. Providers that validate the
// tool root (xAI Responses / the `xai-oauth` route) reject the whole turn with
// `[invalid_client_tool_schema]`. These tests pin the compile step that prevents it.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import {
  isObjectRootSchema,
  normalizeToolDefinition,
  parameterSchemaViolations,
  toParameterSchema,
} from '../lib/tool-schema.js'

const toolsSource = readFileSync(new URL('../lib/tools.js', import.meta.url), 'utf8')
/** `lib/tools.js` with comments removed, so prose about the registry cannot match a code assertion. */
const toolsCode = toolsSource
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1')

/** The parameter maps `lib/tools.js` declares today, kept in sync by the test below. */
const TOOL_PARAMETERS = {
  mimo_context_status: {},
  mimo_memory_read: {
    file: { type: 'string', required: true, description: 'checkpoint | memory | global | notes | tasks' },
    offset: { type: 'number', description: 'Optional 0-based character offset' },
    limit: { type: 'number', description: 'Optional max characters (default 12000, max 40000)' },
  },
  mimo_memory_write: {
    file: { type: 'string', required: true, description: 'notes' },
    content: { type: 'string', required: true },
    mode: { type: 'string', description: 'replace | append (default append)' },
  },
  mimo_task_progress: {
    task_id: { type: 'string', required: true },
    content: { type: 'string', required: true },
  },
  mimo_memory_search: {
    query: { type: 'string', required: true },
    scope: { type: 'string', description: 'all | checkpoint | memory | notes | tasks (default all)' },
    limit: { type: 'number', description: 'Max hits (default 10)' },
  },
  mimo_history_search: {
    query: { type: 'string', required: true, description: 'Full-text query' },
    scope: { type: 'string', description: 'session (default) | all (cross-session)' },
    limit: { type: 'number', description: 'Max hits (default 10, max 30)' },
  },
  mimo_checkpoint: {
    focus: { type: 'string', description: 'Optional focus hint for the writer' },
  },
  mimo_rebuild: {
    reason: { type: 'string', description: 'Optional reason recorded in the boundary message' },
  },
  mimo_dream: {},
  mimo_distill: {
    focus: { type: 'string', description: 'Optional workflow focus' },
  },
}

/** Minimal stand-ins for the definition shape `registerTools()` builds. */
function definitionFor(name) {
  return {
    name,
    description: `${name} description`,
    parameters: TOOL_PARAMETERS[name],
    output: { schema: { type: 'string' }, render: () => [] },
  }
}

test('every model tool declared in lib/tools.js has a fixture here', () => {
  // Guards against a future tool being added without schema coverage. Since 0.7
  // the admin tools sit behind `exposeAdminTools` and mimo_task_progress behind
  // `taskProgress`, but every declaration still needs a schema fixture.
  const declared = [...toolsSource.matchAll(/name: '(mimo_[a-z_]+)'/g)].map((match) => match[1]).sort()
  assert.deepEqual(declared, Object.keys(TOOL_PARAMETERS).sort())
})

test('the default tool surface is the five model-facing tools', async () => {
  const { DEFAULTS, normalizeConfig } = await import('../lib/config.js')
  const config = normalizeConfig({})
  assert.equal(DEFAULTS.taskProgress, false)
  assert.equal(DEFAULTS.exposeAdminTools, false)
  assert.equal(config.taskProgress, false)
  assert.equal(config.exposeAdminTools, false)
})

test('engines.dsh admits the 0.3 line and rejects 0.4', async () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const range = manifest.engines?.dsh
  assert.equal(typeof range, 'string', 'engines.dsh must exist so peer ranges stop deciding')
  // ^0.3.0-rc.1 admits the whole 0.3 line (prereleases included) and stops at
  // 0.4.0-0; a two-part "<0.4" would be rewritten by semver and is forbidden.
  assert.match(range, /^\^0\.3\.0-rc\.1$/)
  assert.ok(!/<0\.4(?!\.)/.test(range), 'no two-part upper bound')
})

test('tools.register() is only reached through the normalizing wrapper', () => {
  const directCalls = [...toolsCode.matchAll(/tools\.register\(/g)].length
  assert.equal(directCalls, 1, 'tools.register() must appear once, inside the register() wrapper')
  assert.match(toolsCode, /const normalized = normalizeToolDefinition\(definition\)/)
})

test('the author shorthand compiles to an object-rooted schema (issue #1 repro)', () => {
  // Exact shapes from the issue: the three tools it printed.
  assert.equal(
    JSON.stringify(toParameterSchema({ focus: { type: 'string', description: 'Optional focus hint for the writer' } })),
    '{"type":"object","properties":{"focus":{"type":"string","description":"Optional focus hint for the writer"}}}',
  )
  assert.equal(JSON.stringify(toParameterSchema({})), '{"type":"object","properties":{}}')
  assert.equal(
    JSON.stringify(toParameterSchema({
      file: { type: 'string', required: true, description: 'checkpoint | memory | global | notes | tasks' },
    })),
    '{"type":"object","properties":{"file":{"type":"string","description":"checkpoint | memory | global | notes | tasks"}},"required":["file"]}',
  )
})

test('missing, null and non-object parameter maps still yield an object root', () => {
  for (const input of [undefined, null, {}, [], 'nope', 42]) {
    const schema = toParameterSchema(input)
    assert.equal(schema.type, 'object')
    assert.deepEqual(schema.properties, {})
    assert.equal(schema.required, undefined)
  }
})

test('required is collected in declaration order and stripped from property schemas', () => {
  const schema = toParameterSchema({
    a: { type: 'string', required: true },
    b: { type: 'string', required: false },
    c: { type: 'number', required: true },
  })
  assert.deepEqual(schema.required, ['a', 'c'])
  assert.deepEqual(schema.properties.b, { type: 'string' })
  assert.deepEqual(Object.keys(schema.properties), ['a', 'b', 'c'])
})

test('compiling is idempotent for an already object-rooted raw schema', () => {
  const raw = {
    type: 'object',
    properties: { path: { type: 'string' }, content: { type: 'string' } },
    required: ['path'],
    additionalProperties: false,
  }
  const once = toParameterSchema(raw)
  assert.deepEqual(once, raw)
  assert.deepEqual(toParameterSchema(once), raw, 're-compiling must not nest properties')
  assert.notEqual(once.properties, raw.properties, 'properties must be cloned, not aliased')
})

test('the input map is never mutated', () => {
  const input = { keep: { type: 'string', required: true, enum: ['x'] } }
  const snapshot = JSON.parse(JSON.stringify(input))
  const schema = toParameterSchema(input)
  assert.deepEqual(input, snapshot)
  schema.properties.keep.enum.push('y')
  assert.deepEqual(input.keep.enum, ['x'], 'compiled schema must not alias input arrays')
})

test('author-only and malformed spec entries are dropped, json type becomes annotation-only', () => {
  const schema = toParameterSchema({
    text: 'string',
    blob: 'json',
    dropped: null,
    alsoDropped: 7,
    badShorthand: 'uint8',
    nested: { type: 'object', properties: { inner: { type: 'string' } } },
  })
  assert.deepEqual(Object.keys(schema.properties), ['text', 'blob', 'nested'])
  assert.deepEqual(schema.properties.text, { type: 'string' })
  assert.deepEqual(schema.properties.blob, {}, 'type "json" is author-only and must not reach a provider')
  assert.deepEqual(schema.properties.nested.properties.inner, { type: 'string' })
})

test('a boolean required never survives as a JSON Schema keyword', () => {
  const schema = toParameterSchema({ a: { type: 'string', required: true } })
  assert.equal(schema.properties.a.required, undefined)
})

test('every real tool definition registers clean', () => {
  const definitions = Object.keys(TOOL_PARAMETERS).map((name) => normalizeToolDefinition(definitionFor(name)))
  assert.deepEqual(parameterSchemaViolations(definitions), [])
  for (const definition of definitions) {
    assert.ok(isObjectRootSchema(definition.parameters), `${definition.name}: parameters must be object-rooted`)
    assert.equal(JSON.stringify(definition.parameters.required ?? []), JSON.stringify(
      Object.entries(TOOL_PARAMETERS[definition.name])
        .filter(([, spec]) => spec.required === true)
        .map(([key]) => key),
    ), `${definition.name}: required list drifted`)
  }
})

test('normalizeToolDefinition keeps the rest of the definition intact', () => {
  const input = definitionFor('mimo_context_status')
  const output = normalizeToolDefinition(input)
  assert.equal(output.name, input.name)
  assert.equal(output.description, input.description)
  assert.equal(output.output, input.output)
  assert.equal(input.parameters, TOOL_PARAMETERS.mimo_context_status, 'input definition must not be mutated')
})

test('parameterSchemaViolations flags the pre-fix shapes a strict provider rejects', () => {
  const bare = [{ name: 'mimo_checkpoint', parameters: { focus: { type: 'string' } }, output: { schema: { type: 'string' } } }]
  assert.deepEqual(parameterSchemaViolations(bare), ['mimo_checkpoint: parameters root type is undefined, expected "object"'])

  const wrongRoot = [{ name: 'x', parameters: { type: 'string' } }]
  assert.match(parameterSchemaViolations(wrongRoot)[0], /parameters root type is "string", expected "object"/)

  const undeclaredRequired = [{ name: 'y', parameters: { type: 'object', properties: {}, required: ['ghost'] } }]
  assert.match(parameterSchemaViolations(undeclaredRequired)[0], /required names not declared in properties: ghost/)

  const badOutput = [{ name: 'z', parameters: { type: 'object', properties: {} }, output: { schema: 'string' } }]
  assert.match(parameterSchemaViolations(badOutput)[0], /output\.schema must be a JSON Schema object/)
})
