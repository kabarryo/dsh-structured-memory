/**
 * Root entry for dsh-structured-memory.
 *
 * v3 lives in `src/` (four-layer store, versioned generations, dreams, bridge).
 * The previous v2.22 implementation is kept intact in `legacy/v2.js` for
 * rollback and for the 109 v2 behaviour tests; every v2 export is re-exported
 * here so existing imports keep working.
 *
 * `apply()` dispatches between the two:
 *   - `v3Enabled === false` → v2;
 *   - `v3Enabled === true` → v3, unless an unmigrated v2 store exists (then v2
 *     stays active so the user's memory never goes blank before migration);
 *   - unset → v3 only when a migrated v3 store already exists, else v2.
 */

export * from './legacy/v2.js'
import { apply as applyLegacyV2 } from './legacy/v2.js'
import { apply as applyV3, shouldUseV3, v3StorePresent, v2DataPresent, installV2MigrationHelper } from './src/plugin.js'

export { Config, shouldUseV3, v3StorePresent, v2DataPresent } from './src/plugin.js'
export const name = 'dsh-structured-memory'
export const inject = ['agents', 'tools', 'systemPrompt']

/**
 * Mount the configured memory implementation. Both implementations register
 * asynchronously-safe and never throw into the host.
 */
export function apply(ctx, config = {}) {
  let useV3 = false
  try {
    useV3 = shouldUseV3(config)
  } catch {
    useV3 = false
  }
  if (useV3) return applyV3(ctx, config)
  // v2 fallback: if the operator enabled v3 but the v2 store is not migrated
  // yet, expose `/memory migrate` so the switch is reachable without the v3
  // entry being active on top of an empty store.
  try {
    installV2MigrationHelper(ctx, config)
  } catch { /* migration helper is optional */ }
  return applyLegacyV2(ctx, config)
}
