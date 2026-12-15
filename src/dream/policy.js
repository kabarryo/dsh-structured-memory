/**
 * Auto-apply policy for dream validations (plan §5.6).
 *
 * The validator is policy-free: it reports for every op whether it can be
 * auto-accepted ('accept'), needs human review ('review'), or is fatal
 * ('reject'). `applyPolicy` clones that report and adjusts decisions:
 *
 *   conservative : every accept -> review (reason `conservative-step-confirmation`)
 *   balanced     : unchanged (v3 default)
 *   autonomous   : review ops whose reasons are ALL in
 *                  AUTONOMOUS_ELIGIBLE_REASONS become accept; protected /
 *                  untrusted / unresolved-conflict / checkpoint-only ops stay
 *                  review.
 *
 * A cloned validation keeps its `effects` plan and its `ops`; the caller must
 * still apply accepted ops with `applyValidatedPatch(store, policyValidation)`
 * (which replays post-policy decisions). `appliedStore` / `acceptOnlyStore`
 * are validated simulations and are NOT recomputed by policy.
 */

export const POLICY_MODES = Object.freeze(['conservative', 'balanced', 'autonomous'])

/**
 * Reasons that autonomous mode may auto-accept when they are the ONLY reasons
 * for a review decision. Anything else (protected-supersede, untrusted,
 * unresolved-conflict, checkpoint-only, ...) stays in the review queue.
 */
export const AUTONOMOUS_ELIGIBLE_REASONS = Object.freeze([
  'l4-no-migration-validation',
  'low-confidence',
  'anchor-review',
])

function reviewEntry(entry) {
  return {
    opIndex: entry.index,
    op: entry.op,
    opDef: entry.opDef,
    reasons: [...(entry.reasons ?? [])],
  }
}

function rebuildReview(validation) {
  validation.review = validation.ops
    .filter((entry) => entry.decision === 'review')
    .map(reviewEntry)
  return validation
}

/**
 * Clone a validation and adjust decisions for the given auto mode.
 * @param {object} validation result of validateDreamPatch
 * @param {'conservative'|'balanced'|'autonomous'} mode
 * @returns {object} new validation (structuredClone), same effects/ids
 */
export function applyPolicy(validation, mode = 'balanced') {
  if (validation === null || typeof validation !== 'object' || !Array.isArray(validation.ops)) {
    throw new Error('applyPolicy: validation must be a validateDreamPatch result')
  }
  if (!POLICY_MODES.includes(mode)) {
    throw new Error(`applyPolicy: unknown mode "${String(mode)}"`)
  }
  const out = structuredClone(validation)
  if (mode === 'balanced') {
    out.policy = { ...(out.policy ?? {}), mode }
    return out
  }

  for (const entry of out.ops) {
    if (mode === 'conservative') {
      if (entry.decision === 'accept') {
        // P2: an accepted op that only stores an INERT candidate (under-
        // evidenced L3/L4, auto-candidate) must not become a review. A user
        // acceptance can never activate it, so offering "accept" would be a
        // dead end (it reports success but stores a candidate). It is stored
        // directly like in balanced mode; only ops that really change an
        // active record need step confirmation.
        if (entry.changes?.autoCandidate === true || entry.changes?.create?.autoCandidate === true) continue
        if (entry.status === 'candidate' && entry.targetId !== undefined) continue
        entry.decision = 'review'
        const reasons = Array.isArray(entry.reasons) ? [...entry.reasons] : []
        if (!reasons.includes('conservative-step-confirmation')) reasons.push('conservative-step-confirmation')
        entry.reasons = reasons
      }
      continue
    }
    // autonomous
    if (entry.decision === 'review') {
      const reasons = Array.isArray(entry.reasons) ? entry.reasons : []
      if (reasons.length > 0 && reasons.every((reason) => AUTONOMOUS_ELIGIBLE_REASONS.includes(reason))) {
        entry.decision = 'accept'
        entry.policy = { ...(entry.policy ?? {}), autoAccepted: true }
      }
    }
  }
  out.policy = { ...(out.policy ?? {}), mode }
  return rebuildReview(out)
}

/**
 * Summarize the post-policy decisions of a validation.
 * Pass the policy-adjusted validation (the result of applyPolicy).
 * @returns {{mode: string, autoOpIndexes: number[], reviewOpIndexes: number[], rejectedOpIndexes: number[], counts: {total: number, auto: number, review: number, rejected: number}}}
 */
export function summarizePolicy(mode, validation) {
  const resolvedMode = mode ?? validation?.policy?.mode ?? 'balanced'
  const ops = Array.isArray(validation?.ops) ? validation.ops : []
  const autoOpIndexes = []
  const reviewOpIndexes = []
  const rejectedOpIndexes = []
  for (const entry of ops) {
    if (entry.decision === 'accept') autoOpIndexes.push(entry.index)
    else if (entry.decision === 'review') reviewOpIndexes.push(entry.index)
    else if (entry.decision === 'reject') rejectedOpIndexes.push(entry.index)
  }
  return {
    mode: resolvedMode,
    autoOpIndexes,
    reviewOpIndexes,
    rejectedOpIndexes,
    counts: {
      total: ops.length,
      auto: autoOpIndexes.length,
      review: reviewOpIndexes.length,
      rejected: rejectedOpIndexes.length,
    },
  }
}
