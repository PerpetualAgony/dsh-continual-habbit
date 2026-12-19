/**
 * dsh-continual-habbit - L2 workspace rule layer (host-only, deterministic).
 *
 * - candidates come only from human user/message text in the same workspace;
 * - a directive sent >= minRepeatsForAuto (default 3) times by the human in
 *   this workspace becomes an active workspace rule automatically, whether
 *   those 3 messages are in one session or across several sessions; explicit
 *   registration (approveRule/addManualRule) bypasses it;
 * - a chat message starting with "记住：" / "登记为规则：" is explicit
 *   registration and becomes active immediately (prefix is stripped);
 * - any other directive below the threshold becomes a candidate for human
 *   review (l2-review.mjs);
 * - rules and evidence live under $DSH_HOME/continuity/rules/;
 * - no LLM, no embedding, no network.
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const L2_DEFAULTS = {
  enabled: true,
  tokenBudget: 600,
  minRepeatsForAuto: 3,
  maxTextChars: 180,
  maxEvidence: 50,
  autoPromote: true,
  /** Lifecycle: recency half-life, inactivity -> dormant, dormant -> forgotten. */
  halfLifeDays: 30,
  dormantAfterDays: 45,
  forgetAfterDays: 90,
  candidateExpireDays: 90,
  compressedDormantAfterDays: 30,
  /** Scoring weights (in effective days). */
  humanFirstDays: 1,
  humanRepeatDays: 0.5,
  modelUseDays: 0.1,
  correctionPenalty: 0.25,
  historyLimit: 50,
  modelEventLimit: 100,
  /** Offline semantic conflict review using the current DSH model route. */
  semanticReview: true,
  semanticMaxPairs: 6,
  semanticBatchSize: 2,
  semanticMinShared: 1,
  semanticMinConfidence: 0.6,
  semanticMaxTokens: 2048,
  semanticReviewLimit: 100,
  /** Deterministic lexical conflict detection thresholds. */
  conflictSharedMin: 2,
  conflictJaccard: 0.4,
  conflictNegationOverlap: 0.5,
  conflictNearOverlap: 0.6,
  dataDir: undefined,
}

const DAY_MS = 24 * 60 * 60 * 1000

export const RULES_START = '<!-- continuity:rules:start -->'
export const RULES_END = '<!-- continuity:rules:end -->'
const RULES_HEADING = '## Workspace rules (managed by dsh-continual-habbit)'

const DIRECTIVE_RE = /以后|今后|下次|每次|一律|默认|记住|记得|不要再|别再|不要|不能|不许|必须|务必|应该|优先|先从|先给|先写|先做|别用|别写|别把|统一|永远|总是|always|never|must|should|remember|from now on|don't|do not/i
const EPHEMERAL_RE = /这次|这一次|今天|临时|暂时|先这样|就这一次/
const DURABLE_RE = /以后|今后|每次|永远|总是|一律|always|never|from now on/i
const QUESTION_RE = /[?？]|吗|呢|你觉得|是否|能不能|可不可以|如何|为什么|有什么/
const OPINION_RE = /我觉得|我认为/
const ONE_OFF_RE = /帮我|记录一下|那先|先做|继续|这次|这一次|今天|临时|暂时|先这样|就这一次/
const TASK_RE = /只根据你当前上下文|不要调用任何工具|只使用当前/
const EXPLICIT_REGISTER_RE = /^(?:请)?(?:明确)?(?:登记|记住|记下来)(?:为规则|成规则|这条规则|一下)?[：:，,、\s]+([\s\S]+)$/
const NEGATION_RE = /不要|别再|别用|别写|别把|不能|不许|不得|禁止|避免|勿|never|don't|do not|must not|avoid|删除|移除|去掉|取消|关闭|禁用|remove|delete|disable/i
const CONFLICT_STRIP_RE = /以后|今后|每次|一律|默认|记住|记得|请|不要再|别再|不要|不能|不许|不得|禁止|避免|勿|必须|务必|应该|优先|先从|先给|先写|先做|别用|别写|别把|统一|永远|总是|删除|移除|去掉|取消|关闭|禁用|always|never|must|should|remember|from now on|don't|do not|must not|avoid|remove|delete|disable/gi
const CJK_STOP_CHARS = new Set([..."的了和与及或在对把将是为有就都也而但很更最还又再请我你"])

function isDirective(text) {
  return DIRECTIVE_RE.test(text)
}

function isEphemeralOnly(text) {
  return EPHEMERAL_RE.test(text) && !DURABLE_RE.test(text)
}

function isNoiseDirective(text) {
  if (DURABLE_RE.test(text)) return false
  if (QUESTION_RE.test(text) || OPINION_RE.test(text)) return true
  if (ONE_OFF_RE.test(text) || TASK_RE.test(text)) return true
  return false
}

export function normalizeWorkspacePath(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return undefined
  let p = cwd.trim().replace(/[\\/]+$/g, '')
  if (p === '') return undefined
  if (process.platform === 'win32') p = p.replace(/\//g, '\\').toLowerCase()
  return p
}

function continuityRoot(dataDir) {
  const configured = typeof dataDir === 'string' ? dataDir.trim() : ''
  if (configured !== '') return configured
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
  return join(home, 'continuity')
}

export function workspacePaths(workspace, dataDir, scope = 'workspace') {
  const root = continuityRoot(dataDir)
  if (scope === 'global') {
    const dshHome = dirname(root)
    return {
      scope: 'global',
      cwd: 'global',
      cwdRaw: 'global',
      key: 'global',
      registryFile: join(root, 'rules', 'global.json'),
      agentsFile: join(dshHome, 'AGENTS.md'),
    }
  }
  const raw = String(workspace ?? '').trim()
  if (raw === '') throw new Error('workspace path is required')
  const cwdRaw = resolve(raw)
  const cwd = normalizeWorkspacePath(cwdRaw)
  const key = createHash('sha256').update(cwd).digest('hex').slice(0, 16)
  return {
    scope: 'workspace',
    cwd,
    cwdRaw,
    key,
    registryFile: join(root, 'rules', 'workspace-' + key + '.json'),
    agentsFile: join(cwdRaw, 'AGENTS.md'),
  }
}

export function normalizeRuleText(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n+/g, ' ').trim()
}

export function ruleMatchKey(text) {
  return normalizeRuleText(text).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

export function ruleId(text) {
  return 'R-' + createHash('sha256').update(ruleMatchKey(text)).digest('hex').slice(0, 8)
}

function localDay(ms) {
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return 'unknown'
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
}

function messageText(data) {
  const content = Array.isArray(data?.content)
    ? data.content
    : Array.isArray(data?.message?.content)
      ? data.message.content
      : []
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

function evidenceKey(evidence) {
  return String(evidence?.sessionId ?? '') + ':' + String(evidence?.seq ?? '')
}

function mergeEvidence(existing, incoming, max) {
  const out = Array.isArray(existing) ? existing.map(e => ({ ...e })) : []
  const seen = new Set(out.map(evidenceKey))
  for (const item of incoming ?? []) {
    const key = evidenceKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ ...item })
  }
  return out.slice(-max)
}

/**
 * Extract directive-like human messages from already-filtered sessions.
 * sessions: [{ sessionId, events }]
 */
export function extractDirectiveCandidates(sessions, options = {}) {
  const o = { ...L2_DEFAULTS, ...options }
  const groups = new Map()
  for (const session of sessions ?? []) {
    const sessionId = String(session?.sessionId ?? '')
    if (sessionId === '') continue
    for (const event of session.events ?? []) {
      if (event?.type !== 'user/message' || event?.data?.source?.kind !== 'user') continue
      const rawText = normalizeRuleText(messageText(event.data))
      const explicitMatch = rawText.match(EXPLICIT_REGISTER_RE)
      const explicit = explicitMatch !== null
      const text = normalizeRuleText(explicit ? explicitMatch[1] : rawText)
      if (text.length < 4 || text.length > o.maxTextChars) continue
      if (!explicit && (!isDirective(text) || isEphemeralOnly(text) || isNoiseDirective(text))) continue
      const key = ruleMatchKey(text)
      if (key === '') continue
      let group = groups.get(key)
      if (!group) {
        group = {
          id: ruleId(text),
          text,
          matchKey: key,
          sessions: new Set(),
          days: new Set(),
          evidence: [],
          occurrences: 0,
          explicit: false,
        }
        groups.set(key, group)
      }
      if (explicit) group.explicit = true
      group.occurrences += 1
      const time = Number.isFinite(event.time) ? event.time : undefined
      group.sessions.add(sessionId)
      if (time !== undefined) group.days.add(localDay(time))
      if (group.evidence.length < o.maxEvidence) {
        group.evidence.push({ sessionId, seq: event.seq, time, quote: rawText.slice(0, 160) })
      }
    }
  }
  return [...groups.values()]
    .map(group => ({
      id: group.id,
      text: group.text,
      matchKey: group.matchKey,
      scope: 'workspace',
      sessions: [...group.sessions],
      days: [...group.days],
      sessionCount: group.sessions.size,
      dayCount: group.days.size,
      occurrenceCount: group.occurrences,
      explicit: group.explicit === true,
      evidence: group.evidence,
    }))
    .sort((a, b) => b.occurrenceCount - a.occurrenceCount || b.sessionCount - a.sessionCount || b.dayCount - a.dayCount || a.text.localeCompare(b.text))
}

export function emptyRegistry() {
  return { version: 1, rules: [], conflicts: [] }
}

export function readRegistry(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed && parsed.version === 1 && Array.isArray(parsed.rules)) {
      return { ...parsed, conflicts: Array.isArray(parsed.conflicts) ? parsed.conflicts : [] }
    }
  } catch {
    // missing or unreadable registry: start empty
  }
  return emptyRegistry()
}

function writeFileAtomic(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  const temp = file + '.' + process.pid + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temp, text, 'utf8')
    renameSync(temp, file)
  } catch (error) {
    try { mkdirSync(dirname(file), { recursive: true }) } catch { /* ignore */ }
    throw error
  }
}

export function writeRegistry(file, registry) {
  writeFileAtomic(file, JSON.stringify(registry, null, 2) + '\n')
  try {
    const mdFile = file.endsWith('.json') ? file.slice(0, -5) + '.md' : file + '.md'
    writeFileAtomic(mdFile, renderMarkdownHistory(registry))
  } catch {
    // Markdown journal is a projection; a failure must not break state writes.
  }
}

/**
 * Merge extracted candidates into existing rules.
 * - directive repeated >= minRepeatsForAuto human messages -> active
 * - below-threshold directive -> candidate
 * - existing active rule: merge evidence, do not duplicate
 */
/** Content tokens: CJK bigrams + lowercase ASCII words, after removing directive words. */
function normalizeConflictTerms(text) {
  return normalizeRuleText(text).toLowerCase()
    .replace(/幻灯片|演示文稿|\bpptx?\b|\bslides?\b/g, " slides ")
    .replace(/\bmd\b|\bmarkdown\b/g, " markdown ")
    .replace(/\bword\b|\bdocx\b/g, " docx ")
    .replace(/谷歌学术|google\s+scholar/g, " scholar ")
}

function stripNumbers(text) {
  return normalizeConflictTerms(text).replace(/\d+(?::\d+)?/g, " ")
}

function numberValues(text) {
  return new Set(normalizeRuleText(text).match(/\d+(?::\d+)?/g) ?? [])
}

export function contentTokens(text) {
  const s = normalizeConflictTerms(text).replace(CONFLICT_STRIP_RE, " ")
  const parts = s.match(/[a-z0-9]+|[\u4e00-\u9fff]+/g) ?? []
  const tokens = new Set()
  for (const part of parts) {
    if (/^[a-z0-9]+$/.test(part)) {
      if (part.length >= 2 || !/^[0-9]$/.test(part)) tokens.add(part)
      continue
    }
    for (const ch of part) {
      if (!CJK_STOP_CHARS.has(ch)) tokens.add(ch)
    }
  }
  return tokens
}

/** Deterministic conflict heuristic between two rule texts. Returns null when unrelated. */
export function detectRuleConflict(a, b, options = {}) {
  const o = { ...L2_DEFAULTS, ...options }
  if (!a || !b || a.id === b.id) return null
  const ta = normalizeRuleText(a.text)
  const tb = normalizeRuleText(b.text)
  const ka = ruleMatchKey(ta)
  const kb = ruleMatchKey(tb)
  if (ka === "" || kb === "" || ka === kb) return null
  const A = contentTokens(ta)
  const B = contentTokens(tb)
  if (A.size === 0 || B.size === 0) return null
  let shared = 0
  for (const token of A) if (B.has(token)) shared += 1
  if (shared === 0) return null
  const minSize = Math.min(A.size, B.size)
  const union = A.size + B.size - shared
  const overlap = shared / minSize
  const jaccard = shared / union
  const negA = NEGATION_RE.test(ta)
  const negB = NEGATION_RE.test(tb)
  const round = value => Math.round(value * 1000) / 1000
  if (negA !== negB && shared >= Math.min(o.conflictSharedMin, minSize) && overlap >= o.conflictNegationOverlap) {
    return { kind: "negation", shared, overlap: round(overlap), jaccard: round(jaccard), negation: [negA, negB] }
  }
  const numsA = numberValues(ta)
  const numsB = numberValues(tb)
  const numbersDiffer = (numsA.size > 0 || numsB.size > 0) && (numsA.size !== numsB.size || [...numsA].some(v => !numsB.has(v)))
  if (numbersDiffer) {
    const NA = contentTokens(stripNumbers(ta))
    const NB = contentTokens(stripNumbers(tb))
    let sharedNum = 0
    for (const token of NA) if (NB.has(token)) sharedNum += 1
    const minNum = Math.min(NA.size, NB.size)
    const sameWithoutNumbers = ruleMatchKey(stripNumbers(ta)) === ruleMatchKey(stripNumbers(tb))
    if (sameWithoutNumbers || (sharedNum >= Math.min(o.conflictSharedMin, minNum) && minNum > 0 && sharedNum / minNum >= o.conflictNearOverlap)) {
      return { kind: "numeric-difference", shared: sharedNum, overlap: round(minNum ? sharedNum / minNum : 0), jaccard: round(sharedNum / Math.max(1, NA.size + NB.size - sharedNum)), negation: [negA, negB], numbers: [[...numsA], [...numsB]] }
    }
  }
  const sameContent = shared === A.size && shared === B.size
  if (sameContent) return null
  const subset = shared === A.size || shared === B.size
  if (!subset && shared >= o.conflictSharedMin && overlap >= o.conflictNearOverlap && jaccard >= o.conflictJaccard) {
    return { kind: "near-duplicate", shared, overlap: round(overlap), jaccard: round(jaccard), negation: [negA, negB] }
  }
  return null
}

function detectConflictsForTarget(target, rules, options = {}) {
  const found = []
  for (const other of rules ?? []) {
    if (!other || other.id === target.id || other.status !== "active") continue
    const det = detectRuleConflict(target, other, options)
    if (det) found.push({ other, ...det })
  }
  return found
}

function addConflict(conflicts, target, old, det, now, resolution = null) {
  const open = conflicts.find(item => item.status === "open" && item.newRuleId === target.id && item.oldRuleId === old.id && item.reason === det.kind)
  if (open) {
    if (resolution) {
      open.status = "resolved"
      open.resolvedAt = now
      open.resolution = resolution
    }
    return open
  }
  const base = "C-" + createHash("sha256").update([target.id, old.id, det.kind].sort().join("|")).digest("hex").slice(0, 8)
  let id = base
  let n = 2
  while (conflicts.some(item => item.id === id)) { id = base + "-" + n; n += 1 }
  const record = {
    id,
    ruleIds: [target.id, old.id],
    newRuleId: target.id,
    oldRuleId: old.id,
    reason: det.kind,
    details: { shared: det.shared, overlap: det.overlap, jaccard: det.jaccard, negation: det.negation },
    createdAt: now,
    status: resolution ? "resolved" : "open",
    resolution,
    ...(resolution ? { resolvedAt: now } : {}),
  }
  conflicts.push(record)
  return record
}

function applyTargetConflicts({ rules, conflicts, target, now, human, options = {} }) {
  const found = detectConflictsForTarget(target, rules, options)
  if (found.length === 0) return { changed: false, retired: [], matched: 0 }
  let changed = false
  const retired = []
  if (human) {
    for (const { other, ...det } of found) {
      if (other.status === "active") {
        markDormant(other, now, "conflict")
        retired.push(other.id)
        changed = true
      }
      addConflict(conflicts, target, other, det, now, { kept: target.id, retired: other.id, outcome: "kept-new" })
    }
    return { changed, retired, matched: found.length }
  }
  if (target.status === "active") {
    const from = target.status
    target.status = "candidate"
    target.updatedAt = now
    recordHistory(target, now, from, "candidate", "conflict")
    changed = true
  }
  for (const { other, ...det } of found) {
    addConflict(conflicts, target, other, det, now, null)
    changed = true
  }
  return { changed, retired, matched: found.length }
}

function resolveOpenConflictsForRule(conflicts, ruleId, resolution, now) {
  let changed = false
  for (const item of conflicts ?? []) {
    if (item.status !== "open") continue
    if (item.newRuleId !== ruleId && item.oldRuleId !== ruleId) continue
    item.status = "resolved"
    item.resolvedAt = now
    item.resolution = typeof resolution === "function" ? resolution(item) : resolution
    changed = true
  }
  return changed
}

function cloneConflicts(list) {
  return (list ?? []).map(item => ({
    ...item,
    ruleIds: Array.isArray(item.ruleIds) ? [...item.ruleIds] : [],
    details: item.details ? { ...item.details } : item.details,
    resolution: item.resolution ? { ...item.resolution } : item.resolution,
  }))
}

function isHumanDriven(rule) {
  return rule?.source === "manual" || rule?.explicit === true || rule?.approvedAt !== undefined
}
function parseManualAgentsRules(text, source) {
  const out = []
  let fence = false
  let managed = false
  for (const raw of String(text ?? "").split("\n")) {
    const line = raw.trim()
    if (line.includes(RULES_START)) { managed = true; continue }
    if (line.includes(RULES_END)) { managed = false; continue }
    if (managed || line === "") continue
    if (/^```/.test(line)) { fence = !fence; continue }
    if (fence) continue
    if (/^#{1,6}\s/.test(line) || /^<!--/.test(line) || /^\|/.test(line) || /^>/.test(line)) continue
    let s = line.replace(/^[-*+]\s+/, "").replace(/^\d+[.、)]\s*/, "").replace(/^\[[ xX]\]\s*/, "").trim()
    if (s.length < 4 || s.length > 240) continue
    if (/continuity:rules|dsh-continual-habbit/.test(s)) continue
    out.push({
      id: "manual:" + createHash("sha256").update(source + "|" + s).digest("hex").slice(0, 8),
      text: s,
      source,
      manual: true,
    })
  }
  return out
}

/** Hand-written AGENTS.md lines outside the managed L2 block (workspace + global). */
export function readManualAgentsRules(pathsOrWorkspace, options = {}) {
  const paths = pathsOrWorkspace && pathsOrWorkspace.agentsFile
    ? pathsOrWorkspace
    : workspacePaths(pathsOrWorkspace, options.dataDir)
  const files = [{ source: "workspace-agents", file: paths.agentsFile }]
  const dshHome = dirname(dirname(dirname(paths.registryFile)))
  const globalFile = join(dshHome, "AGENTS.md")
  if (normalizeWorkspacePath(globalFile) !== normalizeWorkspacePath(paths.agentsFile)) {
    files.push({ source: "global-agents", file: globalFile })
  }
  const seen = new Set()
  const rules = []
  for (const item of files) {
    if (!existsSync(item.file)) continue
    let text = ""
    try { text = readFileSync(item.file, "utf8") } catch { continue }
    for (const rule of parseManualAgentsRules(text, item.source)) {
      const key = rule.text.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      rules.push(rule)
      if (rules.length >= 100) return rules
    }
  }
  return rules
}

function detectManualConflicts(target, manualRules, options = {}) {
  const found = []
  for (const manual of manualRules ?? []) {
    if (!manual || manual.id === target.id) continue
    const det = detectRuleConflict(target, manual, options)
    if (det) found.push({ other: manual, ...det })
  }
  return found
}

function addManualConflict(conflicts, target, manual, det, now, resolution = null) {
  const open = conflicts.find(item => item.status === "open" && item.manual === true && item.newRuleId === target.id && item.oldRuleId === manual.id && item.reason === det.kind)
  if (open) {
    if (resolution) { open.status = "resolved"; open.resolvedAt = now; open.resolution = resolution }
    return open
  }
  const base = "C-" + createHash("sha256").update(["manual", target.id, manual.id, det.kind].sort().join("|")).digest("hex").slice(0, 8)
  let id = base
  let n = 2
  while (conflicts.some(item => item.id === id)) { id = base + "-" + n; n += 1 }
  const record = {
    id,
    ruleIds: [target.id, manual.id],
    newRuleId: target.id,
    oldRuleId: manual.id,
    manual: true,
    oldSource: manual.source,
    oldText: manual.text,
    reason: det.kind,
    details: { shared: det.shared, overlap: det.overlap, jaccard: det.jaccard, negation: det.negation },
    createdAt: now,
    status: resolution ? "resolved" : "open",
    resolution,
    ...(resolution ? { resolvedAt: now } : {}),
  }
  conflicts.push(record)
  return record
}
function latestEvidence(evidence, fallback) {
  let latest
  for (const item of evidence ?? []) {
    if (!Number.isFinite(item?.time)) continue
    latest = latest === undefined ? item.time : Math.max(latest, item.time)
  }
  return latest === undefined ? fallback : latest
}

function recordHistory(rule, now, from, to, reason) {
  if (!Array.isArray(rule.history)) rule.history = []
  const entry = { time: now, from: from ?? null, to: to ?? null }
  if (reason) entry.reason = reason
  rule.history.push(entry)
  if (rule.history.length > L2_DEFAULTS.historyLimit) rule.history = rule.history.slice(-L2_DEFAULTS.historyLimit)
}

function activateRule(rule, now, { source, auto, reason } = {}) {
  const from = rule.status
  rule.status = "active"
  if (source) rule.source = source
  rule.auto = auto === true
  if (source === "explicit") rule.explicit = true
  rule.promotedAt = now
  rule.lastActiveAt = now
  rule.updatedAt = now
  delete rule.dormantAt
  delete rule.dormantReason
  delete rule.compressedAt
  delete rule.compressedReason
  delete rule.compressedSummary
  delete rule.forgottenAt
  delete rule.forgetReason
  delete rule.rejectedAt
  delete rule.supersededBy
  if (from !== "active") recordHistory(rule, now, from, "active", reason)
}

function markDormant(rule, now, reason) {
  const from = rule.status
  rule.status = "dormant"
  rule.dormantAt = now
  rule.dormantReason = reason
  rule.updatedAt = now
  recordHistory(rule, now, from, "dormant", reason)
}

function markCompressed(rule, now, reason) {
  const from = rule.status
  rule.status = "compressed"
  rule.compressedAt = now
  rule.compressedReason = reason
  rule.compressedSummary = String(rule.text ?? "").replace(/\s+/g, " ").slice(0, 80)
  rule.updatedAt = now
  recordHistory(rule, now, from, "compressed", reason)
}

function markForgotten(rule, now, reason) {
  const from = rule.status
  recordHistory(rule, now, from, "forgotten", reason)
  rule.status = "forgotten"
  rule.forgottenAt = now
  rule.forgetReason = reason
  rule.text = ""
  rule.matchKey = ""
  rule.evidence = []
  rule.sessions = []
  rule.days = []
  rule.occurrences = 0
  rule.explicit = false
  rule.auto = false
  rule.check = null
  rule.updatedAt = now
}

export function planRuleUpdates({ existingRules = [], candidates = [], existingConflicts = [], now = Date.now(), options = {} }) {
  const o = { ...L2_DEFAULTS, ...options }
  const conflicts = (existingConflicts ?? []).map(item => ({
    ...item,
    ruleIds: Array.isArray(item.ruleIds) ? [...item.ruleIds] : [],
    details: item.details ? { ...item.details } : item.details,
    resolution: item.resolution ? { ...item.resolution } : item.resolution,
  }))
  const rules = (existingRules ?? []).map(rule => ({
    ...rule,
    sessions: Array.isArray(rule.sessions) ? [...rule.sessions] : [],
    days: Array.isArray(rule.days) ? [...rule.days] : [],
    evidence: Array.isArray(rule.evidence) ? rule.evidence.map(e => ({ ...e })) : [],
    history: Array.isArray(rule.history) ? rule.history.map(h => ({ ...h })) : [],
  }))
  const byId = new Map(rules.map(rule => [rule.id, rule]))
  const added = []
  const promoted = []
  const updated = []
  let changed = false
  for (const candidate of candidates ?? []) {
    const existing = byId.get(candidate.id)
    const explicit = candidate.explicit === true
    if (existing) {
      if (existing.status === "forgotten" && !explicit) continue
      const before = JSON.stringify({
        e: existing.evidence, s: existing.sessions, d: existing.days, occ: existing.occurrences,
        le: existing.lastEvidenceAt, la: existing.lastActiveAt, status: existing.status,
        explicit: existing.explicit === true, source: existing.source, auto: existing.auto === true,
        repeated: existing.repeatedAfterActive === true, h: existing.history.length,
        mu: existing.modelUses ?? 0, mh: existing.modelHits ?? 0, lm: existing.lastModelAt, cc: existing.correctionCount ?? 0, lc: existing.lastCorrectionAt,
      })
      if (existing.status === "forgotten" && explicit) {
        existing.text = candidate.text
        existing.matchKey = candidate.matchKey
        existing.evidence = []
        existing.sessions = []
        existing.days = []
        existing.occurrences = 0
        existing.repeatedAfterActive = false
        delete existing.forgottenAt
        delete existing.forgetReason
        delete existing.supersededBy
      }
      const beforeEvidence = new Set(existing.evidence.map(evidenceKey))
      const newEvidence = (candidate.evidence ?? []).filter(item => !beforeEvidence.has(evidenceKey(item)))
      existing.evidence = mergeEvidence(existing.evidence, candidate.evidence, o.maxEvidence)
      existing.sessions = [...new Set([...existing.sessions, ...(candidate.sessions ?? [])])]
      existing.days = [...new Set([...existing.days, ...(candidate.days ?? [])])]
      const candidateOccurrences = Number.isFinite(candidate.occurrenceCount)
        ? candidate.occurrenceCount
        : (candidate.sessions?.length ?? 0)
      existing.occurrences = Math.max(
        Number.isFinite(existing.occurrences) ? existing.occurrences : 0,
        existing.evidence?.length ?? 0,
        candidateOccurrences,
      )
      const latestCandidate = latestEvidence(candidate.evidence, 0)
      if (latestCandidate > 0) existing.lastEvidenceAt = Math.max(existing.lastEvidenceAt ?? 0, latestCandidate)
      const modelAt = Number.isFinite(existing.lastModelAt) ? existing.lastModelAt : 0
      const correctionEvidence = modelAt > 0 ? newEvidence.filter(item => Number.isFinite(item?.time) && item.time > modelAt) : []
      if (correctionEvidence.length > 0) {
        existing.correctionCount = (Number.isFinite(existing.correctionCount) ? existing.correctionCount : 0) + correctionEvidence.length
        existing.lastCorrectionAt = Math.max(existing.lastCorrectionAt ?? 0, ...correctionEvidence.map(item => item.time))
      }
      if (explicit) existing.explicit = true
      let conflictTouched = false
      if (explicit) {
        if (existing.status !== "active") {
          const from = existing.status
          activateRule(existing, now, { source: "explicit", auto: false, reason: from === "forgotten" ? "explicit-reregister" : "explicit" })
          promoted.push(existing.id)
        }
        const applied = applyTargetConflicts({ rules, conflicts, target: existing, now, human: true, options: o })
        if (applied.changed) {
          conflictTouched = true
          for (const retired of applied.retired) updated.push(retired)
        }
      } else if ((existing.status === "dormant" || existing.status === "compressed") && newEvidence.length > 0) {
        const applied = applyTargetConflicts({ rules, conflicts, target: existing, now, human: false, options: o })
        if (applied.matched === 0) {
          activateRule(existing, now, {
            source: existing.source === "directive" ? "repeated-prompt" : existing.source,
            auto: existing.source === "directive" ? true : existing.auto === true,
            reason: "new-evidence",
          })
          promoted.push(existing.id)
        } else {
          conflictTouched = true
        }
      } else if (existing.status === "candidate" && o.autoPromote && existing.occurrences >= o.minRepeatsForAuto) {
        const applied = applyTargetConflicts({ rules, conflicts, target: existing, now, human: false, options: o })
        if (applied.matched === 0) {
          activateRule(existing, now, { source: "repeated-prompt", auto: true, reason: "repeated-threshold" })
          promoted.push(existing.id)
        } else {
          conflictTouched = true
        }
      } else if (existing.status === "active" && newEvidence.length > 0) {
        existing.repeatedAfterActive = true
      }
      if (conflictTouched) changed = true
      if (existing.status === "active") {
        if (explicit) {
          existing.lastActiveAt = now
          existing.explicit = true
          existing.source = "explicit"
          existing.auto = false
        } else {
          const positiveNew = newEvidence.filter(item => !correctionEvidence.includes(item))
          const latestNew = latestEvidence(positiveNew, 0)
          if (latestNew > (existing.lastActiveAt ?? 0)) existing.lastActiveAt = latestNew
        }
      }
      const after = JSON.stringify({
        e: existing.evidence, s: existing.sessions, d: existing.days, occ: existing.occurrences,
        le: existing.lastEvidenceAt, la: existing.lastActiveAt, status: existing.status,
        explicit: existing.explicit === true, source: existing.source, auto: existing.auto === true,
        repeated: existing.repeatedAfterActive === true, h: existing.history.length,
        mu: existing.modelUses ?? 0, mh: existing.modelHits ?? 0, lm: existing.lastModelAt, cc: existing.correctionCount ?? 0, lc: existing.lastCorrectionAt,
      })
      if (before !== after) {
        changed = true
        if (!existing.updatedAt || existing.updatedAt < now) existing.updatedAt = now
        updated.push(existing.id)
      }
      continue
    }
    const occurrences = Number.isFinite(candidate.occurrenceCount) ? candidate.occurrenceCount : (candidate.sessions?.length ?? 0)
    const active = explicit || (occurrences >= o.minRepeatsForAuto && o.autoPromote)
    const status = active ? "active" : "candidate"
    const rule = {
      id: candidate.id,
      text: candidate.text,
      matchKey: candidate.matchKey,
      scope: "workspace",
      status,
      source: active ? (explicit ? "explicit" : "repeated-prompt") : "directive",
      auto: active && !explicit,
      explicit: explicit === true,
      createdAt: now,
      updatedAt: now,
      sessions: [...(candidate.sessions ?? [])],
      days: [...(candidate.days ?? [])],
      occurrences,
      evidence: (candidate.evidence ?? []).slice(0, o.maxEvidence),
      lastEvidenceAt: latestEvidence(candidate.evidence, now),
      modelUses: 0,
      modelHits: 0,
      lastModelAt: undefined,
      correctionCount: 0,
      lastCorrectionAt: undefined,
      check: null,
      history: [],
    }
    let activated = false
    let conflictTouched = false
    if (active) {
      if (explicit) {
        rule.promotedAt = now
        rule.lastActiveAt = now
        recordHistory(rule, now, "candidate", "active", "explicit")
        const applied = applyTargetConflicts({ rules, conflicts, target: rule, now, human: true, options: o })
        if (applied.changed) {
          conflictTouched = true
          for (const retired of applied.retired) updated.push(retired)
        }
        promoted.push(rule.id)
        activated = true
      } else {
        const applied = applyTargetConflicts({ rules, conflicts, target: rule, now, human: false, options: o })
        if (applied.matched === 0) {
          rule.promotedAt = now
          rule.lastActiveAt = now
          recordHistory(rule, now, "candidate", "active", "repeated-threshold")
          promoted.push(rule.id)
          activated = true
        } else {
          rule.status = "candidate"
          rule.source = "directive"
          rule.auto = false
          if (rule.promotedAt !== undefined) delete rule.promotedAt
          if (rule.lastActiveAt !== undefined) delete rule.lastActiveAt
          conflictTouched = true
        }
      }
    }
    rules.push(rule)
    byId.set(rule.id, rule)
    added.push(rule.id)
    if (conflictTouched) changed = true
    changed = true
  }
  return { rules, conflicts, added, promoted, updated, changed }
}
/** Human-readable one-way Markdown journal generated from the JSON state. */
export function renderMarkdownHistory(registry = {}) {
  const rules = Array.isArray(registry.rules) ? registry.rules : []
  const conflicts = Array.isArray(registry.conflicts) ? registry.conflicts : []
  const fallbackNow = rules.reduce((max, rule) => Math.max(max, rule.updatedAt ?? 0, rule.createdAt ?? 0), 0) || Date.now()
  const now = Number.isFinite(registry.updatedAt) ? registry.updatedAt : fallbackNow
  const iso = ms => Number.isFinite(ms) ? new Date(ms).toISOString() : "-"
  const lines = [
    "# L2 rule history — " + (registry.workspace ?? "unknown workspace"),
    "",
    "> Generated from runtime JSON state; do not edit as input. Use the CLI or /l2 to change rules.",
    "> Updated: " + iso(now) + " · rules=" + rules.length + " · conflicts=" + conflicts.length,
    "",
    "## Rules",
    "",
  ]
  if (rules.length === 0) lines.push("_No rules._", "")
  const counts = {}
  for (const rule of rules) counts[rule.status] = (counts[rule.status] ?? 0) + 1
  lines.push("Counts: " + Object.entries(counts).map(([k, v]) => k + "=" + v).join(" · "), "")
  for (const rule of rules) {
    lines.push("### [" + rule.status + "] " + rule.id + " — " + (rule.text || "(body cleared)"))
    lines.push("")
    const bits = [
      "scope=" + (registry.workspace === "global" ? "global" : (rule.scope ?? "-")),
      "source=" + (rule.source ?? "-"),
      "score=" + computeRuleScore(rule, now),
      "occ=" + (rule.occurrences ?? 0),
      "modelUse=" + (rule.modelUses ?? 0),
      "modelHit=" + (rule.modelHits ?? 0),
      "violations=" + (rule.violationCount ?? 0),
      "corrections=" + (rule.correctionCount ?? 0),
      "lastActive=" + iso(rule.lastActiveAt),
    ]
    if (rule.explicit) bits.push("explicit=true")
    if (rule.check) bits.push("check=" + rule.check)
    if (rule.dormantReason) bits.push("dormantReason=" + rule.dormantReason)
    if (rule.compressedReason) bits.push("compressedReason=" + rule.compressedReason)
    if (rule.compressedSummary) bits.push("compressedSummary=" + JSON.stringify(rule.compressedSummary))
    if (rule.forgetReason) bits.push("forgetReason=" + rule.forgetReason)
    if (rule.supersedes) bits.push("supersedes=" + rule.supersedes)
    if (rule.supersededBy) bits.push("supersededBy=" + rule.supersededBy)
    lines.push("- " + bits.join(" · "))
    if (Array.isArray(rule.evidence) && rule.evidence.length > 0) {
      lines.push("- Evidence:")
      for (const item of rule.evidence.slice(-10)) {
        lines.push("  - " + (item.sessionId ?? "?") + "#" + (item.seq ?? "?") + " " + iso(item.time) + " — " + String(item.quote ?? "").replace(/\s+/g, " ").slice(0, 160))
      }
    }
    if (Array.isArray(rule.modelEvents) && rule.modelEvents.length > 0) {
      lines.push("- Model events:")
      for (const item of rule.modelEvents.slice(-10)) {
        lines.push("  - " + item.kind + " · " + item.source + " · " + iso(item.time) + " · " + (item.sessionId ?? "?") + "#" + (item.seq ?? "?") + (item.checkId ? " · " + item.checkId : ""))
      }
    }
    if (Array.isArray(rule.history) && rule.history.length > 0) {
      lines.push("- History:")
      for (const item of rule.history.slice(-10)) {
        lines.push("  - " + iso(item.time) + " " + (item.from ?? "∅") + " → " + (item.to ?? "?") + (item.reason ? " (" + item.reason + ")" : ""))
      }
    }
    lines.push("")
  }
  lines.push("## Semantic reviews", "")
  const semanticReviews = Array.isArray(registry.semanticReviews) ? registry.semanticReviews : []
  if (semanticReviews.length === 0) lines.push("_No model semantic reviews yet._")
  for (const item of semanticReviews.slice(-20)) {
    lines.push("- " + item.relation + " · confidence=" + item.confidence + " · " + (item.provider ?? "?") + "/" + (item.model ?? "?") + " · " + item.newRuleId + " vs " + item.oldRuleId + (item.crossScope ? " · cross-scope" : "") + " · " + JSON.stringify(String(item.reason ?? "").slice(0, 100)))
  }
  lines.push("")
  lines.push("## Conflicts", "")
  if (conflicts.length === 0) lines.push("_No conflicts._")
  for (const item of conflicts) {
    lines.push("- [" + item.status + "] " + item.id + " · new=" + item.newRuleId + " · old=" + item.oldRuleId + " · reason=" + item.reason + (item.semantic ? " · semantic" : "") + (item.scope ? " · scope=" + item.scope : "")
      + (item.manual ? " · manual=" + item.oldSource + " " + JSON.stringify(String(item.oldText ?? "").slice(0, 120)) : "")
      + (item.resolution ? " · resolution=" + JSON.stringify(item.resolution) : ""))
  }
  lines.push("")
  return lines.join("\n")
}
function ruleLine(rule) {
  return '- [' + rule.id + '] ' + rule.text
}

/** Deterministic score: observed repeat count + source bonus, decayed by inactivity. */
export function computeRuleScore(rule, now = Date.now(), options = {}) {
  const o = { ...L2_DEFAULTS, ...options }
  const occurrences = Number.isFinite(rule?.occurrences) ? Math.max(0, rule.occurrences) : 0
  const manualSignal = rule?.source === "manual" ? 1 : 0
  const approvalSignal = rule?.approvedAt !== undefined && rule?.source !== "manual" ? 1 : 0
  const humanSignals = occurrences + manualSignal + approvalSignal
  const humanDays = humanSignals > 0
    ? o.humanFirstDays + (humanSignals - 1) * o.humanRepeatDays
    : 0
  const modelUses = Number.isFinite(rule?.modelUses) ? Math.max(0, rule.modelUses) : 0
  const modelHits = Number.isFinite(rule?.modelHits) ? Math.max(0, rule.modelHits) : 0
  const modelDays = (modelUses + modelHits) * o.modelUseDays
  const corrections = Number.isFinite(rule?.correctionCount) ? Math.max(0, rule.correctionCount) : 0
  const violations = Number.isFinite(rule?.violationCount) ? Math.max(0, rule.violationCount) : 0
  let days = humanDays + modelDays
  if (corrections + violations > 0) days *= Math.pow(o.correctionPenalty, corrections + violations)
  const activity = Math.max(
    Number.isFinite(rule?.lastActiveAt) ? rule.lastActiveAt : 0,
    Number.isFinite(rule?.lastModelAt) ? rule.lastModelAt : 0,
    Number.isFinite(rule?.lastEvidenceAt) ? rule.lastEvidenceAt : 0,
    Number.isFinite(rule?.approvedAt) ? rule.approvedAt : 0,
    Number.isFinite(rule?.promotedAt) ? rule.promotedAt : 0,
    Number.isFinite(rule?.createdAt) ? rule.createdAt : 0,
  ) || now
  const ageDays = Math.max(0, (now - activity) / DAY_MS)
  const recency = Math.pow(0.5, ageDays / Math.max(1, o.halfLifeDays))
  return Math.round(days * recency * 10000) / 10000
}

export function selectActiveRules(rules, tokenBudget = L2_DEFAULTS.tokenBudget, options = {}) {
  const now = options.now ?? Date.now()
  const preferIds = options.preferIds instanceof Set
    ? options.preferIds
    : new Set(options.preferIds ?? [])
  const active = (rules ?? [])
    .filter(rule => rule.status === 'active')
    .map(rule => ({ rule, score: computeRuleScore(rule, now, options) }))
    .sort((a, b) =>
      (preferIds.has(b.rule.id) ? 1 : 0) - (preferIds.has(a.rule.id) ? 1 : 0)
      || b.score - a.score
      || (b.rule.occurrences ?? b.rule.sessions?.length ?? 0) - (a.rule.occurrences ?? a.rule.sessions?.length ?? 0)
      || (b.rule.lastActiveAt ?? b.rule.promotedAt ?? b.rule.approvedAt ?? b.rule.createdAt ?? 0)
        - (a.rule.lastActiveAt ?? a.rule.promotedAt ?? a.rule.approvedAt ?? a.rule.createdAt ?? 0)
      || String(a.rule.id).localeCompare(String(b.rule.id))
    )
  const selected = []
  const omitted = []
  let used = 0
  for (const entry of active) {
    const rule = entry.rule
    const cost = [...ruleLine(rule)].length
    if (used + cost > tokenBudget) {
      omitted.push(rule)
      continue
    }
    selected.push(rule)
    used += cost
  }
  return { selected, omitted, used }
}

export function renderManagedBlock(selected) {
  if (!selected || selected.length === 0) return ''
  return [RULES_START, RULES_HEADING, ...selected.map(ruleLine), RULES_END].join('\n')
}

export function applyManagedBlock(existing, block) {
  const text = String(existing ?? '')
  const start = text.indexOf(RULES_START)
  const end = text.indexOf(RULES_END)
  if (start !== -1 || end !== -1) {
    if (start === -1 || end === -1 || end < start) throw new Error('incomplete continuity rules block')
    const before = text.slice(0, start).replace(/\n+$/g, '')
    const after = text.slice(end + RULES_END.length).replace(/^\n+/g, '')
    const inner = String(block ?? '').trim()
    const parts = [before, inner, after].filter(Boolean)
    return parts.length === 0 ? '' : parts.join('\n\n') + '\n'
  }
  const inner = String(block ?? '').trim()
  if (inner === '') return text
  const base = text.trimEnd()
  return base === '' ? inner + '\n' : base + '\n\n' + inner + '\n'
}

/**
 * Advance lifecycle state at a point in time:
 * - active rules idle for dormantAfterDays -> dormant (body/evidence kept)
 * - dormant rules after forgetAfterDays -> forgotten (body/evidence cleared)
 * - active rules over token budget -> lowest-score rules become dormant (except protectedIds)
 * Scores are computed from occurrences + source bonus and decayed by inactivity.
 */
function parseCheckSpec(check) {
  const s = String(check ?? "").trim()
  if (s === "markdown-first") return { kind: "markdown-first" }
  if (s.startsWith("forbidden-terms:")) {
    const terms = s.slice("forbidden-terms:".length).split(/[,，]/).map(x => x.trim()).filter(Boolean)
    return terms.length ? { kind: "forbidden-terms", terms } : null
  }
  if (s.startsWith("skill:")) {
    const name = s.slice("skill:".length).trim()
    return name ? { kind: "skill", name } : null
  }
  return null
}

function eventTime(event) {
  return Number.isFinite(event?.time) ? event.time : undefined
}

/**
 * Deterministic observable checks for active rules that declare a check:
 * - "markdown-first": a document request session writes .md before .docx/.pdf/.pptx
 * - "forbidden-terms:a,b": assistant text after rule activation contains a forbidden term (violation)
 * - "skill:<name>": a skill tool call for <name> occurred after rule activation (hit)
 * These are non-D-class signals; semantic rules still need independent review.
 */
function toolCallEventInfo(event) {
  if (event?.type !== "tool/call" && event?.type !== "tool/ptc-dispatch") return null
  const name = String(event.data?.name ?? "")
  const args = typeof event.data?.arguments === "string" ? event.data.arguments : JSON.stringify(event.data?.arguments ?? "")
  return { name, args }
}

export function applyObservableChecks({ rules = [], sessions = [], now = Date.now(), options = {} } = {}) {
  const o = { ...L2_DEFAULTS, ...options }
  const docRequestRe = /文档|报告|论文|讲稿|slides|ppt|演示|排版|markdown|md|docx|pdf|word/i
  let changed = false
  let added = 0
  for (const rule of rules) {
    if (rule.status !== "active") continue
    const spec = parseCheckSpec(rule.check)
    if (!spec) continue
    const since = Math.max(rule.promotedAt ?? 0, rule.approvedAt ?? 0, rule.createdAt ?? 0, rule.lastActiveAt ?? 0) || 0
    const modelEvents = Array.isArray(rule.modelEvents) ? [...rule.modelEvents] : []
    const seen = new Set(modelEvents.map(item => item.sessionId + ":" + item.seq + ":" + item.kind + ":" + item.source + ":" + item.checkId))
    const record = (sessionId, event, kind, quote, checkId) => {
      const seq = event.seq
      const time = eventTime(event) ?? now
      const key = sessionId + ":" + seq + ":" + kind + ":check-runner:" + checkId
      if (seen.has(key)) return false
      seen.add(key)
      modelEvents.push({ time, kind, source: "check-runner", sessionId, seq, checkId, evidence: String(quote ?? "").slice(0, 160) })
      if (modelEvents.length > o.modelEventLimit) modelEvents.splice(0, modelEvents.length - o.modelEventLimit)
      if (kind === "hit") {
        rule.modelHits = (Number.isFinite(rule.modelHits) ? rule.modelHits : 0) + 1
        rule.lastModelAt = Math.max(rule.lastModelAt ?? 0, time)
        rule.lastActiveAt = Math.max(rule.lastActiveAt ?? 0, time)
      } else {
        rule.violationCount = (Number.isFinite(rule.violationCount) ? rule.violationCount : 0) + 1
        rule.lastViolationAt = Math.max(rule.lastViolationAt ?? 0, time)
      }
      added += 1
      changed = true
      return true
    }
    for (const session of sessions ?? []) {
      const events = Array.isArray(session.events) ? session.events : []
      const after = events.filter(event => (eventTime(event) ?? 0) >= since)
      if (spec.kind === "markdown-first") {
        const humanText = events
          .filter(event => event?.type === "user/message" && event?.data?.source?.kind === "user" && (eventTime(event) ?? 0) >= since)
          .map(event => messageText(event.data)).join(" ")
        if (!docRequestRe.test(humanText)) continue
        const files = []
        for (const event of after) {
          const call = toolCallEventInfo(event)
          if (!call) continue
          const re = /[\w\u4e00-\u9fff.\-]+\.(md|markdown|docx|doc|pdf|pptx|ppt)\b/gi
          let match
          while ((match = re.exec(call.args)) !== null) {
            const ext = String(match[1]).toLowerCase()
            const heavy = ["docx", "doc", "pdf", "pptx", "ppt"].includes(ext)
            files.push({ ext: heavy ? "heavy" : "md", seq: event.seq, time: eventTime(event) ?? now, quote: call.name + ": " + match[0] })
          }
        }
        if (files.length === 0) continue
        const firstMd = files.find(item => item.ext === "md")
        const firstHeavy = files.find(item => item.ext === "heavy")
        if (firstMd && (!firstHeavy || firstMd.seq < firstHeavy.seq)) {
          record(session.sessionId, firstMd, "hit", firstMd.quote, "markdown-first")
        } else if (firstHeavy) {
          record(session.sessionId, firstHeavy, "violation", firstHeavy.quote, "markdown-first")
        }
      } else if (spec.kind === "forbidden-terms") {
        for (const event of after) {
          if (event?.type !== "assistant/message") continue
          const text = messageText(event.data)
          const term = spec.terms.find(item => text.includes(item))
          if (term) record(session.sessionId, event, "violation", "forbidden term [" + term + "]: " + text.slice(0, 100), "forbidden-terms")
        }
      } else if (spec.kind === "skill") {
        for (const event of after) {
          const call = toolCallEventInfo(event)
          if (!call) continue
          if (call.name === "skill" && call.args.includes(spec.name)) {
            record(session.sessionId, event, "hit", "skill call: " + spec.name, "skill")
          }
        }
      }
    }
    if (modelEvents.length !== (rule.modelEvents?.length ?? 0)) {
      rule.modelEvents = modelEvents
      rule.updatedAt = now
    }
  }
  return { changed, added }
}
function siblingGlobalRules(paths) {
  try {
    const file = join(dirname(paths.registryFile), "global.json")
    return readRegistry(file).rules ?? []
  } catch {
    return []
  }
}

/** Cross-scope conflicts: a workspace rule overrides a general global rule. Global stays active for other workspaces. */
export function applyCrossScopeConflicts({ workspaceRules = [], globalRules = [], conflicts = [], now = Date.now(), options = {} } = {}) {
  const o = { ...L2_DEFAULTS, ...options }
  let changed = false
  for (const workspaceRule of workspaceRules) {
    if (workspaceRule.status !== "active") continue
    for (const globalRule of globalRules) {
      if (globalRule.status !== "active") continue
      const det = detectRuleConflict(workspaceRule, globalRule, o)
      if (!det) continue
      const existing = conflicts.find(item => item.scope === "cross-scope" && item.newRuleId === workspaceRule.id && item.oldRuleId === globalRule.id && item.reason === det.kind)
      if (existing) continue
      const base = "C-" + createHash("sha256").update(["cross-scope", workspaceRule.id, globalRule.id, det.kind].sort().join("|")).digest("hex").slice(0, 8)
      let id = base
      let n = 2
      while (conflicts.some(item => item.id === id)) { id = base + "-" + n; n += 1 }
      conflicts.push({
        id,
        ruleIds: [workspaceRule.id, globalRule.id],
        newRuleId: workspaceRule.id,
        oldRuleId: globalRule.id,
        newScope: "workspace",
        oldScope: "global",
        scope: "cross-scope",
        reason: det.kind,
        details: { shared: det.shared, overlap: det.overlap, jaccard: det.jaccard, negation: det.negation },
        createdAt: now,
        status: "resolved",
        resolvedAt: now,
        resolution: { kept: workspaceRule.id, retired: null, outcome: "kept-workspace", precedence: "workspace-over-global" },
      })
      changed = true
    }
  }
  return { changed }
}
export function applyLifecycle({ registry, now = Date.now(), tokenBudget = L2_DEFAULTS.tokenBudget, options = {}, protectedIds = new Set(), manualRules = [], globalRules = [] } = {}) {
  const o = { ...L2_DEFAULTS, ...options }
  const source = registry && typeof registry === "object" ? registry : emptyRegistry()
  const rules = (source.rules ?? []).map(rule => ({
    ...rule,
    sessions: Array.isArray(rule.sessions) ? [...rule.sessions] : [],
    days: Array.isArray(rule.days) ? [...rule.days] : [],
    evidence: Array.isArray(rule.evidence) ? rule.evidence.map(e => ({ ...e })) : [],
    history: Array.isArray(rule.history) ? rule.history.map(h => ({ ...h })) : [],
  }))
  const conflicts = cloneConflicts(source.conflicts)
  const transitions = []
  let changed = false
  const isGlobal = o.scope === "global"
  const dormantDays = isGlobal ? Math.max(90, o.dormantAfterDays) : o.dormantAfterDays
  const forgetDays = isGlobal ? Math.max(180, o.forgetAfterDays) : o.forgetAfterDays
  const candidateExpireDays = isGlobal ? Math.max(180, o.candidateExpireDays) : o.candidateExpireDays
  const compressedDormantDays = isGlobal
    ? Math.max(60, o.compressedDormantAfterDays ?? 30)
    : (o.compressedDormantAfterDays ?? 30)
  // 1. aging
  for (const rule of rules) {
    if (rule.status === "active") {
      if (!Number.isFinite(rule.lastActiveAt)) {
        rule.lastActiveAt = rule.lastEvidenceAt ?? rule.promotedAt ?? rule.approvedAt ?? rule.createdAt ?? now
        changed = true
      }
      if (now - rule.lastActiveAt > dormantDays * DAY_MS) {
        markDormant(rule, now, "aged")
        transitions.push({ id: rule.id, from: "active", to: "dormant", reason: "aged" })
        changed = true
      }
    } else if (rule.status === "dormant") {
      if (!Number.isFinite(rule.dormantAt)) {
        rule.dormantAt = rule.updatedAt ?? rule.createdAt ?? now
        changed = true
      }
      if (now - rule.dormantAt > forgetDays * DAY_MS) {
        markForgotten(rule, now, "aged")
        transitions.push({ id: rule.id, from: "dormant", to: "forgotten", reason: "aged" })
        changed = true
      }
    } else if (rule.status === "compressed") {
      if (!Number.isFinite(rule.compressedAt)) {
        rule.compressedAt = rule.updatedAt ?? rule.createdAt ?? now
        changed = true
      }
      if (now - rule.compressedAt > compressedDormantDays * DAY_MS) {
        markDormant(rule, now, "aged-compressed")
        transitions.push({ id: rule.id, from: "compressed", to: "dormant", reason: "aged-compressed" })
        changed = true
      }
    } else if (rule.status === "candidate") {
      const since = rule.lastEvidenceAt ?? rule.createdAt ?? now
      if (now - since > candidateExpireDays * DAY_MS) {
        markForgotten(rule, now, "aged-candidate")
        transitions.push({ id: rule.id, from: "candidate", to: "forgotten", reason: "aged-candidate" })
        changed = true
      }
    }
  }
  // 2. hand-written AGENTS.md rules always win over L2 rules; L2 rule goes back to candidate for review
  for (const rule of rules) {
    if (rule.status !== "active") continue
    const found = detectManualConflicts(rule, manualRules, o)
    if (found.length === 0) continue
    const from = rule.status
    recordHistory(rule, now, from, "candidate", "conflict-manual")
    rule.status = "candidate"
    rule.updatedAt = now
    transitions.push({ id: rule.id, from, to: "candidate", reason: "conflict-manual" })
    changed = true
    for (const { other, ...det } of found) {
      addManualConflict(conflicts, rule, other, det, now, null)
      changed = true
    }
  }
  // 3. legacy / external active-active conflicts: keep one active, demote the other
  const active = rules.filter(rule => rule.status === "active")
  for (let i = 0; i < active.length; i++) {
    const a = active[i]
    if (a.status !== "active") continue
    for (let j = i + 1; j < active.length; j++) {
      const b = active[j]
      if (b.status !== "active") continue
      const det = detectRuleConflict(a, b, o)
      if (!det) continue
      const ha = isHumanDriven(a)
      const hb = isHumanDriven(b)
      let winner
      let loser
      let demoteTo
      let outcome
      if (ha !== hb) {
        winner = ha ? a : b
        loser = ha ? b : a
        demoteTo = "dormant"
        outcome = "kept-human"
      } else if (!ha && !hb) {
        const sa = computeRuleScore(a, now, o)
        const sb = computeRuleScore(b, now, o)
        winner = sa >= sb ? a : b
        loser = sa >= sb ? b : a
        demoteTo = "dormant"
        outcome = "kept-stronger"
      } else {
        const sa = computeRuleScore(a, now, o)
        const sb = computeRuleScore(b, now, o)
        winner = sa >= sb ? a : b
        loser = sa >= sb ? b : a
        demoteTo = "candidate"
        outcome = null
      }
      const from = loser.status
      if (demoteTo === "dormant") {
        markDormant(loser, now, "conflict")
        transitions.push({ id: loser.id, from, to: "dormant", reason: "conflict" })
        addConflict(conflicts, winner, loser, det, now, { kept: winner.id, retired: loser.id, outcome })
      } else {
        recordHistory(loser, now, from, "candidate", "conflict")
        loser.status = "candidate"
        loser.updatedAt = now
        transitions.push({ id: loser.id, from, to: "candidate", reason: "conflict" })
        addConflict(conflicts, loser, winner, det, now, null)
      }
      changed = true
    }
  }
  // 3b. workspace overrides global; global stays active for other workspaces
  if ((globalRules ?? []).length > 0) {
    const cross = applyCrossScopeConflicts({ workspaceRules: rules.filter(rule => rule.status === "active"), globalRules, conflicts, now, options: o })
    if (cross.changed) changed = true
  }
  // 4. budget: lowest-score active rules become dormant
  const prefer = protectedIds instanceof Set ? protectedIds : new Set(protectedIds ?? [])
  const first = selectActiveRules(rules, tokenBudget, { ...o, now, preferIds: prefer })
  for (const rule of first.omitted) {
    if (prefer.has(rule.id)) continue
    markCompressed(rule, now, "budget")
    transitions.push({ id: rule.id, from: "active", to: "compressed", reason: "budget" })
    changed = true
  }
  // 5. an open conflict is resolved in favor of the new rule only once it is actually active
  for (const item of conflicts) {
    if (item.status !== "open") continue
    const activeTarget = rules.find(rule => rule.id === item.newRuleId && rule.status === "active")
    if (!activeTarget) continue
    item.status = "resolved"
    item.resolvedAt = now
    item.resolution = { kept: activeTarget.id, retired: item.oldRuleId, outcome: item.manual ? "kept-new-after-manual-edit" : "kept-new" }
    changed = true
  }
  const finalSelection = selectActiveRules(rules, tokenBudget, { ...o, now, preferIds: prefer })
  const next = { ...source, version: source.version ?? 1, rules, conflicts }
  if (changed) next.updatedAt = now
  return { registry: next, changed, transitions, selected: finalSelection.selected, omitted: finalSelection.omitted, used: finalSelection.used }
}
export function runLifecycle({ workspace, dataDir, scope = "workspace", now = Date.now(), tokenBudget, options = {} } = {}) {
  const paths = workspacePaths(workspace, dataDir, scope)
  const o = { ...L2_DEFAULTS, ...options, scope: paths.scope }
  const registry = readRegistry(paths.registryFile)
  const budget = Number.isFinite(tokenBudget) ? tokenBudget : o.tokenBudget
  const manualRules = readManualAgentsRules(paths)
  const globalRules = paths.scope === "workspace" ? siblingGlobalRules(paths) : []
  const life = applyLifecycle({ registry, now, tokenBudget: budget, options: o, manualRules, globalRules })
  const nextRegistry = { ...life.registry, version: 1, workspace: paths.cwdRaw }
  if (life.changed) writeRegistry(paths.registryFile, nextRegistry)
  const sync = syncAgentsFile({ agentsFile: paths.agentsFile, rules: nextRegistry.rules, tokenBudget: budget, now, options: o })
  return { ...paths, registry: nextRegistry, changed: life.changed, transitions: life.transitions, selected: life.selected, omitted: life.omitted, sync }
}
export function syncAgentsFile({ agentsFile, rules, tokenBudget = L2_DEFAULTS.tokenBudget, now = Date.now(), options = {} }) {
  const selection = selectActiveRules(rules, tokenBudget, { ...options, now })
  const block = renderManagedBlock(selection.selected)
  const existing = existsSync(agentsFile) ? readFileSync(agentsFile, 'utf8') : ''
  const next = applyManagedBlock(existing, block)
  let changed = false
  if (next !== existing) {
    writeFileAtomic(agentsFile, next)
    changed = true
  }
  return {
    changed,
    agentsFile,
    selected: selection.selected,
    omitted: selection.omitted,
    used: selection.used,
  }
}

function ownEventsFor(header, snapshot) {
  const events = Array.isArray(snapshot?.events) ? snapshot.events : []
  const inherited = Number.isInteger(snapshot?.inheritedEventCount) ? snapshot.inheritedEventCount : undefined
  const seeded = header?.isSeeded === true
  if (seeded && inherited === undefined) return undefined
  const cut = seeded ? inherited : (inherited && inherited > 0 ? inherited : 0)
  if (!cut) return events
  return events.filter(event => Number.isInteger(event?.seq) && event.seq >= cut)
}

function eligibleSessionHeader(header, cwd, currentId, archivedIds) {
  if (!header || String(header.id) === currentId) return false
  if (normalizeWorkspacePath(header.cwd) !== cwd) return false
  if ((header.origin !== undefined && header.origin !== 'rewind') || (header.delegationDepth ?? 0) > 0) return false
  if (archivedIds?.has?.(String(header.id))) return false
  return true
}

/**
 * Scan prior sessions of one workspace, update the rule registry and sync the
 * managed AGENTS.md block. Designed to run in the background; failures are the
 * caller's responsibility (the plugin logs and ignores them).
 */
export async function observeWorkspace({
  source,
  cwdRaw: workspaceArg,
  currentId,
  archivedIds = new Set(),
  dataDir,
  options = {},
  semanticReviewer,
}) {
  const o = { ...L2_DEFAULTS, ...options, dataDir: options?.dataDir ?? dataDir }
  if (o.enabled === false) return { skipped: true, reason: "disabled" }
  if (!source || typeof source.list !== "function" || typeof source.read !== "function") {
    return { skipped: true, reason: "no-session-source" }
  }
  const paths = workspacePaths(workspaceArg, dataDir)
  if (!existsSync(paths.cwdRaw)) return { skipped: true, reason: "workspace-missing" }
  const records = await source.list()
  const sessions = []
  for (const record of records ?? []) {
    const header = record?.header
    if (!eligibleSessionHeader(header, paths.cwd, String(currentId ?? ""), archivedIds)) continue
    if (record?.formatStatus === "migration-required") continue
    try {
      const snapshot = await source.read(String(header.id))
      const events = ownEventsFor(header, snapshot)
      if (events === undefined) continue
      sessions.push({ sessionId: String(header.id), events })
    } catch {
      // skip one unreadable session; never fail the whole scan
    }
  }
  const now = Date.now()
  const candidates = extractDirectiveCandidates(sessions, o)
  const registry = readRegistry(paths.registryFile)
  const plan = planRuleUpdates({ existingRules: registry.rules, candidates, existingConflicts: registry.conflicts, now, options: o })
  const checks = applyObservableChecks({ rules: plan.rules, sessions, now, options: { ...o, scope: "workspace" } })
  const globalRules = siblingGlobalRules(paths)
  let semantic = null
  let semanticReviews = registry.semanticReviews
  let semanticTransitions = []
  if (semanticReviewer && o.semanticReview !== false) {
    try {
      const sem = await applySemanticReviewToState({ rules: plan.rules, conflicts: plan.conflicts, globalRules, existingReviews: registry.semanticReviews, reviewer: semanticReviewer, now, options: { ...o, scope: "workspace" } })
      semanticReviews = sem.reviews
      if (sem.transitions?.length) semanticTransitions = sem.transitions
      if (sem.changed) plan.changed = true
      semantic = { reviewed: sem.reviewed, conflictsAdded: sem.conflictsAdded, provider: sem.provider ?? null, model: sem.model ?? null }
    } catch (error) {
      semantic = { error: error?.message ?? String(error) }
    }
  }
  const beforeLifecycle = { ...registry, version: 1, workspace: paths.cwdRaw, rules: plan.rules, conflicts: plan.conflicts, semanticReviews }
  const manualRules = readManualAgentsRules(paths)
  const life = applyLifecycle({ registry: beforeLifecycle, now, tokenBudget: o.tokenBudget, options: { ...o, scope: "workspace" }, manualRules, globalRules })
  const finalRegistry = { ...life.registry, version: 1, workspace: paths.cwdRaw }
  const changed = plan.changed || life.changed || checks.changed
  if (changed) {
    finalRegistry.updatedAt = now
    writeRegistry(paths.registryFile, finalRegistry)
  }
  const sync = syncAgentsFile({ agentsFile: paths.agentsFile, rules: finalRegistry.rules, tokenBudget: o.tokenBudget, now, options: o })
  let global = null
  try {
    const g = runLifecycle({ scope: "global", dataDir, now, tokenBudget: o.tokenBudget, options: o })
    global = { changed: g.changed, transitions: g.transitions, active: g.sync.selected.length, omitted: g.sync.omitted.length }
  } catch {
    // global lifecycle is best-effort; workspace scan must still succeed
  }
  return {
    global,
    semantic,
    registryFile: paths.registryFile,
    agentsFile: paths.agentsFile,
    scanned: sessions.length,
    candidates: candidates.length,
    added: plan.added,
    promoted: plan.promoted,
    updated: plan.updated,
    transitions: [...semanticTransitions, ...life.transitions],
    changed: changed || sync.changed,
    active: sync.selected.length,
    omitted: sync.omitted.length,
  }
}

export function loadWorkspaceRules({ workspace, dataDir, scope = "workspace" } = {}) {
  const paths = workspacePaths(workspace, dataDir, scope)
  return { ...paths, registry: readRegistry(paths.registryFile) }
}

function contextFor(workspace, dataDir, scope = "workspace") {
  return workspacePaths(workspace, dataDir, scope)
}

function finalize({ paths, registry, now, tokenBudget, options = {}, protectedIds = new Set() }) {
  const o = { ...L2_DEFAULTS, ...options, scope: paths.scope ?? options.scope ?? "workspace" }
  const budget = Number.isFinite(tokenBudget) ? tokenBudget : o.tokenBudget
  const manualRules = readManualAgentsRules(paths)
  const globalRules = paths.scope === "workspace" ? siblingGlobalRules(paths) : []
  const life = applyLifecycle({ registry, now, tokenBudget: budget, options: o, protectedIds, manualRules, globalRules })
  const next = { ...life.registry, version: 1, workspace: paths.cwdRaw }
  if (life.changed) next.updatedAt = now
  writeRegistry(paths.registryFile, next)
  const sync = syncAgentsFile({ agentsFile: paths.agentsFile, rules: next.rules, tokenBudget: budget, now, options: o })
  return { registry: next, life, sync }
}

function applySupersedes(rules, newId, oldId, now) {
  if (oldId === undefined || oldId === null || oldId === "") return undefined
  if (oldId === newId) throw new Error("a rule cannot supersede itself")
  const old = rules.find(rule => rule.id === oldId)
  if (!old) throw new Error("supersedes target not found: " + String(oldId))
  if (old.status !== "forgotten") {
    const from = old.status
    recordHistory(old, now, from, "forgotten", "superseded")
    old.status = "forgotten"
    old.forgottenAt = now
    old.forgetReason = "superseded"
    old.text = ""
    old.matchKey = ""
    old.evidence = []
    old.sessions = []
    old.days = []
    old.occurrences = 0
    old.explicit = false
    old.auto = false
    old.check = null
    old.updatedAt = now
  }
  old.supersededBy = newId
  return old
}

export function approveRule({ workspace, id, text, check, supersedes, dataDir, scope = "workspace", tokenBudget, now = Date.now(), options = {} } = {}) {
  const paths = contextFor(workspace, dataDir, scope)
  const registry = readRegistry(paths.registryFile)
  const rules = registry.rules.map(rule => ({
    ...rule,
    sessions: Array.isArray(rule.sessions) ? [...rule.sessions] : [],
    days: Array.isArray(rule.days) ? [...rule.days] : [],
    evidence: Array.isArray(rule.evidence) ? rule.evidence.map(e => ({ ...e })) : [],
    history: Array.isArray(rule.history) ? rule.history.map(h => ({ ...h })) : [],
  }))
  const rule = rules.find(item => item.id === id)
  if (!rule) throw new Error("rule not found: " + String(id))
  if (rule.status === "forgotten" && (typeof text !== "string" || normalizeRuleText(text) === "")) {
    throw new Error("forgotten rule has no body; provide --text or use add/register")
  }
  if (typeof text === "string" && normalizeRuleText(text) !== "") {
    rule.text = normalizeRuleText(text)
    rule.matchKey = ruleMatchKey(rule.text)
  }
  if (typeof check === "string") rule.check = check.trim() || null
  const from = rule.status
  if (from === "forgotten") {
    rule.evidence = []
    rule.sessions = []
    rule.days = []
    rule.occurrences = 0
    delete rule.forgottenAt
    delete rule.forgetReason
    delete rule.supersededBy
  }
  const old = applySupersedes(rules, rule.id, supersedes, now)
  if (old) rule.supersedes = old.id
  rule.scope = paths.scope
  rule.status = "active"
  rule.approvedAt = now
  rule.lastActiveAt = now
  rule.updatedAt = now
  delete rule.dormantAt
  delete rule.dormantReason
  delete rule.compressedAt
  delete rule.compressedReason
  delete rule.compressedSummary
  delete rule.rejectedAt
  if (from !== "active") recordHistory(rule, now, from, "active", "approved")
  const conflicts = cloneConflicts(registry.conflicts)
  const manualRules = readManualAgentsRules(paths)
  const manualConflict = detectManualConflicts(rule, manualRules, { ...L2_DEFAULTS, ...options }).length > 0
  if (!manualConflict) {
    applyTargetConflicts({ rules, conflicts, target: rule, now, human: true, options: { ...L2_DEFAULTS, ...options } })
  }
  const finalized = finalize({ paths, registry: { ...registry, rules, conflicts }, now, tokenBudget, options, protectedIds: new Set([rule.id]) })
  const saved = finalized.registry.rules.find(item => item.id === rule.id) ?? rule
  return { rule: saved, sync: finalized.sync, transitions: finalized.life.transitions, superseded: old?.id, conflicts: finalized.registry.conflicts.filter(item => item.newRuleId === rule.id || item.oldRuleId === rule.id) }
}

export function rejectRule({ workspace, id, dataDir, scope = "workspace", tokenBudget, now = Date.now(), options = {} } = {}) {
  const paths = contextFor(workspace, dataDir, scope)
  const registry = readRegistry(paths.registryFile)
  const rules = registry.rules.map(rule => ({
    ...rule,
    sessions: Array.isArray(rule.sessions) ? [...rule.sessions] : [],
    days: Array.isArray(rule.days) ? [...rule.days] : [],
    evidence: Array.isArray(rule.evidence) ? rule.evidence.map(e => ({ ...e })) : [],
    history: Array.isArray(rule.history) ? rule.history.map(h => ({ ...h })) : [],
  }))
  const rule = rules.find(item => item.id === id)
  if (!rule) throw new Error("rule not found: " + String(id))
  if (rule.status === "forgotten") throw new Error("rule is already forgotten: " + String(id))
  const from = rule.status
  if (from !== "rejected") {
    recordHistory(rule, now, from, "rejected", "rejected")
    rule.status = "rejected"
    rule.rejectedAt = now
    delete rule.dormantAt
    delete rule.dormantReason
    delete rule.compressedAt
    delete rule.compressedReason
    delete rule.compressedSummary
    rule.updatedAt = now
  }
  const conflicts = cloneConflicts(registry.conflicts)
  resolveOpenConflictsForRule(conflicts, rule.id, item => item.newRuleId === rule.id
    ? { kept: item.oldRuleId, retired: rule.id, outcome: "kept-old" }
    : { kept: item.newRuleId, retired: rule.id, outcome: "kept-other" }, now)
  const finalized = finalize({ paths, registry: { ...registry, rules, conflicts }, now, tokenBudget, options })
  const saved = finalized.registry.rules.find(item => item.id === rule.id) ?? rule
  return { rule: saved, sync: finalized.sync, transitions: finalized.life.transitions }
}

export function addManualRule({ workspace, text, check, supersedes, dataDir, scope = "workspace", tokenBudget, now = Date.now(), options = {} } = {}) {
  const normalized = normalizeRuleText(text)
  if (normalized === "") throw new Error("rule text is required")
  const paths = contextFor(workspace, dataDir, scope)
  const registry = readRegistry(paths.registryFile)
  const rules = registry.rules.map(rule => ({
    ...rule,
    sessions: Array.isArray(rule.sessions) ? [...rule.sessions] : [],
    days: Array.isArray(rule.days) ? [...rule.days] : [],
    evidence: Array.isArray(rule.evidence) ? rule.evidence.map(e => ({ ...e })) : [],
    history: Array.isArray(rule.history) ? rule.history.map(h => ({ ...h })) : [],
  }))
  const id = ruleId(normalized)
  let rule = rules.find(item => item.id === id)
  const old = applySupersedes(rules, id, supersedes, now)
  if (rule) {
    const from = rule.status
    if (from === "forgotten") {
      rule.evidence = []
      rule.sessions = []
      rule.days = []
      rule.occurrences = 0
      delete rule.forgottenAt
      delete rule.forgetReason
      delete rule.supersededBy
    }
    rule.text = normalized
    rule.matchKey = ruleMatchKey(normalized)
    rule.scope = paths.scope
    rule.status = "active"
    rule.source = "manual"
    rule.auto = false
    rule.explicit = false
    rule.approvedAt = now
    rule.lastActiveAt = now
    rule.updatedAt = now
    delete rule.dormantAt
    delete rule.dormantReason
    delete rule.compressedAt
    delete rule.compressedReason
    delete rule.compressedSummary
    delete rule.rejectedAt
    if (old) rule.supersedes = old.id
    if (typeof check === "string") rule.check = check.trim() || null
    if (from !== "active") recordHistory(rule, now, from, "active", "manual-register")
  } else {
    rule = {
      id,
      text: normalized,
      matchKey: ruleMatchKey(normalized),
      scope: paths.scope,
      status: "active",
      source: "manual",
      auto: false,
      explicit: false,
      createdAt: now,
      updatedAt: now,
      approvedAt: now,
      lastActiveAt: now,
      sessions: [],
      days: [],
      occurrences: 0,
      evidence: [],
      modelUses: 0,
      modelHits: 0,
      correctionCount: 0,
      check: typeof check === "string" ? (check.trim() || null) : null,
      history: [{ time: now, from: null, to: "active", reason: "manual-register" }],
    }
    if (old) rule.supersedes = old.id
    rules.push(rule)
  }
  const conflicts = cloneConflicts(registry.conflicts)
  const manualRules = readManualAgentsRules(paths)
  const manualConflict = detectManualConflicts(rule, manualRules, { ...L2_DEFAULTS, ...options }).length > 0
  if (!manualConflict) {
    applyTargetConflicts({ rules, conflicts, target: rule, now, human: true, options: { ...L2_DEFAULTS, ...options } })
  }
  const finalized = finalize({ paths, registry: { ...registry, rules, conflicts }, now, tokenBudget, options, protectedIds: new Set([rule.id]) })
  const saved = finalized.registry.rules.find(item => item.id === rule.id) ?? rule
  return { rule: saved, sync: finalized.sync, transitions: finalized.life.transitions, superseded: old?.id, conflicts: finalized.registry.conflicts.filter(item => item.newRuleId === rule.id || item.oldRuleId === rule.id) }
}

export function forgetRule({ workspace, id, reason, dataDir, scope = "workspace", tokenBudget, now = Date.now(), options = {} } = {}) {
  const paths = contextFor(workspace, dataDir, scope)
  const registry = readRegistry(paths.registryFile)
  const rules = registry.rules.map(rule => ({
    ...rule,
    sessions: Array.isArray(rule.sessions) ? [...rule.sessions] : [],
    days: Array.isArray(rule.days) ? [...rule.days] : [],
    evidence: Array.isArray(rule.evidence) ? rule.evidence.map(e => ({ ...e })) : [],
    history: Array.isArray(rule.history) ? rule.history.map(h => ({ ...h })) : [],
  }))
  const rule = rules.find(item => item.id === id)
  if (!rule) throw new Error("rule not found: " + String(id))
  if (rule.status !== "forgotten") {
    const note = typeof reason === "string" && reason.trim() !== "" ? "explicit: " + reason.trim() : "explicit"
    markForgotten(rule, now, note)
  }
  const conflicts = cloneConflicts(registry.conflicts)
  resolveOpenConflictsForRule(conflicts, rule.id, item => item.newRuleId === rule.id
    ? { kept: item.oldRuleId, retired: rule.id, outcome: "kept-old" }
    : { kept: item.newRuleId, retired: rule.id, outcome: "kept-other" }, now)
  const finalized = finalize({ paths, registry: { ...registry, rules, conflicts }, now, tokenBudget, options })
  const saved = finalized.registry.rules.find(item => item.id === rule.id) ?? rule
  return { rule: saved, sync: finalized.sync, transitions: finalized.life.transitions }
}

export function recordModelUse({ workspace, id, kind = "hit", dataDir, scope = "workspace", tokenBudget, now = Date.now(), options = {} } = {}) {
  if (kind !== "use" && kind !== "hit") throw new Error("kind must be use or hit")
  const paths = contextFor(workspace, dataDir, scope)
  const registry = readRegistry(paths.registryFile)
  const rules = registry.rules.map(rule => ({
    ...rule,
    sessions: Array.isArray(rule.sessions) ? [...rule.sessions] : [],
    days: Array.isArray(rule.days) ? [...rule.days] : [],
    evidence: Array.isArray(rule.evidence) ? rule.evidence.map(e => ({ ...e })) : [],
    history: Array.isArray(rule.history) ? rule.history.map(h => ({ ...h })) : [],
  }))
  const rule = rules.find(item => item.id === id)
  if (!rule) throw new Error("rule not found: " + String(id))
  if (rule.status !== "active") throw new Error("rule is not active: " + String(id))
  if (kind === "use") rule.modelUses = (Number.isFinite(rule.modelUses) ? rule.modelUses : 0) + 1
  else rule.modelHits = (Number.isFinite(rule.modelHits) ? rule.modelHits : 0) + 1
  rule.lastModelAt = now
  rule.lastActiveAt = Math.max(rule.lastActiveAt ?? 0, now)
  rule.updatedAt = now
  const finalized = finalize({ paths, registry: { ...registry, rules }, now, tokenBudget, options })
  const saved = finalized.registry.rules.find(item => item.id === rule.id) ?? rule
  return { rule: saved, sync: finalized.sync, transitions: finalized.life.transitions }
}

export function recordCorrection({ workspace, id, reason, dataDir, scope = "workspace", tokenBudget, now = Date.now(), options = {} } = {}) {
  const paths = contextFor(workspace, dataDir, scope)
  const registry = readRegistry(paths.registryFile)
  const rules = registry.rules.map(rule => ({
    ...rule,
    sessions: Array.isArray(rule.sessions) ? [...rule.sessions] : [],
    days: Array.isArray(rule.days) ? [...rule.days] : [],
    evidence: Array.isArray(rule.evidence) ? rule.evidence.map(e => ({ ...e })) : [],
    history: Array.isArray(rule.history) ? rule.history.map(h => ({ ...h })) : [],
  }))
  const rule = rules.find(item => item.id === id)
  if (!rule) throw new Error("rule not found: " + String(id))
  if (rule.status === "forgotten") throw new Error("rule is already forgotten: " + String(id))
  rule.correctionCount = (Number.isFinite(rule.correctionCount) ? rule.correctionCount : 0) + 1
  rule.lastCorrectionAt = now
  if (typeof reason === "string" && reason.trim() !== "") rule.lastCorrectionReason = reason.trim()
  rule.updatedAt = now
  const finalized = finalize({ paths, registry: { ...registry, rules }, now, tokenBudget, options })
  const saved = finalized.registry.rules.find(item => item.id === rule.id) ?? rule
  return { rule: saved, sync: finalized.sync, transitions: finalized.life.transitions }
}
function commandTokens(raw) {
  const out = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let m
  while ((m = re.exec(String(raw ?? ""))) !== null) out.push(m[1] ?? m[2] ?? m[3])
  return out
}

function l2ReviewSummary({ workspace, dataDir, scope = "workspace", options = {}, tokenBudget } = {}) {
  const loaded = loadWorkspaceRules({ workspace, dataDir, scope })
  const rules = loaded.registry.rules ?? []
  const conflicts = loaded.registry.conflicts ?? []
  const counts = {}
  for (const rule of rules) counts[rule.status] = (counts[rule.status] ?? 0) + 1
  const lines = [
    "L2 [" + scope + "] " + (loaded.cwdRaw ?? ""),
    "active=" + (counts.active ?? 0) + " compressed=" + (counts.compressed ?? 0) + " dormant=" + (counts.dormant ?? 0) + " candidate=" + (counts.candidate ?? 0) + " rejected=" + (counts.rejected ?? 0) + " forgotten=" + (counts.forgotten ?? 0),
    "open conflicts=" + conflicts.filter(item => item.status === "open").length + " resolved=" + conflicts.filter(item => item.status === "resolved").length,
  ]
  const open = conflicts.filter(item => item.status === "open")
  if (open.length > 0) {
    lines.push("", "Open conflicts (approve new id to keep it; reject to keep old):")
    for (const item of open.slice(0, 10)) {
      lines.push("- [" + item.id + "] new=" + item.newRuleId + " old=" + item.oldRuleId + " reason=" + item.reason
        + (item.manual ? " (manual " + item.oldSource + ": " + JSON.stringify(String(item.oldText ?? "").slice(0, 80)) + ")" : ""))
    }
  }
  const candidates = rules.filter(rule => rule.status === "candidate")
  if (candidates.length > 0) {
    lines.push("", "Candidates (approve/reject):")
    for (const rule of candidates.slice(0, 15)) {
      lines.push("- " + rule.id + " " + JSON.stringify(String(rule.text ?? "").slice(0, 100)) + " occ=" + (rule.occurrences ?? 0))
    }
    if (candidates.length > 15) lines.push("- ... " + (candidates.length - 15) + " more")
  }
  const active = rules.filter(rule => rule.status === "active" || rule.status === "compressed")
  if (active.length > 0) {
    lines.push("", "Active/compressed:")
    for (const rule of active.slice(0, 15)) {
      lines.push("- [" + rule.status + "] " + rule.id + " " + JSON.stringify(String(rule.text ?? "").slice(0, 80)) + " score=" + computeRuleScore(rule, Date.now()) + " hit=" + (rule.modelHits ?? 0) + " use=" + (rule.modelUses ?? 0) + " corrections=" + (rule.correctionCount ?? 0) + " violations=" + (rule.violationCount ?? 0))
    }
  }
  if (candidates.length === 0 && open.length === 0) lines.push("", "No pending L2 review items.")
  return lines.join("\n")
}

/** Non-blocking human command behind /l2; also usable from tests without a running agent. */
export function runL2Command({ workspace, dataDir, rawInput = "", options = {}, tokenBudget, semanticReviewer } = {}) {
  let tokens = commandTokens(rawInput)
  let scope = "workspace"
  if (tokens[0] === "global" || tokens[0] === "全局") { scope = "global"; tokens = tokens.slice(1) }
  tokens = tokens.filter(token => { if (token === "--global") { scope = "global"; return false } return true })
  const command = (tokens.shift() ?? "list").toLowerCase()
  const flag = name => { const i = tokens.indexOf(name); if (i < 0) return undefined; const v = tokens[i + 1]; tokens.splice(i, 2); return v }
  const check = flag("--check")
  const reason = flag("--reason")
  const kind = flag("--kind")
  const text = flag("--text")
  const common = { workspace, dataDir, scope, options, tokenBudget }
  try {
    if (command === "help" || command === "-h" || command === "--help") {
      return { kind: "success", text: [
        "Usage: /l2 [global] <command>",
        "  list | review            show counts, candidates, conflicts, active rules",
        "  approve <id> [--text ...] [--check ...]   approve a candidate",
        "  reject <id>              reject a candidate",
        "  register <text...> [--check ...]         explicitly register a rule",
        "  hit <id> [use|hit]        record a model use/hit",
        "  correct <id> [--reason ...]               record a human correction",
        "  forget <id> [--reason ...]               clear a rule body",
        "  conflicts                list open/resolved conflicts",
        "  semantic                 offline current-model review of ambiguous rule pairs",
        "  lifecycle                run aging/budget/conflict reconciliation",
        "Add global before the command (or --global) to target the global AGENTS.md scope.",
      ].join("\n") }
    }
    if (command === "semantic") {
      if (!semanticReviewer) return { kind: "error", text: "当前无法调用模型做语义评审（需要 DSH 的 llm 服务和当前模型选择）。" }
      return reviewSemanticConflicts({ ...common, reviewer: semanticReviewer })
        .then(result => ({ kind: "success", text: result.text }))
        .catch(error => ({ kind: "error", text: "semantic review failed: " + (error?.message ?? String(error)) }))
    }
    if (command === "list" || command === "review") return { kind: "success", text: l2ReviewSummary(common) }
    if (command === "conflicts") {
      const loaded = loadWorkspaceRules({ workspace, dataDir, scope })
      const items = loaded.registry.conflicts ?? []
      if (items.length === 0) return { kind: "success", text: "No L2 conflicts." }
      const lines = items.map(item => "- [" + item.status + "] " + item.id + " new=" + item.newRuleId + " old=" + item.oldRuleId + " reason=" + item.reason + (item.manual ? " (manual " + item.oldSource + ")" : "") + (item.resolution ? " -> " + JSON.stringify(item.resolution) : ""))
      return { kind: "success", text: lines.join("\n") }
    }
    if (command === "approve") {
      const id = tokens[0]
      if (!id) return { kind: "error", text: "approve requires a rule id" }
      const result = approveRule({ ...common, id, text, check })
      if (result.rule.status === "active") return { kind: "success", text: "approved " + result.rule.id + "; active=" + result.sync.selected.length + " omitted=" + result.sync.omitted.length }
      return { kind: "error", text: "held as " + result.rule.status + ": " + result.rule.id + " (open conflict; edit AGENTS.md or reject first)" }
    }
    if (command === "reject") {
      const id = tokens[0]
      if (!id) return { kind: "error", text: "reject requires a rule id" }
      const result = rejectRule({ ...common, id })
      return { kind: "success", text: "rejected " + result.rule.id + (result.keptOld ? "; kept old rule(s)" : "") }
    }
    if (command === "register" || command === "add") {
      const ruleText = tokens.join(" ").trim()
      if (!ruleText) return { kind: "error", text: "register requires rule text" }
      const result = addManualRule({ ...common, text: ruleText, check })
      if (result.rule.status === "active") return { kind: "success", text: "registered " + result.rule.id + "; active=" + result.sync.selected.length + " omitted=" + result.sync.omitted.length }
      return { kind: "error", text: "held as " + result.rule.status + ": " + result.rule.id + " (open conflict; see /l2 conflicts)" }
    }
    if (command === "hit") {
      const id = tokens[0]
      if (!id) return { kind: "error", text: "hit requires a rule id" }
      const useKind = kind === "use" || tokens[1] === "use" ? "use" : "hit"
      const result = recordModelUse({ ...common, id, kind: useKind })
      return { kind: "success", text: "recorded " + useKind + " for " + result.rule.id + "; use=" + (result.rule.modelUses ?? 0) + " hit=" + (result.rule.modelHits ?? 0) }
    }
    if (command === "correct") {
      const id = tokens[0]
      if (!id) return { kind: "error", text: "correct requires a rule id" }
      const result = recordCorrection({ ...common, id, reason: reason ?? tokens.slice(1).join(" ") })
      return { kind: "success", text: "recorded correction for " + result.rule.id + "; corrections=" + (result.rule.correctionCount ?? 0) }
    }
    if (command === "forget") {
      const id = tokens[0]
      if (!id) return { kind: "error", text: "forget requires a rule id" }
      const result = forgetRule({ ...common, id, reason })
      return { kind: "success", text: "forgot " + result.rule.id }
    }
    if (command === "lifecycle") {
      const result = runLifecycle(common)
      return { kind: "success", text: "lifecycle changed=" + result.changed + " transitions=" + result.transitions.length + " active=" + result.sync.selected.length + " omitted=" + result.sync.omitted.length }
    }
    return { kind: "error", text: "unknown /l2 command: " + command + " (try /l2 help)" }
  } catch (error) {
    return { kind: "error", text: "L2 command failed: " + (error?.message ?? String(error)) }
  }
}
function ruleSemanticHash(rule, scope = "workspace") {
  return createHash("sha256").update([scope, rule?.id ?? "", rule?.text ?? "", rule?.check ?? ""].join("|")).digest("hex").slice(0, 12)
}

function semanticPairKey(newRule, oldRule, newScope, oldScope) {
  return newScope + ":" + ruleSemanticHash(newRule, newScope) + "|" + oldScope + ":" + ruleSemanticHash(oldRule, oldScope)
}

function semanticConflictExists(conflicts, newId, oldId) {
  return (conflicts ?? []).some(item => item.newRuleId === newId && item.oldRuleId === oldId)
}

/** Build a small set of candidate rule pairs for the offline current-model reviewer. */
export function collectSemanticPairs({ rules = [], conflicts = [], globalRules = [], reviews = [], options = {} } = {}) {
  const o = { ...L2_DEFAULTS, ...options }
  const maxPairs = Number.isFinite(o.semanticMaxPairs) ? Math.max(1, o.semanticMaxPairs) : 6
  const minShared = Number.isFinite(o.semanticMinShared) ? Math.max(1, o.semanticMinShared) : 1
  const cached = new Set((reviews ?? []).map(item => item.key))
  const pairs = []
  const seen = new Set()
  const activeish = rule => rule?.status === "active" || rule?.status === "candidate"
  const addPair = (newRule, oldRule, newScope, oldScope, crossScope) => {
    if (!newRule || !oldRule || newRule.id === oldRule.id) return
    if (crossScope && newRule.status !== "active") return
    if (!activeish(newRule) || !activeish(oldRule)) return
    if (detectRuleConflict(newRule, oldRule, o)) return
    if (semanticConflictExists(conflicts, newRule.id, oldRule.id)) return
    const key = semanticPairKey(newRule, oldRule, newScope, oldScope)
    if (cached.has(key) || seen.has(key)) return
    const A = contentTokens(newRule.text)
    const B = contentTokens(oldRule.text)
    let shared = 0
    for (const token of A) if (B.has(token)) shared += 1
    if (shared < minShared) return
    seen.add(key)
    pairs.push({ key, newRule, oldRule, newScope, oldScope, crossScope, shared })
  }
  const local = (rules ?? []).filter(activeish)
  for (let i = 0; i < local.length; i++) {
    for (let j = i + 1; j < local.length; j++) {
      const a = local[i]
      const b = local[j]
      if (a.status !== "active" && b.status !== "active") continue
      let oldRule = a
      let newRule = b
      if (a.status === "active" && b.status !== "active") { oldRule = a; newRule = b }
      else if (b.status === "active" && a.status !== "active") { oldRule = b; newRule = a }
      else {
        const ta = Math.max(a.approvedAt ?? 0, a.promotedAt ?? 0, a.createdAt ?? 0)
        const tb = Math.max(b.approvedAt ?? 0, b.promotedAt ?? 0, b.createdAt ?? 0)
        if (ta <= tb) { oldRule = a; newRule = b } else { oldRule = b; newRule = a }
      }
      addPair(newRule, oldRule, "workspace", "workspace", false)
    }
  }
  if ((globalRules ?? []).length > 0) {
    for (const workspaceRule of (rules ?? []).filter(rule => rule.status === "active")) {
      for (const globalRule of (globalRules ?? []).filter(rule => rule.status === "active")) {
        addPair(workspaceRule, globalRule, "workspace", "global", true)
      }
    }
  }
  pairs.sort((a, b) => b.shared - a.shared)
  return pairs.slice(0, maxPairs)
}

/** Ask the current model to judge only ambiguous pairs the deterministic detector did not flag. */
export function buildSemanticConflictPrompt(pairs) {
  const payload = pairs.map(pair => ({
    pair: pair.key,
    crossScope: pair.crossScope === true,
    A: { rule: pair.newRule.text, status: pair.newRule.status, source: pair.newRule.source ?? "unknown", scope: pair.newScope },
    B: { rule: pair.oldRule.text, status: pair.oldRule.status, source: pair.oldRule.source ?? "unknown", scope: pair.oldScope },
  }))
  return [
    "你是严格的规则冲突评审员。判断每一对规则能否同时遵守；只做文字判断，不执行规则。",
    "判定口径：",
    "1. conflict：两条规则在相同触发场景下会要求互相矛盾的行为、相反顺序、互斥格式/数值，或一条明确否定另一条；",
    "   同义改写、隐含矛盾、跨语言改写、上下位条件导致的实际冲突都算 conflict。",
    "2. refine：一条是另一条的细化、补充或例外，两者可同时遵守，不算冲突。",
    "3. unrelated：主题不同、场景不同，或仅共享泛化词，可同时遵守。",
    "4. uncertain：信息不足，不能确定。",
    "A 是较新的/workspace 规则；B 是较旧的/global 规则。跨作用域时 workspace 规则优先，但仍需报告是否冲突。",
    "只输出 JSON 数组，不要 Markdown、不要解释、不要代码块。每项格式：",
    "{\"pair\":\"<原样 pair>\",\"relation\":\"conflict|refine|unrelated|uncertain\",\"confidence\":0.0到1.0,\"conflictType\":\"简短类型\",\"reason\":\"不超过80字中文理由\"}",
    "必须覆盖输入中的每个 pair；不确定时 relation=uncertain、confidence 降低。",
    "输入：",
    JSON.stringify(payload),
  ].join("\n")
}

export function parseSemanticVerdicts(raw, pairs) {
  let text = String(raw ?? "").trim()
  text = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim()
  const start = text.indexOf("[")
  const end = text.lastIndexOf("]")
  if (start < 0 || end < start) {
    const preview = text.replace(/\s+/g, " ").slice(0, 160)
    throw new Error("model did not return a JSON array" + (preview ? " (raw: " + preview + ")" : " (empty response)"))
  }
  let parsed
  try { parsed = JSON.parse(text.slice(start, end + 1)) } catch (error) { throw new Error("model returned invalid JSON: " + (error?.message ?? error)) }
  if (!Array.isArray(parsed)) throw new Error("model verdicts are not a JSON array")
  const byKey = new Map()
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue
    const key = String(item.pair ?? item.key ?? item.id ?? "")
    if (!key) continue
    const relationRaw = String(item.relation ?? item.verdict ?? "uncertain").toLowerCase()
    const relation = ["conflict", "refine", "unrelated", "uncertain"].includes(relationRaw) ? relationRaw : "uncertain"
    const confidenceRaw = Number(item.confidence)
    const confidence = Number.isFinite(confidenceRaw) ? Math.min(1, Math.max(0, confidenceRaw)) : 0.5
    byKey.set(key, { relation, confidence, conflictType: String(item.conflictType ?? item.type ?? "").slice(0, 60), reason: String(item.reason ?? "").slice(0, 240) })
  }
  return (pairs ?? []).map(pair => ({ key: pair.key, ...(byKey.get(pair.key) ?? { relation: "uncertain", confidence: 0, conflictType: "", reason: "model omitted this pair" }) }))
}

async function callSemanticReviewer(reviewer, prompt) {
  if (!reviewer) throw new Error("semantic reviewer is not available")
  const fn = typeof reviewer === "function" ? reviewer : reviewer.review
  if (typeof fn !== "function") throw new Error("semantic reviewer has no review function")
  const result = await fn(prompt)
  if (typeof result === "string") return { text: result, provider: undefined, model: undefined }
  return { text: String(result?.text ?? ""), provider: result?.provider, model: result?.model }
}

/** Apply model verdicts: semantic conflicts only create open conflicts (and hold active new rules); never silently delete rules. */
export function applySemanticVerdicts({ rules = [], conflicts = [], reviews = [], pairs = [], verdicts = [], now = Date.now(), provider, model, options = {} } = {}) {
  const o = { ...L2_DEFAULTS, ...options }
  const maxReviews = Number.isFinite(o.semanticReviewLimit) ? o.semanticReviewLimit : 100
  const minConfidence = Number.isFinite(o.semanticMinConfidence) ? o.semanticMinConfidence : 0.6
  const nextReviews = (reviews ?? []).map(item => ({ ...item }))
  const transitions = []
  let changed = false
  let conflictsAdded = 0
  const byKey = new Map((pairs ?? []).map(pair => [pair.key, pair]))
  for (const verdict of verdicts ?? []) {
    const pair = byKey.get(verdict.key)
    if (!pair) continue
    const record = {
      key: pair.key,
      relation: verdict.relation,
      confidence: verdict.confidence,
      conflictType: verdict.conflictType ?? "",
      reason: verdict.reason ?? "",
      provider: provider ?? null,
      model: model ?? null,
      at: now,
      crossScope: pair.crossScope === true,
      newRuleId: pair.newRule.id,
      oldRuleId: pair.oldRule.id,
      newScope: pair.newScope,
      oldScope: pair.oldScope,
      newText: String(pair.newRule.text ?? "").slice(0, 200),
      oldText: String(pair.oldRule.text ?? "").slice(0, 200),
    }
    const idx = nextReviews.findIndex(item => item.key === record.key)
    if (idx >= 0) nextReviews[idx] = record; else nextReviews.push(record)
    if (nextReviews.length > maxReviews) nextReviews.splice(0, nextReviews.length - maxReviews)
    changed = true
    if (verdict.relation !== "conflict" || verdict.confidence < minConfidence) continue
    if (semanticConflictExists(conflicts, pair.newRule.id, pair.oldRule.id)) continue
    if (pair.crossScope) {
      const base = "C-" + createHash("sha256").update(["semantic-cross", pair.newRule.id, pair.oldRule.id].join("|")).digest("hex").slice(0, 8)
      let id = base
      let n = 2
      while (conflicts.some(item => item.id === id)) { id = base + "-" + n; n += 1 }
      conflicts.push({
        id,
        ruleIds: [pair.newRule.id, pair.oldRule.id],
        newRuleId: pair.newRule.id,
        oldRuleId: pair.oldRule.id,
        newScope: "workspace",
        oldScope: "global",
        scope: "cross-scope",
        semantic: true,
        reason: "semantic:" + (verdict.conflictType || "conflict"),
        details: { confidence: verdict.confidence, reason: verdict.reason, conflictType: verdict.conflictType, provider: provider ?? null, model: model ?? null, pair: pair.key },
        createdAt: now,
        status: "resolved",
        resolvedAt: now,
        resolution: { kept: pair.newRule.id, retired: null, outcome: "kept-workspace", precedence: "workspace-over-global" },
      })
      conflictsAdded += 1
      changed = true
      continue
    }
    const newRule = rules.find(rule => rule.id === pair.newRule.id)
    const oldRule = rules.find(rule => rule.id === pair.oldRule.id)
    if (!newRule || !oldRule) continue
    if (newRule.status === "active") {
      recordHistory(newRule, now, "active", "candidate", "conflict-semantic")
      newRule.status = "candidate"
      newRule.updatedAt = now
      transitions.push({ id: newRule.id, from: "active", to: "candidate", reason: "conflict-semantic" })
    }
    const base = "C-" + createHash("sha256").update(["semantic", newRule.id, oldRule.id].join("|")).digest("hex").slice(0, 8)
    let id = base
    let n = 2
    while (conflicts.some(item => item.id === id)) { id = base + "-" + n; n += 1 }
    conflicts.push({
      id,
      ruleIds: [newRule.id, oldRule.id],
      newRuleId: newRule.id,
      oldRuleId: oldRule.id,
      scope: "workspace",
      semantic: true,
      reason: "semantic:" + (verdict.conflictType || "conflict"),
      details: { confidence: verdict.confidence, reason: verdict.reason, conflictType: verdict.conflictType, provider: provider ?? null, model: model ?? null, pair: pair.key },
      createdAt: now,
      status: "open",
      resolution: null,
    })
    conflictsAdded += 1
    changed = true
  }
  return { changed, reviews: nextReviews, transitions, conflictsAdded }
}

async function callSemanticBatch(reviewer, pairs) {
  const prompt = buildSemanticConflictPrompt(pairs)
  const result = await callSemanticReviewer(reviewer, prompt)
  const verdicts = parseSemanticVerdicts(result.text, pairs)
  return { verdicts, provider: result.provider, model: result.model }
}

async function applySemanticReviewToState({ rules, conflicts, globalRules = [], existingReviews = [], reviewer, now = Date.now(), options = {} } = {}) {
  const o = { ...L2_DEFAULTS, ...options }
  const pairs = collectSemanticPairs({ rules, conflicts, globalRules, reviews: existingReviews, options: o })
  if (pairs.length === 0) return { changed: false, reviewed: 0, conflictsAdded: 0, reviews: existingReviews ?? [], pairs: [], provider: undefined, model: undefined }
  const batchSize = Math.max(1, Math.min(pairs.length, Number.isFinite(o.semanticBatchSize) ? Math.floor(o.semanticBatchSize) : L2_DEFAULTS.semanticBatchSize))
  const verdicts = []
  const failed = []
  let provider
  let model
  let calls = 0
  for (let i = 0; i < pairs.length; i += batchSize) {
    const batch = pairs.slice(i, i + batchSize)
    calls += 1
    try {
      const result = await callSemanticBatch(reviewer, batch)
      verdicts.push(...result.verdicts)
      if (result.provider !== undefined) provider = result.provider
      if (result.model !== undefined) model = result.model
    } catch (error) {
      if (batch.length <= 1) {
        failed.push(error?.message ?? String(error))
        continue
      }
      // A larger prompt can exceed a reasoning model's output budget; isolate each pair.
      for (const pair of batch) {
        calls += 1
        try {
          const result = await callSemanticBatch(reviewer, [pair])
          verdicts.push(...result.verdicts)
          if (result.provider !== undefined) provider = result.provider
          if (result.model !== undefined) model = result.model
        } catch (singleError) {
          failed.push(singleError?.message ?? String(singleError))
        }
      }
    }
  }
  if (verdicts.length === 0 && failed.length > 0) throw new Error(failed[0])
  if (verdicts.length === 0) return { changed: false, reviewed: 0, conflictsAdded: 0, reviews: existingReviews ?? [], pairs, provider, model, calls, errors: failed }
  const applied = applySemanticVerdicts({ rules, conflicts, reviews: existingReviews, pairs, verdicts, now, provider, model, options: o })
  return { ...applied, reviewed: verdicts.length, calls, pairs, provider, model, ...(failed.length > 0 ? { errors: failed } : {}) }
}

/** On-demand offline semantic conflict review (/l2 semantic). */
export async function reviewSemanticConflicts({ workspace, dataDir, scope = "workspace", reviewer, now = Date.now(), tokenBudget, options = {} } = {}) {
  const paths = contextFor(workspace, dataDir, scope)
  const registry = readRegistry(paths.registryFile)
  const rules = registry.rules.map(rule => ({
    ...rule,
    sessions: Array.isArray(rule.sessions) ? [...rule.sessions] : [],
    days: Array.isArray(rule.days) ? [...rule.days] : [],
    evidence: Array.isArray(rule.evidence) ? rule.evidence.map(e => ({ ...e })) : [],
    history: Array.isArray(rule.history) ? rule.history.map(h => ({ ...h })) : [],
  }))
  const conflicts = cloneConflicts(registry.conflicts)
  const globalRules = scope === "workspace" ? siblingGlobalRules(paths) : []
  const applied = await applySemanticReviewToState({ rules, conflicts, globalRules, existingReviews: registry.semanticReviews ?? [], reviewer, now, options: { ...L2_DEFAULTS, ...options, scope } })
  const nextRegistry = { ...registry, rules, conflicts, semanticReviews: applied.reviews, updatedAt: applied.changed ? now : registry.updatedAt }
  if (applied.changed) {
    const finalized = finalize({ paths, registry: nextRegistry, now, tokenBudget, options })
    const errors = applied.errors?.length ? " errors=" + applied.errors.length : ""
    return { ...applied, ruleCount: rules.length, sync: finalized.sync, transitions: [...(applied.transitions ?? []), ...(finalized.life?.transitions ?? [])], text: "semantic review: pairs=" + applied.reviewed + " conflictsAdded=" + applied.conflictsAdded + " model=" + ((applied.provider ?? "?") + "/" + (applied.model ?? "?")) + errors }
  }
  const errors = applied.errors?.length ? " errors=" + applied.errors.length : ""
  return { ...applied, ruleCount: rules.length, text: "semantic review: pairs=" + applied.reviewed + " conflictsAdded=0 model=" + ((applied.provider ?? "?") + "/" + (applied.model ?? "?")) + errors }
}
export function syncWorkspaceRules({ workspace, dataDir, scope = "workspace", tokenBudget, now = Date.now(), options = {} } = {}) {
  const paths = contextFor(workspace, dataDir, scope)
  const registry = readRegistry(paths.registryFile)
  const manualRules = readManualAgentsRules(paths)
  const globalRules = paths.scope === "workspace" ? siblingGlobalRules(paths) : []
  const life = applyLifecycle({ registry, now, tokenBudget, options: { ...options, scope: paths.scope }, manualRules, globalRules })
  const next = { ...life.registry, version: 1, workspace: paths.cwdRaw }
  if (life.changed) next.updatedAt = now
  if (life.changed) writeRegistry(paths.registryFile, next)
  const sync = syncAgentsFile({ agentsFile: paths.agentsFile, rules: next.rules, tokenBudget, now, options })
  return { ...paths, sync, transitions: life.transitions }
}
