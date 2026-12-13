// Zero-touch takeover: give the live compaction service its MiMo summarizer
// without editing any composition file.
//
// Why this exists next to `./engine`. Mounting the engine as a row is the
// architecture-clean way, but it cannot be done for a user who never edits a
// preset: DSH reads preset directories only through the plugin that declares
// them ("Nothing reads that directory any more"), and overriding a declaration
// row means restating its whole config — which the public inventory does not
// expose. So the default path installs the same behaviour on the instance that
// is already serving the agent.
//
// Scope of the mutation: one own property, `summarize`. The reference backend
// calls `this.summarize(...)` from `regionDependencies()`, so an own property
// wins over the prototype method, and every other behaviour (thresholds,
// retention, markers, locks, error classes) stays the backend's own.
// `instanceof` and `constructor.name` stay untouched, so nothing else that
// inspects the service can tell the difference in kind.
//
// Reversible by design: the sealed record keeps the bound original, and
// `uninstall` restores it.

/** Marker key; a symbol so no other plugin can collide with it by name. */
export const ENGINE_MARK = Symbol.for('dsh-mimo.engine')
/** Marks the installed wrapper itself, so a replaced or re-bound method reads as missing. */
const WRAPPER_MARK = Symbol.for('dsh-mimo.engine.wrapper')

/**
 * Instances this module is installing on right now. The check-then-await shape
 * of the caller allows two agents that share one service to enter together, and
 * a second install would wrap the already-wrapped function.
 */
const installing = new WeakSet()

/**
 * Whether an instance already carries this plugin's summarizer.
 * @param instance - candidate compaction service.
 * @returns true when installed.
 */
export function hasEngine(instance) {
  return instance !== null && typeof instance === 'object' && instance[ENGINE_MARK] !== undefined
}

/**
 * Install one summarizer on a live compaction service.
 * @param instance - the agent's `compaction` service.
 * @param summarize - replacement implementation; receives the bound original
 *   as its third argument so every failure can delegate to it.
 * @returns whether this call installed anything (false when already installed).
 */
export function installEngine(instance, summarize) {
  if (instance === null || typeof instance !== 'object') return false
  if (hasEngine(instance) || installing.has(instance)) return false
  if (typeof instance.summarize !== 'function') return false
  installing.add(instance)
  try {
    return installLocked(instance, summarize)
  } finally {
    installing.delete(instance)
  }
}

/**
 * Install once, with the instance already claimed by the caller's lock.
 * @param instance - the agent's compaction service.
 * @param summarize - replacement implementation.
 * @returns whether anything was installed.
 */
function installLocked(instance, summarize) {
  const original = instance.summarize.bind(instance)
  Object.defineProperty(instance, ENGINE_MARK, {
    value: Object.freeze({ original, installedAt: new Date().toISOString() }),
    enumerable: false,
    configurable: true,
    writable: false,
  })
  const wrapped = (input, agent, signal) => summarize(input, agent, signal, original)
  Object.defineProperty(wrapped, WRAPPER_MARK, { value: true })
  instance.summarize = wrapped
  return true
}

/**
 * Prove the install is in the call path without invoking it: the wrapper carries
 * a symbol of its own, so a service that was HMR-replaced or re-bound by someone
 * else reads as not installed.
 * @param instance - candidate compaction service.
 * @returns whether the installed wrapper is still the live one.
 */
export function verifyEngine(instance) {
  if (!hasEngine(instance)) return false
  const summarize = instance.summarize
  return typeof summarize === 'function' && summarize[WRAPPER_MARK] === true
}

/**
 * Restore the service's own summarizer.
 * @param instance - a service this module installed on.
 * @returns whether anything was restored.
 */
export function uninstallEngine(instance) {
  const record = instance === null || typeof instance !== 'object' ? undefined : instance[ENGINE_MARK]
  if (record === undefined) return false
  instance.summarize = record.original
  delete instance[ENGINE_MARK]
  return true
}
