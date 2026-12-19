/**
 * dsh-continual-habbit — L1: cross-session continuity digest.
 *
 * At the start of every new session, inject a short digest of this workspace's
 * most recent session activity. The digest is derived deterministically from the
 * session log:
 *   - ranked by the time of the last HUMAN user message (not by file mtime,
 *     not by session creation time, not by keyword match)
 *   - consumes no model tokens beyond the injected text, no LLM, no embeddings
 *
 * It exists because "上次 / 继续 / 上次那版" is a TEMPORAL reference: full-text
 * search cannot resolve it (the target session need not contain the words
 * "上次"), and filesystem mtimes mislead when the last work produced no files.
 * See README.md for the user-facing overview.
 */
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { observeWorkspace, runL2Command } from './l2.js'

export const name = 'dsh-continual-habbit'
export const inject = ['commands']

/** Tunables (edit here; the row carries no validated Config). */
export const DEFAULTS = {
  /** How many sessions appear in the digest (1 detail + N-1 earlier titles). */
  listCount: 4,
  maxUserChars: 260,
  /** Cap for the last answer shown in the digest; longer answers keep head + tail with an omission marker. */
  maxAssistantChars: 1000,
  /** Hard budget for the whole digest computation; on timeout the session starts without it. */
  timeoutMs: 3000,
  /** Receipt/debug root; undefined => $DSH_HOME/continuity (or ~/.dsh/continuity). */
  dataDir: undefined,
  /** Write a per-session JSON receipt for injected/recovered/delivered/failed digests. */
  receipts: true,
  /** Append sanitized JSONL diagnostics to <dataDir>/debug/continuity.jsonl. */
  debug: false,
  /** L2 workspace rules: repeated (>=3 human messages) or explicitly registered; set enabled=false to disable. */
  l2: {
    enabled: true,
    tokenBudget: 600,
    minRepeatsForAuto: 3,
    maxTextChars: 180,
    /** Lifecycle: score half-life; inactive -> dormant; dormant -> forgotten. */
    halfLifeDays: 30,
    dormantAfterDays: 45,
    forgetAfterDays: 90,
    candidateExpireDays: 90,
    compressedDormantAfterDays: 30,
    humanFirstDays: 1,
    humanRepeatDays: 0.5,
    modelUseDays: 0.1,
    correctionPenalty: 0.25,
    modelEventLimit: 100,
    /** Offline semantic conflict review: uses the current agent/default model via ctx.llm. */
    semanticReview: true,
    semanticMaxPairs: 6,
    semanticBatchSize: 2,
    semanticMinConfidence: 0.6,
    semanticMaxTokens: 2048,
    /** Optional explicit route override; default resolves the current agent/default model. */
    semanticModel: undefined,
  },
}

const REMINDER_CLOSE = '</system-reminder>'
const REMINDER_CLOSE_ESCAPED = '<\\/system-reminder>'

function pad2(n) {
  return String(n).padStart(2, '0')
}

/** Local wall-clock `YYYY-MM-DD HH:mm` (host timezone). */
export function formatLocal(ms) {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/** Coarse relative age for the digest header. */
export function formatAge(ms, now = Date.now()) {
  const minutes = Math.floor(Math.max(0, now - ms) / 60000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.floor(hours / 24)} 天前`
}

/** Compare workspace paths robustly on Windows (case/slash/trailing-separator insensitive). */
export function normalizeCwd(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return undefined
  let p = cwd.trim().replace(/[\\/]+$/g, '')
  if (p === '') return undefined
  if (process.platform === 'win32') p = p.replace(/\//g, '\\').toLowerCase()
  return p
}

function textOf(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
      parts.push(block.text)
    }
  }
  return parts.join('\n').trim()
}

/** Model-facing text of a message whose content blocks carry text. */
export function extractMessageText(message) {
  return textOf(message?.content)
}

/** Human user message text; image-only prompts collapse to a marker. */
export function humanText(message) {
  const text = extractMessageText(message)
  if (text !== '') return text
  const content = Array.isArray(message?.content) ? message.content : []
  if (content.some(block => block && (block.type === 'image' || block.type === 'file'))) return '[图片/附件]'
  return ''
}

/** Collapse whitespace and bound length. */
export function compact(value, max) {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  return `${flat.slice(0, Math.max(0, max - 1))}…`
}

/**
 * Bound a long answer without losing its ending. Answers in this workflow are
 * conclusion-first and often carry the real status / next step at the end; a
 * plain prefix cut can make finished work look pending. Over-budget answers
 * keep the head and tail and say how many chars were omitted, instead of
 * silently ending mid-sentence.
 */
export function excerptAnswer(value, max = DEFAULTS.maxAssistantChars) {
  const text = String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  const limit = Number.isFinite(max) ? Math.max(1, Math.floor(max)) : DEFAULTS.maxAssistantChars
  if (text.length <= limit) return text
  if (limit < 160) return `${text.slice(0, Math.max(0, limit - 1))}…`
  const marker = omitted => `\n…（中段省略 ${omitted} 字，完整回答见原会话；不要把省略部分当成「待决」）…\n`
  const contentBudget = Math.max(40, limit - marker(text.length).length)
  const headBudget = Math.floor(contentBudget * 0.55)
  const tailBudget = contentBudget - headBudget
  const breaks = new Set(['\n', '。', '！', '？', '；', '.', '!', '?', ';'])
  let headEnd = headBudget
  for (let i = headBudget; i > Math.floor(headBudget * 0.4); i--) {
    if (breaks.has(text[i - 1])) { headEnd = i; break }
  }
  let tailStart = Math.max(0, text.length - tailBudget)
  for (let i = tailStart; i < Math.min(text.length, tailStart + Math.floor(tailBudget * 0.6)); i++) {
    if (breaks.has(text[i])) { tailStart = i + 1; break }
  }
  const head = text.slice(0, headEnd).trimEnd()
  const tail = text.slice(tailStart).trimStart()
  const omitted = Math.max(0, text.length - head.length - tail.length)
  return `${head}${marker(omitted)}${tail}`
}

function escapeReminder(value) {
  return String(value ?? '').replaceAll(REMINDER_CLOSE, REMINDER_CLOSE_ESCAPED)
}

/** Keep only well-formed candidates with a real exchange (at least one assistant turn). */
export function rankSessions(metas) {
  return metas
    .filter(meta => meta && meta.hasAssistant === true && Number.isFinite(meta.activity))
    .sort((a, b) => b.activity - a.activity || String(a.sessionId).localeCompare(String(b.sessionId)))
}

/**
 * Build the injected text. `recent` is the top-ranked session with its last
 * human question and last answer; `earlier` are older session activities.
 */
export function buildDigestText({ recent, earlier = [], hasHandoff = false, now = Date.now() }) {
  if (!recent || !Number.isFinite(recent.activity)) return undefined
  const lines = []
  lines.push('<system-reminder>')
  lines.push('[continuity] 本工作区最近会话（自动注入；按「最后一条人类消息时间」排序，不按文件修改时间、不按会话创建时间）。')
  lines.push('')
  lines.push(`最近一次（${formatLocal(recent.activity)}，${formatAge(recent.activity, now)}）`)
  lines.push(`- 标题：${recent.title ? `《${escapeReminder(recent.title)}》` : '（无标题）'}（${recent.sessionId}）`)
  if (recent.lastUserText) lines.push(`- 你最后问：「${escapeReminder(recent.lastUserText)}」`)
  if (recent.lastAssistantText) lines.push(`- 最后回答（节选）：${escapeReminder(recent.lastAssistantText)}`)
  if (earlier.length > 0) {
    lines.push('')
    lines.push('更早的会话（按活动时间倒序）')
    for (const item of earlier) {
      lines.push(`- ${formatLocal(item.activity)} ${item.title ? `《${escapeReminder(item.title)}》` : '（无标题）'}`)
    }
  }
  lines.push('')
  lines.push(
    '使用说明：\n'
    + '1) 用户说「上次 / 继续 / 刚才 / 上次那版」且没有具体关键词时，默认指上面「最近一次」；若摘要已能回答，直接用摘要作答，不要再 glob / 读 HANDOFF / 调 session_search。本摘要里的会话 id 可直接当来源引用。\n'
    + '2) 用户给了明确名称、术语、项目或主题（关键词）时，不要默认「最近一次」：先用 session_search / session_event_search 按关键词在本 workspace 搜（混合问题「上次那个 X」先关键词过滤、再按时间就近）；有匹配就用匹配会话，无匹配再回退「最近一次」并说明不确定。纯 L1 未启用会话搜索工具时，用「更早的会话」标题判断，或直接说明无法定位。\n'
    + '3) 摘要不够、与问题无关、或用户要细节/证据时，再查 session_event_search / session_event_read（同一 workspace 才可读）。若「最后回答（节选）」里有「中段省略」，原回答更长、这里只展示首尾；不要把省略部分当成「还没做 / 待决」，需要完整内容再读原会话。若用户给了具体名字或主题，以用户说的为准。'
    + (hasHandoff ? '本工作区根目录有 HANDOFF.md——它的「当前状态」优先于本摘要。' : '')
  )
  lines.push('</system-reminder>')
  return lines.join('\n')
}

/**
 * Ranking signals of one session. Only a human user/message (source.kind ===
 * 'user') advances user activity; injected records (time-context / runtime-context /
 * agent-instructions / continuity / subagent-settled / agent-message) must not
 * make an old session look recent.
 */
export function sessionActivity(events) {
  let lastHumanTime
  let lastAssistantTime
  let hasAssistant = false
  for (const event of events ?? []) {
    if (!event) continue
    if (event.type === 'user/message') {
      if (event.data?.source?.kind === 'user' && Number.isFinite(event.time)) lastHumanTime = event.time
    } else if (event.type === 'assistant/message') {
      hasAssistant = true
      if (Number.isFinite(event.time)) lastAssistantTime = event.time
    }
  }
  return { lastHumanTime, lastAssistantTime, hasAssistant }
}

/**
 * The session event shape is large; only these fields are read.
 * @returns {{activity: number, sessionId: string, title: string|undefined, lastUserText: string, lastAssistantText: string}|undefined}
 */
export function summarizeSession({ sessionId, title, events }) {
  if (!Array.isArray(events) || events.length === 0) return undefined
  let userEvent
  let assistantEvent
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (!event) continue
    if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
      userEvent = event
      break
    }
  }
  const userSeq = userEvent?.seq
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (!event || event.type !== 'assistant/message') continue
    const text = textOf(event.data?.message?.content)
    if (text === '') continue
    if (userSeq === undefined || (typeof event.seq === 'number' && event.seq > userSeq)) {
      assistantEvent = event
      break
    }
  }
  const lastUserText = userEvent ? humanText(userEvent.data) : ''
  if (!userEvent && !assistantEvent) return undefined
  const activity = userEvent?.time ?? assistantEvent.time
  // Borrowed rules only: human text (source.kind === 'user') and the last
  // non-empty assistant text after it; no full evidence projection. Tool
  // names/status, compaction summaries and plugin context stay in the raw
  // session log and are fetched on demand with session_event_read.
  return {
    sessionId,
    title,
    activity,
    lastUserText,
    lastAssistantText: assistantEvent ? textOf(assistantEvent.data?.message?.content) : '',
  }
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

function createDigestMessage(text) {
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'continuity', form: 'digest' },
  })
}

function withTimeout(promise, ms) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`digest timeout after ${ms}ms`)), ms)
    if (typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

async function mapLimit(items, limit, worker) {
  const results = []
  let index = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = index++
      try {
        results.push(await worker(items[current], current))
      } catch {
        // Skip one bad session; never fail the digest for it.
      }
    }
  })
  await Promise.all(runners)
  return results
}

/** Last `session/title` text in a raw event log (titles are optional). */
export function titleFromEvents(events) {
  for (let i = (events?.length ?? 0) - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type !== 'session/title') continue
    const title = event.data?.title
    if (typeof title === 'string' && title.trim() !== '') return title
  }
  return undefined
}

/**
 * Backend-neutral session source: prefer the official SessionPersistence
 * service (list/open read handle), fall back to sessionQuery for hosts that
 * expose only the search service. Both return { header } records and full
 * events; read() also carries inheritedEventCount when the host exposes it so
 * fork/rewind branches can be reduced to their own events. The digest never
 * uses the data-less listEvents records.
 */
export function createSessionSource(ctx) {
  if (typeof ctx?.get !== 'function') return undefined
  const persistence = ctx.get('sessionPersistence')
  if (persistence && typeof persistence.list === 'function' && typeof persistence.open === 'function') {
    return {
      kind: 'sessionPersistence',
      async list(signal) {
        return persistence.list(signal === undefined ? undefined : { signal })
      },
      async read(sessionId, signal) {
        const options = signal === undefined ? undefined : { signal }
        const handle = await persistence.open(sessionId, 'read', options)
        try {
          const result = await handle.read(0, undefined, options)
          const inheritedEventCount = handle.inheritedEventCount
          return {
            events: result?.events ?? [],
            inheritedEventCount: Number.isInteger(inheritedEventCount) ? inheritedEventCount : undefined,
          }
        } finally {
          await handle.close()
        }
      },
    }
  }
  const sessionQuery = ctx.get('sessionQuery')
  if (sessionQuery && typeof sessionQuery.listSessions === 'function' && typeof sessionQuery.readSession === 'function') {
    return {
      kind: 'sessionQuery',
      async list(signal) {
        return sessionQuery.listSessions(signal)
      },
      async read(sessionId) {
        const snapshot = await sessionQuery.readSession(sessionId)
        const inheritedEventCount = snapshot?.inheritedEventCount
        return {
          events: snapshot?.events ?? [],
          inheritedEventCount: Number.isInteger(inheritedEventCount) ? inheritedEventCount : undefined,
        }
      },
    }
  }
  return undefined
}

/**
 * Return the events a session owns, excluding a fork/rewind child's copied
 * inherited prefix. DSH stores the exact cut as `inheritedEventCount` on the
 * persistence handle / sessionQuery snapshot (seq >= cut belongs to the child).
 * A seeded session whose cut is unavailable fails closed instead of risking
 * duplicated parent history. Unseeded sessions keep the full log.
 */
export function ownSessionEvents(header, snapshot) {
  const events = Array.isArray(snapshot?.events) ? snapshot.events : []
  const inherited = Number.isInteger(snapshot?.inheritedEventCount) ? snapshot.inheritedEventCount : undefined
  const cut = header?.isSeeded === true ? inherited : (inherited && inherited > 0 ? inherited : 0)
  if (header?.isSeeded === true && cut === undefined) return undefined
  if (!cut) return events
  return events.filter(event => Number.isInteger(event?.seq) && event.seq >= cut)
}

/** Optional archived-Session ids from the DSH Workspace registry. */
function archivedSessionIds(ctx) {
  try {
    const ids = ctx?.get?.('workspaceRegistry')?.archivedSessionIds
    return new Set(Array.isArray(ids) ? ids.map(String) : [])
  } catch {
    return new Set()
  }
}

/**
 * Collect the digest text and receipt metadata for one new session.
 * @param {object} options - backend-neutral session source, cwd, current session id, config, optional archived ids/signal.
 * @returns {Promise<{text: string, meta: object}|undefined>}
 */
export async function collectDigest({ source, cwd, cwdRaw, currentId, cfg, archivedIds = new Set(), signal }) {
  const records = await source.list(signal)
  const candidates = []
  for (const record of records) {
    const header = record?.header
    if (!header || String(header.id) === currentId) continue
    if (normalizeCwd(header.cwd) !== cwd) continue
    // subagent/side are not ordinary workspace sessions; rewind children are
    // listed and used like ordinary sessions, and ordinary fork children must
    // be judged by their OWN events below instead of being dropped wholesale.
    if ((header.origin !== undefined && header.origin !== 'rewind') || (header.delegationDepth ?? 0) > 0) continue
    if (archivedIds.has(String(header.id))) continue
    if (record.formatStatus === 'migration-required') continue
    candidates.push(record)
  }
  if (candidates.length === 0) return undefined

  const metas = []
  await mapLimit(candidates, 6, async (record) => {
    const sessionId = String(record.header.id)
    // The source must return full raw events; the lightweight listEvents records
    // have no data.source and cannot rank human messages.
    const snapshot = await source.read(sessionId)
    const ownEvents = ownSessionEvents(record.header, snapshot)
    if (ownEvents === undefined) return
    const { lastHumanTime, lastAssistantTime, hasAssistant } = sessionActivity(ownEvents)
    if (!hasAssistant) return
    // A seeded branch with no human message of its own only replays inherited
    // history; skip it so a fork/rewind copy never duplicates its parent.
    if (record.header.isSeeded === true && !Number.isFinite(lastHumanTime)) return
    const activity = lastHumanTime ?? lastAssistantTime
    if (!Number.isFinite(activity)) return
    const title = titleFromEvents(ownEvents) ?? titleFromEvents(snapshot?.events ?? [])
    metas.push({ sessionId, activity, hasAssistant, title, header: record.header })
  })
  if (metas.length === 0) return undefined

  const ranked = rankSessions(metas)
  if (ranked.length === 0) return undefined
  const top = ranked.slice(0, Math.max(1, cfg.listCount))

  const first = top[0]
  let recent
  try {
    const snapshot = await source.read(first.sessionId)
    const events = ownSessionEvents(first.header, snapshot)
    const summary = events === undefined
      ? undefined
      : summarizeSession({
          sessionId: first.sessionId,
          title: first.title ?? titleFromEvents(events) ?? titleFromEvents(snapshot?.events ?? []),
          events,
        })
    if (summary) {
      recent = {
        sessionId: summary.sessionId,
        title: summary.title,
        activity: first.activity,
        lastUserText: compact(escapeReminder(summary.lastUserText), cfg.maxUserChars),
        lastAssistantText: excerptAnswer(escapeReminder(summary.lastAssistantText), cfg.maxAssistantChars),
      }
    }
  } catch {
    // Unreadable top session: fail closed (no digest) rather than guess.
  }
  if (!recent) return undefined

  const earlier = top.slice(1).map(entry => ({ sessionId: entry.sessionId, activity: entry.activity, title: entry.title }))
  const hasHandoff = existsSync(join(cwdRaw, 'HANDOFF.md'))
  const text = buildDigestText({ recent, earlier, hasHandoff, now: Date.now() })
  if (!text) return undefined
  return {
    text,
    meta: {
      recent: { sessionId: first.sessionId, title: recent.title, activity: first.activity },
      earlier: earlier.map(item => ({ sessionId: item.sessionId, title: item.title, activity: item.activity })),
      chars: text.length,
    },
  }
}

/**
 * DSH 0.3 exposes Session.readEvents() (async) as the supported log read;
 * older hosts only had the synchronous snapshotEvents(). Support both so a
 * bundle can cover both release lines.
 */
export async function readLiveHistory(session) {
  if (typeof session?.readEvents === 'function') return await session.readEvents()
  if (typeof session?.snapshotEvents === 'function') return session.snapshotEvents()
  throw new Error('session history API unavailable')
}

/** True when this session's history already contains a continuity digest. */
export function hasContinuityDigest(events) {
  return (events ?? []).some(event =>
    event?.type === 'user/message' && event.data?.source?.kind === 'continuity'
  )
}

/**
 * Decide whether a lifecycle needs a digest.
 * - startup: the session is new and empty, so always try.
 * - resume: only when history has no continuity digest. This recovers a digest
 *   that was queued in the ephemeral next-step inbox and lost across a host
 *   restart (the injected context is not persisted until a turn consumes it).
 * - clear / compact: left alone for now.
 */
export function shouldInjectDigest({ source, events = [] }) {
  if (source === 'startup') return true
  if (source !== 'resume') return false
  return !hasContinuityDigest(events)
}

function continuityRoot(cfg) {
  const configured = typeof cfg.dataDir === 'string' ? cfg.dataDir.trim() : ''
  if (configured !== '') return configured
  const dshHome = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
  return join(dshHome, 'continuity')
}

function receiptFile(root, sessionId) {
  const safeId = String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_')
  return join(root, 'receipts', `${safeId}.json`)
}

function readReceiptFile(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && parsed.version === 1 && Array.isArray(parsed.attempts) ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Publish one receipt with staging-file + rename; a crash cannot leave a half JSON file. */
function writeReceiptFile(file, value) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(temporary, file)
  } catch (error) {
    try { rmSync(temporary, { force: true }) } catch { /* ignore cleanup failure */ }
    throw error
  }
}

function debugEvent(cfg, event, ctx) {
  if (!cfg.debug) return
  try {
    const directory = join(continuityRoot(cfg), 'debug')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    appendFileSync(join(directory, 'continuity.jsonl'), `${JSON.stringify({ time: new Date().toISOString(), ...event })}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
  } catch (error) {
    try { ctx?.logger?.warn?.(`dsh-continual-habbit: debug write failed: ${error?.message ?? error}`) } catch { /* ignore logger failures */ }
  }
}

/**
 * Persist a mini receipt. It deliberately stores only session ids, titles,
 * activity timestamps and digest hash/length — never the digest body. A failed
 * write is logged and never breaks session creation or injection.
 */
function recordReceipt(cfg, sessionId, attempt, ctx) {
  const receiptRoot = continuityRoot(cfg)
  if (cfg.receipts) {
    try {
      const file = receiptFile(receiptRoot, sessionId)
      const existing = readReceiptFile(file)
      const last = existing?.attempts?.at(-1)
      if (last?.state === attempt.state && last?.source === attempt.source && last?.reason === attempt.reason) {
        // The same observable outcome was already recorded; keep the receipt stable.
      } else {
        const now = Date.now()
        const receipt = existing ?? { version: 1, sessionId, createdAt: now, attempts: [] }
        receipt.updatedAt = now
        receipt.state = attempt.state
        receipt.source = attempt.source
        if (attempt.digest !== undefined) receipt.digest = attempt.digest
        receipt.attempts = [...(receipt.attempts ?? []), { time: now, ...attempt }].slice(-20)
        writeReceiptFile(file, receipt)
      }
    } catch (error) {
      try { ctx?.logger?.warn?.(`dsh-continual-habbit: receipt write failed for ${sessionId}: ${error?.stack ?? error}`) } catch { /* ignore logger failures */ }
    }
  }
  debugEvent(cfg, { stage: 'receipt', sessionId, state: attempt.state, source: attempt.source, reason: attempt.reason }, ctx)
}

function digestReceipt(result) {
  return {
    sha256: createHash('sha256').update(result.text).digest('hex'),
    chars: result.text.length,
    recentSessionId: result.meta?.recent?.sessionId,
    recentTitle: result.meta?.recent?.title,
    recentActivity: result.meta?.recent?.activity,
    earlier: result.meta?.earlier ?? [],
  }
}

/**
 * Cordis plugin entry. Never throws into agent creation: any digest failure is
 * logged and the session starts normally without it.
 */
function resolveCurrentModelSelection(ctx, cfg, agent) {
  const configured = cfg?.l2?.semanticModel
  if (configured && typeof configured === 'object' && configured.provider && configured.model) {
    return { provider: configured.provider, model: configured.model }
  }
  try {
    const current = agent?.model?.current?.()
    if (current?.provider && current?.model) return { provider: current.provider, model: current.model }
  } catch { /* ignore */ }
  try {
    const service = ctx.get?.('agentDefaultModel') ?? ctx.agentDefaultModel
    const selection = service?.currentSelection?.()
    if (selection?.provider && selection?.model) return { provider: selection.provider, model: selection.model }
  } catch { /* ignore */ }
  return null
}

/** Use the current DSH model route for offline semantic conflict review; no separate provider/key. */
function createSemanticReviewer(ctx, cfg, agent) {
  const llm = ctx.get?.('llm') ?? ctx.llm
  if (!llm || typeof llm.stream !== 'function') return undefined
  return {
    async review(prompt) {
      const selection = resolveCurrentModelSelection(ctx, cfg, agent)
      if (!selection) throw new Error('当前没有可用的模型选择（provider/model）')
      let text = ''
      for await (const chunk of llm.stream({
        provider: selection.provider,
        model: selection.model,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        maxTokens: Number.isFinite(cfg?.l2?.semanticMaxTokens) ? cfg.l2.semanticMaxTokens : 2048,
        temperature: 0,
      })) {
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      }
      return { text, provider: selection.provider, model: selection.model }
    },
  }
}
function registerL2Command(ctx, cfg) {
  if (!ctx?.commands || typeof ctx.commands.register !== 'function') return
  const handler = async (invocation) => {
    try {
      const header = invocation?.agent?.session?.header ?? invocation?.session?.header
      const workspace = normalizeCwd(header?.cwd)
      if (!workspace) return { kind: 'error', text: 'L2 command: cannot resolve the current workspace path.' }
      return await runL2Command({
        workspace,
        dataDir: cfg.dataDir,
        rawInput: invocation?.rawInput ?? '',
        options: { ...(cfg.l2 && typeof cfg.l2 === 'object' ? cfg.l2 : {}) },
        tokenBudget: cfg.l2?.tokenBudget,
        semanticReviewer: createSemanticReviewer(ctx, cfg, invocation?.agent),
      })
    } catch (error) {
      return { kind: 'error', text: 'L2 command failed: ' + (error?.message ?? String(error)) }
    }
  }
  const register = () => ctx.commands.register({
    definitionId: 'dsh-continual-habbit-l2',
    name: 'l2',
    description: 'Review L2 rules and conflicts (non-blocking)',
    input: { hint: '[list|approve <id>|reject <id>|register <text>|hit <id>|correct <id>|conflicts|lifecycle|help]' },
    handler,
  })
  try {
    if (typeof ctx.effect === 'function') {
      ctx.effect(function* () {
        yield async () => {}
        yield register()
      }, 'dsh-continual-habbit-l2-command')
    } else {
      const dispose = register()
      if (typeof dispose === 'function' && typeof ctx.on === 'function') ctx.on('dispose', dispose)
    }
  } catch (error) {
    try { ctx.logger?.warn?.(`dsh-continual-habbit: /l2 command registration failed: ${error?.stack ?? error}`) } catch { /* ignore */ }
  }
}
export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config && typeof config === 'object' ? config : {}) }
  const injected = new Set()
  registerL2Command(ctx, cfg)

  ctx.on('agent/disposed', (payload) => {
    try {
      injected.delete(String(payload?.agent?.id))
    } catch {
      // ignore
    }
  })

  ctx.on('agent/created', async (payload) => {
    let source
    let sessionId
    try {
      source = payload?.source
      if (source !== 'startup' && source !== 'resume') return
      const agent = payload.agent
      sessionId = String(agent?.id)
      if (!agent || injected.has(sessionId)) return

      let existingEvents
      if (source === 'resume') {
        // A restored session may already have the digest in its durable history
        // (then do not duplicate it), or may have lost a pending inbox injection
        // across a restart (then backfill it before the first queued message runs).
        try {
          existingEvents = await readLiveHistory(agent.session)
        } catch (error) {
          recordReceipt(cfg, sessionId, { source, state: 'failed', reason: `history-read: ${error?.message ?? error}` }, ctx)
          try {
            ctx.logger?.warn?.(`dsh-continual-habbit: cannot inspect history for ${sessionId}: ${error?.stack ?? error}`)
          } catch {
            // ignore logger failures
          }
          return
        }
      }
      if (!shouldInjectDigest({ source, events: existingEvents })) {
        recordReceipt(cfg, sessionId, { source, state: 'delivered', reason: 'history-has-digest' }, ctx)
        return
      }

      const sessionSource = createSessionSource(ctx)
      if (!sessionSource) {
        recordReceipt(cfg, sessionId, { source, state: 'failed', reason: 'no-session-source' }, ctx)
        return
      }

      const header = agent.session?.header
      const cwd = normalizeCwd(header?.cwd)
      if (!cwd) {
        recordReceipt(cfg, sessionId, { source, state: 'failed', reason: 'missing-cwd' }, ctx)
        return
      }

      // L2 runs in the background and never blocks or fails session creation. It
      // scans prior sessions of this workspace: repeated directives become
      // workspace rules in AGENTS.md (next session sees them), single directives
      // stay candidates for 'node l2-review.mjs'. See l2.js / DESIGN.md.
      if (source === 'startup' && cfg.l2?.enabled !== false && existsSync(header.cwd)) {
        try {
          observeWorkspace({
            source: sessionSource,
            cwdRaw: header.cwd,
            currentId: sessionId,
            archivedIds: archivedSessionIds(ctx),
            dataDir: cfg.dataDir,
            options: cfg.l2,
            semanticReviewer: cfg.l2?.semanticReview !== false ? createSemanticReviewer(ctx, cfg, agent) : undefined,
          }).then((info) => {
            if (info && (info.added?.length || info.promoted?.length || info.changed)) {
              debugEvent(cfg, {
                stage: 'l2',
                sessionId,
                scanned: info.scanned,
                added: info.added,
                promoted: info.promoted,
                active: info.active,
                agentsFile: info.agentsFile,
                semantic: info.semantic,
              }, ctx)
              try {
                ctx.logger?.info?.('dsh-continual-habbit: L2 scanned ' + (info.scanned ?? 0) + ' sessions; added ' + (info.added?.length ?? 0) + ', promoted ' + (info.promoted?.length ?? 0))
              } catch { /* ignore logger failures */ }
            }
          }).catch((error) => {
            debugEvent(cfg, { stage: 'l2-failure', sessionId, error: { name: error?.name, message: error?.message } }, ctx)
            try {
              ctx.logger?.warn?.('dsh-continual-habbit: L2 observation failed for ' + sessionId + ': ' + (error?.stack ?? error))
            } catch { /* ignore logger failures */ }
          })
        } catch (error) {
          debugEvent(cfg, { stage: 'l2-failure', sessionId, error: { name: error?.name, message: error?.message } }, ctx)
        }
      }

      const result = await withTimeout(
        collectDigest({
          source: sessionSource,
          cwd,
          cwdRaw: header.cwd,
          currentId: sessionId,
          cfg,
          archivedIds: archivedSessionIds(ctx),
          signal: payload.signal,
        }),
        cfg.timeoutMs,
      )
      if (!result?.text) {
        debugEvent(cfg, { stage: 'skip', sessionId, source, reason: 'no-candidates' }, ctx)
        return
      }

      const digest = digestReceipt(result)
      injected.add(sessionId)
      agent.inject(createDigestMessage(result.text))
      recordReceipt(cfg, sessionId, {
        source,
        state: source === 'resume' ? 'recovered' : 'injected',
        reason: source === 'resume' ? 'resume-missing-digest' : 'startup',
        digest,
      }, ctx)
      try {
        ctx.logger?.info?.(`dsh-continual-habbit: injected ${result.text.length}-char digest for ${sessionId} via ${sessionSource.kind}`)
      } catch {
        // ignore logger failures
      }
    } catch (error) {
      if (sessionId !== undefined && (source === 'startup' || source === 'resume')) {
        recordReceipt(cfg, sessionId, {
          source,
          state: 'failed',
          reason: `${error?.name ?? 'Error'}: ${error?.message ?? String(error)}`,
        }, ctx)
        debugEvent(cfg, {
          stage: 'failure',
          sessionId,
          source,
          error: { name: error?.name, message: error?.message },
        }, ctx)
      }
      try {
        ctx.logger?.warn?.(`dsh-continual-habbit: digest skipped for ${payload?.agent?.id ?? '?'}: ${error?.stack ?? error}`)
      } catch {
        // ignore
      }
    }
  })
}
