// Tool parameter schemas must be object-rooted raw JSON Schema.
//
// DSH's `tools.register()` stores `definition.parameters` verbatim: it never runs
// the author-shorthand compiler that first-party `defineTool()` uses, and it only
// asserts `output.schema`. Providers that validate the tool root before sampling
// (xAI Responses, i.e. the `xai-oauth` route) therefore reject a bare property map
// for the whole request:
//
//   [invalid_client_tool_schema] mimo_checkpoint: tool parameter root must be an
//   object type (root schema is not an object type)
//
// So every definition this plugin registers goes through `normalizeToolDefinition`
// first, which compiles the author shorthand
// `{ name: { type, required?, description? } }` into
// `{ type: 'object', properties, required? }`.
//
// This module is deliberately dependency-free so it can be unit-tested without a
// live DSH host.

/** JSON Schema types a property shorthand may name outright. */
const TYPE_SHORTHANDS = new Set(['string', 'number', 'integer', 'boolean', 'null', 'array', 'object', 'json'])

/** Author-only type that must not reach a provider; DSH compiles it to annotations. */
const ANNOTATION_ONLY_TYPE = 'json'

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Deep-clone JSON-ish data. Anything that is not a plain object/array (functions,
 * class instances) is kept by reference, so exotic specs survive untouched.
 */
function cloneJson(value) {
  if (Array.isArray(value)) return value.map(cloneJson)
  if (isPlainObject(value)) {
    const out = {}
    for (const [key, entry] of Object.entries(value)) out[key] = cloneJson(entry)
    return out
  }
  return value
}

/** Strip the author-only `json` type from one property schema node. */
function normalizeSchemaNode(node) {
  if (isPlainObject(node) && node.type === ANNOTATION_ONLY_TYPE) delete node.type
  return node
}

/**
 * Compile one property spec.
 * @returns {{ schema: object, required: boolean } | undefined} `undefined` drops the entry.
 */
function compilePropertySpec(spec) {
  if (typeof spec === 'string') {
    if (!TYPE_SHORTHANDS.has(spec)) return undefined
    return { schema: normalizeSchemaNode({ type: spec }), required: false }
  }
  if (!isPlainObject(spec)) return undefined
  const node = cloneJson(spec)
  // `required: true|false` is author shorthand; a boolean `required` is never a
  // legal JSON Schema keyword. An array `required` is a real nested-object
  // keyword and is preserved.
  const authorFlag = typeof node.required === 'boolean'
  const required = node.required === true
  if (authorFlag) delete node.required
  return { schema: normalizeSchemaNode(node), required }
}

/**
 * True when `schema` is already an object-rooted JSON Schema, i.e. safe to hand
 * to `tools.register()` unchanged.
 */
export function isObjectRootSchema(schema) {
  if (!isPlainObject(schema)) return false
  if (schema.type !== 'object') return false
  if (schema.properties !== undefined && !isPlainObject(schema.properties)) return false
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required)) return false
    if (schema.required.some((entry) => typeof entry !== 'string')) return false
  }
  return true
}

/**
 * Compile an author-facing parameter map into an object-rooted raw JSON Schema.
 *
 * Idempotent: an input that is already object-rooted (hand-written raw schema,
 * e.g. the writer-loop tool schemas) is cloned and returned as-is instead of being
 * nested under `properties`.
 *
 * @param spec - per-property parameter definitions, or an existing raw schema.
 * @returns An object-rooted schema with no implicit-root openness override.
 */
export function toParameterSchema(spec) {
  if (isObjectRootSchema(spec)) {
    const cloned = cloneJson(spec)
    if (!isPlainObject(cloned.properties)) cloned.properties = {}
    return cloned
  }
  const properties = {}
  const required = []
  const source = isPlainObject(spec) ? spec : {}
  for (const [name, propertySpec] of Object.entries(source)) {
    const compiled = compilePropertySpec(propertySpec)
    if (compiled === undefined) continue
    properties[name] = compiled.schema
    if (compiled.required) required.push(name)
  }
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
  }
}

/**
 * Return a registry-ready copy of one tool definition with normalized parameters.
 * The input object is never mutated.
 */
export function normalizeToolDefinition(definition) {
  return { ...definition, parameters: toParameterSchema(definition?.parameters) }
}

/**
 * Report definitions whose registered schema would fail a strict provider.
 *
 * With `normalizeToolDefinition` applied this must stay empty; it is the runtime
 * regression guard for a definition that bypasses the wrapper, plus the unit-test
 * assertion target.
 *
 * @param definitions - registered tool definitions.
 * @returns Path-qualified violations; empty means clean.
 */
export function parameterSchemaViolations(definitions) {
  const violations = []
  for (const definition of Array.isArray(definitions) ? definitions : []) {
    const name = definition?.name ?? '(unnamed tool)'
    const parameters = definition?.parameters
    if (!isPlainObject(parameters)) {
      violations.push(`${name}: parameters is not a JSON Schema object`)
      continue
    }
    if (parameters.type !== 'object') {
      const seen = parameters.type === undefined ? 'undefined' : JSON.stringify(parameters.type)
      violations.push(`${name}: parameters root type is ${seen}, expected "object"`)
      continue
    }
    if (parameters.properties !== undefined && !isPlainObject(parameters.properties)) {
      violations.push(`${name}: parameters.properties must be an object`)
      continue
    }
    if (parameters.required !== undefined) {
      if (!Array.isArray(parameters.required) || parameters.required.some((entry) => typeof entry !== 'string')) {
        violations.push(`${name}: parameters.required must be an array of strings`)
      } else {
        const declared = parameters.properties ?? {}
        const missing = parameters.required.filter((key) => !Object.hasOwn(declared, key))
        if (missing.length > 0) violations.push(`${name}: required names not declared in properties: ${missing.join(', ')}`)
      }
    }
    const outputSchema = definition?.output?.schema
    if (outputSchema !== undefined && !isPlainObject(outputSchema)) {
      violations.push(`${name}: output.schema must be a JSON Schema object`)
    }
  }
  return violations
}
