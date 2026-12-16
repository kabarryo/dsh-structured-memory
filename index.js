/**
 * Root entry for dsh-structured-memory (v4 default, legacy v2 rollback preserved).
 *
 * Dispatch rules (§7):
 * - Default (`engine: 'v4'`): mounts v4 Markdown memory (`$DSH_HOME/memory/v4/`);
 * - `engine: 'legacy'` or `v4Enabled: false`: mounts `legacy/v2.js` untouched.
 */

export * from './legacy/v2.js'
import { apply as applyLegacyV2 } from './legacy/v2.js'
import { applyV4, Config, shouldUseV4 } from './src/plugin.js'

export { Config, applyV4, shouldUseV4 }
export const name = 'dsh-structured-memory'
export const inject = ['agents', 'tools', 'systemPrompt']

/** Mount the configured memory engine without throwing into the host. */
export function apply(ctx, config = {}) {
  let useV4 = true
  try {
    useV4 = shouldUseV4(config)
  } catch {
    useV4 = true
  }
  if (useV4) return applyV4(ctx, config)
  return applyLegacyV2(ctx, config)
}
