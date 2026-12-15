/**
 * Minimal stand-in for @deepseek-ai/schemastery used by the standalone eval
 * harness. The plugin only builds its Config schema at import time; nothing
 * validates against it outside DSH. Mirrors tests/lib/stubs/schemastery.mjs so
 * the harness can run without the host packages installed.
 */
const chain = (base) => new Proxy(base, {
  get: (target, key) => {
    if (key === 'then') return undefined
    if (key in target) return target[key]
    return (...args) => chain({ ...target, [key]: args })
  },
})

export const z = {
  object: (shape) => chain({ type: 'object', shape }),
  string: () => chain({ type: 'string' }),
  number: () => chain({ type: 'number' }),
  boolean: () => chain({ type: 'boolean' }),
}

export default z
