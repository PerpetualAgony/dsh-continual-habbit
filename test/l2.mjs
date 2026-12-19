import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import {
  RULES_END,
  RULES_START,
  addManualRule,
  applyLifecycle,
  applyObservableChecks,
  applyManagedBlock,
  approveRule,
  computeRuleScore,
  detectRuleConflict,
  extractDirectiveCandidates,
  forgetRule,
  loadWorkspaceRules,
  normalizeRuleText,
  observeWorkspace,
  planRuleUpdates,
  readRegistry,
  recordCorrection,
  recordModelUse,
  rejectRule,
  renderManagedBlock,
  ruleId,
  runL2Command,
  runLifecycle,
  selectActiveRules,
  syncWorkspaceRules,
  workspacePaths,
  writeRegistry,
} from '../l2.js'

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

function textEvent(seq, text, options = {}) {
  return {
    type: 'user/message',
    seq,
    time: options.time ?? 1700000000000 + seq * 1000,
    data: {
      source: { kind: options.kind ?? 'user' },
      content: [{ type: 'text', text }],
    },
  }
}

function tempDir(label) {
  return mkdtempSync(join(tmpdir(), 'dsh-continual-habbit-l2-' + label + '-'))
}

test('extract: repeated and single directives, ignores injected/ephemeral/non-directive', () => {
  const repeated = '以后文档类交付先从 Markdown 开始'
  const single = '不要用互联网黑话'
  const sessions = [
    { sessionId: 's1', events: [textEvent(1, repeated), textEvent(2, repeated)] },
    { sessionId: 's2', events: [textEvent(1, repeated)] },
    { sessionId: 's3', events: [textEvent(1, single)] },
    { sessionId: 's4', events: [textEvent(1, single, { kind: 'continuity' })] },
    { sessionId: 's5', events: [textEvent(1, '这次先这样，不要写太长')] },
    { sessionId: 's6', events: [textEvent(1, '今天天气不错')] },
  ]
  const candidates = extractDirectiveCandidates(sessions, { minRepeatsForAuto: 3 })
  assert.equal(candidates.length, 2)
  const rep = candidates.find(item => item.text === repeated)
  const one = candidates.find(item => item.text === single)
  assert.ok(rep)
  assert.equal(rep.sessionCount, 2)
  assert.equal(rep.occurrenceCount, 3)
  assert.equal(rep.evidence.length, 3)
  assert.ok(one)
  assert.equal(one.sessionCount, 1)
  assert.equal(one.evidence.length, 1)
  assert.equal(one.id, ruleId(single))
  assert.equal(rep.id, ruleId(repeated))
})

test('extract: long messages over maxTextChars are skipped', () => {
  const long = '以后' + '很长的说明'.repeat(100)
  const candidates = extractDirectiveCandidates([{ sessionId: 's1', events: [textEvent(1, long)] }], { maxTextChars: 80 })
  assert.equal(candidates.length, 0)
})

test('plan: 2 human messages stay candidate; 3 auto-activate; re-scan is idempotent', () => {
  const repeated = '以后文档类交付先从 Markdown 开始'
  const single = '不要用互联网黑话'
  const candidates2 = extractDirectiveCandidates([
    { sessionId: 's1', events: [textEvent(1, repeated)] },
    { sessionId: 's2', events: [textEvent(1, repeated)] },
    { sessionId: 's4', events: [textEvent(1, single)] },
  ], { minRepeatsForAuto: 3 })
  const first = planRuleUpdates({ existingRules: [], candidates: candidates2, now: 100, options: { minRepeatsForAuto: 3 } })
  assert.equal(first.changed, true)
  assert.equal(first.added.length, 2)
  assert.deepEqual(first.promoted, [])
  const pending = first.rules.find(rule => rule.id === ruleId(repeated))
  const candidate = first.rules.find(rule => rule.id === ruleId(single))
  assert.equal(pending.status, 'candidate')
  assert.equal(pending.source, 'directive')
  assert.equal(pending.sessions.length, 2)
  assert.equal(candidate.status, 'candidate')
  assert.equal(candidate.check, null)

  const candidates3 = extractDirectiveCandidates([
    { sessionId: 's1', events: [textEvent(1, repeated)] },
    { sessionId: 's2', events: [textEvent(1, repeated)] },
    { sessionId: 's3', events: [textEvent(1, repeated)] },
    { sessionId: 's4', events: [textEvent(1, single)] },
  ], { minRepeatsForAuto: 3 })
  const promoted = planRuleUpdates({ existingRules: first.rules, candidates: candidates3, now: 200, options: { minRepeatsForAuto: 3 } })
  assert.equal(promoted.changed, true)
  assert.deepEqual(promoted.promoted, [ruleId(repeated)])
  const active = promoted.rules.find(rule => rule.id === ruleId(repeated))
  assert.equal(active.status, 'active')
  assert.equal(active.source, 'repeated-prompt')
  assert.equal(active.auto, true)
  assert.equal(active.sessions.length, 3)

  const again = planRuleUpdates({ existingRules: promoted.rules, candidates: candidates3, now: 300, options: { minRepeatsForAuto: 3 } })
  assert.equal(again.changed, false)
  assert.equal(again.added.length, 0)
  assert.equal(again.promoted.length, 0)
  assert.equal(again.rules.find(rule => rule.id === ruleId(repeated)).repeatedAfterActive, undefined)
})

test('plan: candidate promotes on the 3rd message; rejected is not revived; active repeat is recorded', () => {
  const single = '不要用互联网黑话'
  const c1 = extractDirectiveCandidates([{ sessionId: 's1', events: [textEvent(1, single)] }])
  const first = planRuleUpdates({ existingRules: [], candidates: c1, now: 100, options: { minRepeatsForAuto: 3 } })
  assert.equal(first.rules[0].status, 'candidate')
  const c2 = extractDirectiveCandidates([
    { sessionId: 's1', events: [textEvent(1, single)] },
    { sessionId: 's2', events: [textEvent(1, single)] },
  ])
  const second = planRuleUpdates({ existingRules: first.rules, candidates: c2, now: 200, options: { minRepeatsForAuto: 3 } })
  assert.equal(second.rules[0].status, 'candidate')
  assert.equal(second.promoted.length, 0)
  const c3 = extractDirectiveCandidates([
    { sessionId: 's1', events: [textEvent(1, single)] },
    { sessionId: 's2', events: [textEvent(1, single)] },
    { sessionId: 's3', events: [textEvent(1, single)] },
  ])
  const promoted = planRuleUpdates({ existingRules: second.rules, candidates: c3, now: 300, options: { minRepeatsForAuto: 3 } })
  assert.equal(promoted.rules[0].status, 'active')
  assert.deepEqual(promoted.promoted, [ruleId(single)])
  assert.equal(promoted.changed, true)

  const rejectedBase = [{ ...first.rules[0], status: 'rejected' }]
  const stay = planRuleUpdates({ existingRules: rejectedBase, candidates: c3, now: 400, options: { minRepeatsForAuto: 3 } })
  assert.equal(stay.rules[0].status, 'rejected')
  assert.equal(stay.promoted.length, 0)

  const activeOne = planRuleUpdates({ existingRules: [], candidates: c1, now: 500, options: { minRepeatsForAuto: 1 } })
  assert.equal(activeOne.rules[0].status, 'active')
  const activeAgain = planRuleUpdates({ existingRules: activeOne.rules, candidates: c2, now: 600, options: { minRepeatsForAuto: 1 } })
  assert.equal(activeAgain.rules[0].status, 'active')
  assert.equal(activeAgain.rules[0].repeatedAfterActive, true)
})

test('same session: 2 human messages stay candidate; the 3rd human message auto-activates', () => {
  const directive = '以后文档类交付先从 Markdown 开始'
  const two = extractDirectiveCandidates([{ sessionId: 's1', events: [textEvent(1, directive), textEvent(2, directive)] }])
  assert.equal(two.length, 1)
  assert.equal(two[0].occurrenceCount, 2)
  assert.equal(two[0].sessionCount, 1)
  const p2 = planRuleUpdates({ existingRules: [], candidates: two, now: 100, options: { minRepeatsForAuto: 3 } })
  assert.equal(p2.rules[0].status, 'candidate')
  assert.equal(p2.promoted.length, 0)
  const three = extractDirectiveCandidates([{ sessionId: 's1', events: [textEvent(1, directive), textEvent(2, directive), textEvent(3, directive)] }])
  assert.equal(three[0].occurrenceCount, 3)
  assert.equal(three[0].sessionCount, 1)
  const p3 = planRuleUpdates({ existingRules: p2.rules, candidates: three, now: 200, options: { minRepeatsForAuto: 3 } })
  assert.equal(p3.rules[0].status, 'active')
  assert.equal(p3.rules[0].source, 'repeated-prompt')
  assert.deepEqual(p3.promoted, [ruleId(directive)])
})
test('explicit registration: 记住 / 登记为规则 prefix activates immediately without waiting for 3 sessions', () => {
  const sessions = [{
    sessionId: 's1',
    events: [
      textEvent(1, '记住：交付文档前先确认 Markdown 草稿'),
      textEvent(2, '登记为规则：先写 Markdown 再生成 docx/pdf'),
    ],
  }]
  const candidates = extractDirectiveCandidates(sessions)
  assert.equal(candidates.length, 2)
  assert.ok(candidates.every(candidate => candidate.explicit === true))
  const first = candidates.find(candidate => candidate.text === '交付文档前先确认 Markdown 草稿')
  assert.ok(first)
  assert.match(first.evidence[0].quote, /^记住：/)
  const second = candidates.find(candidate => candidate.text === '先写 Markdown 再生成 docx/pdf')
  assert.ok(second)

  const planned = planRuleUpdates({ existingRules: [], candidates, now: 100 })
  assert.equal(planned.promoted.length, 2)
  for (const candidate of candidates) {
    const rule = planned.rules.find(item => item.id === candidate.id)
    assert.equal(rule.status, 'active')
    assert.equal(rule.source, 'explicit')
    assert.equal(rule.auto, false)
    assert.equal(rule.explicit, true)
  }

  const rejected = planned.rules.map(rule => ({ ...rule, status: 'rejected' }))
  const revived = planRuleUpdates({ existingRules: rejected, candidates: [first], now: 200 })
  assert.equal(revived.rules.find(rule => rule.id === first.id).status, 'active')
  assert.ok(revived.promoted.includes(first.id))
})

test('managed block: preserves user content, is idempotent, removes when empty, rejects broken markers', () => {
  const rules = [
    { id: 'R-1', status: 'active', text: 'rule one', sessions: ['s1'], createdAt: 1 },
    { id: 'R-2', status: 'active', text: 'rule two', sessions: ['s1', 's2'], createdAt: 2 },
    { id: 'R-3', status: 'active', text: 'rule three', sessions: [], createdAt: 3 },
  ]
  const block = renderManagedBlock(selectActiveRules(rules, 1000).selected)
  assert.ok(block.includes(RULES_START))
  assert.ok(block.includes(RULES_END))
  assert.ok(block.includes('R-2'))
  const base = '# My rules\n\n- keep me\n'
  const once = applyManagedBlock(base, block)
  assert.ok(once.startsWith('# My rules'))
  assert.ok(once.includes('- keep me'))
  assert.ok(once.includes('R-2'))
  assert.equal(applyManagedBlock(once, block), once)
  const updated = applyManagedBlock(once, renderManagedBlock([rules[0]]))
  assert.ok(updated.includes('R-1'))
  assert.ok(!updated.includes('R-2'))
  const removed = applyManagedBlock(updated, '')
  assert.equal(removed, '# My rules\n\n- keep me\n')
  assert.throws(() => applyManagedBlock(RULES_START + '\nbroken', 'x'), /incomplete continuity rules block/)
})

test('token budget: selects by repeat count and omits rules over budget', () => {
  const rules = [
    { id: 'R-a', status: 'active', text: 'aaaa', sessions: ['s1', 's2', 's3'] },
    { id: 'R-b', status: 'active', text: 'bbbb', sessions: ['s1'] },
    { id: 'R-c', status: 'candidate', text: 'cccc', sessions: [] },
  ]
  const result = selectActiveRules(rules, 20)
  assert.deepEqual(result.selected.map(rule => rule.id), ['R-a'])
  assert.deepEqual(result.omitted.map(rule => rule.id), ['R-b'])
})

test('observeWorkspace: auto-writes repeated directive, keeps single as candidate, then approves', async () => {
  const workspace = tempDir('workspace')
  const dataDir = tempDir('data')
  const repeated = '以后文档类交付先从 Markdown 开始'
  const single = '不要用互联网黑话'
  const records = [
    { header: { id: 's1', cwd: workspace, origin: undefined, delegationDepth: 0, isSeeded: false } },
    { header: { id: 's2', cwd: workspace, origin: undefined, delegationDepth: 0, isSeeded: false } },
    { header: { id: 's3', cwd: workspace, origin: undefined, delegationDepth: 0, isSeeded: false } },
    { header: { id: 's4', cwd: workspace, origin: undefined, delegationDepth: 0, isSeeded: false } },
    { header: { id: 's5', cwd: workspace + '-other', origin: undefined, delegationDepth: 0, isSeeded: false } },
    { header: { id: 's6', cwd: workspace, origin: 'subagent', delegationDepth: 0, isSeeded: false } },
  ]
  const recent = Date.now() - 1000
  const events = {
    s1: [textEvent(1, repeated, { time: recent })],
    s2: [textEvent(1, repeated, { time: recent })],
    s3: [textEvent(1, repeated, { time: recent })],
    s4: [textEvent(1, single, { time: recent })],
    s5: [textEvent(1, '以后这个 workspace 的规则不要带过来', { time: recent })],
    s6: [textEvent(1, '以后这个子代理规则不要带过来', { time: recent })],
  }
  const source = {
    async list() { return records },
    async read(id) { return { events: events[id] ?? [], inheritedEventCount: undefined } },
  }
  const result = await observeWorkspace({ source, cwdRaw: workspace, currentId: 'current', dataDir, options: { tokenBudget: 600, minRepeatsForAuto: 3 } })
  assert.equal(result.scanned, 4)
  assert.equal(result.candidates, 2)
  assert.deepEqual(result.promoted, [ruleId(repeated)])
  const agents = readFileSync(join(workspace, 'AGENTS.md'), 'utf8')
  assert.ok(agents.includes(RULES_START))
  assert.ok(agents.includes(ruleId(repeated)))
  assert.ok(!agents.includes(ruleId(single)))
  const loaded = loadWorkspaceRules({ workspace, dataDir })
  assert.equal(loaded.registry.rules.length, 2)
  assert.equal(loaded.registry.rules.find(rule => rule.id === ruleId(repeated)).status, 'active')
  assert.equal(loaded.registry.rules.find(rule => rule.id === ruleId(single)).status, 'candidate')

  const second = await observeWorkspace({ source, cwdRaw: workspace, currentId: 'current', dataDir, options: { tokenBudget: 600, minRepeatsForAuto: 3 } })
  assert.equal(second.changed, false)
  assert.equal(readFileSync(join(workspace, 'AGENTS.md'), 'utf8'), agents)

  const approved = approveRule({ workspace, id: ruleId(single), dataDir, check: '禁用词检查' })
  assert.equal(approved.rule.status, 'active')
  assert.equal(approved.rule.check, '禁用词检查')
  const afterApprove = readFileSync(join(workspace, 'AGENTS.md'), 'utf8')
  assert.ok(afterApprove.includes(ruleId(single)))

  const rejected = rejectRule({ workspace, id: ruleId(single), dataDir })
  assert.equal(rejected.rule.status, 'rejected')
  assert.ok(!readFileSync(join(workspace, 'AGENTS.md'), 'utf8').includes(ruleId(single)))
  rmSync(workspace, { recursive: true, force: true })
  rmSync(dataDir, { recursive: true, force: true })
})

test('manual add + CLI list/add/approve works on a temp workspace', () => {
  const workspace = tempDir('cli-workspace')
  const dataDir = tempDir('cli-data')
  const cli = join(process.cwd(), 'l2-review.mjs')
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  execFileSync(process.execPath, [cli, 'register', '--text', '交付文档前先检查格式', '--workspace', workspace, '--data-dir', dataDir], { env, encoding: 'utf8' })
  const agents = readFileSync(join(workspace, 'AGENTS.md'), 'utf8')
  assert.ok(agents.includes('交付文档前先检查格式'))
  const list = execFileSync(process.execPath, [cli, 'list', '--workspace', workspace, '--data-dir', dataDir, '--json'], { env, encoding: 'utf8' })
  const parsed = JSON.parse(list)
  assert.equal(parsed.rules.length, 1)
  assert.equal(parsed.rules[0].status, 'active')
  assert.equal(parsed.rules[0].source, 'manual')
  rmSync(workspace, { recursive: true, force: true })
  rmSync(dataDir, { recursive: true, force: true })
})

test('apply: startup triggers L2 capture in the background and writes AGENTS.md', async () => {
  const workspace = tempDir('apply-workspace')
  const dataDir = tempDir('apply-data')
  const repeated = '以后文档类交付先从 Markdown 开始'
  const records = [
    { header: { id: 'old1', cwd: workspace, origin: undefined, delegationDepth: 0, isSeeded: false } },
    { header: { id: 'old2', cwd: workspace, origin: undefined, delegationDepth: 0, isSeeded: false } },
    { header: { id: 'old3', cwd: workspace, origin: undefined, delegationDepth: 0, isSeeded: false } },
  ]
  const events = {
    old1: [textEvent(1, repeated)],
    old2: [textEvent(1, repeated)],
    old3: [textEvent(1, repeated)],
  }
  const persistence = {
    async list() { return records },
    async open(id) {
      return {
        inheritedEventCount: undefined,
        async read() { return { events: events[id] ?? [] } },
        async close() {},
      }
    },
  }
  const handlers = {}
  const ctx = {
    on(name, handler) { handlers[name] = handler },
    get(name) { return name === 'sessionPersistence' ? persistence : undefined },
    logger: { info() {}, warn() {} },
  }
  apply(ctx, { dataDir, l2: { enabled: true, tokenBudget: 600 } })
  const agent = {
    id: 'new-session',
    session: { header: { id: 'new-session', cwd: workspace, origin: undefined, delegationDepth: 0, isSeeded: false }, snapshotEvents: () => [] },
    inject() {},
  }
  await handlers['agent/created']({ source: 'startup', agent })
  const deadline = Date.now() + 3000
  let agents = ''
  while (Date.now() < deadline) {
    if (existsSync(join(workspace, 'AGENTS.md'))) {
      agents = readFileSync(join(workspace, 'AGENTS.md'), 'utf8')
      if (agents.includes(ruleId(repeated))) break
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.ok(agents.includes(ruleId(repeated)), 'L2 background capture should write the repeated rule')
  rmSync(workspace, { recursive: true, force: true })
  rmSync(dataDir, { recursive: true, force: true })
})

test('lifecycle: score decays with inactivity; preferIds changes budget order', () => {
  const now = Date.parse('2026-12-19T12:00:00+08:00')
  const day = 86400000
  const rule = { id: 'R-1', status: 'active', text: 'rule', occurrences: 3, lastActiveAt: now, createdAt: now }
  assert.equal(computeRuleScore(rule, now, { halfLifeDays: 30 }), 2)
  assert.equal(computeRuleScore(rule, now + 30 * day, { halfLifeDays: 30 }), 1)
  const older = { id: 'R-old', status: 'active', text: 'old', occurrences: 4, lastActiveAt: now - 60 * day, createdAt: now - 60 * day }
  const fresh = { id: 'R-new', status: 'active', text: 'new', occurrences: 1, source: 'manual', lastActiveAt: now, createdAt: now }
  const ordered = selectActiveRules([older, fresh], 600, { now })
  assert.deepEqual(ordered.selected.map(item => item.id), ['R-new', 'R-old'])
  const preferred = selectActiveRules([older, fresh], 600, { now, preferIds: new Set(['R-old']) })
  assert.deepEqual(preferred.selected.map(item => item.id), ['R-old', 'R-new'])
})

test('lifecycle: active -> dormant -> forgotten with audit; body cleared only at forgotten', () => {
  const now = Date.parse('2026-12-19T12:00:00+08:00')
  const day = 86400000
  const rule = {
    id: 'R-age', status: 'active', text: '不要用备用页', matchKey: '不要用备用页',
    source: 'manual', occurrences: 2, sessions: ['s1'], days: ['2026-12-19'],
    evidence: [{ sessionId: 's1', seq: 1, time: now, quote: '不要用备用页' }],
    createdAt: now, updatedAt: now, approvedAt: now, lastActiveAt: now, lastEvidenceAt: now,
    check: null, history: [], auto: false, explicit: false,
  }
  const first = applyLifecycle({ registry: { version: 1, rules: [rule] }, now: now + 46 * day, tokenBudget: 600 })
  assert.equal(first.changed, true)
  const dormant = first.registry.rules[0]
  assert.equal(dormant.status, 'dormant')
  assert.equal(dormant.dormantReason, 'aged')
  assert.equal(dormant.text, '不要用备用页')
  assert.equal(dormant.evidence.length, 1)
  assert.ok(dormant.history.some(item => item.from === 'active' && item.to === 'dormant' && item.reason === 'aged'))

  const at = now + 46 * day + 91 * day
  const second = applyLifecycle({ registry: first.registry, now: at, tokenBudget: 600 })
  const gone = second.registry.rules[0]
  assert.equal(gone.status, 'forgotten')
  assert.equal(gone.text, '')
  assert.equal(gone.evidence.length, 0)
  assert.ok(gone.forgottenAt > 0)
  assert.ok(gone.history.some(item => item.from === 'dormant' && item.to === 'forgotten' && item.reason === 'aged'))

  const again = applyLifecycle({ registry: second.registry, now: at, tokenBudget: 600 })
  assert.equal(again.changed, false)
})

test('lifecycle: budget overflow demotes lower-score active rules; protected rule is kept', () => {
  const now = Date.parse('2026-12-19T12:00:00+08:00')
  const make = (id, text, occurrences) => ({
    id, status: 'active', text, matchKey: id, source: 'repeated-prompt', occurrences,
    sessions: [], days: [], evidence: [], history: [], auto: true, explicit: false,
    createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  const a = make('R-a', 'A'.repeat(20), 3)
  const b = make('R-b', 'B'.repeat(20), 1)
  const first = applyLifecycle({ registry: { version: 1, rules: [a, b] }, now, tokenBudget: 30 })
  assert.equal(first.changed, true)
  assert.equal(first.registry.rules.find(rule => rule.id === 'R-a').status, 'active')
  assert.equal(first.registry.rules.find(rule => rule.id === 'R-b').status, 'compressed')
  assert.equal(first.registry.rules.find(rule => rule.id === 'R-b').compressedReason, 'budget')

  const second = applyLifecycle({ registry: { version: 1, rules: [a, b] }, now, tokenBudget: 30, protectedIds: new Set(['R-b']) })
  assert.equal(second.registry.rules.find(rule => rule.id === 'R-b').status, 'active')
  assert.equal(second.registry.rules.find(rule => rule.id === 'R-a').status, 'compressed')
  assert.equal(second.registry.rules.find(rule => rule.id === 'R-a').compressedReason, 'budget')
})

test('lifecycle: dormant reactivates on new evidence; forget and supersedes clear old bodies', () => {
  const now = Date.parse('2026-12-19T12:00:00+08:00')
  const day = 86400000
  const directive = '以后文档类交付先从 Markdown 开始'
  const active = {
    id: ruleId(directive), status: 'active', text: directive, matchKey: '以后文档类交付先从markdown开始',
    source: 'repeated-prompt', occurrences: 3, sessions: ['s1'], days: ['2026-12-19'],
    evidence: [{ sessionId: 's1', seq: 1, time: now, quote: directive }],
    createdAt: now, updatedAt: now, lastActiveAt: now, lastEvidenceAt: now,
    history: [], auto: true, explicit: false, check: null,
  }
  const dormant = applyLifecycle({ registry: { version: 1, rules: [active] }, now: now + 46 * day, tokenBudget: 600 }).registry.rules[0]
  assert.equal(dormant.status, 'dormant')
  const candidate = extractDirectiveCandidates([{ sessionId: 's2', events: [textEvent(1, directive, { time: now + 47 * day })] }])[0]
  const plan = planRuleUpdates({ existingRules: [dormant], candidates: [candidate], now: now + 47 * day })
  assert.equal(plan.rules[0].status, 'active')
  assert.ok(plan.promoted.includes(active.id))
  assert.equal(plan.rules[0].dormantReason, undefined)
  assert.ok(plan.rules[0].history.some(item => item.from === 'dormant' && item.to === 'active' && item.reason === 'new-evidence'))

  const workspace = tempDir('lifecycle-ws')
  const dataDir = tempDir('lifecycle-data')
  const oldRule = addManualRule({ workspace, text: '旧规则：交付前先检查格式', dataDir, now })
  const newRule = addManualRule({ workspace, text: '新规则：交付前先检查格式并保留校徽', dataDir, supersedes: oldRule.rule.id, now: now + 1000 })
  const loaded = loadWorkspaceRules({ workspace, dataDir })
  const gone = loaded.registry.rules.find(rule => rule.id === oldRule.rule.id)
  assert.equal(gone.status, 'forgotten')
  assert.equal(gone.text, '')
  assert.equal(gone.supersededBy, newRule.rule.id)
  assert.equal(loaded.registry.rules.find(rule => rule.id === newRule.rule.id).supersedes, oldRule.rule.id)
  const agents = readFileSync(join(workspace, 'AGENTS.md'), 'utf8')
  assert.ok(agents.includes(newRule.rule.id))
  assert.ok(!agents.includes(oldRule.rule.id))

  const forgotten = forgetRule({ workspace, id: newRule.rule.id, reason: 'test', dataDir, now: now + 2000 })
  assert.equal(forgotten.rule.status, 'forgotten')
  assert.equal(forgotten.rule.text, '')
  assert.match(forgotten.rule.forgetReason, /^explicit/)
  const afterForget = readFileSync(join(workspace, 'AGENTS.md'), 'utf8')
  assert.ok(!afterForget.includes(RULES_START))
  rmSync(workspace, { recursive: true, force: true })
  rmSync(dataDir, { recursive: true, force: true })
})

test('conflict detector: negation and near-duplicate conflict; unrelated and reordered do not', () => {
  assert.equal(detectRuleConflict({ id: 'A', text: '不要使用备用页' }, { id: 'B', text: '使用备用页' })?.kind, 'negation')
  assert.equal(detectRuleConflict({ id: 'A', text: '文档类交付先给 Markdown 草稿' }, { id: 'B', text: '文档类交付先给 docx 文件' })?.kind, 'near-duplicate')
  assert.equal(detectRuleConflict({ id: 'A', text: '保留右下角校徽' }, { id: 'B', text: '删除右下角校徽' })?.kind, 'negation')
  assert.equal(detectRuleConflict({ id: 'A', text: '默认使用 16:9 模板' }, { id: 'B', text: '默认使用 4:3 模板' })?.kind, 'numeric-difference')
  assert.equal(detectRuleConflict({ id: 'A', text: '先给 md 草稿' }, { id: 'B', text: '先给 Markdown 草稿' }), null)
  assert.equal(detectRuleConflict({ id: 'A', text: '先给 word 文件' }, { id: 'B', text: '先给 docx 文件' }), null)
  assert.equal(detectRuleConflict({ id: 'A', text: '不要用互联网黑话' }, { id: 'B', text: '以后文档类交付先从 Markdown 开始' }), null)
  assert.equal(detectRuleConflict({ id: 'A', text: '不要使用备用页' }, { id: 'B', text: '不要使用备用页，把关键信息放正文中' }), null)
  assert.equal(detectRuleConflict({ id: 'A', text: '保留右下角校徽' }, { id: 'B', text: '右下角校徽保留' }), null)
})

test('conflict lifecycle: auto rule waits for review; approve retires old; manual registration retires old', () => {
  const now = Date.parse('2026-12-19T12:00:00+08:00')
  const workspace = tempDir('conflict-ws')
  const dataDir = tempDir('conflict-data')
  const oldRule = addManualRule({ workspace, text: '交付文档时使用备用页', dataDir, now })
  const candidates = extractDirectiveCandidates([{
    sessionId: 's1',
    events: [
      textEvent(1, '不要使用备用页', { time: now + 1000 }),
      textEvent(2, '不要使用备用页', { time: now + 2000 }),
      textEvent(3, '不要使用备用页', { time: now + 3000 }),
    ],
  }])
  const loaded = loadWorkspaceRules({ workspace, dataDir })
  const plan = planRuleUpdates({ existingRules: loaded.registry.rules, existingConflicts: loaded.registry.conflicts, candidates, now: now + 4000 })
  const newRule = plan.rules.find(rule => rule.text === '不要使用备用页')
  assert.ok(newRule)
  assert.equal(newRule.status, 'candidate', 'an auto-threshold rule that conflicts with an active rule must wait for review')
  assert.equal(plan.rules.find(rule => rule.id === oldRule.rule.id).status, 'active')
  assert.ok(plan.conflicts.some(item => item.status === 'open' && item.newRuleId === newRule.id && item.oldRuleId === oldRule.rule.id))
  writeRegistry(loaded.registryFile, { version: 1, workspace: loaded.cwdRaw, rules: plan.rules, conflicts: plan.conflicts })
  let agents = readFileSync(join(workspace, 'AGENTS.md'), 'utf8')
  assert.ok(agents.includes(oldRule.rule.id))
  assert.ok(!agents.includes(newRule.id))

  const approved = approveRule({ workspace, id: newRule.id, dataDir, now: now + 5000 })
  assert.equal(approved.rule.status, 'active')
  const afterApprove = loadWorkspaceRules({ workspace, dataDir })
  const retired = afterApprove.registry.rules.find(rule => rule.id === oldRule.rule.id)
  assert.equal(retired.status, 'dormant')
  assert.equal(retired.dormantReason, 'conflict')
  assert.ok(afterApprove.registry.conflicts.some(item => item.status === 'resolved' && item.resolution?.outcome === 'kept-new' && item.resolution?.kept === newRule.id))
  agents = readFileSync(join(workspace, 'AGENTS.md'), 'utf8')
  assert.ok(agents.includes(newRule.id))
  assert.ok(!agents.includes(oldRule.rule.id))

  // A human manual registration conflicting with the now-active rule retires the old active rule.
  const replacement = addManualRule({ workspace, text: '交付文档时启用备用页', dataDir, now: now + 6000 })
  const afterManual = loadWorkspaceRules({ workspace, dataDir })
  assert.equal(afterManual.registry.rules.find(rule => rule.id === replacement.rule.id).status, 'active')
  assert.equal(afterManual.registry.rules.find(rule => rule.id === newRule.id).status, 'dormant')
  assert.equal(afterManual.registry.rules.find(rule => rule.id === newRule.id).dormantReason, 'conflict')
  rmSync(workspace, { recursive: true, force: true })
  rmSync(dataDir, { recursive: true, force: true })
})

test('lifecycle: stale candidate expires to forgotten; fresh candidate is kept', () => {
  const now = Date.parse('2026-12-19T12:00:00+08:00')
  const day = 86400000
  const stale = { id: 'R-stale', status: 'candidate', text: '旧候选规则', matchKey: '旧候选规则', source: 'directive', occurrences: 1, lastEvidenceAt: now - 91 * day, createdAt: now - 91 * day, updatedAt: now - 91 * day, sessions: [], days: [], evidence: [], history: [] }
  const fresh = { ...stale, id: 'R-fresh', text: '新候选规则', matchKey: '新候选规则', lastEvidenceAt: now - 10 * day, createdAt: now - 10 * day, updatedAt: now - 10 * day }
  const first = applyLifecycle({ registry: { version: 1, rules: [stale, fresh] }, now, tokenBudget: 600 })
  assert.equal(first.changed, true)
  const gone = first.registry.rules.find(rule => rule.id === 'R-stale')
  assert.equal(gone.status, 'forgotten')
  assert.equal(gone.text, '')
  assert.match(gone.forgetReason, /aged-candidate/)
  assert.equal(first.registry.rules.find(rule => rule.id === 'R-fresh').status, 'candidate')
})

test('score weights: human first 1 day, repeat 0.5, model use/hit 0.1, correction penalty', () => {
  const now = Date.parse('2026-12-19T12:00:00+08:00')
  const base = { id: 'R', text: 'rule', status: 'active', source: 'repeated-prompt', lastActiveAt: now }
  const score = patch => computeRuleScore({ ...base, ...patch }, now, { halfLifeDays: 30 })
  assert.equal(score({ occurrences: 1 }), 1)
  assert.equal(score({ occurrences: 2 }), 1.5)
  assert.equal(score({ occurrences: 3 }), 2)
  assert.equal(score({ occurrences: 0, source: 'manual' }), 1)
  assert.equal(score({ occurrences: 3, modelUses: 2, modelHits: 1 }), 2.3)
  assert.equal(score({ occurrences: 3, correctionCount: 1 }), 0.5)
  assert.equal(score({ occurrences: 3, correctionCount: 2 }), 0.125)
  assert.equal(score({ occurrences: 3, modelUses: 1, correctionCount: 1 }), (2 + 0.1) * 0.25)
})

test('model use + human correction: correction count rises without refreshing lastActiveAt and score drops', () => {
  const now = Date.parse('2026-12-19T12:00:00+08:00')
  const workspace = tempDir('score-ws')
  const dataDir = tempDir('score-data')
  const directive = '以后文档类交付先从 Markdown 开始'
  const added = addManualRule({ workspace, text: directive, dataDir, now })
  const hit = recordModelUse({ workspace, id: added.rule.id, kind: 'hit', dataDir, now: now + 1000 })
  assert.equal(hit.rule.modelHits, 1)
  const before = computeRuleScore(hit.rule, now + 2000)
  const candidate = extractDirectiveCandidates([{ sessionId: 's1', events: [textEvent(1, directive, { time: now + 2000 })] }])[0]
  const loaded = loadWorkspaceRules({ workspace, dataDir })
  const plan = planRuleUpdates({ existingRules: loaded.registry.rules, existingConflicts: loaded.registry.conflicts, candidates: [candidate], now: now + 3000 })
  const active = plan.rules.find(rule => rule.id === added.rule.id)
  assert.equal(active.correctionCount, 1)
  assert.equal(active.lastCorrectionAt, now + 2000)
  assert.equal(active.lastActiveAt, now + 1000, 'a human correction after model use must not refresh lastActiveAt')
  const after = computeRuleScore(active, now + 3000)
  assert.ok(after < before, 'correction after use must drop the score')
  assert.equal(after, Math.round((1 + 0.5 + 0.1) * 0.25 * 10000) / 10000)
  writeRegistry(loaded.registryFile, { version: 1, workspace: loaded.cwdRaw, rules: plan.rules, conflicts: plan.conflicts })
  const corrected = recordCorrection({ workspace, id: added.rule.id, dataDir, now: now + 4000, reason: 'test' })
  assert.equal(corrected.rule.correctionCount, 2)
  assert.equal(corrected.rule.lastCorrectionAt, now + 4000)
  rmSync(workspace, { recursive: true, force: true })
  rmSync(dataDir, { recursive: true, force: true })
})

test('manual AGENTS.md conflict: L2 rule held as candidate; approve blocked until manual line is removed', () => {
  const now = Date.parse('2026-12-19T12:00:00+08:00')
  const workspace = tempDir('manual-agents-ws')
  const dataDir = tempDir('manual-agents-data')
  writeFileSync(join(workspace, 'AGENTS.md'), '# Manual rules\n\n- 交付文档时使用备用页\n', 'utf8')
  const added = addManualRule({ workspace, text: '不要使用备用页', dataDir, now })
  assert.equal(added.rule.status, 'candidate', 'a conflicting hand-written AGENTS rule must hold the new L2 rule as candidate')
  let loaded = loadWorkspaceRules({ workspace, dataDir })
  assert.ok(loaded.registry.conflicts.some(item => item.manual === true && item.status === 'open' && item.oldSource === 'workspace-agents' && item.newRuleId === added.rule.id))
  assert.ok(!readFileSync(join(workspace, 'AGENTS.md'), 'utf8').includes(RULES_START), 'no L2 block should be written while held')
  const blocked = approveRule({ workspace, id: added.rule.id, dataDir, now: now + 1000 })
  assert.equal(blocked.rule.status, 'candidate', 'approve cannot override a hand-written AGENTS rule')
  loaded = loadWorkspaceRules({ workspace, dataDir })
  assert.ok(loaded.registry.conflicts.some(item => item.manual === true && item.status === 'open'))
  writeFileSync(join(workspace, 'AGENTS.md'), '# Manual rules\n\n- 其他规则\n', 'utf8')
  const approved = approveRule({ workspace, id: added.rule.id, dataDir, now: now + 2000 })
  assert.equal(approved.rule.status, 'active')
  loaded = loadWorkspaceRules({ workspace, dataDir })
  assert.ok(loaded.registry.conflicts.some(item => item.manual === true && item.status === 'resolved' && item.resolution?.outcome === 'kept-new-after-manual-edit'))
  assert.ok(readFileSync(join(workspace, 'AGENTS.md'), 'utf8').includes(added.rule.id))
  rmSync(workspace, { recursive: true, force: true })
  rmSync(dataDir, { recursive: true, force: true })
})

test('legacy active-active batch reconciliation: human beats auto; human-human conflict goes to open conflict', () => {
  const now = Date.parse('2026-12-19T12:00:00+08:00')
  const base = { status: 'active', createdAt: now, updatedAt: now, lastActiveAt: now, sessions: [], days: [], evidence: [], history: [], auto: false, explicit: false }
  const human = { ...base, id: 'R-human', text: '交付文档时使用备用页', matchKey: '交付文档时使用备用页', source: 'manual', occurrences: 0 }
  const auto = { ...base, id: 'R-auto', text: '不要使用备用页', matchKey: '不要使用备用页', source: 'repeated-prompt', occurrences: 3, auto: true }
  const first = applyLifecycle({ registry: { version: 1, rules: [human, auto] }, now, tokenBudget: 600 })
  assert.equal(first.registry.rules.find(rule => rule.id === 'R-human').status, 'active')
  assert.equal(first.registry.rules.find(rule => rule.id === 'R-auto').status, 'dormant')
  assert.equal(first.registry.rules.find(rule => rule.id === 'R-auto').dormantReason, 'conflict')
  assert.ok(first.registry.conflicts.some(item => item.status === 'resolved' && item.resolution?.outcome === 'kept-human' && item.resolution?.kept === 'R-human'))
  const h1 = { ...human, id: 'R-h1', text: '交付文档时使用备用页', explicit: true, source: 'explicit' }
  const h2 = { ...human, id: 'R-h2', text: '不要使用备用页', source: 'explicit', explicit: true, occurrences: 1 }
  const second = applyLifecycle({ registry: { version: 1, rules: [h1, h2] }, now, tokenBudget: 600 })
  const statuses = second.registry.rules.map(rule => rule.status).sort()
  assert.deepEqual(statuses, ['active', 'candidate'])
  assert.ok(second.registry.conflicts.some(item => item.status === 'open' && item.manual !== true))
  assert.ok(second.transitions.some(item => item.to === 'candidate' && item.reason === 'conflict'))
})

test('observable checks: markdown-first hit/violation, forbidden-terms and skill use', () => {
  const now = Date.parse('2026-12-19T12:00:00+08:00') + 60000
  const base = { status: 'active', createdAt: now - 5000, approvedAt: now - 5000, lastActiveAt: now - 5000, auto: false, explicit: false, source: 'manual', occurrences: 0, sessions: [], days: [], evidence: [], history: [] }
  const md = { ...base, id: 'R-md', text: '文档先 Markdown', check: 'markdown-first' }
  const terms = { ...base, id: 'R-terms', text: '不要用黑话', check: 'forbidden-terms:稳,拉通' }
  const skill = { ...base, id: 'R-skill', text: '做表用 office', check: 'skill:office' }
  const human = (seq, text, time) => ({ type: 'user/message', seq, time, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
  const call = (seq, args, time) => ({ type: 'tool/call', seq, time, data: { name: 'run_code', arguments: args } })
  const answer = (seq, text, time) => ({ type: 'assistant/message', seq, time, data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } })
  const s1 = { sessionId: 's1', events: [human(1, '请给我一份文档报告', now), call(2, 'write report.md', now + 1000), call(3, 'convert report.docx', now + 2000)] }
  const s2 = { sessionId: 's2', events: [human(1, '请给我一份文档报告', now), call(2, 'write report.docx', now + 1000)] }
  const s3 = { sessionId: 's3', events: [answer(1, '这个方案很稳，我们先拉通一下', now + 1000)] }
  const s4 = { sessionId: 's4', events: [{ type: 'tool/call', seq: 1, time: now + 1000, data: { name: 'skill', arguments: '{"name":"office"}' } }] }
  const first = applyObservableChecks({ rules: [md, terms, skill], sessions: [s1, s2, s3, s4], now: now + 5000 })
  assert.equal(first.added, 4)
  assert.equal(md.modelHits, 1)
  assert.equal(md.violationCount, 1)
  assert.equal(md.modelEvents.length, 2)
  assert.equal(terms.violationCount, 1)
  assert.equal(terms.modelHits ?? 0, 0)
  assert.equal(skill.modelHits, 1)
  const again = applyObservableChecks({ rules: [md, terms, skill], sessions: [s1, s2, s3, s4], now: now + 6000 })
  assert.equal(again.added, 0, 'observable events must be idempotent')
  assert.equal(md.modelHits, 1)
  const withHitOnly = { ...md, modelEvents: [], modelHits: 1, violationCount: 0, correctionCount: 0 }
  assert.ok(computeRuleScore(md, now + 5000) < computeRuleScore(withHitOnly, now + 5000), 'a violation must reduce the score')
})

test('observable checks: PTC nested dispatch recognized for skill and markdown-first', () => {
  const now = Date.parse('2026-12-19T12:00:00+08:00') + 60000
  const base = { status: 'active', createdAt: now - 5000, approvedAt: now - 5000, lastActiveAt: now - 5000, auto: false, explicit: false, source: 'manual', occurrences: 0, sessions: [], days: [], evidence: [], history: [] }
  const md = { ...base, id: 'R-md-ptc', text: '文档先 Markdown', check: 'markdown-first' }
  const skill = { ...base, id: 'R-skill-ptc', text: '做表用 office', check: 'skill:office' }
  const human = (seq, text, time) => ({ type: 'user/message', seq, time, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
  const dispatch = (seq, name, args, time) => ({ type: 'tool/ptc-dispatch', seq, time, data: { name, arguments: args } })
  const s1 = { sessionId: 'ptc1', events: [human(1, '请给我一份文档报告', now), dispatch(2, 'write', { path: 'report.md' }, now + 1000), dispatch(3, 'bash', { command: 'convert report.md report.docx' }, now + 2000)] }
  const s2 = { sessionId: 'ptc2', events: [dispatch(1, 'skill', { name: 'office' }, now + 1000)] }
  const first = applyObservableChecks({ rules: [md, skill], sessions: [s1, s2], now: now + 5000 })
  assert.equal(first.added, 2)
  assert.equal(md.modelHits, 1)
  assert.equal(md.violationCount ?? 0, 0)
  assert.equal(skill.modelHits, 1)
  const again = applyObservableChecks({ rules: [md, skill], sessions: [s1, s2], now: now + 6000 })
  assert.equal(again.added, 0, 'PTC observable events must be idempotent')
  assert.equal(md.modelHits, 1)
  assert.equal(skill.modelHits, 1)
})

test('compressed state: budget -> compressed -> dormant -> forgotten; new evidence restores; Markdown journal', () => {
  const now = Date.parse('2026-12-19T12:00:00+08:00')
  const day = 86400000
  const directive = '以后文档类交付先从 Markdown 开始'
  const rid = ruleId(directive)
  const base = { id: rid, text: directive, matchKey: normalizeRuleText(directive), status: 'active', source: 'manual', occurrences: 0, explicit: true, createdAt: now, lastActiveAt: now, sessions: [], days: [], evidence: [], history: [] }
  const first = applyLifecycle({ registry: { version: 1, workspace: 'W', rules: [base] }, now, tokenBudget: 10 })
  const compressed = first.registry.rules[0]
  assert.equal(compressed.status, 'compressed')
  assert.equal(compressed.compressedReason, 'budget')
  assert.equal(compressed.history.at(-1).to, 'compressed')
  const aged = applyLifecycle({ registry: first.registry, now: now + 31 * day, tokenBudget: 10 })
  assert.equal(aged.registry.rules[0].status, 'dormant')
  assert.equal(aged.registry.rules[0].dormantReason, 'aged-compressed')
  const old = applyLifecycle({ registry: aged.registry, now: now + 31 * day + 91 * day, tokenBudget: 10 })
  assert.equal(old.registry.rules[0].status, 'forgotten')
  const candidate = extractDirectiveCandidates([{ sessionId: 's', events: [textEvent(1, directive, { time: now + 1000 })] }])[0]
  const planned = planRuleUpdates({ existingRules: [compressed], existingConflicts: [], candidates: [candidate], now: now + 2000 })
  assert.equal(planned.rules.find(rule => rule.id === rid).status, 'active', 'new evidence must restore a compressed rule')
  const ws = tempDir('md-ws')
  const dataDir = tempDir('md-data')
  const added = addManualRule({ workspace: ws, text: directive, dataDir, now })
  const mdFile = loadWorkspaceRules({ workspace: ws, dataDir }).registryFile.replace(/\.json$/, '.md')
  assert.ok(existsSync(mdFile), 'Markdown journal should be generated next to the registry')
  const md = readFileSync(mdFile, 'utf8')
  assert.ok(md.includes('# L2 rule history') && md.includes(added.rule.id) && md.includes('## Rules') && md.includes('## Conflicts'))
  rmSync(ws, { recursive: true, force: true })
  rmSync(dataDir, { recursive: true, force: true })
})

test('global scope: explicit rule writes global AGENTS.md and stays isolated from workspace rules', () => {
  const now = Date.parse('2026-12-19T12:00:00+08:00')
  const root = tempDir('scope-root')
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const workspace = tempDir('scope-ws')
  const globalRule = addManualRule({ workspace, text: '文档类交付先从 Markdown 开始', dataDir, scope: 'global', now })
  assert.equal(globalRule.rule.status, 'active')
  assert.equal(globalRule.rule.scope, 'global')
  const globalAgents = join(root, 'AGENTS.md')
  assert.ok(existsSync(globalAgents) && readFileSync(globalAgents, 'utf8').includes(globalRule.rule.id))
  assert.ok(!existsSync(join(workspace, 'AGENTS.md')), 'global rules must not write the workspace AGENTS.md')
  const workspaceRule = addManualRule({ workspace, text: '代码修改后先跑测试', dataDir, scope: 'workspace', now: now + 1000 })
  assert.equal(workspaceRule.rule.scope, 'workspace')
  const workspaceAgents = readFileSync(join(workspace, 'AGENTS.md'), 'utf8')
  assert.ok(workspaceAgents.includes(workspaceRule.rule.id))
  assert.ok(!workspaceAgents.includes(globalRule.rule.id))
  assert.ok(!readFileSync(globalAgents, 'utf8').includes(workspaceRule.rule.id))
  const globalLoaded = loadWorkspaceRules({ workspace, dataDir, scope: 'global' })
  const workspaceLoaded = loadWorkspaceRules({ workspace, dataDir })
  assert.equal(globalLoaded.registry.rules.filter(rule => rule.status === 'active').length, 1)
  assert.equal(workspaceLoaded.registry.rules.filter(rule => rule.status === 'active').length, 1)
  assert.notEqual(globalLoaded.registryFile, workspaceLoaded.registryFile)
  runLifecycle({ scope: 'global', dataDir, now: now + 2000 })
  const globalAfter = loadWorkspaceRules({ workspace, dataDir, scope: 'global' })
  assert.equal(globalAfter.registry.rules.find(rule => rule.id === globalRule.rule.id).status, 'active')
  const globalMd = readFileSync(globalAfter.registryFile.replace(/\.json$/, '.md'), 'utf8')
  assert.ok(globalMd.includes('scope=global') && !globalMd.includes('scope=workspace'), 'global journal must show global scope')
  assert.ok(globalMd.includes('Updated: ') && !globalMd.includes('Updated: -'), 'global journal must show a timestamp')
  rmSync(root, { recursive: true, force: true })
  rmSync(workspace, { recursive: true, force: true })
})

test('/l2 command: non-blocking list/register/hit/correct/help; host registration exposes handler', async () => {
  const workspace = tempDir('l2cmd-ws')
  const dataDir = tempDir('l2cmd-data')
  const reg = runL2Command({ workspace, dataDir, rawInput: 'register 以后文档类交付先从 Markdown 开始' })
  assert.equal(reg.kind, 'success')
  const loaded = loadWorkspaceRules({ workspace, dataDir })
  const id = loaded.registry.rules.find(rule => rule.status === 'active').id
  const hit = runL2Command({ workspace, dataDir, rawInput: 'hit ' + id + ' use' })
  assert.equal(hit.kind, 'success')
  assert.ok(hit.text.includes('use=1'))
  const correct = runL2Command({ workspace, dataDir, rawInput: 'correct ' + id + ' --reason test' })
  assert.equal(correct.kind, 'success')
  assert.ok(correct.text.includes('corrections=1'))
  const list = runL2Command({ workspace, dataDir, rawInput: 'list' })
  assert.equal(list.kind, 'success')
  assert.ok(list.text.includes(id) && list.text.includes('open conflicts=0'))
  const help = runL2Command({ workspace, dataDir, rawInput: 'help' })
  assert.ok(help.text.includes('/l2'))
  let registered
  const ctx = { on() {}, get() {}, logger: { info() {}, warn() {} }, commands: { register(definition) { registered = definition; return () => {} } } }
  apply(ctx, { dataDir, l2: { enabled: true } })
  assert.equal(registered?.name, 'l2')
  const viaCommand = await registered.handler({ rawInput: 'list', agent: { session: { header: { cwd: workspace } } } })
  assert.equal(viaCommand.kind, 'success')
  assert.ok(viaCommand.text.includes('L2 [workspace]'))
  rmSync(workspace, { recursive: true, force: true })
  rmSync(dataDir, { recursive: true, force: true })
})

function fakeConflictReviewer(relation = 'conflict') {
  let calls = 0
  const reviewer = {
    async review(prompt) {
      calls += 1
      const input = JSON.parse(prompt.split('\n').at(-1))
      return {
        provider: 'fake-provider',
        model: 'fake-model',
        text: JSON.stringify(input.map(item => ({ pair: item.pair, relation, confidence: 0.95, conflictType: 'test-conflict', reason: 'fake model verdict' }))),
      }
    },
  }
  return { reviewer, calls: () => calls }
}

test('semantic review (automatic scan): current-model verdict holds new active rule, caches, and does not re-call', async () => {
  const now = Date.parse('2026-12-19T12:00:00+08:00')
  const workspace = tempDir('sem-ws')
  const dataDir = tempDir('sem-data')
  const oldRule = addManualRule({ workspace, text: '交付时先说明思路', dataDir, now })
  const newRule = addManualRule({ workspace, text: '交付时直接给结果', dataDir, now: now + 1000 })
  assert.equal(oldRule.rule.status, 'active')
  assert.equal(newRule.rule.status, 'active')
  const { reviewer, calls } = fakeConflictReviewer()
  const source = { async list() { return [] }, async read() { return { events: [] } } }
  const info = await observeWorkspace({ source, cwdRaw: workspace, currentId: 'cur', dataDir, options: { enabled: true }, semanticReviewer: reviewer })
  assert.equal(calls(), 1)
  assert.equal(info.semantic.reviewed, 1)
  assert.equal(info.semantic.conflictsAdded, 1)
  assert.equal(info.semantic.provider, 'fake-provider')
  const loaded = loadWorkspaceRules({ workspace, dataDir })
  assert.equal(loaded.registry.rules.find(rule => rule.id === oldRule.rule.id).status, 'active')
  assert.equal(loaded.registry.rules.find(rule => rule.id === newRule.rule.id).status, 'candidate')
  const conflict = loaded.registry.conflicts.find(item => item.semantic === true && item.newRuleId === newRule.rule.id && item.oldRuleId === oldRule.rule.id)
  assert.ok(conflict && conflict.status === 'open')
  assert.equal(conflict.details.provider, 'fake-provider')
  assert.equal(loaded.registry.semanticReviews.length, 1)
  const again = await observeWorkspace({ source, cwdRaw: workspace, currentId: 'cur2', dataDir, options: { enabled: true }, semanticReviewer: reviewer })
  assert.equal(calls(), 1, 'cached pair must not call the model again')
  assert.equal(again.semantic.reviewed, 0)
  rmSync(workspace, { recursive: true, force: true })
  rmSync(dataDir, { recursive: true, force: true })
})

test('semantic review: large pair sets are batched and retried per pair after a parse failure', async () => {
  const now = Date.parse('2026-12-19T12:00:00+08:00')
  const workspace = tempDir('sem-batch-ws')
  const dataDir = tempDir('sem-batch-data')
  addManualRule({ workspace, text: '交付时先说明思路', dataDir, now })
  addManualRule({ workspace, text: '交付时直接给结果', dataDir, now: now + 1000 })
  addManualRule({ workspace, text: '交付时先补充背景信息', dataDir, now: now + 2000 })
  let calls = 0
  const sizes = []
  const reviewer = {
    async review(prompt) {
      calls += 1
      const input = JSON.parse(prompt.split('\n').at(-1))
      sizes.push(input.length)
      if (input.length > 1) return { provider: 'fake-provider', model: 'fake-model', text: 'sorry, no JSON' }
      return { provider: 'fake-provider', model: 'fake-model', text: JSON.stringify(input.map(item => ({ pair: item.pair, relation: 'conflict', confidence: 0.95, conflictType: 'test-conflict', reason: 'fake model verdict' }))) }
    },
  }
  const source = { async list() { return [] }, async read() { return { events: [] } } }
  const info = await observeWorkspace({ source, cwdRaw: workspace, currentId: 'cur', dataDir, options: { enabled: true, semanticBatchSize: 2 }, semanticReviewer: reviewer })
  assert.equal(info.semantic.reviewed, 3)
  assert.equal(info.semantic.conflictsAdded, 3)
  assert.deepEqual(sizes, [2, 1, 1, 1])
  assert.equal(calls, 4)
  const loaded = loadWorkspaceRules({ workspace, dataDir })
  assert.equal(loaded.registry.semanticReviews.length, 3)
  rmSync(workspace, { recursive: true, force: true })
  rmSync(dataDir, { recursive: true, force: true })
})

test('semantic review: /l2 semantic uses current model and workspace wins over global', async () => {
  const now = Date.parse('2026-12-19T12:00:00+08:00')
  const root = tempDir('sem-cross-root')
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const workspace = tempDir('sem-cross-ws')
  const globalRule = addManualRule({ workspace, text: '交付时先说明思路', dataDir, scope: 'global', now })
  const workspaceRule = addManualRule({ workspace, text: '交付时直接给结果', dataDir, scope: 'workspace', now: now + 1000 })
  assert.equal(globalRule.rule.status, 'active')
  assert.equal(workspaceRule.rule.status, 'active')
  const { reviewer, calls } = fakeConflictReviewer()
  const result = await runL2Command({ workspace, dataDir, rawInput: 'semantic', semanticReviewer: reviewer })
  assert.equal(result.kind, 'success')
  assert.equal(calls(), 1)
  assert.ok(result.text.includes('conflictsAdded=1') && result.text.includes('fake-provider/fake-model'))
  const loaded = loadWorkspaceRules({ workspace, dataDir })
  assert.equal(loaded.registry.rules.find(rule => rule.id === workspaceRule.rule.id).status, 'active')
  const cross = loaded.registry.conflicts.find(item => item.scope === 'cross-scope' && item.semantic === true)
  assert.ok(cross && cross.status === 'resolved')
  assert.equal(cross.resolution.outcome, 'kept-workspace')
  assert.equal(cross.resolution.precedence, 'workspace-over-global')
  const globalLoaded = loadWorkspaceRules({ workspace, dataDir, scope: 'global' })
  assert.equal(globalLoaded.registry.rules.find(rule => rule.id === globalRule.rule.id).status, 'active', 'global rule stays active for other workspaces')
  rmSync(root, { recursive: true, force: true })
  rmSync(workspace, { recursive: true, force: true })
})

test('cross-scope lexical conflict: workspace rule wins, global stays active and recorded', () => {
  const now = Date.parse('2026-12-19T12:00:00+08:00')
  const root = tempDir('lex-cross-root')
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const workspace = tempDir('lex-cross-ws')
  addManualRule({ workspace, text: '交付文档时使用备用页', dataDir, scope: 'global', now })
  addManualRule({ workspace, text: '不要使用备用页', dataDir, scope: 'workspace', now: now + 1000 })
  const loaded = loadWorkspaceRules({ workspace, dataDir })
  const cross = loaded.registry.conflicts.find(item => item.scope === 'cross-scope' && item.status === 'resolved')
  assert.ok(cross)
  assert.equal(cross.resolution.outcome, 'kept-workspace')
  assert.equal(loaded.registry.rules.find(rule => rule.status === 'active').text, '不要使用备用页')
  const globalLoaded = loadWorkspaceRules({ workspace, dataDir, scope: 'global' })
  assert.equal(globalLoaded.registry.rules.find(rule => rule.text === '交付文档时使用备用页').status, 'active')
  rmSync(root, { recursive: true, force: true })
  rmSync(workspace, { recursive: true, force: true })
})

test('/l2 semantic host command calls current agent model via ctx.llm and applies verdicts', async () => {
  const now = Date.parse('2026-12-19T12:00:00+08:00')
  const workspace = tempDir('l2sem-ws')
  const dataDir = tempDir('l2sem-data')
  addManualRule({ workspace, text: '交付时先说明思路', dataDir, now })
  addManualRule({ workspace, text: '交付时直接给结果', dataDir, now: now + 1000 })
  const seen = []
  const fakeLlm = {
    async *stream(options) {
      seen.push(options)
      const input = JSON.parse(options.messages[0].content[0].text.split('\n').at(-1))
      yield { type: 'text-delta', text: JSON.stringify(input.map(item => ({ pair: item.pair, relation: 'conflict', confidence: 0.9, conflictType: 'test', reason: 'fake' }))) }
    },
  }
  let registered
  const ctx = {
    on() {},
    get(name) { if (name === 'llm') return fakeLlm; return undefined },
    logger: { info() {}, warn() {} },
    commands: { register(definition) { registered = definition; return () => {} } },
  }
  apply(ctx, { dataDir, l2: { enabled: true } })
  const result = await registered.handler({
    rawInput: 'semantic',
    agent: { session: { header: { cwd: workspace } }, model: { current: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) } },
  })
  assert.equal(result.kind, 'success')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].provider, 'deepseek-official')
  assert.equal(seen[0].model, 'deepseek-flash')
  assert.ok(result.text.includes('conflictsAdded=1'))
  const loaded = loadWorkspaceRules({ workspace, dataDir })
  assert.ok(loaded.registry.conflicts.some(item => item.semantic === true && item.status === 'open'))
  rmSync(workspace, { recursive: true, force: true })
  rmSync(dataDir, { recursive: true, force: true })
})

let passed = 0
for (const entry of tests) {
  try {
    await entry.fn()
    passed++
    console.log('ok   ' + entry.name)
  } catch (error) {
    console.error('FAIL ' + entry.name)
    console.error(error?.stack ?? error)
  }
}
console.log('\n' + passed + '/' + tests.length + ' passed')
if (passed !== tests.length) process.exitCode = 1
