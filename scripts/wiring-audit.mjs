#!/usr/bin/env node
/**
 * Static wiring & §8 complexity-redline audit for dsh-structured-memory v4.
 *
 * Verifies:
 * 1. Zero runtime npm dependencies (`package.json` `dependencies` empty);
 * 2. §8 line budgets: `index.js <= 100`, every `src/**\/*.js <= 600`,
 *    `client.js <= 1200`, total (`index.js` + `src/**\/*.js` + `client.js`) <= 6500;
 * 3. Every `postAction('...')` in `client.js` matches a handled `case '...'` in
 *    `src/ui/bridge.js`, and no dead bridge actions exist;
 * 4. Every slash command registered in `src/tools/commands.js` declares `input.hint`.
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = process.cwd()
const reportMode = process.argv.includes('--report')
const violations = []

function countLines(absPath) {
  const txt = readFileSync(absPath, 'utf8')
  return txt.length === 0 ? 0 : txt.split('\n').length
}

function walkJs(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name)
    if (e.isDirectory()) walkJs(full, out)
    else if (e.isFile() && e.name.endsWith('.js')) out.push(full)
  }
  return out.sort()
}

// 1. Zero runtime dependencies
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const depCount = Object.keys(pkg.dependencies ?? {}).length
if (depCount > 0) violations.push(`package.json has ${depCount} runtime dependencies (must be 0)`)

// 2. §8 line-count redlines
const lineStats = []
const indexLines = countLines(join(ROOT, 'index.js'))
lineStats.push({ file: 'index.js', lines: indexLines, limit: 100 })
if (indexLines > 100) violations.push(`index.js exceeds 100 lines (${indexLines})`)

const clientLines = countLines(join(ROOT, 'client.js'))
lineStats.push({ file: 'client.js', lines: clientLines, limit: 1200 })
if (clientLines > 1200) violations.push(`client.js exceeds 1200 lines (${clientLines})`)

for (const abs of walkJs(join(ROOT, 'src'))) {
  const rel = relative(ROOT, abs).replace(/\\/g, '/')
  const lines = countLines(abs)
  lineStats.push({ file: rel, lines, limit: 600 })
  if (lines > 600) violations.push(`${rel} exceeds 600 lines (${lines})`)
}

const totalLines = lineStats.reduce((sum, s) => sum + s.lines, 0)
if (totalLines > 6500) violations.push(`total source lines (${totalLines}) exceeds 6500`)

// 3. Bridge <-> Client action wiring closure
const bridgeSrc = readFileSync(join(ROOT, 'src/ui/bridge.js'), 'utf8')
const clientSrc = readFileSync(join(ROOT, 'client.js'), 'utf8')

const bridgeActions = new Set([...bridgeSrc.matchAll(/case\s+'([^']+)'\s*:/g)].map((m) => m[1]))
const clientActions = new Set([...clientSrc.matchAll(/postAction\(\s*'([^']+)'/g)].map((m) => m[1]))

for (const a of clientActions) {
  if (!bridgeActions.has(a)) violations.push(`client.js calls unknown bridge action '${a}'`)
}
for (const a of bridgeActions) {
  if (!clientActions.has(a)) violations.push(`bridge.js handles unused action '${a}' not called by client.js`)
}

// 4. Slash commands input.hint check
const cmdSrc = readFileSync(join(ROOT, 'src/tools/commands.js'), 'utf8')
const cmdBlocks = cmdSrc.split(/\breg\(\{/g).slice(1)
const commandNames = []
for (const block of cmdBlocks) {
  const nameM = /name:\s*'([^']+)'/.exec(block)
  if (!nameM) continue
  commandNames.push(nameM[1])
  if (!/input:\s*\{\s*hint:/.test(block)) {
    violations.push(`command '/${nameM[1]}' missing input.hint descriptor`)
  }
}

const summary = {
  ok: violations.length === 0,
  violationsCount: violations.length,
  violations,
  totalLines,
  totalLimit: 6500,
  bridgeActionsCount: bridgeActions.size,
  clientActionsCount: clientActions.size,
  commandsCount: commandNames.length,
  commands: commandNames,
  ...(reportMode ? { files: lineStats } : {}),
}

console.log(JSON.stringify(summary, null, 2))
if (violations.length > 0) process.exitCode = 1
