/**
 * Explicit memory-request intent detection (plan §1.1, §6.1; M0/M2).
 *
 * The ONLY automatic entry into L1 besides a successful compaction is an
 * explicit user request ("请记住…", "remember this…"). This module is the
 * conservative phrase table that decides whether a user message authorises a
 * one-time captureRequestId. It is deliberately biased toward false negatives:
 * ordinary conversation, questions about whether the assistant remembers
 * something, self-statements ("我记住了") and requests NOT to remember ("不要记")
 * must never issue a token.
 *
 * Everything here is pure except `issueCaptureIntentToken`, which delegates to
 * `repo.issueCaptureRequest` and therefore stores only quote hashes — never the
 * user message text (the ledger keeps hashes, messageSeq and turn).
 */

import { stripPrivateSpans, quoteHashesForText } from './schema/privacy.js'

export { quoteHashesForText }

/** One-time capture token lifetime for a natural-language memory request. */
export const DEFAULT_INTENT_TTL_MS = 30 * 60 * 1000

/**
 * Conservative phrase table. Order matters: strong entries are considered
 * before weak entries, and the first matching entry supplies `phrase`.
 *
 * Each entry: {id, strong, lang, re, sample}. `sample` is a positive example
 * used by the contract tests; it must not be a question or a negation.
 */
export const INTENT_PATTERNS = Object.freeze([
  // ---------------------------------------------------------------- Chinese strong
  {
    id: 'zh-please-remember',
    strong: true,
    lang: 'zh',
    re: /(?:请|务必|一定要|千万|麻烦(?:你)?|拜托(?:你)?)(?:帮我)?(?:记住|牢记|记牢|记好)/,
    sample: '请记住我的时区是 Asia/Shanghai',
  },
  {
    id: 'zh-help-remember',
    strong: true,
    lang: 'zh',
    re: /(?:帮我|帮忙|替我|为我)(?:把[^。！？\n]{0,30})?(?:记住|记一下|记下|记下来|记录下来|记录一下|记着|记牢)/,
    sample: '帮我记住这个约定：周五前提交报告',
  },
  {
    id: 'zh-remember-this',
    strong: true,
    lang: 'zh',
    re: /(?:记住|牢记|记牢)(?:这个|这件事|这件事儿|这一点|这点|它|下来|：|:|，|,)/,
    sample: '记住这个：API key 不要提交到 git',
  },
  {
    id: 'zh-dont-forget',
    strong: true,
    lang: 'zh',
    re: /(?:别忘了|别忘记|不要忘了|不要忘记|不能忘了|千万别忘)/,
    sample: '别忘了周五要交报告',
  },
  {
    id: 'zh-write-down',
    strong: true,
    lang: 'zh',
    re: /(?:记下来|记下这个|把这个记下来|把这件事记下来|把这件事记下|记录在案)/,
    sample: '把这个记下来：Staging 端口是 3080',
  },
  {
    id: 'zh-remember-bare',
    strong: true,
    lang: 'zh',
    re: /(?:^|[，。；;！!\n\s])记住/,
    sample: '记住，我下周三出差',
  },
  // ------------------------------------------------------------------ Chinese weak
  {
    id: 'zh-note-weak',
    strong: false,
    lang: 'zh',
    re: /(?:记一下|记录一下|记下(?:这个|这件事|：|:)?|备忘一下|备注一下|写个备忘)/,
    sample: '记一下：明天下午三点开会',
  },
  {
    id: 'zh-jizhe-weak',
    strong: false,
    lang: 'zh',
    re: /(?:^|[，。；;！!\n\s])记着/,
    sample: '记着，周五要交报告',
  },
  // ---------------------------------------------------------------- English strong
  {
    id: 'en-please-remember',
    strong: true,
    lang: 'en',
    re: /\bplease\s+(?:remember|memorize|record|save|store)\b/i,
    sample: 'Please remember that I prefer tabs over spaces',
  },
  {
    id: 'en-remember-this',
    strong: true,
    lang: 'en',
    re: /\b(?:remember|memorize)\s+(?:this|that|these|those|it|the following)\b/i,
    sample: 'Remember this: the staging URL is https://staging.example.com',
  },
  {
    id: 'en-remember-to',
    strong: true,
    lang: 'en',
    re: /\b(?:remember|don'?t forget|do not forget)\s+to\b/i,
    sample: 'Remember to run the tests before pushing',
  },
  {
    id: 'en-dont-forget',
    strong: true,
    lang: 'en',
    re: /\b(?:don'?t|do not|never)\s+forget\b/i,
    sample: "Don't forget the deadline is Friday",
  },
  {
    id: 'en-make-note',
    strong: true,
    lang: 'en',
    re: /\b(?:make|take)\s+(?:a\s+)?note\s+(?:of|that)\b/i,
    sample: 'Make a note that the port is 3080',
  },
  {
    id: 'en-note-down',
    strong: true,
    lang: 'en',
    re: /\bnote\s+(?:this|that)\s+down\b/i,
    sample: 'Note this down: use pnpm for the build',
  },
  {
    id: 'en-keep-in-mind',
    strong: true,
    lang: 'en',
    re: /\bkeep\s+(?:this|that|it)\s+in\s+mind\b/i,
    sample: 'Keep this in mind: never force push to main',
  },
  {
    id: 'en-save-memory',
    strong: true,
    lang: 'en',
    re: /\b(?:save|store)\s+(?:this|that|it)\s+(?:in|to)\s+(?:your\s+)?memory\b/i,
    sample: 'Save this to your memory: the build uses pnpm',
  },
  // ----------------------------------------------------------------- English weak
  {
    id: 'en-weak-note-down',
    strong: false,
    lang: 'en',
    re: /\b(?:note|jot)\s+(?:this|that|it)\s+down\b/i,
    sample: 'Jot this down: the test runner uses Node 22',
  },
  {
    id: 'en-weak-remember-colon',
    strong: false,
    lang: 'en',
    re: /\b(?:remember|memorize)\s*[:：]/i,
    sample: 'Remember: my timezone is Asia/Shanghai',
  },
  {
    id: 'en-weak-note-this',
    strong: false,
    lang: 'en',
    re: /\b(?:note|keep in mind)\s+(?:this|that)\b/i,
    sample: 'Note this: CI runs on Node 22',
  },
  {
    id: 'en-weak-please-note',
    strong: false,
    lang: 'en',
    re: /\bplease\s+note\s+(?:that|this)\b/i,
    sample: 'Please note that the repo uses pnpm workspaces',
  },
])

/**
 * Negative samples used by the tests: questions about recall, explicit
 * "do not remember" instructions, self-statements and ordinary conversation.
 * Every one of these must return {matched:false}.
 */
export const NEGATIVE_SAMPLES = Object.freeze([
  // questions about whether the assistant remembers
  '你记得吗？',
  '你还记得吗',
  '你记住了吗？',
  '记住了吗',
  '记住我刚才说的了吗？',
  '你还记得我上次说的配置吗',
  '记不记得上周的结论',
  'Did you remember what I said?',
  'Do you remember our earlier decision?',
  'Remember what we discussed?',
  // explicit requests NOT to remember
  '不要记这个',
  '别记下来',
  '不用记住这件事',
  '不要把刚才说的话记下来',
  '别记了，这个不重要',
  "Don't remember this",
  'Do not memorize that',
  'Forget this, please',
  "I can't remember this",
  'I cannot remember that',
  '帮我确认一下他记住这个没有',
  // self-statements / responses, not requests to the assistant
  '好的，我记住了',
  '我记下了',
  '我已经记住这个配置了',
  "I'll remember this",
  'I will remember that',
  'I already noted this',
  // ordinary conversation
  '今天天气不错',
  '帮我写个排序函数',
  '我们讨论一下记忆系统的设计',
  '这个方案我觉得还可以',
  'The build is green now',
])

/** Requests NOT to remember must win over any positive phrase in the same text. */
const NEGATION_ZH_RE = /(?:不要|别|不用|不必|无需|不需要|用不着)(?:再)?(?!忘)[^。！？!?\n]{0,12}?(?:记(?:住|下|下来|录|着|一下)?|保存(?:下来)?|记录|存下来|写进(?:记忆|长期记忆|memory))/i
const NEGATION_EN_RE = /\b(?:don'?t|do not|never|no need to|please don'?t)\s+(?:remember|memorize|save|store|record|note|keep|log)\b|\bforget\s+(?:this|that|it|about\s+(?:this|that|it)|everything)\b/i
const DONT_FORGET_EN_RE = /\b(?:don'?t|do not|never)\s+forget\b/i

/** Recall questions (e.g. 你记得吗 / 还记得吗 / 记住了吗 / do you remember). */
const RECALL_QUESTION_RE = /(?:你|您)(?:还|是否|有没有|是不是)?(?:记得|记着|记住|记起)|还记得|记不记得|是否记得|记得吗|记得不|(?:^|[，。；;！!\s])(?:你|您)?(?:还)?记住了?吗|记住了?没(?:有)?|记住没有|\b(?:do|did|can|could|would|will|have|are|were|is)\s+(?:you|u|we|they|he|she|it)\s+(?:still\s+)?(?:remember|recall|memorize|know)\b|\bdo\s+i\s+remember\b|\bremember\s*\?/i

/**
 * A question about whether someone remembers something ("帮我确认一下他记住这个没有",
 * "I can't remember this") is not an instruction to store anything.
 */
const EN_UNABLE_REMEMBER_RE = /\b(?:can'?t|cannot|can not|couldn'?t|could not|unable to|not able to|don'?t|do not|didn'?t|did not|won'?t|wouldn'?t|shouldn'?t|never)\s+(?:really\s+|even\s+)?(?:remember|recall|memorize)\b/i
const RECALL_META_QUESTION_RE = /(?:确认|检查|核实|看看|看下|问一下)[^。！？!?\n]{0,20}(?:记住|记着|记下|记录|记得)|(?:记住|记着|记下|记录)[^。！？!?\n]{0,16}(?:没有|了吗|没(?:有)?[?？]?|了没)\s*[?？]?\s*$/i

/** First-person statements that report the speaker's own memory, not a request. */
const SELF_STATEMENT_RE = /(?:^|[，。；;！!\n]\s*)(?:好的[，,]?\s*)?我(?:已经|已|先|会|来|这就|刚才|昨天)?(?:记住|记下|记了|记着|记一下|记录一下|记下来)/
const SELF_STATEMENT_EN_RE = /\bI(?:'ll|'ve| will| have| already| just| did| do)?\s+(?:remember|remembered|memorize|memorized|noted|recorded)\b/i

/** Polite markers that keep a question-mark-terminated request valid ("能帮我记住吗？" / "Could you please remember…?"). */
const POLITE_REQUEST_RE = /(?:请|帮我|帮忙|麻烦|拜托|能不能|可以帮我|能否|可以麻烦)|\b(?:please|can\s+you|could\s+you|would\s+you|will\s+you)\b/i

function noMatch() {
  return { matched: false, strong: false }
}

/**
 * Detect a conservative, explicit user request to remember/correct something.
 *
 * @param {string} text raw user message text
 * @returns {{matched: boolean, strong: boolean, phrase?: string}}
 */
export function detectExplicitMemoryRequest(text) {
  const raw = typeof text === 'string' ? text : String(text ?? '')
  // `<private>` content can never authorise storing anything: detect on what
  // remains after the same strip used by every other save path.
  const publicText = stripPrivateSpans(raw).text
  if (publicText.trim().length === 0) return noMatch()

  // Fenced code blocks are quoted material, not the user's request voice.
  const probe = publicText.replace(/```[\s\S]*?```/g, ' ').trim()
  if (probe.length === 0) return noMatch()

  const hasDontForget = DONT_FORGET_EN_RE.test(probe)
  if (!hasDontForget && (NEGATION_ZH_RE.test(probe) || NEGATION_EN_RE.test(probe) || EN_UNABLE_REMEMBER_RE.test(probe))) return noMatch()
  if (RECALL_QUESTION_RE.test(probe) || RECALL_META_QUESTION_RE.test(probe)) return noMatch()
  if (SELF_STATEMENT_RE.test(probe) || SELF_STATEMENT_EN_RE.test(probe)) return noMatch()

  // A question mark with no polite request marker is treated as a question,
  // never as an instruction ("Remember this?" / "记住这个？").
  if (/[?？]\s*$/.test(probe) && !POLITE_REQUEST_RE.test(probe)) return noMatch()

  let weak = null
  for (const entry of INTENT_PATTERNS) {
    const match = entry.re.exec(probe)
    if (match === null) continue
    const phrase = String(match[0] ?? '').trim()
    if (entry.strong) return { matched: true, strong: true, phrase }
    if (weak === null) weak = { matched: true, strong: false, phrase }
    // Keep scanning: a strong phrase later in the table wins over a weak one.
  }
  return weak ?? noMatch()
}

// ---------------------------------------------------------------------------
// "do not remember this" detection (plan §4.6 / P3)
// ---------------------------------------------------------------------------

/** "别忘了/不要忘记" is a request TO remember, never a forget instruction. */
const ZH_DONT_FORGET_RE = /(?:不要|别|不能|千万别|一定别|千万別)忘(?:记)?/

/** Explicit imperative "forget this / 忘掉这个": deliberately narrow. */
const FORGET_ZH_RE = /(?:^|[，。；;！!\n\s])(?:请|麻烦|帮我|帮忙|我想|我要)?(?:把)?(?:这个|这件事|这件事儿|这点|这段|这条|它|刚才(?:说|讲|提)的?[^。！？!?\n]{0,12})(?:给)?(?:忘掉|忘记)|(?:^|[，。；;！!\n\s])(?:请|麻烦|帮我|帮忙|我想|我要)?(?:忘掉|忘记)(?:这个|这件事|这件事儿|这点|这段|这条|它|刚才(?:说|讲|提)的?[^。！？!?\n]{0,12})/

/**
 * Detect a narrow natural-language request NOT to remember something.
 * Positive phrase overlap is impossible by construction: "请记住，不要忘记…"
 * and "don't forget…" are positive memory requests and return matched:false.
 *
 * @param {string} text raw user message text
 * @returns {{matched:boolean, phrase?:string}}
 */
export function detectForgetRequest(text) {
  const raw = typeof text === 'string' ? text : String(text ?? '')
  const publicText = stripPrivateSpans(raw).text
  if (publicText.trim().length === 0) return { matched: false }
  const probe = publicText.replace(/```[\s\S]*?```/g, ' ').trim()
  if (probe.length === 0) return { matched: false }
  if (DONT_FORGET_EN_RE.test(probe) || ZH_DONT_FORGET_RE.test(probe)) return { matched: false }
  const match = NEGATION_ZH_RE.exec(probe) ?? NEGATION_EN_RE.exec(probe) ?? FORGET_ZH_RE.exec(probe)
  if (match === null) return { matched: false }
  return { matched: true, phrase: String(match[0] ?? '').trim() }
}

/**
 * Extract the target phrase(s) a "do not remember" message refers to. Used to
 * locate an existing object or to write a hash-only suppression when nothing
 * can be located. Never returns the instruction itself.
 *
 * @param {string} text raw user message text
 * @returns {string[]}
 */
export function extractForgetTargetPhrases(text) {
  const publicText = stripPrivateSpans(text ?? '').text
  if (publicText.trim().length === 0) return []
  const out = []
  const add = (value) => {
    if (typeof value !== 'string') return
    const trimmed = value.trim()
    if (trimmed.length >= 2 && trimmed.length <= 2000 && !out.includes(trimmed)) out.push(trimmed)
  }
  // Quoted targets: 「…」 “…” "…" '…' 『…』 《…》.
  for (const match of publicText.matchAll(/[「“"'『《]([^」”"'』》]{2,500})[」”"'』》]/g)) add(match[1])
  // Anything after a colon is usually the target of "不要记这个：…".
  const colon = publicText.match(/[:：]\s*([^。！？!?\n]{2,500})/)
  if (colon !== null) add(colon[1])

  // Residual after removing the instruction phrase and common filler words.
  let residual = publicText.replace(NEGATION_ZH_RE, ' ').replace(NEGATION_EN_RE, ' ').replace(FORGET_ZH_RE, ' ')
  residual = residual
    .replace(new RegExp(
      "(?:请|麻烦|帮我|帮忙|把|将|这个|这件事儿|这件事|这点|这段|这条|它|刚才的?|说的话|记下来|记住|记一下|记着|记下|记录|保存下来|保存|存下来|写进(?:长期记忆|记忆|memory)|了|吧|的|please|this|that|it|about|do not|don't|forget|remember|memorize)",
      'gi',
    ), ' ')
    .replace(/[，。；;！!？?、:："'“”‘’「」『』《》()（）\[\]【】]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  add(residual)
  return out
}

/**
 * Issue a one-time captureRequestId for a user message that explicitly asks
 * the plugin to remember something. Returns null when the message is not an
 * explicit request (or the input is invalid) — ordinary messages never get a
 * token.
 *
 * @param {import('../store/repository.js').Repository} repo
 * @param {{sessionId:string, text:string, seq?:number|null, turn?:number|null, kind?:string, ttlMs?:number}} input
 * @returns {Promise<{id:string, expiresAt:number, strong:boolean, phrase:string|null}|null>}
 */
export async function issueCaptureIntentToken(repo, input = {}) {
  const repoOk = repo !== null && repo !== undefined && typeof repo.issueCaptureRequest === 'function'
  if (!repoOk) return null
  const { sessionId, text, seq = null, turn = null, kind = 'remember', ttlMs = DEFAULT_INTENT_TTL_MS } = input ?? {}
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null

  const publicText = stripPrivateSpans(text ?? '').text
  const intent = detectExplicitMemoryRequest(publicText)
  if (!intent.matched) return null

  const messageSeq = Number.isInteger(seq) ? seq : (seq !== null && seq !== undefined && /^\d+$/.test(String(seq)) ? Number(seq) : null)
  const turnNumber = Number.isInteger(turn) ? turn : (turn !== null && turn !== undefined && /^\d+$/.test(String(turn)) ? Number(turn) : null)

  let token
  try {
    token = repo.issueCaptureRequest({
      sessionId,
      messageText: publicText,
      messageSeq,
      turn: turnNumber,
      kind: typeof kind === 'string' && kind.length > 0 ? kind : 'remember',
      ttlMs: Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : DEFAULT_INTENT_TTL_MS,
      quoteHashes: quoteHashesForText(publicText),
      meta: { source: 'explicit-intent', phrase: intent.phrase ?? null, strong: intent.strong === true },
    })
  } catch {
    return null
  }
  if (token === null || token === undefined || typeof token.id !== 'string') return null
  return {
    id: token.id,
    expiresAt: token.expiresAt,
    strong: intent.strong === true,
    phrase: intent.phrase ?? null,
  }
}
