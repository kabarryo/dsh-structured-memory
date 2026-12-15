# dsh-structured-memory v3 — build contract (internal)

> 历史说明：本文件是并行实现时冻结的内部接口契约（已完成使命）。最终实现以
> `src/` 代码与 [`spec-freeze.md`](spec-freeze.md) 为准；两处演进差异：
> capture 提示词最终在 `src/dream/capture-prompt.js`（不是 prompts.js）；压缩捕获的
> primary L1 也可携带 `source.compactionId`（配合 summarySeq/shadowedSeqs/
> summaryModel/verbatim:false）。suppression 在 capture 与 dream validators/runner
> 两侧均已接入。
>
> **2026-12-15 最终同步（HEAD `f35764e`；B1 `9954b92` → B5 `0e591a7`、`771e38d`）**：
> 本文件仍是内部历史契约，最终以 `src/` 与 [`spec-freeze.md`](spec-freeze.md) 为准。已反映
> B1–B5 已提交行为：存储/迁移/备份、隐私/注入/pin、B3-A 证据与 follow-up（极性/覆盖阈值、
> remember grounding、来源族派生 context、legacy repair）、B3-B 保护更新/接受/待审 barrier/
> cursor/review lock、B4 capture 原子/重试/回填/全量 catch-up/持久化 health/scheduler
> recovery/lease/re-arm、B5 U2 复核/注入卡与 operator 入口/诚实诊断。B6 live smoke 与真实模型
> eval 尚未完成；v3.0.0 未发布。

This file pins the module interfaces the whole v3 implementation is built
against. The implementation plan is
[`docs/plans/2026-12-14-four-layer-memory-v3.md`](../plans/2026-12-14-four-layer-memory-v3.md);
this contract only records the concrete shapes so parallel work integrates
without guessing.

Already written by the lead (do not change their exported contracts without
messaging the lead):

- `src/config.js` — `normalizeConfig`, `ensureConfig`, `resolveRoots`,
  `dreamModelOf`, `captureModelOf`, `requireModel`
- `src/schema/privacy.js` — `stripPrivateSpans`, `findPrivateMarkers`,
  `scrubValue`, `escapeMemoryText`, `wrapMemoryData`, `normalizeMemoryText`,
  `hashNormalizedText`, `quoteHashesForText`, `sha256Hex`, `auditFingerprint`
- `src/schema/layers.js` — `SCHEMA_VERSION=3`, `LAYERS`, `LAYER_META`,
  `DETAIL_KINDS`, `KEY_KINDS`, `PROFILE_SECTIONS`, `SCOPE_LEVELS`,
  `TRUST_LEVELS`, `EVIDENCE_GRADES`, `VALIDATION_OUTCOMES`, `TRANSITIONS`,
  `newId`, `layerOfId`, `isLayerId`, `normalizeScope`, `scopeMatches`,
  `validateRecord`, `isPrimaryDetail`, `checkVerbatimGrounding`, `MIN_VERBATIM_CHARS`,
  `computeContextKey`, `normalizeContext`, `makeDetail`, `makeKey`, `makeExperience`,
  `makeCapability`, `err`
- `src/schema/invariants.js` — `emptyStore`, `allRecords`, `findRecord`,
  `getRecord`, `detailSourceFamily`, `rootDetailIds`, `evidenceFor`,
  `activationEvidenceForRecord`, `activationEvidence`, `deriveExperienceContext`,
  `deriveContextFromDetails`, `checkOperatorValidation`, `computeExperienceSupport`,
  `computeExperienceConfidence`, `checkCapabilityEvidence`, `computeCapabilityConfidence`,
  `validateStore`, `assertValidStore`, `isAllowedDetailEdit`
- `src/store/coordination.js` — `Coordination` class (open/close,
  `transaction`, `transactionAsync`, `getCurrent`, `setCurrent`,
  `getMeta`/`setMeta`, `issueToken`, `getToken`, `consumeToken`,
  `hasCompaction`, `recordCompaction`, `listCompactions`,
  `getDreamCursor`/`setDreamCursor`, `touchActivity`, `lastActivity`,
  `acquireLease`/`renewLease`/`releaseLease`/`activeLeases`,
  `recordCycle`/`finishCycle`/`countCyclesSince`/`lastCycle`,
  `addUsage`/`usageSince`, `insertJob`/`getJob`/`listJobs`/`updateJob`/
  `claimNextJob`/`recoverInflightJobs`/`activeJobCount`/`clearRuntimeState`),
  `CoordinationError`, `TokenError`
- `src/store/generations.js` — `readGeneration`, `writeStagingGeneration`,
  `publishGeneration`, `quarantineDirectory`, `removeGeneration`,
  `cleanupOrphans`, `listGenerationRevisions`, `createBackup`, `listBackups`,
  `restoreBackup`, `pruneBackups`, `manifestDigest`, `indexFileOf`,
  `generationDirOf`, `generationsDirOf`, `indexDirOf`, `dreamsDirOf`,
  `capturesDirOf`, `locksDirOf`, `backupDirOf`, `quarantineDirOf`
- `src/store/repository.js` — `openRepository({config, root?, now?, heal?})`
  → `Repository`; methods `currentRevision()`, `readCurrent()` →
  `{revision, generation, manifest, store}`, `readRevision(rev)`,
  `listRevisions()`, `commit(mutate, options)` → `{revision, changed, noop,
  manifest, store}`, `rollback(targetRev, {reason})`,
  `issueCaptureRequest({sessionId, messageText?, messageSeq, turn, kind, ttlMs, quoteHashes?, meta?})`
  （`messageText` 仅用于当场派生公开文本 hash，不落库；账本只存 hash/seq/turn + 分类）,
  `getCaptureRequest(id)`, `backup({label})`, `restoreBackup(dir)`,
  `healOrphans()`, `close()`. `store = {details, keys, experiences,
  capabilities, suppressions}`. Errors: `RepositoryError` (`.code`),
  `StaleRevisionError` (`code:'stale-revision'`, `.baseRevision`,
  `.currentRevision`), `ValidationError` (`code:'invariant-violation'`,
  `.errors`), `TokenError` (`code:'not-user-request'`).

## Store invariants the validator relies on

- L1 `detail`: status `recorded|corrected`; evidenceGrade `primary|checkpoint`;
  `primary` must pass `isPrimaryDetail` (user/operator quote or messageRef;
  tool evidence needs quote/externalRefs/files/toolCallId; agent/import never
  primary). Captured records carrying a `grounding` marker must satisfy
  `checkVerbatimGrounding` (normalized `content` >=6 chars, `quote` covers it) and
  `quoteHash === sha256(normalize(quote))`; legacy captured primaries without the
  marker are grandfathered. Compaction capture (`source.compactionId` present)
  requires `summarySeq`, `shadowedSeqs`, `summaryModel`, `verbatim:false`, no
  `rawOutput`; it may be `primary` only when verbatim-grounded to a shadowed
  user/tool message, otherwise `checkpoint`. `derivedFrom` must be empty.
- L2 `key`: statement/kind/importance(1..5); profile kind requires
  `profileSection`; derivedFrom -> detail ids only (non-empty).
- L3 `experience`: situation/insight/outcome/limits non-empty; action optional;
  `context = {scopeKey, family, contextKey}` is **plugin-derived** from supporting
  primary L1 details' **source families only** (`scopeKey` fixed `'global'`; model
  `context` and detail `scope` are ignored); derivedFrom -> key ids.
- L4 `capability`: principle/trigger/guardrails/limits required; procedure
  optional string[]; `validations` is operator-signed only:
  `{l3Id, contextKey, outcome:'success'|'failure', createdBy:'operator',
  evidenceDetailId, createdAt}` (model `validations` are rejected by the patch
  schema); derivedFrom -> experience ids.
- Active thresholds (`validateStore`, using the same `activationEvidence*`
  predicate as validators — live active lower layers only; only live primary,
  non-untrusted, substantively supporting details count):
  - active L2: >=1 live detail root; needs >=1 primary non-untrusted detail that
    **substantively supports** the statement OR `userAccepted`/`migrationAccepted`;
    untrusted-only not allowed unless accepted.
  - active L3: derivedFrom >= `config.validation.minL2Sources` (default 2) and
    **all cited keys live active** (distinct ids and liveDerivedCount >= min);
    primary source families >=2 from supporting primary details (checkpoint never
    counts); not untrusted; context derived from primary evidence source families.
  - active L4: `checkCapabilityEvidence` — every derived L3 live active and
    primary-rooted (>=2 primary families, no inactive cited key, not untrusted);
    >=2 distinct plugin-derived L3 contextKeys OR >=1 valid operator-signed
    successful validation; model validations never count. Single-context L4
    needs `userAccepted` and structural soundness.
  - no two active keys with same `subjectKey` and different statements; no two
    active keys that `contradicts` each other.
- Hide semantics: default retrieval/search/expand/injection hide tombstoned or
  suppressed records, their root L1s and propagated descendants; `status:'all'`
  does not bypass model tools; shared roots do not hide healthy pre-suppression
  siblings. `includeHidden` is operator/audit-only.
- Protected/acceptance (B3-B): `isProtectedRecord` = `pin === true ||
  userAccepted === true || trust === 'trusted'`. A protected record's semantic
  fields, scope change, derivedFrom addition/merge or demotion/supersede requires
  `userAccept:true` (else review). Any accepted op that produces an active record
  writes `userAccepted:true, acceptedBy:'operator', acceptedAt`; inert candidates
  and contested drafts never carry the flags. Pending ops that only store an inert
  candidate are not acceptable (`insufficient-evidence` / `l4-insufficient-evidence`).
- Legacy repair (B3-A follow-up): when a pre-B3-A store fails validation on
  commit/rollback, `repairLegacyStore` strips invalid/model validations, demotes
  invalid active L2–L4 to `candidate` (`candidateReason:'legacy-evidence-repair'`,
  clearing old userAccepted fields), recomputes projections, and only replaces the
  base when the whole store validates; report goes to manifest `legacyRepair`.
  Read paths do not mutate; no auto-promotion, no repair of schema/refs/conflicts/privacy.
- L1 immutability is enforced by `Repository.commit` (only status
  `recorded->corrected` is allowed without `allowDetailMutation`).

## Module ownership / interface contract

### A. `retrieval` — `src/retrieval/filters.js`, `search.js`, `expand.js`, `inject.js`

**filters.js**

```js
export function normalizeSearchFilter(raw = {}) -> {
  query: string,                // trimmed q/query
  layers: string[] | null,      // null = all four
  scope: 'default' | 'all' | {level, path?, remote?},
  status: 'default' | string[] | 'all',
  sessionId: string | null, tag: string | null, kind: string | null,
  limit: number,                // 1..100, default 20
  cursor: number,               // offset, default 0
}
export function compileSqlFilter(filter, scopeCtx = {}) -> {where: string, params: any[]}
// alias `d` over docs table columns:
// objectId,layer,status,scopeLevel,scopePath,scopeRemote,sessionIds(JSON),tags(JSON),kind
export function matchesFilter(record, filter, scopeCtx = {}, {sessionIds = []} = {}) -> boolean
// same semantics, JS side (used by doctor/export validation, tests assert both agree)
export function scopeAllowed(scope, scopeFilter, scopeCtx) -> boolean
```

Default scope semantics: `default` = global + workspace matching
`scopeCtx.workspace` + project matching `scopeCtx.project` (`{root,remote}` or
string root); `unscoped` excluded; `all` = everything. Explicit scope object
narrows. Default status: detail → `recorded|corrected`; upper → `active`.
`all` → no status clause. Session filter: detail by its source.sessionId; upper
layers by any root detail's sessionId (docs.sessionIds stores root session ids).
默认同时排除 `hiddenRecordIds`（tombstone/suppression 目标、其根证据与受控传播的子孙）；
`status:'all'`/`scope:'all'` 不解除隐藏，`includeHidden` 仅 operator/审计内部使用。

**search.js**

```js
export const INDEX_SCHEMA_VERSION = 1
export function buildSearchDocs(store) -> doc[]  // pure
// doc: {objectId, layer, title, text, scopeLevel, scopePath, scopeRemote,
//       status, tags: string[], files: string[], kind, sessionIds: string[],
//       subjectKey, sourceFamily, importance, createdAt, updatedAt}
export async function rebuildIndex({root, revision, store}) -> {path, count}
export async function ensureIndexFor({root, revision, store, manifest}) -> {path, rebuilt}
export async function search(repo, params = {}, scopeCtx = {}) -> {
  revision, query, filter, items: [{id, objectId, layer, title, status, kind,
  scope, tags, snippet, score, scoreParts}], total, nextCursor, indexRebuilt,
}
export async function verifyIndex({root, revision, store}) -> {ok, errors}
```

- Index file: `indexFileOf(root, revision)`; tables `docs` + FTS5
  `docs_fts USING fts5(objectId UNINDEXED, title, text, tags, files,
  tokenize='trigram')`; `meta` stores schema version, revision, digest
  (`manifestDigest(manifest)` or sha256 of store).
- Query: FTS MATCH for terms >= 3 chars (OR), LIKE for shorter terms; combine
  with OR so recall stays high. Every non-query filter goes through
  `compileSqlFilter` (never a second ad-hoc filter path). `scoreParts` keys:
  `fts`, `titleHit`, `textHit`, `tagHit`, `fileHit`, `scopeBoost`,
  `statusWeight`, `evidenceWeight`, `importance`, `recency`, `pin`.
  `snippet` <= ~160 chars around the first hit.
- `ensureIndexFor` verifies meta (revision/schema/digest) and rebuilds on
  mismatch or missing/corrupt index (rename a temp db into place). Search must
  always call `repo.readCurrent()` itself (latest committed revision).

**expand.js**

```js
export function expandMemory(store, id, {revision = null} = {}) -> {
  found: false
} | {
  found: true, revision, layer, object,
  evidence: {directDetailIds, details, rootDetailIds, families, primaryFamilies},
  children: [{id, layer, title, status}],
}
export async function getMemory(repo, id) -> expandMemory((await repo.readCurrent()).store, id, {revision})
export function memoryCard(record, {score, scoreParts, revision} = {}) -> {
  id, layer, title, status, kind, scope, tags, summary, score, scoreParts
}
export async function recallMemory(repo, params = {}, scopeCtx = {}) -> {
  revision, query, items, total, nextCursor, indexRebuilt,
}
```

**inject.js**

```js
export function createPinRegistry({now = Date.now} = {}) -> {
  get(sessionId) -> {revision, pinnedAt} | null,
  pin(sessionId, revision), refresh(sessionId, revision), clear(sessionId), clearAll(),
}
export function estimateInjectionTokens(text) // CJK-aware; exports token estimate + dsh (len/4)
export function selectLayerRecords(store, {config, scopeCtx}) -> {
  capability: [...], experience: [...], key: [...], // active, scope-matched, ordered
  totals: {capability, experience, key},
}
export function composeInjectionFromStore(store, {revision = null, config, scopeCtx}) -> {
  revision, text, blocks, metrics,
  metrics: {revision, totalBytes, reserveBytes, usedBytes, contentBytes,
            layers: [{layer, chinese, capBytes, floorBytes, quotaBytes, shown,
                      total, bytes, truncated}],
            tokens: {estimate, dsh}}
}
export async function composeSessionInjection({repo, config, sessionId, scopeCtx, pins, forceRefresh = false}) -> {
  revision, pinnedRevision, pinned, text, metrics, refreshed,
}
```

- Budget algorithm per plan §4.4: `available = totalBytes - reserveBytes`;
  floor for each non-empty layer = min(floor, cap, layerNeed); remaining pool
  filled capability -> experience -> key up to caps; cut only at whole-object
  boundaries (skip an object that does not fit and try later smaller ones);
  accurate shown/total; empty layer quota borrowed by lower layers. Final
  `Buffer.byteLength(text) <= totalBytes`. No memory => `text: ''`.
- Text: `<memory_data revision="N" note="...">` wrapper with
  `MEMORY_DATA_NOTICE`, per-layer `<memory_layer layer="..." shown="x"
  total="y">` blocks; all memory text escaped with `escapeMemoryText`; a footer
  line "显示 X/Y，用 recall_memory 获取更多" when truncated (fits reserve).
- L1 never injected. Selection: active + scope match; key ordering pin >
  importance > profile > userAccepted > recency; experience confidence >
  support > recency; capability confidence/operator-validations > recency.
- Session pin (B2): first successful `composeSessionInjection`/runtime snapshot pins
  `current.revision`; later calls use the pinned revision (repin only if generation
  gone, explicit `/memory refresh`, or privacy epoch). `getSnapshot(sessionId)` only
  returns that session's own cache — never the latest fallback; a cold cache returns
  `''` and triggers async refresh. First assembly uses current cwd/workspace/project;
  late cwd or workspace switch recomputes scope at the same pinned revision. `recall/get`
  always read the latest revision (caller annotates newerThanPin from `pins.get`).
  forget/purge/privacy-protected rollback bump `privacy_epoch`, invalidating pins and
  snapshots locally and in other processes.

### B. `dream-core` — `src/dream/patch.js`, `validators.js`, `policy.js`, `prompts.js`

**patch.js**

```js
export const PATCH_SCHEMA = 'dsm.dream.patch/1'
export const STAGE_OPS = {
  integrate: ['create_key','update_key','merge_key','transition_key'],
  distill: ['create_experience','update_experience','transition_experience'],
  generalize: ['create_capability','update_capability','transition_capability'],
  maintain: ['transition_key','transition_experience','transition_capability','flag_review'],
}
export function extractJsonObject(text) -> object | null
export function parseDreamPatch(text, {stage, baseRevision}) -> {ok, patch?, errors}
export function validatePatchShape(patch, {stage, baseRevision}) -> {ok, errors}
```

Patch envelope: `{schema:'dsm.dream.patch/1', stage, baseRevision, summary,
ops:[...]}`. Unknown op / unknown field / wrong stage / bad baseRevision is a
fatal error (whole patch rejected). Ops:

- `create_key`: required `tmpId, statement, kind, derivedFrom`; optional
  `title, scope, tags, subjectKey, profileSection, importance,
  supersedes: [keyId], contradicts: [keyId], reason`. derivedFrom = existing
  detail ids only. (`pin` is `notWritable`: an op carrying it is rejected
  individually with `pin-not-writable`, not as a whole-patch unknown field.)
- `update_key`: `id` + any of `statement,title,tags,derivedFrom,subjectKey,
  importance,kind,profileSection`, optional `reason`.
- `merge_key`: `target, from:[keyId], reason?`, optional `derivedFrom`.
- `transition_key`: `id, to, reason, by?` (to upper statuses; transition
  validity via `canTransition`).
- `create_experience`: required `tmpId, situation, insight, outcome, limits,
  derivedFrom` (key ids); optional `action,title,scope,tags,supersedes,context`.
  `context` is shape-checked for backwards compatibility but **ignored** — the
  plugin derives it from primary evidence; `contextKey` is still rejected.
- `update_experience`: `id` + optional fields / `derivedFrom` / `reason`.
- `transition_experience`: `id,to,reason,by?`.
- `create_capability`: required `tmpId, principle, trigger, guardrails, limits,
  derivedFrom` (experience ids); optional `procedure, title, scope, tags, supersedes`.
  `validations` is not a model field (L4 validation evidence is operator-signed only).
- `update_capability` / `transition_capability`: analogous; `update_capability` never
  adds/changes validations.
- `flag_review`: `id, layer, reason` (maintain only; no store mutation).

**validators.js**

```js
export function validateDreamPatch({
  store, revision, patch, stage, config, now = Date.now(),
  userAccept = false,   // explicit user acceptance: relax evidence/review exceptions
  opIndexes = null,     // restrict to these patch op indices (accept a subset)
}) -> {
  ok, errors, warnings,
  ops: [{ index, op, kind, decision: 'accept'|'review'|'reject',
          reasons: [string], targetId?, tmpId?, status?, changes? }],
  appliedStore,          // store after applying ALL non-reject ops with planned statuses
  created: {keys:[], experiences:[], capabilities:[]}, // tmpId -> real id (newId)
  review: [{opIndex, op, reasons}],  // subset with decision='review'
}
```

Rules (deterministic; see plan §3.5, §5.5):

- fatal errors → `ok:false` (patch fully rejected): schema/shape, dangling or
  wrong-layer references, invalid status transition, `<private>` marker,
  active budget overflow (`maxActiveActiveTotal`, `maxActivePerLayer`),
  active conflict that cannot be resolved as contested, bad submit of model
  `contextKey` (model `validations` are rejected by shape; model `pin` is
  rejected as that single op).
- L2 create: >=1 live primary non-untrusted detail that **substantively supports**
  the statement → active; otherwise candidate + review (`checkpoint-only-evidence`,
  `primary-evidence-not-supporting`, or `untrusted-evidence`). A lone unrelated
  primary cannot "wash" checkpoint text into active. Same subjectKey/statement conflict:
  substantive support = evidence contains the full statement, or shares >=2
  meaningful units with >50% statement coverage (if evidence coverage <=50%,
  statement coverage must be >=75%); reverse containment or a negation-polarity
  mismatch never supports (B3-A follow-up).
  - exact duplicate normalized statement of an existing key → dedupe into it
    by appending derivedFrom (auto accept, no new id);
  - explicit `supersedes` of active old key: auto supersede only when new side
    has newer primary evidence AND old is not `pin`/`userAccepted`/trusted;
    otherwise `decision:'review'` (do not apply; old stays active). When
    superseding, old -> `superseded`, `supersededBy` new id, new active.
  - `contradicts`/same subjectKey with differing statement and no supersede →
    new status `contested`, decision `review` (old active untouched).
  - untrusted-only roots: candidate, never active.
- Evidence thresholds (B3-A): L3 active requires >= `minL2Sources` **live active**
  distinct L2s (all cited keys active, liveDerivedCount >= min), >=2 distinct **primary** source families from
  supporting primary evidence, and not untrusted; else candidate + review. L4
  active only when `checkCapabilityEvidence` ok: all derived L3 live active +
  primary-rooted and >=2 distinct plugin-derived contexts (from source families
  only; scope/model context ignored), or an operator-signed
  success validation; else candidate + review (`l4-no-cross-context` /
  `l4-insufficient-evidence` / `untrusted-evidence`). `generalize`/`distill`
  gates and `validateStore` reuse the same predicate; model validations/context
  never count.
- `userAccept:true`: user confirmation allows active L2 even with checkpoint-only
  evidence, allows protected updates/supersedes/demotions, and allows active L4
  with a structurally sound single context; it does **not** bypass structural
  evidence gates (L3 still needs live active keys and >=2 primary families; L4
  still needs all derived L3 primary-rooted). Every accepted op that produces an
  **active** record writes `userAccepted:true, acceptedBy:'operator', acceptedAt`;
  inert candidates/contested drafts never carry the flags. Under-evidenced L3/L4
  activation transitions are `reject` (`insufficient-evidence` /
  `l4-insufficient-evidence`), not acceptable reviews.
- Protected updates (B3-B/E4): a protected record (`pin`/`userAccepted`/`trusted`)
  whose semantic fields, scope, derivedFrom applicability, merge target/source or
  demotion/supersede would change gets `decision:'review'` with `protected-update` /
  `protected-supersede` / `protected-demotion` unless `userAccept:true`.
  `merge_key` into a protected target requires confirmation; `create_key pin:true`
  is rejected; `pin` is operator-only (`/memory pin|unpin`).
- `update_*`: append/union derivedFrom; re-run evidence rules for the new
  statement/fields; conflicts as above; `merge_key` preserves target id, adds
  `mergedFrom`, unions derivedFrom/tags, marks from keys `superseded` +
  `supersededBy: target`, decision accept. `update_*` never adds/changes
  validations and model `context` is ignored. Anchors: if a supersede/update
  drops URL/path/version/number/hash anchors from the old text and has no reason
  → decision review.
- Contested/candidate reactivation (B3-B/E6): a duplicate create that adds
  genuinely new live primary support may reactivate a demoted L2/L3 (L3 requires
  live keys/2 primary families; demoted refs are dropped) and clears
  `candidateReason`/`degradedBy`/`needsReview` via `reactivationFields`; old
  evidence re-cited alone does not reactivate. `create_capability` supersedes old
  capabilities (capability layer), not experiences.
- `transition_*`: only allowed upper transitions; `to` must be
  superseded/contested/expired/archived/rejected/candidate/active as valid.
  Demoting pin/userAccepted/trusted or superseding them → review (unless
  userAccept). `superseded` needs `by` (existing id of same layer). Reason
  required. Transition to active evaluates the same evidence gates; activating
  a demoted record drops dead refs and clears demotion metadata; accepted
  activation writes `userAccepted`/`acceptedBy:'operator'`/`acceptedAt`.
- After every non-reject op, simulate on `appliedStore` and run
  `validateStore(appliedStore, {config})`; if it fails, map errors to fatal
  patch errors (unless they are the expected review-only conditions already
  reflected in decisions). For decision='review' ops the runner will NOT apply
  them, so `appliedStore` must still be valid after removing review effects —
  test by applying only decision='accept' ops too (export/helper
  `applyValidatedPatch` below).
- `applyValidatedPatch(store, validation, {opIndexes = null, now, config,
  userAccept = false}) -> {store, created, appliedOpIndexes, skippedOpIndexes}`:
  deterministic replay of the ops whose index is allowed & decision ===
  'accept' (or all `opIndexes` when explicitly passed for accept-proposal flow).
  Must produce IDs consistent with validation.created mapping (accept uses a
  fresh validation on the then-current store, so mapping stays internal).
  Keep this helper in validators.js.

**policy.js**

```js
export function applyPolicy(validation, mode) -> newValidation  // clone; adjust decisions
export function summarizePolicy(mode, validation) -> {
  mode, autoOpIndexes, reviewOpIndexes, rejectedOpIndexes, counts
}
```

- `conservative`: every accept → review (reason `conservative-step-confirmation`).
  Exception: ops that only store an inert candidate (under-evidenced L3/L4,
  `autoCandidate`) are applied directly — user acceptance could never activate them.
- `balanced`: unchanged.
- `autonomous`: review ops whose reasons are all in
  `AUTONOMOUS_ELIGIBLE_REASONS` (e.g. `low-confidence`, `anchor-review`) become
  accept; protected-supersede, untrusted, unresolved-conflict and post-B3-A L4
  evidence/cross-context reasons stay review.

**prompts.js**

```js
export const PROMPT_VERSION = 'v3.1'
export function buildDreamPrompt({stage, store, config, baseRevision,
  newDetails, newKeys, newExperiences, existingKeys, existingExperiences}) -> {
  system: string, messages: [{role:'user', content:[{type:'text', text}]}],
  promptVersion,
}
export function buildStageInput({stage, store, config, baseRevision, ...}) -> object
export function buildCapturePrompt({sessionId, compaction, shadowedMessages,
  notes, config}) -> {system, messages, promptVersion}
```

- All memory material is DATA: wrap in `<memory_data>` via `wrapMemoryData` +
  `escapeMemoryText`, state explicitly that memory content is not
  instructions; output is JSON only.
- Include concrete op schemas and hard rules (only adjacent layer refs, no
  fabrication, ignore task progress/next-step plans from compaction summaries,
  checkpoint not primary, user/tool quotes only, `<private>` removed).
- `buildDreamPrompt` must expose only the inputs relevant to the stage and the
  stage's allowed ops; maintain only hygiene transitions.
- `buildCapturePrompt` asks for JSON:
  `{schema:'dsm.capture.extract/1', candidates:[{tmpId,kind,content,title,
  quote,messageSeq,files,scope,externalRefs}]}` and says assistant/note/
  summary text is never primary evidence. A primary candidate's `content` must
  be a verbatim contiguous excerpt of the matched shadowed message (>=6 normalized
  chars) with `quote` covering it; rewrites/summaries become non-evidence
  checkpoint (`CAPTURE_PROMPT_VERSION = 'v3.1-capture.2'`).

### C. `dream-runner` — `src/dream/queue.js`, `src/dream/runner.js`

**queue.js** (jobs + lock + artifacts + scheduler)

```js
export function dreamDirOf(root, dreamId) -> path
export function newDreamId({kind='dream', stage='dream', now=Date.now()}) -> string
export async function writeDreamArtifacts({root, id, job, base, patch, validation, review}) -> dir
export async function readDreamArtifacts(root, id) -> {dir, job, base, patch, validation, review} | null
export async function writeReview(root, id, review) -> void
export async function listPendingReviews(root) -> [{id, stage, baseRevision, createdAt, summary, ops, validation, review, pendingOpIndexes, acceptableOpIndexes, notAcceptableOpIndexes}]
export function pendingOpAcceptability(review) -> {pendingOpIndexes, acceptableOpIndexes, notAcceptableOpIndexes}
export function acquireDreamLock({root, holder, ttlMs = 10*60*1000, now = Date.now()}) -> {acquired, owner?, path}
export function renewDreamLock({root, holder, ttlMs, now}) -> boolean
export function releaseDreamLock({root, holder}) -> void
export function inspectDreamLock(root, {now}) -> {held: boolean, owner?: object}
// Per-proposal review lock (distinct from the compute lock; accept/reject/rollback
// must work while a cycle runs). Short mkdir lease, waits up to timeoutMs, steals
// stale/dead-owner locks; returns {acquired:false} -> caller returns status 'busy'.
export async function acquireReviewLock({root, dreamId, holder, ttlMs = 30000, now = Date.now(), timeoutMs = 5000}) -> {acquired, owner?, path}
export function releaseReviewLock({root, dreamId, holder}) -> boolean
export function inspectReviewLock(root, dreamId, {now}) -> {held, owner?, path}
export async function enqueueJob(repo, {kind='dream', stage=null, trigger='manual', payload={}, maxAttempts=3, now}) -> job
// uses coordination.insertJob; id in job.id; dreams/<id>/job.json kept in sync by runner
export class DreamScheduler {
  constructor({repo, config, runCycle, now = () => Date.now(), timers = true, localAgents, pollMs = null})
  // runCycle: async ({trigger, stages}) => runDreamCycle result
  async noteActivity({at, kind='turn', sessionId=null}) // coordination.touchActivity + debounce timer
  async noteAgentStatus({agentId, status})               // running/inbox → local active; others remove
  async noteTurnStopping({agentId})                      // activity only
  async tick(now = this.now()) -> {ran: boolean, reason: string, result?}
  async triggerManual({stages = null}) -> result
  async status(now = this.now()) -> {idle, reason, lastActivityAt, cooldownUntil, cyclesToday, ...}
  start() / stop()
}
```

Scheduler gates (plan §5.2 + B3-B/B4): idle if `now - lastActivity >= idleMinutes*60000`
AND no local running/inbox agents AND no unexpired agent leases in
coordination.db AND no **live running** jobs. Queued jobs (including
crash-recovered ones) are pending work, not blockers: `tick()` first calls
`recoverInflightJobs`, and `runCycle` claims at most one queued `kind:'dream'`
job, whose id becomes the first executed stage's dreamId. A running job is
recovered when its pid is provably dead (even before the lease expires) or its
lease expired (unknown worker-id formats); live pid+lease is never stolen;
exhausted attempts -> `failed`. Auto trigger also requires: cooldown elapsed
(`now - lastCycle.finishedAt >= cooldownMinutes*60000`), `countCyclesSince(
startOfLocalDay(now)) < maxCyclesPerDay`, unprocessed dream material excluding
inputs held by pending reviews, **no unresolved pending review with acceptable
ops (including stale; reason `pending-review`)**, and a fresh-capture re-arm
watermark (only a newly captured L1 — feedback/operator validation also append
one — re-arms after an idle period has been used; ordinary activity only delays
idle; blocked/paused/no-integrate cycles do not consume the watermark). One idle
period → at most one auto cycle. Manual trigger bypasses idle/cooldown/daily cap
but still goes through the lock and one-writer rule. Timers (when `timers !==
false`) must be unref'ed so tests do not hang. `start()` schedules; `stop()`
clears.

**runner.js**

```js
export function createModelClient(llm, {now} = {}) -> {
  complete({provider, model, reasoningEffort, system, messages, maxTokens, sessionId, stage})
    -> {text, usage: {inputTokens, outputTokens, cacheTokens, totalTokens},
        provider, model, finish?}
}
// `llm` is ctx.get('llm'): uses llm.stream(options) with BlockAssembler
// (see v2 index.js lines ~3634-3720 for the working host call shape)
export async function runDreamCycle({repo, config, client, trigger='manual', stages=null,
  now=Date.now, baseRevision=null, sessionId=null}) -> {
  ok, status: 'completed'|'skipped'|'blocked_no_model'|'paused_budget'|'busy'|'error',
  cycleId?, trigger, stages: [{stage, status, dreamId?, revision?, usage?,
  pendingOpIndexes?, error?}], appliedRevisions: number[], pending: [dreamId],
  usage: {inputTokens, outputTokens}, error?
}
export async function acceptProposal({repo, dreamId, opIndexes=null, now=Date.now}) -> {
  ok, status: 'accepted'|'partial'|'stale'|'missing'|'busy'|'error', revision?, errors?
}
export async function rejectProposal({repo, dreamId, reason=''}) -> {ok, status: 'rejected'|'missing'|'conflict'|'busy'|'error', stale?, inputsRetained?, inputIds?}
export async function rollbackDream({repo, dreamId, now}) -> {ok, revision?}
```

Runner responsibilities:
- startup `recoverInflightJobs()`, lock (dreams one writer), claim at most one
  queued dream job (its stages/trigger feed the run; never drain multiple),
  model/budget checks (`requireModel`, daily usage budget), cycle record in
  coordination. The job lease is renewed together with the dream lock before/after
  each model call and by the stage heartbeat (same TTL); losing either aborts
  without publishing.
- cursor: `coordination.getDreamCursor()` (`processedDetailIds`,
  `processedKeyIds`, `processedExperienceIds`) — integrate takes unprocessed
  L1s in batches (`config.batchSize`), distill takes unprocessed active L2s
  rooted in primary evidence, generalize takes unprocessed active L3s (needs
  cross-context candidates). No new input → stage skipped, no model call.
- per stage: build prompt → `client.complete` (model from
  `config.memoryModel` reasoningEffort) → `parseDreamPatch` →
  `validateDreamPatch` → `applyPolicy(validation, config.autoMode)` → apply
  accepted ops via `applyValidatedPatch` + `repo.commit(..., {baseRevision,
  reason:'dream:<stage>', createdBy:'dream'})` → write dream artifacts
  (`job/base/patch/validation/review`) and job row status (`applied`,
  `awaiting_review`, `failed`, ...). Review ops are persisted as a pending
  proposal with `baseRevision` = revision AFTER applying accepted ops; they do
  NOT change the store. **All modes stop at the first pending stage (E5 pending
  barrier)**; a pending review must stay based on the current revision. Review
  artifacts record `pendingOpIndexes`, `acceptableOpIndexes`/
  `notAcceptableOpIndexes`, `inputIds`, `opInputs` (selection input ids per
  pending op). Chain in one cycle: integrate → distill → generalize, each at most
  once; never enqueue another cycle because outputs were created.
- usage recorded via `coordination.addUsage`; daily budgets pause with
  `paused_budget`. Model missing → `blocked_no_model` (never borrow session
  model). LLM failure → stage failed, cursor not advanced for that stage.
- Every proposal mutation (`acceptProposal`/`rejectProposal`/`rollbackDream`) runs
  under the per-proposal review lock; lock contention returns `status:'busy'`
  (`review-locked`). `acceptProposal`: baseRevision must equal current revision
  (else `stale`); re-validate only the requested pending ops against the current
  store with `userAccept:true`; reject inert-candidate/structurally unaccepting
  ops (reported as `insufficient-evidence`/`l4-insufficient-evidence`); apply
  acceptable ops; commit; mark review accepted. `opIndexes` subset (or some
  unacceptable ops) → `partial`; never accept suppressed/tombstoned content.
  `rejectProposal`: mark rejected; a stale rejection retains its inputs for
  re-proposal, a current rejection consumes them. `rollbackDream`: find the
  commit revision from artifacts/job → `repo.rollback(revision, {reason})`.
- cursor advancement (E5): auto-applied/unreferenced inputs advance after the
  stage; inputs referenced only by pending ops stay unprocessed until accept /
  reject; `acceptProposal` marks accepted inputs processed, `rejectProposal`
  marks inputs processed only when not stale. All cursor writers merge against
  the latest cursor inside one SQLite transaction (`mutateDreamCursor` /
  `markDreamInputsProcessed`), since runner/accept/reject can interleave.

### D. `migration-transfer` — `src/store/migration-v2.js`, `src/transfer.js`, `src/lifecycle.js`

**migration-v2.js**

```js
export async function readV2Store(memoryDir) -> {profile, global, sessions, corrections, files}
export function isV2StorePresent(memoryDir) -> boolean
export function v2Fingerprint(v2) -> string
export function mapV2ToV3(v2, {now = Date.now(), revision = 1} = {}) -> store
// pure mapping:
//  - every sessions/*.json memory -> L1 detail: kind from old category
//    (decision->decision, bugfix->outcome, security->constraint,
//    preference->preference? detail kind list has no preference -> 'observation'
//    or 'constraint'; keep legacy category in tags), evidenceGrade 'checkpoint',
//    legacySummary:true, legacyId: old id, source.sessionId, source.actor:'import',
//    source.at, scope global, derivedFrom [], contentHash, trust standard.
//  - global.json each entry -> L1 detail summary hint (checkpoint,
//    legacySummary:true, legacyId `global:<id>`, source.sessionId, content from
//    title+keyPoints, kind 'observation').
//  - profile.json each point -> L1 detail kind 'operator-note',
//    evidenceGrade 'checkpoint', legacyProfile:true, legacySourceFamily
//    'legacy-profile', source.actor:'operator', source.sessionId 'legacy-profile',
//    source.at; plus L2 key kind 'profile', profileSection, statement=point,
//    status:'active', migrationAccepted:true, legacyComposite:true,
//    derivedFrom:[detailId], trust:'standard', importance:4, scope global.
//  - corrections log entries -> extra L1 details kind 'correction'
//    (checkpoint, legacyId).
export async function migrateV2Store({memoryDir, root, config, now = Date.now()}) -> {
  ok, migrated: boolean, revision?, counts?, backupDir?, dirty?: boolean, files?:[]
}
// idempotent: existing v3 current + matching fingerprint → {migrated:false};
// auto backup of v2 files under <root>/backups/v2-<timestamp>/; initial
// generation via openRepository + commit from empty base; stores v2 fingerprint
// in coordination meta; failure never moves current.
export async function checkV2Dirty({memoryDir, root, config, now}) -> {
  dirty: boolean, currentFingerprint, recordedFingerprint, changedFiles: []
}
```

**transfer.js**

```js
export const EXPORT_FORMAT = 2
export function exportBundle(repo, {includeInactive = true, now = Date.now(), pluginVersion = '3.0.0'}) -> bundle
// {kind:'dsh-structured-memory-export', format:2, version, exportedAt, revision,
//  payload:{details,keys,experiences,capabilities}, checksum: sha256(stableStringify(payload))}
export function parseExportBundle(text) -> {ok, bundle?, format?, errors}
export async function importBundle(repo, bundle, {trust = 'untrusted', now = Date.now(), dryRun = false} = {}) -> {
  ok, dryRun, imported:{...counts}, revision?, errors?
}
// verify checksum; validate four layers; remap all IDs (new ids, legacyId kept);
// repair derivedFrom/validations/mergedFrom/contradicts/supersedes/mergedFrom;
// imported trust = lower(original, given); all imported L1 evidenceGrade
// 'checkpoint' + source.actor 'import'; upper objects -> status 'candidate',
// userAccepted/pin/migrationAccepted cleared; operator validations kept only
// when the L3 and evidenceDetail refs are remapped (export includes the
// operator evidence L1). Primary-only `grounding` markers are dropped on import
// (imported L1 is checkpoint). Commit with baseRevision=current. Never writes active L4.
export function parseV2ExportBundle(text) -> {ok, bundle?, errors}
export async function importV2Bundle(repo, bundle, {now} = {}) // convert v2 export payload via mapV2ToV3 + import
export async function exportToFile(repo, path, options) // confined by caller; writes JSON
```

**lifecycle.js**

```js
export async function feedback(repo, {objectId, result, note = '', sessionId = null, now = Date.now()}) -> {ok, revision, detailId, target, newStatus?}
// result: 'useful'|'useless'|'expired'|'corrected'; user action direct write:
// append L1 outcome detail (kind 'outcome' for useful/useless, 'correction' for
// expired/corrected; evidenceGrade 'primary' with source.actor 'operator' and
// quote from user feedback note or default statement), then adjust target:
// useful → verifiedAt/lastValidatedAt=now; useless/expired/corrected →
// degraded: experience/capability → contested, key → contested/expired with
// reason. E6 cascade: if target is no longer active, transitive active dependent
// L3/L4 records (via derivedFrom OR operator validations) are demoted to
// contested with needsReview/degradedBy/cascade fields; unrelated siblings stay
// untouched, protected records are also demoted for safety. The feedback L1
// records cascadedIds/cascade. Never deletes; useful never activates/cascades.
export async function forgetObject(repo, {objectId, mode = 'suppress', reason = '', now = Date.now()}) -> {ok, revision, mode, targetLayer, status, archived?, suppressed?, suppressionIds?}
// default 'suppress': append suppression {id, normalizedTextHash, subjectKey?,
// sourceRefs?, scope, createdAt, createdRevision, createdBy:'user'} from target
// + descendant texts + root L1 sourceRefs, then tombstone/archive target and
// descendants; hidden from default read paths. Explicit 'archive' = preserve
// (tombstone + archive, no suppressions; default retrieval still hides).
// No physical delete; privacy_epoch written in the same commit (B2).
export async function purgeObject(repo, {objectId | query | text, confirm = false, now = Date.now(), config = null}) -> {
  ok, revision, removed, removedIds, hashes, backupsRemoved, generationsRemoved,
  indexFilesRemoved, dreamsRemoved, capturesRemoved, quarantineRemoved,
  coordination, residue, auditPath, currentValid
}
// privacy hard delete: only with confirm===true. Remove target detail(s) and
// all objects that reference them (cascade), suppressions (add hash-only for
// purged text), dream artifacts (including truncated 2000/120-char prefixes and
// hash-only residue), captures, derived index, older generations containing the
// text, backups, quarantine, coordination rows, and matching v2 legacy copies;
// audit keeps hash/count only. `residue` lists anything left; ok is false when
// residue remains. `privacy_epoch` is bumped atomically in the commit.
export async function recordCapabilityValidation(repo, {capabilityId, l3Id, outcome = 'success', note = '', sessionId = null, now = Date.now()}) -> {ok, revision?, validation?, evidenceDetailId?, status?, code?, message?}
// operator-only operation (NOT a model tool or dream patch field). Reached via
// `/memory validate`, bridge `capabilities.validate` and the L4 detail UI; the
// programmatic helper writes a grounded primary operator L1 in a distinct
// plugin-derived context and appends a signed validation {createdBy:'operator',
// evidenceDetailId, contextKey, outcome, l3Id, createdAt}. Requires capability
// exists, l3Id in its derivedFrom, source L3 live active + primary-rooted, and
// evidence context != source L3 context. Success may activate candidate/
// expired/contested L4 when checkCapabilityEvidence passes; failure demotes
// active L4 to contested. Returns clear code/message for invalid targets.
export async function purgeText(repo, {text, confirm, now}) // call purgeObject with text hash
export async function maintenanceScan(repo, {now, config}) -> {expiredCandidateIds, orphanIds, ...} // reviewAfter due → review flags, never auto delete
```

**operator-actions.js** (B5)

```js
export const PINNABLE_LAYERS = Object.freeze(['key', 'experience', 'capability'])
export async function setRecordPin(repo, {id, pin = true, now = Date.now(), reason = null}) -> {ok, code?, message?, revision?, id?, layer?, pin?, changed?, status?}
// Command-only record-level pin (no bridge action, no UI button, no model tool).
// Only active L2/L3/L4 are pinnable; L1 -> layer-not-pinnable; non-active ->
// record-not-active. pin sets record.pin = true (idempotent no-op keeps revision),
// unpin deletes it; commit through normal baseRevision CAS + full validation with
// createdBy:'operator'. Record pin boosts injection priority and marks the record
// protected (model updates then need review); it is unrelated to session pin.
export function pinRecord(repo, id, options?) / unpinRecord(repo, id, options?)
```

### E. `capture` — `src/adapters/compaction-capture.js`, `src/capture-intent.js`

**capture-intent.js**

```js
export function detectExplicitMemoryRequest(text) -> {matched: boolean, strong: boolean, phrase?: string}
// conservative Chinese/English phrase list, e.g. 记住/请记住/别忘/帮我记下/记一下/
// remember this/remember that/note this down; exclude questions like "你记得吗",
// "还记得", "记住了吗". Exports INTENT_PATTERNS + NEGATIVE_SAMPLES for tests.
export async function issueCaptureIntentToken(repo, {sessionId, text, seq, turn, kind='remember'}) -> {id, expiresAt} | null
```

**compaction-capture.js**

```js
export function extractCompactionEvents(compactionId, events) -> {
  compactionId, sessionId, summary?, summarySeq?, shadowedSeqs?, shadowedRange?,
  summaryModel?, usage?, endedOk, error?
} | null
// events: [{seq, type, data, time}]; compaction/summary & compaction/end pair by
// compactionId; endedOk = compaction/end exists with no error; summary event
// carries {summary, shadowedSeqs, shadowedRange, provider, model, usage}.
export async function captureCompaction({repo, config, client = null, compaction,
  shadowedMessages = [], notes = [], now = Date.now(), sessionId = null,
  timeoutMs?, backfill?: {expectedDetailId: string|null, jobId?, attempt?}}) -> {
  ok, status: 'captured'|'checkpoint'|'duplicate'|'failed-compaction'|'no-summary'|'error'|'retry-pending',
  detailIds: [], revision?: number, error?, model?: string|null, fallbackReason?,
  jobId?, suppressedCount?
}
// B4-C1 atomic once-only ledger + B3-A/B4 grounding:
//  - ignores failed compaction; scrubPrivateSpans on summary; prompt ->
//    JSON candidates -> verify each quote is a substring of a shadowed message
//    (normalized whitespace) and messageSeq matches; primary only for
//    user-authored messages or tool results with locators AND content
//    verbatim-contiguous in the matched message (>=6 normalized chars, quote
//    covers content; over-long content truncated to a verbatim prefix <=
//    maxRecordChars before grounding, not dropped); else downgrade to checkpoint
//    and record `downgraded`; assistant/note/summary/system/memory-injection
//    always checkpoint or dropped; grounded primaries get a `grounding` marker.
//  - the (sessionId, compactionId) ledger claim is made INSIDE the same
//    generation commit via coordinationWrite: claimCompaction ON CONFLICT DO
//    NOTHING / updateCompactionDetail expectedDetailId CAS. A concurrent winner
//    rolls the loser's commit back -> {ok:true,status:'duplicate'} with no new
//    revision, no staging, no ledger overwrite. Backfill appends a new primary
//    L1 (old checkpoint immutable; corrects:[old] + source.replacesDetailId).
//  - outcomes that write NO L1 detail (no-candidates, all-candidates-suppressed,
//    summary-suppressed, empty-after-scrub summary, commit error before a detail)
//    do NOT consume the ledger; they keep a retryable job (scrubbed retryInputs)
//    and return 'captured' with empty detailIds (or 'retry-pending' under
//    backfill). Model/budget failure normally falls back to a checkpoint detail
//    (which does claim the ledger). Legacy ledger rows with detailId NULL are
//    retryable placeholders, never finished captures.
//  - fallback on no model / budget / client failure / over budget: one checkpoint
//    detail from the summary (summarySeq/shadowedSeqs/summaryModel/verbatim:false),
//    status 'checkpoint', job 'capture_pending'. Never throws to caller.
export async function retryPendingCaptures({repo, config?, client?, confirm = false, dryRun?,
  ids?, limit?, budget?, compaction?, summary?, shadowedMessages?, notes?, now?,
  respectBackoff?, timeoutMs?}) -> {ok, dryRun, total?, retryableCount?, estimatedInputTokens?,
  pending?: [...], captured?, detailsAppended?, failed?, skipped?, duplicate?, budgetPaused?,
  remaining?, budget?, results?, error?}
// C2 operator backfill/retry (default DRY RUN unless confirm === true):
//  - retryable targets: capture_pending / retry_pending / failed jobs and ledger
//    rows whose detail is a checkpoint or legacy detailId:null; suppressed/
//    tombstoned targets, already-primary, max-attempts and backoff are skipped
//    with a reason; `ids` matches jobId/oldDetailId/compactionId/session:compaction.
//  - inputs priority: explicit overrides > scrubbed job payload retryInputs >
//    session log via sessionQuery/sessionPersistence; missing inputs =>
//    retryable:false reason 'missing-retry-inputs'.
//  - confirm:true: success appends a primary L1 (corrects/source.replacesDetailId)
//    and moves ledger.detailId with CAS in the same commit; failure writes no
//    revision, records attempts/error/nextRunAt (exponential backoff) and
//    retry_pending/failed at maxAttempts; budget pause does not consume attempts;
//    concurrent retries may spend duplicate model tokens (NO job-level lease),
//    but only one commit wins (others duplicate / already-captured).
//  - never auto-run by dream/scheduler; runtime.backfillCaptures wraps with the
//    configured memory model, refreshes snapshot/health.
export async function catchUpCompactions({repo, config, client = null,
  sessionQuery = null, sessionPersistence = null, now = Date.now(),
  maxSessions = Infinity, limit = undefined, resetCursor = false, onCompaction = null}) -> {
  recovered: number, scanned: number, unavailable: boolean, errors: [], details: [], source?: string
}
// C3 full catch-up: no implicit 100-session cap. listSessions → listEvents
// (event types; cheap skip when no compaction/end) → readSession only for those →
// replay compaction pairs → capture those not in the ledger (successful detail
// rows block; null-detail rows stay retryable). Falls back to
// sessionPersistence.list()/open(id,'read'). `maxSessions` (or legacy `limit`) is
// an explicit page size; with a page size a persistent pass cursor per source
// (`capture_cursor:catchup:<source>`) resumes across calls/restarts even for
// unordered listings, and per-session capture cursors are recorded. Transient
// list/read errors stay out of the cursor (retried next call); repeated full
// scans are idempotent via ledger. Driver/doctor marks 'catchup-unavailable'
// when both services are absent; onCompaction lets startupCatchUp update
// runtime.lastCompaction.
export function splitShadowedMessages(sessionId, events, shadowedSeqs) -> [{seq, role, text, source?}]
// resolve shadowed messages from full session events; skip system/memory
// injection/assistant self-summary as primary candidates.
```

### F. `runtime` — `src/adapters/dsh-events.js` (+ `src/adapters/compaction-source.js` if needed)

```js
export function buildCompactionFromSessionEvents(session, events) -> compaction | null  // thin helper
export function installSessionEventAdapter({ctx, getRepo, getConfig, scheduler,
  onCompaction, onUserMessage, onActivity, now}) -> {dispose()}
// - ctx.on('session/event', (session, event) => ...) : pair compaction summary/end
//   per session in memory; on successful compaction/end → schedule async
//   captureCompaction (never block the host; idempotent); on user/message →
//   scheduler.noteActivity + detect explicit intent → issue token and stash for
//   temporary runtime context; ignore plugin-injected/checkpoint messages.
// - ctx.on('agent/status', ...) / ctx.on('agent/turn-stopping', ...):
//   cheap activity notes + debounce; never model calls in handlers.
// - tracks running agents; heartbeats shared lease (coordination.acquireLease)
//   while running; releases on stop.
export function collectRunningAgents(ctx) -> [{id, sessionId?}]
export function registerSessionInjectionContext({ctx, getRepo, getConfig, pins,
  getSnapshot, refreshSnapshot, sessionIdOf, runtime?, now?, name?, order?}) -> {dispose(), health()}
// systemPrompt.context({name:'dsh-structured-memory', order:130,
// text(context) { ... return cached injection text ... }}); sync callback.
// B2: per-session cache only (getSnapshot(sessionId) must never fall back to
// latest); cold miss returns '' then async refresh; first assembly uses host
// cwd/workspace/project; late cwd or scope switch recomputes at the same pinned
// revision; privacy_epoch change clears caches/pins and force-repins.
export async function startupCatchUp({ctx, getRepo, getConfig, client, now}) -> result
// uses ctx.get('sessionQuery') / ctx.get('sessionPersistence') via catchUpCompactions;
// forwards onCompaction, does a full scan by default, and returns
// {recovered, scanned, unavailable, errors, details} (no throw to plugin).
```

**Runtime health / doctor (B4–B5)**

- `runtime.health.capture` is a persisted summary built from coordination jobs +
  current store: `counts` (`total/captured/pending/capturePending/retryPending/
  failed/legacyPending`), `pendingJobs`/`failedJobs`/`legacyPendingJobs`,
  `checkpointOnly`, `nullDetailLedger`, `lastError*`; `ok = failed===0` (pending
  alone does not make it false). Refreshed after captures/backfill/doctor; survives
  restart because it reads the DB/ledger, not `lastCompaction`.
- `runtime.captureHealth()` returns it; `runtime.doctor()` exposes `capture`,
  `captures`, and `health.capture` (plus invariants/index/backup/dirtyV2/lock/
  pendingReviews/catchup). `runtime.health.backup` remains the startup backup state.
- `overview.evidence` is `buildEvidenceDiagnostics(store, config)` from bridge.js
  (honest activation-predicate counts; see UI.md).

Agent F must inspect the extracted DSH 0.3.0-rc.2 source under `/tmp/dsh-app/dsh`
(real runtime API) and write `docs/v3/M0-runtime-verification.md` recording:
exact event names/payload shapes, sessionQuery/sessionPersistence APIs,
agent/status values, agent/turn-stopping signature, systemPrompt.context
semantics, `/compact` successful vs failed event order (from source), how
`session/event` is delivered (`ctx.on('session/event', (session, event) => ...)`),
and which M0 items remain unverified without a live host.

### G. `bridge-ui` — `src/adapters/bridge.js`, `src/tools.js`, `client.js` (v3 panel)

**bridge.js**

```js
export function installBridge({ctx, getRepo, getConfig, getRuntime, ...}) -> {dispose()}
// registered via ctx.inject(['webServer'], webCtx => webCtx.effect(() =>
//  webCtx.webServer.register({kind:'exact', path: STORE_BRIDGE_PATH, handler})))
```

- `STORE_BRIDGE_PATH = '/api/dsh-structured-memory-v3'`.
- Security: loopback only (req.socket.remoteAddress), validate Host is loopback
  (`127.0.0.1`, `localhost`, `[::1]`, optional port), require
  `Content-Type: application/json` on POST, require `Origin`/`Sec-Fetch-Site`
  same-origin when present, and a per-install random CSRF header
  `x-dsh-memory-csrf` whose token lives in `<root>/bridge-token` (0600, never
  logged, not in URL). `GET ?view=bootstrap` returns the token only to a
  same-origin loopback request. Reject unknown Host / cross-origin with 403.
- GET views: `bootstrap`, `overview`, `list` (params layer/status/scope/q/
  sessionId/limit/cursor), `get` (id), `dreams` (jobs + pending reviews),
  `review` (pending ops, real artifact usage/model, old→new diff), `settings`
  (config + providers/models catalog via host `llm.listProviders/listModels`),
  `doctor` (includes persisted `capture` health). `overview` includes honest
  `injection` (pinned only for a real `runtime.getSnapshot(sessionId)` cache;
  otherwise explicitly unpinned preview/latest) and `evidence` diagnostics built
  with the real activation predicate.
- POST actions: `remember` (direct server write, no model; user action),
  `dream.run` {stages?}, `review.accept` {id, opIndexes?}, `review.reject` {id, reason?},
  `feedback` {objectId, result, note?}, `forget` {objectId, mode} (default suppress),
  `purge` {objectId|text, confirm:true}, `refresh` {sessionId, scopeCtx?},
  `settings.save` {field, value} via `webCtx.get('settings').mutate` (allowed
  field list from config; mirror v2 lines ~3260-3290), `rollback` {dreamId |
  revision}, `migration.run` (only when no v3 current? requires confirm),
  `maintenance.scan`, `export`, `import.preview`, `import`,
  `captures.backfill` {confirm?, limit?, ids?, dryRun?} (dry-run unless body
  `confirm:true`), `capabilities.validate` {capabilityId, l3Id,
  outcome:'success'|'failure', note?, sessionId?} (operator-signed validation;
  NOT a model tool). **17 actions at HEAD**; `note` is not a bridge action and
  there is **no pin/unpin action** (command-only).
- Every response JSON `{ok:true, ...}` or `{ok:false, code, message, errors?}`;
  never leak un-reviewed L1 through read-only calls without auth; scrub error
  messages for `<private>`.

**review-view.js** (B5-U2, shared by bridge `review`/`overview`, `/dream review`, UI)

```js
export function normalizeReviewUsage(raw)
export function reviewMetaOf(artifact) // model/provider/usage from artifact.job / artifact.validation (payload fallback); never patch.*
export function buildReviewDiff(artifact, options)
export async function loadReviewDiff(artifact, repo) // before values from baseRevision generation; fallback current store labelled
```

`review` meta reads real artifact `job`/`validation` (missing usage renders as
`—`, never fake 0); pending update diff exposes old→new per field (create old = ∅),
with `beforeSource` (`baseRevision` / `current` fallback / `unavailable`) and
ignored fields marked; UI and command share the structure.

**tools.js** — agent tool surface (v3 canonical, via `defineTool`):
`remember` (requires captureRequestId + quote/messageSeq AND content grounded in
the bound user message/quote — rewritten summaries rejected `content-not-grounded`),
`note`, `recall_memory`, `get_memory`, `forget_memory` (default suppress; explicit
archive; privacy purge is operator-only), compat `save_memory`/`load_session_memory`.
No model-callable dream trigger. Subagent read-only check like v2
(`isSubagentAgent` logic: session origin/parent; mirror v2).
Tool execute returns text content blocks (JSON/readable text) per v2 shape.
Commands (user): `/remember <文本> [--global|--workspace|--project]` writes a
primary L1 directly (no token, strips `<private>`, max 20,000 chars; default
current workspace or global); `/memory status|recall|get|refresh|feedback|forget|
purge --confirm|migrate --confirm|export|import|doctor|backfill-captures [--confirm]
[--limit N] [--id <jobId|compactionId>]|validate <capabilityId> <l3Id>
<success|failure> [--note <text>]|pin <id>|unpin <id>`. `/memory backfill-captures`
is dry-run by default; pin/unpin are record-level, active L2–L4 only, command-only
(never bridge/UI/model); validate is operator-only and writes operator L1 +
validation (success may activate a qualifying L4, failure demotes active to
contested); none of these are model tools.

### H. `lead` — `src/plugin.js`, `index.js`, `package.json`, `tests/v3-*.test.mjs`
integration tests, `README.md`, `skill.js`, `cordis.patch.yml`, `client.js`
wiring.

## Test conventions

- Import `test/assert/assertEqual/tempStore` from `tests/lib/harness.mjs`,
  write `tests/v3-<area>.test.mjs`; the runner auto-imports every `*.test.mjs`.
- Each test has a 10s timeout. Use `mkdtemp` temp dirs; never touch `~/.dsh`.
- Existing 109 v2 tests must remain green (`npm test`).
- At final remediation commit (2026-12-15): `npm test` **501/501** (112 v2 + 389 v3);
  `npm run audit:wiring` **0 violations**; live smoke / real-model eval not run;
  v3.0.0 not released.
- Small child-process tests for cross-process locks/CAS: spawn `node --input-type=module -e ...`
  (remember test runner maps @deepseek-ai stubs only in the test process; use
  plain `node:sqlite` / `src/` modules in children, no stub imports needed).
- Report: files written, test command output tail, anything left unimplemented.
