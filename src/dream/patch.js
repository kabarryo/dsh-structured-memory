/**
 * Dream patch wire format: schema, tolerant JSON extraction, strict shape check.
 *
 * A dream stage never rewrites the store. The model returns one JSON object
 * (`dsm.dream.patch/1`) containing a small list of ops for the current stage;
 * the deterministic validator (./validators.js) decides what may be applied.
 *
 * Hard rules enforced here (all fatal — the whole patch is rejected):
 *   - unknown envelope field / unknown op / op not allowed for the stage;
 *   - unknown op field (e.g. a full-store overwrite, an L1 write, `status`,
 *     `layer`, `id` on create, model-supplied `contextKey`, ...);
 *   - missing required field, wrong primitive type, wrong layer prefix;
 *   - baseRevision mismatch;
 *   - `tmpId` only on create ops, unique across the patch.
 *
 * Note: `parseDreamPatch` only checks shape (`validatePatchShape`); semantic
 * checks that need the store (dangling refs, transitions, evidence, budgets,
 * conflicts, anchors, semantic support) live in ./validators.js.
 */

import { KEY_KINDS, PROFILE_SECTIONS, SCOPE_LEVELS, isLayerId, layerOfId } from '../schema/layers.js'

export const PATCH_SCHEMA = 'dsm.dream.patch/1'

export const STAGE_OPS = Object.freeze({
  integrate: Object.freeze(['create_key', 'update_key', 'merge_key', 'transition_key']),
  distill: Object.freeze(['create_experience', 'update_experience', 'transition_experience']),
  generalize: Object.freeze(['create_capability', 'update_capability', 'transition_capability']),
  maintain: Object.freeze(['transition_key', 'transition_experience', 'transition_capability', 'flag_review']),
})

export const DREAM_STAGES = Object.freeze(Object.keys(STAGE_OPS))

const KEY_ENUM = Object.freeze([...KEY_KINDS])
const PROFILE_ENUM = Object.freeze([...PROFILE_SECTIONS])
const SCOPE_ENUM = Object.freeze([...SCOPE_LEVELS])
const FLAG_LAYERS = Object.freeze(['key', 'experience', 'capability'])

/**
 * Allowed fields per op. `atLeastOne` ops must actually change something.
 * `derivedFrom` layer per op is tracked separately for prefix validation.
 */
export const OP_FIELDS = Object.freeze({
  create_key: {
    required: ['tmpId', 'statement', 'kind', 'derivedFrom'],
    optional: [
      'title', 'scope', 'tags', 'subjectKey', 'profileSection', 'importance',
      'supersedes', 'contradicts', 'reason',
    ],
    // `pin` is an operator/UI capability. It is recognized here only so a model
    // op that carries it is rejected as that single op (visible audit) instead
    // of failing the whole patch on an unknown field. A pinned record can never
    // be created by a dream model op.
    notWritable: ['pin'],
    derivedFromLayer: 'detail',
  },
  update_key: {
    required: ['id'],
    optional: ['statement', 'title', 'tags', 'derivedFrom', 'subjectKey', 'importance', 'kind', 'profileSection', 'reason'],
    atLeastOne: ['statement', 'title', 'tags', 'derivedFrom', 'subjectKey', 'importance', 'kind', 'profileSection'],
    derivedFromLayer: 'detail',
  },
  merge_key: {
    required: ['target', 'from'],
    optional: ['reason', 'derivedFrom'],
    derivedFromLayer: 'detail',
  },
  transition_key: { required: ['id', 'to', 'reason'], optional: ['by'] },
  create_experience: {
    required: ['tmpId', 'situation', 'insight', 'outcome', 'limits', 'derivedFrom'],
    // `context` is accepted for backwards compatibility but IGNORED: the
    // plugin derives the L3 context deterministically from primary evidence.
    optional: ['action', 'title', 'scope', 'tags', 'supersedes', 'context'],
    derivedFromLayer: 'key',
  },
  update_experience: {
    required: ['id'],
    optional: ['situation', 'insight', 'outcome', 'limits', 'action', 'title', 'scope', 'tags', 'context', 'derivedFrom', 'reason'],
    atLeastOne: ['situation', 'insight', 'outcome', 'limits', 'action', 'title', 'scope', 'tags', 'context', 'derivedFrom'],
    derivedFromLayer: 'key',
  },
  transition_experience: { required: ['id', 'to', 'reason'], optional: ['by'] },
  create_capability: {
    required: ['tmpId', 'principle', 'trigger', 'guardrails', 'limits', 'derivedFrom'],
    // Model validations are not accepted at all: L4 validation evidence is
    // operator-signed only (see lifecycle.recordCapabilityValidation).
    optional: ['procedure', 'title', 'scope', 'tags', 'supersedes'],
    derivedFromLayer: 'experience',
  },
  update_capability: {
    required: ['id'],
    optional: ['principle', 'trigger', 'guardrails', 'limits', 'procedure', 'title', 'scope', 'tags', 'derivedFrom', 'reason'],
    atLeastOne: ['principle', 'trigger', 'guardrails', 'limits', 'procedure', 'title', 'scope', 'tags', 'derivedFrom'],
    derivedFromLayer: 'experience',
  },
  transition_capability: { required: ['id', 'to', 'reason'], optional: ['by'] },
  flag_review: { required: ['id', 'layer', 'reason'], optional: [] },
})

/** Which layer each op targets (prefix checks for ids / `to` / `by`). */
export const OP_TARGET_LAYER = Object.freeze({
  create_key: 'key',
  update_key: 'key',
  merge_key: 'key',
  transition_key: 'key',
  create_experience: 'experience',
  update_experience: 'experience',
  transition_experience: 'experience',
  create_capability: 'capability',
  update_capability: 'capability',
  transition_capability: 'capability',
  flag_review: null,
})

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function pushError(errors, code, message, extra = {}) {
  errors.push({ code, message, ...extra })
}

function checkStringArray(errors, value, at, opIndex, { allowEmpty = true, nonEmptyItems = true } = {}) {
  if (!Array.isArray(value)) {
    pushError(errors, 'schema', `${at} must be an array of strings`, { opIndex, path: at })
    return false
  }
  if (!allowEmpty && value.length === 0) {
    pushError(errors, 'schema', `${at} must not be empty`, { opIndex, path: at })
    return false
  }
  let ok = true
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== 'string' || (nonEmptyItems && value[i].trim().length === 0)) {
      pushError(errors, 'schema', `${at}[${i}] must be a non-empty string`, { opIndex, path: `${at}[${i}]` })
      ok = false
    }
  }
  return ok
}

function checkIdArray(errors, value, at, opIndex, layer, { allowEmpty = true } = {}) {
  if (!checkStringArray(errors, value, at, opIndex, { allowEmpty })) return false
  let ok = true
  for (let i = 0; i < value.length; i++) {
    if (!isLayerId(layer, value[i])) {
      pushError(errors, 'layer-adjacency', `${at}[${i}] must be a ${layer} id, got "${value[i]}"`, { opIndex, path: `${at}[${i}]` })
      ok = false
    }
  }
  return ok
}

function checkSingleId(errors, value, at, opIndex, layer) {
  if (!isNonEmptyString(value)) {
    pushError(errors, 'schema', `${at} must be a non-empty string id`, { opIndex, path: at })
    return false
  }
  if (layer !== null && layer !== undefined && !isLayerId(layer, value)) {
    pushError(errors, 'layer-adjacency', `${at} must be a ${layer} id, got "${value}"`, { opIndex, path: at })
    return false
  }
  return true
}

function checkScope(errors, value, at, opIndex) {
  if (typeof value === 'string') {
    if (!SCOPE_ENUM.includes(value)) pushError(errors, 'schema', `${at} has unknown scope level "${value}"`, { opIndex, path: at })
    return
  }
  if (!isPlainObject(value)) {
    pushError(errors, 'schema', `${at} must be a scope object or level string`, { opIndex, path: at })
    return
  }
  const allowed = ['level', 'path', 'remote', 'repoRoot']
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) pushError(errors, 'unknown-field', `${at}.${key} is not a scope field`, { opIndex, path: `${at}.${key}` })
  }
  if (value.level !== undefined && !SCOPE_ENUM.includes(value.level)) {
    pushError(errors, 'schema', `${at}.level must be one of ${SCOPE_ENUM.join('|')}`, { opIndex, path: `${at}.level` })
  }
  for (const key of ['path', 'remote', 'repoRoot']) {
    if (value[key] !== undefined && typeof value[key] !== 'string') {
      pushError(errors, 'schema', `${at}.${key} must be a string`, { opIndex, path: `${at}.${key}` })
    }
  }
}

function checkContext(errors, value, at, opIndex, { requireFamily = true } = {}) {
  if (!isPlainObject(value)) {
    pushError(errors, 'schema', `${at} must be an object with {scopeKey?, family}`, { opIndex, path: at })
    return
  }
  const allowed = ['scopeKey', 'family']
  for (const key of Object.keys(value)) {
    if (key === 'contextKey') {
      pushError(errors, 'context-key-not-allowed', `${at}.contextKey must not be supplied by the model; the plugin computes it from scopeKey + family`, { opIndex, path: `${at}.contextKey` })
    } else if (!allowed.includes(key)) {
      pushError(errors, 'unknown-field', `${at}.${key} is not a context field`, { opIndex, path: `${at}.${key}` })
    }
  }
  if (value.scopeKey !== undefined && !isNonEmptyString(value.scopeKey)) {
    pushError(errors, 'schema', `${at}.scopeKey must be a non-empty string when present`, { opIndex, path: `${at}.scopeKey` })
  }
  if (value.family !== undefined && !isNonEmptyString(value.family)) {
    pushError(errors, 'schema', `${at}.family must be a non-empty string`, { opIndex, path: `${at}.family` })
  }
  if (requireFamily && value.family === undefined) {
    pushError(errors, 'schema', `${at}.family is required`, { opIndex, path: `${at}.family` })
  }
  if (!requireFamily && value.family === undefined && (value.scopeKey === undefined || value.scopeKey === null)) {
    pushError(errors, 'schema', `${at} must change family or scopeKey`, { opIndex, path: at })
  }
}

function checkValidations(errors, value, at, opIndex) {
  if (!Array.isArray(value)) {
    pushError(errors, 'schema', `${at} must be an array`, { opIndex, path: at })
    return
  }
  for (let i = 0; i < value.length; i++) {
    const item = value[i]
    const itemAt = `${at}[${i}]`
    if (!isPlainObject(item)) {
      pushError(errors, 'schema', `${itemAt} must be an object`, { opIndex, path: itemAt })
      continue
    }
    for (const key of Object.keys(item)) {
      if (!['l3Id', 'contextKey', 'outcome'].includes(key)) {
        pushError(errors, 'unknown-field', `${itemAt}.${key} is not a validation field`, { opIndex, path: `${itemAt}.${key}` })
      }
    }
    if (!isNonEmptyString(item.l3Id)) pushError(errors, 'schema', `${itemAt}.l3Id is required`, { opIndex, path: `${itemAt}.l3Id` })
    else if (!isLayerId('experience', item.l3Id)) {
      pushError(errors, 'layer-adjacency', `${itemAt}.l3Id must be an experience id, got "${item.l3Id}"`, { opIndex, path: `${itemAt}.l3Id` })
    }
    if (!isNonEmptyString(item.contextKey)) pushError(errors, 'schema', `${itemAt}.contextKey is required`, { opIndex, path: `${itemAt}.contextKey` })
    if (item.outcome !== 'success' && item.outcome !== 'failure') {
      pushError(errors, 'schema', `${itemAt}.outcome must be success|failure`, { opIndex, path: `${itemAt}.outcome` })
    }
  }
}

// ---------------------------------------------------------------------------
// JSON extraction
// ---------------------------------------------------------------------------

function tryParseObject(text) {
  try {
    const parsed = JSON.parse(text)
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Pull the first JSON object out of a model answer. Tolerates surrounding
 * prose and markdown code fences; returns null for arrays/primitives/invalid
 * JSON. Never throws.
 * @param {string} text
 * @returns {object|null}
 */
export function extractJsonObject(text) {
  if (typeof text !== 'string') return null
  let source = text.replace(/^\uFEFF/, '').trim()
  if (source.length === 0) return null

  // 1. Whole answer is already a JSON object.
  const direct = tryParseObject(source)
  if (direct !== null) return direct

  // 2. Markdown code fences: ```json ... ``` or ``` ... ``` (possibly several).
  const fenceRe = /```[ \t]*([A-Za-z0-9_-]*)[ \t]*\r?\n([\s\S]*?)```/g
  let match
  while ((match = fenceRe.exec(source)) !== null) {
    const inner = match[2].trim()
    const parsed = tryParseObject(inner)
    if (parsed !== null) return parsed
  }
  // Unterminated fence: take everything after the opening fence line.
  const openFence = /```[ \t]*([A-Za-z0-9_-]*)[ \t]*\r?\n([\s\S]*)$/.exec(source)
  if (openFence !== null) {
    const parsed = tryParseObject(openFence[2].trim())
    if (parsed !== null) return parsed
  }

  // 3. Scan for the first balanced {...} object, respecting strings/escapes.
  for (let start = source.indexOf('{'); start >= 0; start = source.indexOf('{', start + 1)) {
    let depth = 0
    let inString = false
    let escaped = false
    for (let i = start; i < source.length; i++) {
      const ch = source[i]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') { inString = true; continue }
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) {
          const candidate = source.slice(start, i + 1)
          // Only accept objects that look like the patch envelope; otherwise keep scanning.
          const parsed = tryParseObject(candidate)
          if (parsed !== null && (parsed.schema === PATCH_SCHEMA || parsed.ops !== undefined || parsed.stage !== undefined)) return parsed
          if (parsed !== null) return parsed
          break
        }
      }
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Shape validation
// ---------------------------------------------------------------------------

function validateOpField(name, key, value, i, errors) {
  const at = `ops[${i}].${key}`
  const layer = OP_TARGET_LAYER[name]
  switch (key) {
    case 'tmpId':
      if (!isNonEmptyString(value) || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(value)) {
        pushError(errors, 'tmpid', `${at} must be a short non-empty identifier ([A-Za-z0-9][A-Za-z0-9_.:-]{0,63})`, { opIndex: i, path: at })
      }
      return
    case 'id':
      checkSingleId(errors, value, at, i, name === 'flag_review' ? null : layer)
      return
    case 'target':
      checkSingleId(errors, value, at, i, 'key')
      return
    case 'by':
      checkSingleId(errors, value, at, i, layer)
      return
    case 'to':
      if (!isNonEmptyString(value)) pushError(errors, 'schema', `${at} must be a non-empty status string`, { opIndex: i, path: at })
      return
    case 'layer':
      if (!FLAG_LAYERS.includes(value)) pushError(errors, 'schema', `${at} must be key|experience|capability`, { opIndex: i, path: at })
      return
    case 'statement':
    case 'title':
    case 'subjectKey':
    case 'situation':
    case 'insight':
    case 'outcome':
    case 'limits':
    case 'principle':
    case 'trigger':
    case 'reason':
    case 'action':
      if (!isNonEmptyString(value)) pushError(errors, 'schema', `${at} must be a non-empty string`, { opIndex: i, path: at })
      else if ((key === 'title' || key === 'subjectKey') && value.length > 240) pushError(errors, 'schema', `${at} is longer than 240 chars`, { opIndex: i, path: at })
      else if (key === 'statement' && value.length > 4000) pushError(errors, 'schema', `${at} is longer than 4000 chars`, { opIndex: i, path: at })
      return
    case 'kind':
      if (name === 'create_key' || name === 'update_key') {
        if (!KEY_ENUM.includes(value)) pushError(errors, 'schema', `${at} must be one of ${KEY_ENUM.join('|')}`, { opIndex: i, path: at })
      } else {
        pushError(errors, 'unknown-field', `${at} is not a field of ${name}`, { opIndex: i, path: at })
      }
      return
    case 'profileSection':
      if (!PROFILE_ENUM.includes(value)) pushError(errors, 'schema', `${at} must be one of ${PROFILE_ENUM.join('|')}`, { opIndex: i, path: at })
      return
    case 'importance':
      if (!Number.isInteger(value) || value < 1 || value > 5) pushError(errors, 'schema', `${at} must be an integer 1..5`, { opIndex: i, path: at })
      return
    case 'pin':
      if (typeof value !== 'boolean') pushError(errors, 'schema', `${at} must be a boolean`, { opIndex: i, path: at })
      return
    case 'tags':
      checkStringArray(errors, value, at, i, { allowEmpty: true })
      return
    case 'scope':
      checkScope(errors, value, at, i)
      return
    case 'context':
      checkContext(errors, value, at, i, { requireFamily: false })
      return
    case 'derivedFrom': {
      const refLayer = OP_FIELDS[name]?.derivedFromLayer ?? null
      if (refLayer === null) {
        pushError(errors, 'unknown-field', `${at} is not a field of ${name}`, { opIndex: i, path: at })
        return
      }
      const nonEmpty = name.startsWith('create_')
      checkIdArray(errors, value, at, i, refLayer, { allowEmpty: !nonEmpty })
      return
    }
    case 'supersedes':
      checkIdArray(errors, value, at, i, layer, { allowEmpty: true })
      return
    case 'contradicts':
      checkIdArray(errors, value, at, i, 'key', { allowEmpty: true })
      return
    case 'from':
      checkIdArray(errors, value, at, i, 'key', { allowEmpty: false })
      return
    case 'guardrails':
      if (typeof value === 'string') {
        if (value.trim().length === 0) pushError(errors, 'schema', `${at} must be a non-empty string or array of non-empty strings`, { opIndex: i, path: at })
      } else if (Array.isArray(value)) {
        if (value.length === 0) pushError(errors, 'schema', `${at} must not be empty`, { opIndex: i, path: at })
        for (let j = 0; j < value.length; j++) {
          if (typeof value[j] !== 'string' || value[j].trim().length === 0) {
            pushError(errors, 'schema', `${at}[${j}] must be a non-empty string`, { opIndex: i, path: `${at}[${j}]` })
          }
        }
      } else {
        pushError(errors, 'schema', `${at} must be a string or an array of non-empty strings`, { opIndex: i, path: at })
      }
      return
    case 'procedure':
      checkStringArray(errors, value, at, i, { allowEmpty: true })
      return
    case 'validations':
      checkValidations(errors, value, at, i)
      return
    default:
      pushError(errors, 'unknown-field', `${at} is not a known field`, { opIndex: i, path: at })
  }
}

/**
 * Validate only the *shape* of a dream patch (no store needed): envelope,
 * stage allowlist, op names, allowed/required fields, primitive types and ID
 * layer prefixes. Semantic rules (dangling refs, transitions, evidence,
 * conflicts, budgets, anchors) run in validateDreamPatch.
 *
 * @param {object} patch
 * @param {{stage?: string, baseRevision?: number}} opts
 * @returns {{ok: boolean, errors: object[]}}
 */
export function validatePatchShape(patch, { stage, baseRevision } = {}) {
  const errors = []
  if (!isPlainObject(patch)) {
    pushError(errors, 'invalid-patch', 'patch must be a JSON object')
    return { ok: false, errors }
  }

  if (patch.schema !== PATCH_SCHEMA) {
    pushError(errors, 'schema', `patch.schema must be "${PATCH_SCHEMA}"`, { path: 'schema' })
  }
  if (typeof stage !== 'string' || !Object.prototype.hasOwnProperty.call(STAGE_OPS, stage)) {
    pushError(errors, 'unknown-stage', `unknown dream stage: ${String(stage)}`, { path: 'stage' })
  }
  if (patch.stage !== stage) {
    pushError(errors, 'stage-mismatch', `patch.stage "${String(patch.stage)}" does not match requested stage "${String(stage)}"`, { path: 'stage' })
  }
  if (!Number.isInteger(patch.baseRevision) || patch.baseRevision < 0) {
    pushError(errors, 'base-revision', 'patch.baseRevision must be a non-negative integer', { path: 'baseRevision' })
  } else if (baseRevision !== undefined && baseRevision !== null && patch.baseRevision !== baseRevision) {
    pushError(errors, 'base-revision-mismatch', `patch.baseRevision ${patch.baseRevision} does not match current baseRevision ${baseRevision}`, { path: 'baseRevision' })
  }
  if (typeof patch.summary !== 'string') {
    pushError(errors, 'missing-field', 'patch.summary is required (a one-sentence reason)', { path: 'summary' })
  } else if (patch.summary.length > 2000) {
    pushError(errors, 'schema', 'patch.summary is longer than 2000 chars', { path: 'summary' })
  }
  const envelope = ['schema', 'stage', 'baseRevision', 'summary', 'ops']
  for (const key of Object.keys(patch)) {
    if (!envelope.includes(key)) {
      pushError(errors, 'unknown-field', `unknown patch field "${key}" (full-store rewrites and L1 writes are not part of the contract)`, { path: key })
    }
  }
  if (!Array.isArray(patch.ops)) {
    pushError(errors, 'missing-field', 'patch.ops must be an array', { path: 'ops' })
    return { ok: false, errors }
  }
  if (patch.ops.length > 200) {
    pushError(errors, 'too-many-ops', 'patch.ops has more than 200 ops', { path: 'ops' })
  }

  const allowedForStage = typeof stage === 'string' ? (STAGE_OPS[stage] ?? []) : []
  const seenTmp = new Set()
  for (let i = 0; i < patch.ops.length; i++) {
    const op = patch.ops[i]
    const at = `ops[${i}]`
    if (!isPlainObject(op)) {
      pushError(errors, 'invalid-op', `${at} must be an object`, { opIndex: i })
      continue
    }
    const name = op.op
    if (typeof name !== 'string' || name.length === 0) {
      pushError(errors, 'missing-field', `${at}.op is required`, { opIndex: i, path: `${at}.op` })
      continue
    }
    if (!Object.prototype.hasOwnProperty.call(OP_FIELDS, name)) {
      pushError(errors, 'unknown-op', `unknown op "${name}"`, { opIndex: i, path: `${at}.op` })
      continue
    }
    if (!allowedForStage.includes(name)) {
      pushError(errors, 'op-not-allowed-for-stage', `op "${name}" is not allowed in stage "${String(stage)}"`, { opIndex: i, path: `${at}.op` })
      continue
    }
    const spec = OP_FIELDS[name]
    const notWritable = Array.isArray(spec.notWritable) ? spec.notWritable : []
    const knownField = (key) => spec.required.includes(key) || spec.optional.includes(key) || notWritable.includes(key)

    for (const key of Object.keys(op)) {
      if (key === 'op') continue
      if (!knownField(key)) {
        pushError(errors, 'unknown-field', `${at}.${key} is not a field of ${name}`, { opIndex: i, path: `${at}.${key}` })
      }
    }
    for (const key of spec.required) {
      if (op[key] === undefined || op[key] === null) {
        pushError(errors, 'missing-field', `${at}.${key} is required for ${name}`, { opIndex: i, path: `${at}.${key}` })
      }
    }
    if (spec.atLeastOne !== undefined && !spec.atLeastOne.some((key) => op[key] !== undefined)) {
      pushError(errors, 'empty-update', `${at} must update at least one of: ${spec.atLeastOne.join(', ')}`, { opIndex: i })
    }
    for (const key of Object.keys(op)) {
      if (key === 'op') continue
      if (op[key] === undefined || op[key] === null) continue
      if (!knownField(key)) continue
      validateOpField(name, key, op[key], i, errors)
    }
    // domain-specific required-field interactions
    if (name === 'create_key' && op.kind === 'profile' && op.profileSection === undefined) {
      pushError(errors, 'profile-section-required', `${at}.profileSection is required when kind is "profile"`, { opIndex: i, path: `${at}.profileSection` })
    }
    if (name === 'create_experience' && op.context !== undefined && isPlainObject(op.context) && op.context.family === undefined) {
      // already reported by checkContext
    }
    if ((name === 'transition_key' || name === 'transition_experience' || name === 'transition_capability') && op.to === 'superseded' && op.by === undefined) {
      pushError(errors, 'by-required', `${at}.by is required when to is "superseded"`, { opIndex: i, path: `${at}.by` })
    }
    if (name === 'flag_review' && isNonEmptyString(op.id) && isNonEmptyString(op.layer) && FLAG_LAYERS.includes(op.layer) && layerOfId(op.id) !== op.layer) {
      pushError(errors, 'layer-adjacency', `${at}.id must be a ${op.layer} id when layer is "${op.layer}"`, { opIndex: i, path: `${at}.id` })
    }
    if (name.startsWith('create_')) {
      if (isNonEmptyString(op.tmpId)) {
        if (seenTmp.has(op.tmpId)) pushError(errors, 'duplicate-tmpid', `duplicate tmpId "${op.tmpId}"`, { opIndex: i, path: `${at}.tmpId` })
        seenTmp.add(op.tmpId)
      }
    }
  }
  return { ok: errors.length === 0, errors }
}

/**
 * Parse raw model text into a validated patch envelope.
 * @param {string} text
 * @param {{stage: string, baseRevision?: number}} opts
 * @returns {{ok: boolean, patch?: object, errors: object[]}}
 */
export function parseDreamPatch(text, { stage, baseRevision } = {}) {
  const patch = extractJsonObject(text)
  if (patch === null) {
    return {
      ok: false,
      errors: [{ code: 'invalid-json', message: 'model output did not contain a valid JSON object' }],
    }
  }
  const shape = validatePatchShape(patch, { stage, baseRevision })
  if (!shape.ok) return { ok: false, errors: shape.errors }
  return { ok: true, patch, errors: [] }
}
