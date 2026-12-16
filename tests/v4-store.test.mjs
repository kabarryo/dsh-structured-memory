import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, assert, assertEqual } from './lib/harness.mjs'
import {
  parseMemoryMd, parseTopicMd, serializeMemoryMd, serializeTopicMd, trimMemoryMd, utf8Bytes,
} from '../src/store/markdown.js'
import { Coordinator } from '../src/store/coordinator.js'
import {
  appendEpisode, listEpisodes, markEpisodesConsolidated, readEpisode,
} from '../src/store/episodes.js'
import { searchMemory } from '../src/store/fts.js'

function makeTempStore(extraConfig = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsm-v4-store-'))
  const coord = new Coordinator({ memoryDir: dir, ...extraConfig })
  return {
    dir,
    coord,
    dispose: () => {
      coord.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('v4 markdown parses hand-written human edits without comments and trims deterministically to byte cap', () => {
  const rawMemory = [
    '---',
    'scope: project',
    'project: demo-proj',
    '---',
    '# Project Memory: demo',
    '',
    '## Core Facts & Constraints',
    '- [pinned] Zero external npm dependencies. <!-- dsm:id=sec_1 pinned=true -->',
    '- 统一使用 pnpm 进行依赖管理',
    '- Regular unpinned note that can be trimmed first. <!-- dsm:id=sec_2 -->',
    '',
    '## Topic Map (use `memory_read` for details)',
    '- `topics/architecture.md` — Core layout',
    '',
  ].join('\n')

  const parsed = parseMemoryMd(rawMemory)
  assertEqual(parsed.facts.length, 3)
  assertEqual(parsed.facts[0].id, 'sec_1')
  assertEqual(parsed.facts[0].pinned, true)
  // Human hand-written line without HTML comment is treated as protected user fact
  assertEqual(parsed.facts[1].humanEdit, true)
  assertEqual(parsed.facts[1].pinned, true)
  assertEqual(parsed.facts[1].trust, 'user')
  assert(parsed.facts[1].id.startsWith('mem_'))
  assertEqual(parsed.facts[2].pinned, false)
  assertEqual(parsed.topicMap.length, 1)

  const roundtrip = serializeMemoryMd(parsed)
  // Hand-written line stays clean without forced ugly comment injection
  assert(roundtrip.includes('- 统一使用 pnpm 进行依赖管理\n'))

  // Deterministic UTF-8 byte trimming preserves pinned + topic map over unpinned
  const bigDoc = {
    meta: { scope: 'project', project: 'demo-proj' },
    title: '# Project Memory: demo',
    facts: [
      { id: 'p1', text: 'Critical pinned invariant', pinned: true, trust: 'user', humanEdit: false, rawComment: true },
      ...Array.from({ length: 40 }, (_, i) => ({
        id: `n${i}`,
        text: `普通未置顶条目编号 ${i} 用于测试字节硬封顶裁剪逻辑`,
        pinned: false,
        trust: 'curated',
        humanEdit: false,
        rawComment: true,
      })),
    ],
    topicMap: [{ path: 'topics/debugging.md', description: 'Gotchas and fixes' }],
    extraSections: [],
  }
  const trimmed = trimMemoryMd(bigDoc, 600)
  assertEqual(trimmed.trimmed, true)
  assert(trimmed.bytes <= 600, `expected <= 600 bytes, got ${trimmed.bytes}`)
  assertEqual(utf8Bytes(trimmed.text), trimmed.bytes)
  assert(trimmed.text.includes('Critical pinned invariant'))
  assert(trimmed.text.includes('topics/debugging.md'))

  // Topic parser handles both annotated and pure human-written sections
  const rawTopic = [
    '---',
    'topic: debugging',
    'scope: project',
    '---',
    '# Debugging',
    '',
    '## Annotated Issue',
    '<!-- dsm:meta {"id":"top_a1","updated":"2026-12-15","pinned":false,"files":["src/a.js"],"keywords":["hang"],"sources":["ep_1"],"trust":"curated"} -->',
    '',
    'Body A',
    '',
    '## 手写排错章节',
    '',
    '人类直接在 VS Code 写入的排错经验。',
    '',
  ].join('\n')
  const tdoc = parseTopicMd(rawTopic)
  assertEqual(tdoc.sections.length, 2)
  assertEqual(tdoc.sections[0].id, 'top_a1')
  assertEqual(tdoc.sections[1].humanEdit, true)
  assertEqual(tdoc.sections[1].pinned, true)
  assertEqual(tdoc.sections[1].trust, 'user')
  assert(serializeTopicMd(tdoc).includes('## 手写排错章节'))
})

test('v4 coordinator self-heals external VS Code human edits with 0 overwrites and indexes them', async () => {
  const { coord, dispose } = makeTempStore()
  try {
    await coord.commitWrite({ actor: 'user', summary: 'init global memory' }, (tx) => {
      tx.writeFile('global/MEMORY.md', '# Global Memory\n\n## Core Facts & Constraints\n- Initial fact <!-- dsm:id=sec_init -->\n')
    })
    assertEqual(coord.getRevision(), 1)

    // Simulate external editor (VS Code) editing global/MEMORY.md directly on disk
    const absMem = join(coord.root, 'global/MEMORY.md')
    const afterHuman = `${readFileSync(absMem, 'utf8')}- 人类在 VS Code 手写的偏好：禁止自动提交\n`
    writeFileSync(absMem, afterHuman, 'utf8')

    // Next machine commit must heal human edit first, preserve it, and append on top
    const res = await coord.commitWrite({ actor: 'dream', summary: 'append curated fact' }, (tx) => {
      const latest = tx.readFile('global/MEMORY.md')
      assert(latest.includes('禁止自动提交'), 'tx.readFile must see fresh human edit')
      tx.writeFile('global/MEMORY.md', `${latest}- Machine curated fact <!-- dsm:id=sec_m1 -->\n`)
    })

    assertEqual(res.externalHealed, true)
    assertEqual(res.revision, 3) // rev 2 = human-edit snapshot, rev 3 = machine commit
    const finalDisk = readFileSync(absMem, 'utf8')
    assert(finalDisk.includes('Initial fact'))
    assert(finalDisk.includes('禁止自动提交'))
    assert(finalDisk.includes('Machine curated fact'))

    const snaps = coord.listSnapshots(10)
    assertEqual(snaps[0].actor, 'dream')
    assertEqual(snaps[1].actor, 'human-edit')

    // Human-written fact is immediately searchable via FTS5!
    const hits = searchMemory(coord.db, { query: '禁止自动提交', scope: 'global' })
    assert(hits.length >= 1, 'human-edited line must be indexed in FTS5')
  } finally {
    dispose()
  }
})

test('v4 coordinator handles dual-subprocess concurrent writes with 0 lost updates', async () => {
  const { dir, coord, dispose } = makeTempStore({ retainSnapshots: 50 })
  try {
    await coord.commitWrite({ actor: 'init', summary: 'seed' }, (tx) => {
      tx.writeFile('global/MEMORY.md', '# Global Memory\n\n## Core Facts & Constraints\n')
    })

    const coordUrl = pathToFileURL(join(process.cwd(), 'src/store/coordinator.js')).href
    const workerScript = `
      import { Coordinator } from ${JSON.stringify(coordUrl)};
      const [memoryDir, workerId, countStr] = process.argv.slice(1);
      const count = Number(countStr);
      const c = new Coordinator({ memoryDir, retainSnapshots: 50 });
      try {
        for (let i = 0; i < count; i += 1) {
          await c.commitWrite({ actor: workerId, summary: workerId + '-' + i }, (tx) => {
            const cur = tx.readFile('global/MEMORY.md') || '';
            tx.writeFile('global/MEMORY.md', cur + '- worker:' + workerId + ':item:' + i + ' <!-- dsm:id=' + workerId + '_' + i + ' -->\\n');
          });
        }
      } finally {
        c.close();
      }
    `

    const runChild = (workerId, count) => new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript, '--', dir, workerId, String(count)], {
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stderr = ''
      child.stderr.on('data', (d) => { stderr += d.toString() })
      child.on('exit', (code) => {
        if (code === 0) resolvePromise()
        else rejectPromise(new Error(`child ${workerId} exited ${code}: ${stderr}`))
      })
    })

    // Run 2 OS child processes + 1 in-process concurrent batch + external human edit on a sibling file simultaneously
    const siblingRel = 'projects/concurrent-proj/topics/notes.md'
    await coord.commitWrite({ actor: 'init', summary: 'seed sibling topic' }, (tx) => {
      tx.writeFile(siblingRel, '# Notes\n\n## Initial\n<!-- dsm:meta {"id":"top_init","updated":"2026-12-15","pinned":false,"files":[],"keywords":[],"sources":[],"trust":"curated"} -->\n\nSeed body.\n')
    })

    await Promise.all([
      runChild('procA', 12),
      runChild('procB', 12),
      ...Array.from({ length: 6 }, (_, i) => coord.commitWrite({ actor: 'main', summary: `main-${i}` }, (tx) => {
        const cur = tx.readFile('global/MEMORY.md') || ''
        tx.writeFile('global/MEMORY.md', `${cur}- worker:main:item:${i} <!-- dsm:id=main_${i} -->\n`)
      })),
      (async () => {
        await new Promise((r) => setTimeout(r, 30))
        const absSibling = join(coord.root, siblingRel)
        writeFileSync(absSibling, `${readFileSync(absSibling, 'utf8')}\n## VSCode 并发手写节\n\n并发期间人类手写内容绝不能丢失。\n`, 'utf8')
      })(),
    ])
    await coord.syncExternalEdits()

    const finalContent = readFileSync(join(coord.root, 'global/MEMORY.md'), 'utf8')
    for (let i = 0; i < 12; i += 1) {
      assert(finalContent.includes(`worker:procA:item:${i}`), `missing procA:${i}`)
      assert(finalContent.includes(`worker:procB:item:${i}`), `missing procB:${i}`)
    }
    for (let i = 0; i < 6; i += 1) {
      assert(finalContent.includes(`worker:main:item:${i}`), `missing main:${i}`)
    }
    const finalSibling = readFileSync(join(coord.root, siblingRel), 'utf8')
    assert(finalSibling.includes('VSCode 并发手写节'), 'external human edit lost during concurrency')
    assert(searchMemory(coord.db, { query: '并发期间人类手写', scope: 'all' }).length >= 1, 'concurrent human edit must be FTS-indexed')
    // 1 seed + 1 sibling seed + 30 concurrent writes + 1 human-edit self-heal = 33
    assertEqual(coord.getRevision(), 33)
  } finally {
    dispose()
  }
})

test('v4 coordinator snapshot undo and targeted revision rollback are millisecond-fast and monotonic', async () => {
  const { coord, dispose } = makeTempStore({ retainSnapshots: 5 })
  try {
    // Rev 1: create global/MEMORY.md (v1)
    await coord.commitWrite({ actor: 'user', summary: 'rev1' }, (tx) => {
      tx.writeFile('global/MEMORY.md', '# Global\n\n## Core Facts & Constraints\n- Version One <!-- dsm:id=v1 -->\n')
    })
    // Rev 2: update global/MEMORY.md (v2)
    await coord.commitWrite({ actor: 'user', summary: 'rev2' }, (tx) => {
      tx.writeFile('global/MEMORY.md', '# Global\n\n## Core Facts & Constraints\n- Version Two <!-- dsm:id=v2 -->\n')
    })
    // Rev 3: create projects/p1/MEMORY.md
    await coord.commitWrite({ actor: 'dream', summary: 'rev3' }, (tx) => {
      tx.writeFile('projects/p1/MEMORY.md', '# Project p1\n\n## Core Facts & Constraints\n- Project Fact <!-- dsm:id=p1 -->\n')
    })

    const t0 = Date.now()
    const u1 = await coord.undo()
    const elapsed = Date.now() - t0
    assertEqual(u1.ok, true)
    assertEqual(u1.revision, 4)
    assert(elapsed < 500, `undo took ${elapsed}ms`)
    // File from rev 3 removed; rev 2 of global/MEMORY.md preserved
    let existsP1 = true
    try { readFileSync(join(coord.root, 'projects/p1/MEMORY.md')) } catch { existsP1 = false }
    assertEqual(existsP1, false)
    assert(readFileSync(join(coord.root, 'global/MEMORY.md'), 'utf8').includes('Version Two'))

    // Targeted rollback back to rev 1
    const u2 = await coord.undo(1)
    assertEqual(u2.ok, true)
    assertEqual(u2.revision, 5)
    assert(readFileSync(join(coord.root, 'global/MEMORY.md'), 'utf8').includes('Version One'))

    // Undo itself is reversible: undo() from rev 5 restores Version Two as rev 6!
    const u3 = await coord.undo()
    assertEqual(u3.ok, true)
    assertEqual(u3.revision, 6)
    assert(readFileSync(join(coord.root, 'global/MEMORY.md'), 'utf8').includes('Version Two'))

    // Snapshot retention cap (5) is enforced
    assert(coord.listSnapshots(20).length <= 5)
  } finally {
    dispose()
  }
})

test('v4 episodes append idempotently, read timeline neighbors, and mark consolidated', async () => {
  const { coord, dispose } = makeTempStore()
  try {
    // Reject all-private note
    const privRes = await appendEpisode(coord, {
      sessionId: 'sess/unsafe/../1',
      title: '<private>secret</private>',
      content: '<private>hidden</private>',
    })
    assertEqual(privRes.ok, false)
    assertEqual(privRes.reason, 'fully_private')

    const e1 = await appendEpisode(coord, {
      sessionId: 'sess_1',
      projectSlug: 'proj-a',
      title: 'Fix settings.mutate volatile',
      content: 'Fields edited via settings.mutate require .volatile().',
      files: ['src/config.js', 'src/plugin.js'],
      keywords: ['schemastery', 'volatile'],
      at: '2026-12-15T10:00:00.000Z',
    })
    assertEqual(e1.ok, true)
    assertEqual(e1.deduplicated, false)

    // Duplicate note in same session is deduplicated
    const dup = await appendEpisode(coord, {
      sessionId: 'sess_1',
      projectSlug: 'proj-a',
      title: 'fix settings.mutate volatile!',
      content: 'Fields edited via settings.mutate require .volatile().',
      at: '2026-12-15T10:01:00.000Z',
    })
    assertEqual(dup.ok, true)
    assertEqual(dup.deduplicated, true)
    assertEqual(dup.episode.id, e1.episode.id)

    const e2 = await appendEpisode(coord, {
      sessionId: 'sess_1',
      projectSlug: 'proj-a',
      source: 'compaction',
      compactionId: 'cmp_42',
      title: 'Compaction summary 1',
      content: 'Resolved SQLite lock contention.',
      at: '2026-12-15T10:05:00.000Z',
    })
    assertEqual(e2.deduplicated, false)
    // Compaction idempotency by compactionId
    const e2Dup = await appendEpisode(coord, {
      sessionId: 'sess_1',
      projectSlug: 'proj-a',
      source: 'compaction',
      compactionId: 'cmp_42',
      title: 'Compaction summary 1 retry',
      content: 'Different body ignored due to compactionId dedupe.',
    })
    assertEqual(e2Dup.deduplicated, true)

    const e3 = await appendEpisode(coord, {
      sessionId: 'sess_1',
      projectSlug: 'proj-a',
      title: 'Third note in session',
      content: 'Verified WAL mode teardown.',
      at: '2026-12-15T10:10:00.000Z',
    })

    // Read episode with around=1 returns chronological neighbors [e1, e2, e3]
    const timeline = readEpisode(coord, e2.episode.id, { around: 1 })
    assertEqual(timeline.neighbors.map((n) => n.id), [e1.episode.id, e2.episode.id, e3.episode.id])

    // Mark consolidated updates both SQLite and JSONL
    const marked = await markEpisodesConsolidated(coord, [e1.episode.id, e2.episode.id], 7)
    assertEqual(marked, 2)
    const pending = listEpisodes(coord.db, { projectSlug: 'proj-a', unconsolidatedOnly: true })
    assertEqual(pending.map((p) => p.id), [e3.episode.id])
  } finally {
    dispose()
  }
})

test('v4 FTS5 search hits keywords, short <3-char terms, files, synonyms, and prioritizes current project', async () => {
  const { coord, dispose } = makeTempStore()
  try {
    await coord.commitWrite({ actor: 'user', summary: 'seed search fixtures' }, (tx) => {
      tx.writeFile('global/topics/preferences.md', [
        '---',
        'topic: preferences',
        'scope: global',
        'updated: 2026-12-15',
        '---',
        '# Preferences',
        '',
        '## Package manager preference',
        '<!-- dsm:meta {"id":"top_g1","updated":"2026-12-15","pinned":false,"files":[],"keywords":["pnpm","yarn","tooling"],"sources":[],"trust":"curated"} -->',
        '',
        'Always prefer pnpm and check v4 migration rules.',
        '',
      ].join('\n'))
      tx.writeFile('projects/alpha/topics/debugging.md', [
        '---',
        'topic: debugging',
        'scope: project',
        'updated: 2026-12-15',
        '---',
        '# Debugging',
        '',
        '## macOS libuv teardown stall',
        '<!-- dsm:meta {"id":"top_p1","updated":"2026-12-15","pinned":true,"files":["tests/run.mjs","src/plugin.js"],"keywords":["hang","freeze","卡死","锁"],"sources":["ep_1"],"trust":"curated"} -->',
        '',
        'Check v4 SQLite WAL lock handling in alpha project.',
        '',
      ].join('\n'))
    })

    // 1. Short <3-char ASCII ("v4") and 1-char CJK ("锁") queries hit via LIKE fallback!
    const shortEn = searchMemory(coord.db, { query: 'v4', scope: 'project', projectSlug: 'alpha' })
    assertEqual(shortEn.length, 2)
    // Project alpha outranks global for equivalent query match!
    assertEqual(shortEn[0].id, 'top_p1')

    const shortZh = searchMemory(coord.db, { query: '锁', scope: 'project', projectSlug: 'alpha' })
    assert(shortZh.some((h) => h.id === 'top_p1'), '1-char CJK query must hit')

    // 2. File-only search (full path and basename)
    const byFile = searchMemory(coord.db, { file: 'src/plugin.js', scope: 'project', projectSlug: 'alpha' })
    assertEqual(byFile.length, 1)
    assertEqual(byFile[0].id, 'top_p1')

    const byBasename = searchMemory(coord.db, { file: 'run.mjs', scope: 'project', projectSlug: 'alpha' })
    assertEqual(byBasename.length, 1)
    assertEqual(byBasename[0].id, 'top_p1')

    // 3. Synonym match via `keywords` (word "freeze" not in heading or body!)
    const bySyn = searchMemory(coord.db, { query: 'freeze', scope: 'project', projectSlug: 'alpha' })
    assertEqual(bySyn.length, 1)
    assertEqual(bySyn[0].id, 'top_p1')

    // 4. Special characters never trigger SQLite FTS5 syntax errors
    const special = searchMemory(coord.db, { query: 'src/plugin.js (v4) "foo":bar-baz*', scope: 'all' })
    assert(Array.isArray(special))
  } finally {
    dispose()
  }
})

test('v4 coordinator leases block live holders and immediately reclaim dead-PID leases', () => {
  const { coord, dispose } = makeTempStore()
  try {
    const now = Date.now()
    const a = coord.acquireLease('dream_runner', 'holder-a', 60_000, now)
    assertEqual(a.acquired, true)
    const b = coord.acquireLease('dream_runner', 'holder-b', 60_000, now + 1000)
    assertEqual(b.acquired, false)
    assertEqual(coord.hasActiveLease('dream_runner', { excludeHolder: 'holder-b', now: now + 1000 }), true)

    // Inject a stale lease owned by a guaranteed dead PID -> immediate reclamation!
    coord.db.prepare('INSERT OR REPLACE INTO leases (name, holder, pid, expires_at) VALUES (?, ?, ?, ?)')
      .run('dream_runner', 'dead-holder', 999999, now + 600_000)
    assertEqual(coord.hasActiveLease('dream_runner', { now: now + 1000 }), false)
    const reclaimed = coord.acquireLease('dream_runner', 'holder-b', 60_000, now + 1000)
    assertEqual(reclaimed.acquired, true)

    assertEqual(coord.releaseLease('dream_runner', 'holder-b'), true)
    assertEqual(coord.hasActiveLease('dream_runner', { now: now + 1000 }), false)
  } finally {
    dispose()
  }
})
