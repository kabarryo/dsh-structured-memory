#!/usr/bin/env node
/**
 * Static wiring / shape contract audit for the v3 panel.
 *
 * Catches the "feature exists in code/tests/docs but the user cannot reach it,
 * or the UI consumes a shape production never emits" class of low-level bugs:
 *
 *   1. slash commands advertised in runtime-facing docs/prompts/panel text but
 *      not registered by the v3 plugin;
 *   2. client `post('...')` calls that the bridge does not route;
 *   3. bridge actions with no client caller (orphan handler / missing UI entry);
 *   4. bridge actions without a `case` in routePost;
 *   5. dream-patch fixtures / client reads using envelope fields production
 *      rejects (`patch.usage`, `patch.model` — real usage lives in
 *      artifact.job.usage / artifact.validation.usage).
 *
 * This is a *static* complement to the real-path tests. Passing it does not
 * mean a feature works; failing it means a known contract is already broken.
 *
 * Usage:
 *   node scripts/wiring-audit.mjs            # exits 1 on violations (gate mode)
 *   node scripts/wiring-audit.mjs --report   # prints violations, exits 0
 *   node scripts/wiring-audit.mjs --json
 */

import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = new Set(process.argv.slice(2))
const REPORT_ONLY = args.has('--report')
const JSON_OUT = args.has('--json')

const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')
const lineOf = (text, index) => text.slice(0, Math.max(0, index)).split('\n').length
const lineText = (text, line) => (text.split('\n')[line - 1] ?? '').trim().slice(0, 140)

const violations = []
const checks = []
function fail(category, file, line, message, hint = '') {
  violations.push({ category, file, line, message, hint })
}
function pass(name, detail) {
  checks.push({ name, ok: true, detail })
}
function reportCheck(name, ok, detail) {
  checks.push({ name, ok, detail })
}

// ---------------------------------------------------------------------------
// 1. Registered v3 slash commands vs. advertised mentions
// ---------------------------------------------------------------------------

const plugin = read('src/plugin.js')
const registeredCommands = new Map()
for (const match of plugin.matchAll(/definitionId:\s*'dsh-structured-memory-([a-z0-9-]+)'[\s\S]{0,500}?name:\s*'([a-z0-9-]+)'/g)) {
  registeredCommands.set(match[2], { definitionId: `dsh-structured-memory-${match[1]}`, line: lineOf(plugin, match.index) })
}

/**
 * Files a user/model can actually see. Plan/review docs are intentionally not
 * scanned here: they may talk about missing or future commands.
 */
const RUNTIME_SURFACES = ['README.md', 'src/plugin.js', 'src/tools.js', 'src/skill.js', 'client.js', 'src/commands.js', 'src/capture-intent.js']
/** Slash-like tokens that are paths/words, not DSH plugin commands. */
const SLASH_NON_COMMANDS = new Set([
  'compact', // host command, not ours
  'api', 'tmp', 'Users', 'etc', 'package', 'path', 'private', 'transfer', 'dev', 'settings', 'login', 'var', 'home', 'root',
])
// `\w` is ASCII-only in JS, so "doctor/维护" or "字符/token" would otherwise
// look like a slash command; require the slash to start a new token.
const slashRe = /(?<![\p{L}\p{N}./_-])\/([a-z][a-z0-9-]{1,20})\b/gu
for (const file of RUNTIME_SURFACES) {
  const text = read(file)
  for (const match of text.matchAll(slashRe)) {
    const token = match[1]
    if (registeredCommands.has(token) || SLASH_NON_COMMANDS.has(token)) continue
    const line = lineOf(text, match.index)
    fail('unregistered-slash-command', file, line,
      `/${token} is advertised in a runtime-facing surface but no v3 command is registered (registered: ${[...registeredCommands.keys()].sort().join(', ') || 'none'})`,
      lineText(text, line))
  }
}

// ---------------------------------------------------------------------------
// 2. Bridge actions <-> client callers <-> routePost cases
// ---------------------------------------------------------------------------

const bridge = read('src/adapters/bridge.js')
const actionsBlock = bridge.match(/const ACTIONS = new Set\(\[([\s\S]*?)\]\)/)
const bridgeActions = new Set()
if (actionsBlock) {
  for (const match of actionsBlock[1].matchAll(/'([^']+)'/g)) bridgeActions.add(match[1])
} else {
  fail('bridge-actions-parse', 'src/adapters/bridge.js', 1, 'could not find `const ACTIONS = new Set([...])`; update the audit parser')
}

const routePostStart = bridge.indexOf('async function routePost')
const routePostEnd = bridge.indexOf('\n  async function ', routePostStart + 1) === -1
  ? bridge.length
  : bridge.indexOf('\n  async function ', routePostStart + 1)
const routePost = routePostStart === -1 ? '' : bridge.slice(routePostStart, routePostEnd)
const routedCases = new Set([...routePost.matchAll(/case '([^']+)':/g)].map((match) => match[1]))
for (const action of bridgeActions) {
  if (!routedCases.has(action)) {
    fail('bridge-action-not-routed', 'src/adapters/bridge.js', lineOf(bridge, actionsBlock?.index ?? 0),
      `bridge action "${action}" is in ACTIONS but has no case in routePost`)
  }
}
for (const routed of routedCases) {
  if (!bridgeActions.has(routed)) {
    fail('route-case-not-in-actions', 'src/adapters/bridge.js', lineOf(bridge, routePostStart), `case "${routed}" is not listed in ACTIONS`)
  }
}

const client = read('client.js')
const clientActions = new Set()
for (const match of client.matchAll(/post\(\s*'([^']+)'/g)) clientActions.add(match[1])
for (const match of client.matchAll(/post\(\s*[A-Za-z_$][\w$]*\s*\?\s*'([^']+)'\s*:\s*'([^']+)'/g)) {
  clientActions.add(match[1])
  clientActions.add(match[2])
}
for (const action of clientActions) {
  if (!bridgeActions.has(action)) {
    const index = client.indexOf(`'${action}'`)
    fail('client-action-not-routed', 'client.js', lineOf(client, index), `client posts unknown bridge action "${action}"`)
  }
}
for (const action of bridgeActions) {
  if (!clientActions.has(action)) {
    const index = bridge.indexOf(`'${action}'`)
    fail('bridge-action-without-ui-caller', 'src/adapters/bridge.js', lineOf(bridge, index),
      `bridge action "${action}" has no client post() caller (missing UI entry, or must be documented as external/API-only)`)
  }
}

// ---------------------------------------------------------------------------
// 3. Producer-shape contract: dream patch has no top-level usage/model
// ---------------------------------------------------------------------------

/** Find the matching `}` for a `{` at `start`, ignoring quoted strings. */
function matchingBrace(text, start) {
  let depth = 0
  let quote = null
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (quote !== null) {
      if (escaped) { escaped = false; continue }
      if (ch === '\\') { escaped = true; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

const FORBIDDEN_PATCH_FIELDS = ['usage', 'model']
for (const name of readdirSync(join(ROOT, 'tests'))) {
  if (!name.endsWith('.mjs')) continue
  const rel = `tests/${name}`
  const text = readFileSync(join(ROOT, rel), 'utf8')
  let searchFrom = 0
  for (;;) {
    const at = text.indexOf('patch: {', searchFrom)
    if (at === -1) break
    const brace = text.indexOf('{', at)
    const end = matchingBrace(text, brace)
    if (end === -1) break
    const block = text.slice(brace, end + 1)
    for (const field of FORBIDDEN_PATCH_FIELDS) {
      const fieldRe = new RegExp(`(?:^|\\n)\\s*${field}\\s*:`, 'g')
      for (const match of block.matchAll(fieldRe)) {
        const line = lineOf(text, brace + match.index)
        fail('fixture-invalid-patch-field', rel, line,
          `patch fixture contains "${field}", which parseDreamPatch rejects; production stores usage/model in artifact.job / artifact.validation`,
          lineText(text, line))
      }
    }
    searchFrom = end + 1
  }
}
for (const field of FORBIDDEN_PATCH_FIELDS) {
  const re = new RegExp(`patch\\.${field}\\b`, 'g')
  for (const match of client.matchAll(re)) {
    const line = lineOf(client, match.index)
    fail('client-reads-non-production-patch-field', 'client.js', line,
      `client reads patch.${field}, but production dream patches never carry it (see artifact.job / artifact.validation)`,
      lineText(client, line))
  }
}

// ---------------------------------------------------------------------------
// report
// ---------------------------------------------------------------------------

const uniqueViolations = [...new Map(violations.map((item) => [`${item.category}|${item.file}|${item.line}|${item.message}`, item])).values()]
violations.length = 0
violations.push(...uniqueViolations)
const uniqueCounts = new Map()
for (const item of violations) uniqueCounts.set(item.category, (uniqueCounts.get(item.category) ?? 0) + 1)

if (JSON_OUT) {
  console.log(JSON.stringify({
    ok: violations.length === 0,
    commands: [...registeredCommands.keys()].sort(),
    bridgeActions: [...bridgeActions].sort(),
    clientActions: [...clientActions].sort(),
    checks,
    counts: Object.fromEntries(uniqueCounts),
    violations,
  }, null, 2))
} else {
  console.log('Wiring audit — dsh-structured-memory v3')
  console.log(`  registered commands : ${[...registeredCommands.keys()].sort().join(', ') || '(none)'}`)
  console.log(`  bridge actions      : ${bridgeActions.size}`)
  console.log(`  client post() calls : ${[...clientActions].sort().join(', ') || '(none)'}`)
  console.log(`  violations          : ${violations.length}`)
  for (const [category, n] of [...uniqueCounts.entries()].sort()) console.log(`    - ${category}: ${n}`)
  if (violations.length > 0) {
    console.log('\nViolations:')
    for (const item of violations) {
      console.log(`  [${item.category}] ${item.file}:${item.line} — ${item.message}`)
      if (item.hint) console.log(`      ${item.hint}`)
    }
  } else {
    console.log('All static entry-point / shape checks passed.')
  }
}

process.exitCode = violations.length > 0 && !REPORT_ONLY ? 1 : 0
