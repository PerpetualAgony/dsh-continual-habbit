// Pure-function tests for dsh-continual-habbit (run: node test/run.mjs).
// Temporal-reference regression: "上次" must be ranked by the LAST HUMAN MESSAGE
// TIME, never by file mtime / session creation time / keywords.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  apply,
  buildDigestText,
  collectDigest,
  compact,
  createSessionSource,
  DEFAULTS,
  excerptAnswer,
  formatAge,
  formatLocal,
  hasContinuityDigest,
  humanText,
  normalizeCwd,
  ownSessionEvents,
  rankSessions,
  readLiveHistory,
  sessionActivity,
  shouldInjectDigest,
  summarizeSession,
} from '../index.js'

const T = (iso) => Date.parse(iso)
const results = []
function test(name, fn) {
  try { fn(); results.push(['PASS', name]) } catch (error) { results.push(['FAIL', name, error.message]) }
}

test('normalizeCwd: windows slash/case/trailing separator', () => {
  if (process.platform !== 'win32') return
  assert.equal(normalizeCwd('C:\\Workspace\\Demo\\'), normalizeCwd('c:/workspace/demo'))
  assert.equal(normalizeCwd('  C:\\Workspace\\Demo  '), normalizeCwd('C:\\Workspace\\Demo'))
  assert.equal(normalizeCwd(''), undefined)
})

test('rankSessions: recent human activity beats older session; no-assistant sessions dropped', () => {
  const metas = [
    { sessionId: 'resume', activity: T('2026-12-01T11:53:40+08:00'), hasAssistant: true },
    // "puzzle" was CREATED 11-29 but its last human message is 12-02.
    { sessionId: 'puzzle', activity: T('2026-12-02T11:57:07+08:00'), hasAssistant: true },
    // A session with only an injected digest and no assistant turn must not count.
    { sessionId: 'untouched', activity: T('2026-12-14T17:30:00+08:00'), hasAssistant: false },
  ]
  const ranked = rankSessions(metas)
  assert.deepEqual(ranked.map(m => m.sessionId), ['puzzle', 'resume'])
})

test('sessionActivity: only human user/message advances ranking time; injected events are ignored', () => {
  const humanTime = T('2026-12-02T09:43:00+08:00')
  const events = [
    { type: 'user/message', time: humanTime, data: { source: { kind: 'user' }, content: [] } },
    { type: 'assistant/message', time: humanTime + 60000, data: { message: { content: [] } } },
    { type: 'user/message', time: T('2026-12-02T10:07:36+08:00'), data: { source: { kind: 'subagent-settled' } } },
    { type: 'user/message', time: T('2026-12-02T10:08:00+08:00'), data: { source: { kind: 'agent-instructions' } } },
    { type: 'user/message', time: T('2026-12-02T10:09:00+08:00'), data: { source: { kind: 'time-context' } } },
    { type: 'user/message', time: T('2026-12-02T10:10:00+08:00'), data: { source: { kind: 'continuity' } } },
  ]
  const activity = sessionActivity(events)
  assert.equal(activity.lastHumanTime, humanTime)
  assert.equal(activity.lastAssistantTime, humanTime + 60000)
  assert.equal(activity.hasAssistant, true)
  assert.equal(sessionActivity([{ type: 'assistant/message', time: humanTime, data: {} }]).lastHumanTime, undefined)
  assert.equal(sessionActivity([]).hasAssistant, false)
})

test('summarizeSession: picks LAST HUMAN message, ignores injected reminders and end-seed', () => {
  const humanTime = T('2026-12-02T11:57:07+08:00')
  const events = [
    { type: 'user/message', seq: 8, time: humanTime, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '再来一道' }] } },
    { type: 'assistant/message', seq: 18, time: humanTime + 3000, data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: 'hidden' }, { type: 'text', text: '## 答案：**5005**' }] } } },
    { type: 'session/end-seed', seq: 19, time: T('2026-12-14T16:50:52+08:00'), data: {} },
    { type: 'user/message', seq: 20, time: T('2026-12-14T17:30:00+08:00'), data: { role: 'user', source: { kind: 'continuity', form: 'digest' }, content: [{ type: 'text', text: '<system-reminder>auto</system-reminder>' }] } },
    { type: 'user/message', seq: 21, time: T('2026-12-14T17:31:00+08:00'), data: { role: 'user', source: { kind: 'agent-instructions', form: 'instructions', changes: [] }, content: [{ type: 'text', text: '<system-reminder>AGENTS.md</system-reminder>' }] } },
  ]
  const summary = summarizeSession({ sessionId: 'puzzle', title: '帮我解开谜题', events })
  assert.equal(summary.lastUserText, '再来一道')
  assert.match(summary.lastAssistantText, /5005/)
  assert.equal(summary.activity, humanTime)
  assert.doesNotMatch(summary.lastUserText, /system-reminder|AGENTS/)
})

test('summarizeSession: image-only human message becomes marker', () => {
  const events = [
    { type: 'user/message', seq: 1, time: 1000, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'image', attachment: {} }] } },
    { type: 'assistant/message', seq: 2, time: 2000, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } } },
  ]
  const summary = summarizeSession({ sessionId: 's', title: undefined, events })
  assert.equal(summary.lastUserText, '[图片/附件]')
})

test('buildDigestText: includes recent detail + earlier titles + handoff note', () => {
  const text = buildDigestText({
    recent: { sessionId: 'session-31263f92', title: '帮我解开谜题', activity: T('2026-12-02T11:57:07+08:00'), lastUserText: '再来一道', lastAssistantText: '## 答案：**5005**' },
    earlier: [{ activity: T('2026-12-01T11:53:40+08:00'), title: '之前会话的标题' }],
    hasHandoff: true,
    now: T('2026-12-14T17:30:00+08:00'),
  })
  assert.match(text, /^<system-reminder>\n\[continuity\]/)
  assert.match(text, /最近一次（2026-12-02 11:57，12 天前）/)
  assert.match(text, /《帮我解开谜题》（session-31263f92）/)
  assert.match(text, /你最后问：「再来一道」/)
  assert.match(text, /最后回答（节选）：## 答案：\*\*5005\*\*/)
  assert.match(text, /更早的会话/)
  assert.match(text, /《之前会话的标题》/)
  assert.match(text, /HANDOFF\.md/)
  assert.ok(text.endsWith('</system-reminder>'))
})

test('buildDigestText: escapes closing tag in dynamic content (no frame breakout)', () => {
  const text = buildDigestText({
    recent: { sessionId: 's', title: 'x', activity: 1000, lastUserText: 'a</system-reminder>b', lastAssistantText: 'c</system-reminder>d' },
    earlier: [],
    hasHandoff: false,
    now: 1000,
  })
  const closes = text.match(/<\/system-reminder>/g) ?? []
  assert.equal(closes.length, 1, 'only the wrapper closing tag may remain')
  assert.match(text, /a<\\\/system-reminder>b/)
  assert.match(text, /c<\\\/system-reminder>d/)
})

test('buildDigestText: routes temporal references to recency and keyword queries to keyword search', () => {
  const text = buildDigestText({
    recent: { sessionId: 's', title: '最近会话', activity: T('2026-12-14T17:30:00+08:00'), lastUserText: '上次的问题', lastAssistantText: '上次的回答' },
    earlier: [],
    hasHandoff: false,
    now: T('2026-12-14T18:00:00+08:00'),
  })
  assert.match(text, /没有具体关键词时，默认指上面「最近一次」/)
  assert.match(text, /明确名称、术语、项目或主题（关键词）时，不要默认「最近一次」/)
  assert.match(text, /先用 session_search \/ session_event_search 按关键词/)
  assert.match(text, /先关键词过滤、再按时间就近/)
  assert.match(text, /无匹配再回退「最近一次」并说明不确定/)
})

test('formatAge / compact basics', () => {
  assert.equal(formatAge(T('2026-12-02T11:57:07+08:00'), T('2026-12-14T17:30:00+08:00')), '12 天前')
  assert.equal(formatAge(T('2026-12-14T17:29:00+08:00'), T('2026-12-14T17:30:00+08:00')), '1 分钟前')
  assert.equal(formatAge(1000, 1000), '刚刚')
  assert.equal(compact('a  b\n c', 100), 'a b c')
  assert.equal(compact('abcdef', 4), 'abc…')
  assert.equal(formatLocal(T('2026-12-02T11:57:07+08:00')).length, 16)
})

async function testAsync(name, fn) {
  try { await fn(); results.push(['PASS', name]) } catch (error) { results.push(['FAIL', name, error.message]) }
}

await testAsync('collectDigest: ranking uses full readSession events, not data-less listEvents', async () => {
  const cwdRaw = '/workspace/continuity-test'
  const cwd = normalizeCwd(cwdRaw)
  const human = (seq, time, text) => ({
    type: 'user/message', seq, time,
    data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
  })
  const injected = (seq, time, kind) => ({
    type: 'user/message', seq, time,
    data: { role: 'user', source: { kind }, content: [{ type: 'text', text: '<system-reminder>auto</system-reminder>' }] },
  })
  const assistant = (seq, time, text) => ({
    type: 'assistant/message', seq, time,
    data: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
  })
  const title = (seq, time, text) => ({ type: 'session/title', seq, time, data: { title: text } })
  const events = {
    'session-A': [
      human(1, T('2026-12-14T10:00:00+08:00'), '早的问题'),
      assistant(2, T('2026-12-14T10:40:00+08:00'), '早的回答'),
      injected(3, T('2026-12-14T11:00:00+08:00'), 'subagent-settled'),
      title(4, T('2026-12-14T11:00:01+08:00'), 'A 早会话'),
    ],
    'session-B': [
      human(1, T('2026-12-14T10:30:00+08:00'), '新的问题'),
      assistant(2, T('2026-12-14T10:35:00+08:00'), '新的回答'),
      title(3, T('2026-12-14T10:35:01+08:00'), 'B 新会话'),
    ],
    'session-C': [
      human(1, T('2026-12-14T11:30:00+08:00'), '被归档的问题'),
      assistant(2, T('2026-12-14T11:35:00+08:00'), '归档回答'),
      title(3, T('2026-12-14T11:35:01+08:00'), 'C 归档'),
    ],
    'session-D': [
      human(1, T('2026-12-14T12:00:00+08:00'), '侧聊问题'),
      assistant(2, T('2026-12-14T12:05:00+08:00'), '侧聊回答'),
      title(3, T('2026-12-14T12:05:01+08:00'), 'D 侧聊'),
    ],
  }
  const source = {
    async list() {
      return ['session-A', 'session-B', 'session-C', 'session-D'].map((id) => ({
        header: { id, cwd: cwdRaw, createdAt: 1, isSeeded: false, delegationDepth: 0, ...(id === 'session-D' ? { origin: 'side' } : {}) },
      }))
    },
    async read(id) { return { events: events[id] } },
  }
  const { text } = await collectDigest({
    source, cwd, cwdRaw, currentId: 'session-current', cfg: DEFAULTS,
    archivedIds: new Set(['session-C']),
  })
  assert.ok(text, 'digest must be produced')
  assert.match(text, new RegExp('最近一次（' + formatLocal(T('2026-12-14T10:30:00+08:00'))))
  assert.match(text, /《B 新会话》/)
  assert.ok(text.indexOf('《B 新会话》') < text.indexOf('《A 早会话》'), 'B (later human message) must rank above A')
  assert.match(text, /你最后问：「新的问题」/)
  assert.doesNotMatch(text, /C 归档|被归档的问题/, 'archived sessions must be excluded')
  assert.doesNotMatch(text, /D 侧聊|侧聊问题/, 'side-origin sessions must be excluded')
})

test('ownSessionEvents: seeded branches expose only events at/after inheritedEventCount; missing cut fails closed', () => {
  const events = [
    { type: 'user/message', seq: 0 },
    { type: 'assistant/message', seq: 1 },
    { type: 'user/message', seq: 4 },
  ]
  assert.deepEqual(ownSessionEvents({ isSeeded: false }, { events }), events)
  assert.deepEqual(ownSessionEvents({ isSeeded: true }, { events, inheritedEventCount: 2 }), [events[2]])
  assert.equal(ownSessionEvents({ isSeeded: true }, { events }), undefined)
  assert.deepEqual(ownSessionEvents({ isSeeded: true }, { events, inheritedEventCount: 0 }), events)
})

await testAsync('createSessionSource: carries inheritedEventCount from persistence handle and sessionQuery snapshot', async () => {
  let closed = false
  const persistence = {
    async list() { return [] },
    async open(id, access) {
      assert.equal(id, 's-seeded')
      assert.equal(access, 'read')
      return {
        inheritedEventCount: 4,
        async read() { return { events: [{ type: 'user/message', seq: 4 }] } },
        async close() { closed = true },
      }
    },
  }
  const source = createSessionSource({ get: name => name === 'sessionPersistence' ? persistence : undefined })
  const snap = await source.read('s-seeded')
  assert.equal(snap.inheritedEventCount, 4)
  assert.equal(closed, true)

  const query = {
    async listSessions() { return [] },
    async readSession() { return { events: [{ type: 'user/message', seq: 2 }], inheritedEventCount: 2 } },
  }
  const fallback = createSessionSource({ get: name => name === 'sessionQuery' ? query : undefined })
  const snap2 = await fallback.read('s-q')
  assert.equal(snap2.inheritedEventCount, 2)
  assert.deepEqual(snap2.events, [{ type: 'user/message', seq: 2 }])
})

await testAsync('collectDigest: rewind/ordinary forks count only own events; inherited copies are skipped', async () => {
  const cwdRaw = '/workspace/continuity-test'
  const cwd = normalizeCwd(cwdRaw)
  const human = (seq, iso, text) => ({
    type: 'user/message', seq, time: T(iso),
    data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
  })
  const assistant = (seq, iso, text) => ({
    type: 'assistant/message', seq, time: T(iso),
    data: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
  })
  const title = (seq, iso, text) => ({ type: 'session/title', seq, time: T(iso), data: { title: text } })
  const records = [
    {
      id: 'root',
      header: { id: 'root', cwd: cwdRaw, isSeeded: false, delegationDepth: 0 },
      inheritedEventCount: 0,
      events: [
        human(0, '2026-12-14T10:00:00+08:00', 'root 问题'),
        assistant(1, '2026-12-14T10:01:00+08:00', 'root 回答'),
        title(2, '2026-12-14T10:02:00+08:00', 'root 会话'),
      ],
    },
    {
      id: 'root-older',
      header: { id: 'root-older', cwd: cwdRaw, isSeeded: false, delegationDepth: 0 },
      inheritedEventCount: 0,
      events: [
        human(0, '2026-12-14T08:00:00+08:00', '旧 root 问题'),
        assistant(1, '2026-12-14T08:01:00+08:00', '旧 root 回答'),
        title(2, '2026-12-14T08:02:00+08:00', '更早 root 会话'),
      ],
    },
    {
      id: 'rewind-child',
      header: { id: 'rewind-child', cwd: cwdRaw, origin: 'rewind', parentSession: 'root', isSeeded: true, delegationDepth: 0 },
      inheritedEventCount: 4,
      events: [
        human(0, '2026-12-14T10:00:00+08:00', '继承旧问题'),
        assistant(1, '2026-12-14T10:01:00+08:00', '继承旧回答'),
        title(2, '2026-12-14T10:02:00+08:00', '继承根标题'),
        { type: 'session/end-seed', seq: 3, time: T('2026-12-14T10:02:01+08:00'), data: {} },
        human(4, '2026-12-14T12:00:00+08:00', '重编辑的新问题'),
        assistant(5, '2026-12-14T12:01:00+08:00', '重编辑的新回答'),
        title(6, '2026-12-14T12:02:00+08:00', '重编辑分支'),
      ],
    },
    {
      id: 'fork-own',
      header: { id: 'fork-own', cwd: cwdRaw, isSeeded: true, delegationDepth: 0 },
      inheritedEventCount: 2,
      events: [
        human(0, '2026-12-14T09:00:00+08:00', 'fork 旧问题'),
        assistant(1, '2026-12-14T09:01:00+08:00', 'fork 旧回答'),
        human(2, '2026-12-14T11:00:00+08:00', 'fork 新问题'),
        assistant(3, '2026-12-14T11:01:00+08:00', 'fork 新回答'),
        title(4, '2026-12-14T11:02:00+08:00', 'fork 自有活动'),
      ],
    },
    {
      id: 'fork-inherited-only',
      header: { id: 'fork-inherited-only', cwd: cwdRaw, isSeeded: true, delegationDepth: 0 },
      inheritedEventCount: 3,
      events: [
        human(0, '2026-12-14T09:30:00+08:00', '仅继承问题'),
        assistant(1, '2026-12-14T09:31:00+08:00', '仅继承回答'),
        title(2, '2026-12-14T09:32:00+08:00', '仅继承分支'),
      ],
    },
    {
      id: 'fork-missing-cut',
      header: { id: 'fork-missing-cut', cwd: cwdRaw, isSeeded: true, delegationDepth: 0 },
      events: [
        human(0, '2026-12-14T11:30:00+08:00', '缺切点问题'),
        assistant(1, '2026-12-14T11:31:00+08:00', '缺切点回答'),
        title(2, '2026-12-14T11:32:00+08:00', '缺切点分支'),
      ],
    },
    {
      id: 'side',
      header: { id: 'side', cwd: cwdRaw, origin: 'side', isSeeded: false, delegationDepth: 0 },
      events: [
        human(0, '2026-12-14T12:30:00+08:00', '侧聊问题'),
        assistant(1, '2026-12-14T12:31:00+08:00', '侧聊回答'),
        title(2, '2026-12-14T12:32:00+08:00', '侧聊分支'),
      ],
    },
    {
      id: 'subagent',
      header: { id: 'subagent', cwd: cwdRaw, origin: 'subagent', isSeeded: false, delegationDepth: 1 },
      events: [
        human(0, '2026-12-14T12:40:00+08:00', '子代理问题'),
        assistant(1, '2026-12-14T12:41:00+08:00', '子代理回答'),
        title(2, '2026-12-14T12:42:00+08:00', '子代理会话'),
      ],
    },
  ]
  const source = {
    async list() { return records.map(r => ({ header: r.header })) },
    async read(id) {
      const r = records.find(item => item.id === id)
      return {
        events: r.events,
        ...(r.inheritedEventCount === undefined ? {} : { inheritedEventCount: r.inheritedEventCount }),
      }
    },
  }
  const { text } = await collectDigest({
    source, cwd, cwdRaw, currentId: 'session-current', cfg: DEFAULTS,
    archivedIds: new Set(),
  })
  assert.ok(text, 'digest must be produced')
  assert.match(text, /最近一次（2026-12-14 12:00，/)
  assert.match(text, /《重编辑分支》/)
  assert.match(text, /你最后问：「重编辑的新问题」/)
  assert.match(text, /《fork 自有活动》/)
  assert.doesNotMatch(text, /继承旧问题|仅继承分支|缺切点分支|侧聊分支|子代理会话/, 'inherited copies, missing cuts, side and subagent sessions must be excluded')
})

await testAsync('readLiveHistory: prefers DSH 0.3 readEvents and falls back to snapshotEvents', async () => {
  const events = [{ type: 'user/message' }]
  let called = ''
  const modern = {
    async readEvents() { called = 'readEvents'; return events },
    snapshotEvents() { called = 'snapshotEvents'; return [] },
  }
  assert.deepEqual(await readLiveHistory(modern), events)
  assert.equal(called, 'readEvents')
  const legacy = { snapshotEvents() { called = 'snapshotEvents'; return events } }
  assert.deepEqual(await readLiveHistory(legacy), events)
  assert.equal(called, 'snapshotEvents')
  await assert.rejects(() => readLiveHistory({}), /history API unavailable/)
})

test('excerptAnswer: keeps head+tail and marks the omitted middle', () => {
  assert.equal(excerptAnswer('  短答案  ', 100), '短答案')
  const long = '开头结论：已完成。\n' + Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 行：中间说明内容`).join('\n') + '\n最后：下一步是重启验证。'
  const out = excerptAnswer(long, 300)
  assert.ok(out.length <= 300, `length ${out.length}`)
  assert.ok(out.startsWith('开头结论：已完成。'))
  assert.ok(out.endsWith('最后：下一步是重启验证。'))
  assert.match(out, /中段省略 \d+ 字/)
  assert.ok(out.includes('\n…（中段省略'))
})

test('summarizeSession: returns raw text, so cfg.maxAssistantChars is not pre-capped', () => {
  const long = '结束标记' + '甲'.repeat(1200)
  const events = [
    { type: 'user/message', seq: 1, time: 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '问' }] } },
    { type: 'assistant/message', seq: 2, time: 2000, data: { message: { content: [{ type: 'text', text: long }] } } },
  ]
  const summary = summarizeSession({ sessionId: 's', title: undefined, events })
  assert.equal(summary.lastAssistantText.length, long.length)
})

await testAsync('collectDigest: cfg.maxAssistantChars applies and a long answer keeps its ending', async () => {
  const cwdRaw = '/workspace/continuity-test'
  const cwd = normalizeCwd(cwdRaw)
  const tail = '最后一步：重启后验证。'
  const answer = '开头结论：已修复。\n' + '中间细节'.repeat(120) + '\n' + tail
  const events = [
    { type: 'user/message', seq: 1, time: T('2026-12-14T10:00:00+08:00'), data: { source: { kind: 'user' }, content: [{ type: 'text', text: '问题' }] } },
    { type: 'assistant/message', seq: 2, time: T('2026-12-14T10:01:00+08:00'), data: { message: { content: [{ type: 'text', text: answer }] } } },
  ]
  events.push({ type: 'session/title', seq: 3, time: T('2026-12-14T10:02:00+08:00'), data: { title: '长答案会话' } })
  const source = {
    async list() { return [{ header: { id: 's1', cwd: cwdRaw, createdAt: 1, isSeeded: false, delegationDepth: 0 } }] },
    async read() { return { events } },
  }
  const { text } = await collectDigest({ source, cwd, cwdRaw, currentId: 'current', cfg: { ...DEFAULTS, maxAssistantChars: 300 } })
  assert.ok(text)
  assert.match(text, /开头结论：已修复/)
  assert.match(text, /中段省略 \d+ 字/)
  assert.ok(text.includes(tail))
})

test('shouldInjectDigest: startup yes; resume only when no continuity digest exists', () => {
  const digest = { type: 'user/message', data: { source: { kind: 'continuity' }, content: [] } }
  const human = { type: 'user/message', data: { source: { kind: 'user' }, content: [] } }
  assert.equal(shouldInjectDigest({ source: 'startup', events: [] }), true)
  assert.equal(shouldInjectDigest({ source: 'resume', events: [human] }), true)
  assert.equal(shouldInjectDigest({ source: 'resume', events: [human, digest] }), false)
  assert.equal(hasContinuityDigest([human, digest]), true)
  assert.equal(hasContinuityDigest([human]), false)
  assert.equal(shouldInjectDigest({ source: 'clear', events: [] }), false)
  assert.equal(shouldInjectDigest({ source: 'compact', events: [] }), false)
})

await testAsync('apply: a resumed session without a digest re-injects before the first message', async () => {
  const handlers = Object.create(null)
  const injected = []
  const otherEvents = [
    { type: 'user/message', seq: 1, time: T('2026-12-14T17:00:00+08:00'), data: { source: { kind: 'user' }, content: [{ type: 'text', text: '上次问题' }] } },
    { type: 'assistant/message', seq: 2, time: T('2026-12-14T17:01:00+08:00'), data: { message: { content: [{ type: 'text', text: '上次答案' }] } } },
  ]
  const cwdRaw = '/workspace/continuity-test'
  otherEvents.push({ type: 'session/title', seq: 3, time: T('2026-12-14T17:02:00+08:00'), data: { title: '旧会话' } })
  const persistence = {
    async list() { return [{ header: { id: 'session-other', cwd: cwdRaw, createdAt: 1, isSeeded: false, delegationDepth: 0 }, revision: 'r1' }] },
    async open(id, access) {
      assert.equal(access, 'read')
      return { async read() { return { events: id === 'session-other' ? otherEvents : [] } }, async close() {} }
    },
  }
  const ctx = {
    on(name, handler) { handlers[name] = handler },
    get(name) { return name === 'sessionPersistence' ? persistence : undefined },
    logger: { info() {}, warn() {} },
  }
  const dataDir = mkdtempSync(join(process.cwd(), '.continuity-test-'))
  try {
    apply(ctx, { dataDir })
    const makeAgent = (id, events) => ({
      id,
      session: { header: { id, cwd: cwdRaw, createdAt: 1, isSeeded: false, delegationDepth: 0 }, snapshotEvents: () => events },
      inject(message) { injected.push(message) },
    })
    await handlers['agent/created']({ source: 'resume', agent: makeAgent('session-restored', []) })
    assert.equal(injected.length, 1, 'resume without a digest must backfill')
    assert.equal(injected[0].source?.kind, 'continuity')
    assert.match(JSON.stringify(injected[0].content), /旧会话/)
    const recovered = JSON.parse(readFileSync(join(dataDir, 'receipts', 'session-restored.json'), 'utf8'))
    assert.equal(recovered.state, 'recovered')
    assert.equal(recovered.attempts.length, 1)
    assert.match(recovered.digest.sha256, /^[0-9a-f]{64}$/)
    assert.ok(recovered.digest.chars > 0)

    await handlers['agent/created']({ source: 'resume', agent: makeAgent('session-already-has-digest', [{ type: 'user/message', data: { source: { kind: 'continuity' }, content: [] } }]) })
    assert.equal(injected.length, 1, 'a digest already in history must not be duplicated')
    const delivered = JSON.parse(readFileSync(join(dataDir, 'receipts', 'session-already-has-digest.json'), 'utf8'))
    assert.equal(delivered.state, 'delivered')
    assert.deepEqual(
      readdirSync(join(dataDir, 'receipts')).filter(name => name.endsWith('.tmp')),
      [],
      'atomic receipt writes must not leave staging files',
    )

    await handlers['agent/created']({ source: 'startup', agent: makeAgent('session-fresh', []) })
    assert.equal(injected.length, 2, 'startup must inject')
    const injectedReceipt = JSON.parse(readFileSync(join(dataDir, 'receipts', 'session-fresh.json'), 'utf8'))
    assert.equal(injectedReceipt.state, 'injected')
    assert.equal(existsSync(join(dataDir, 'debug')), false, 'debug must stay off by default')
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

let failed = 0
for (const [status, name, detail] of results) {
  if (status === 'FAIL') failed += 1
  console.log(`${status}  ${name}${detail ? `\n      ${detail}` : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} passed`)
process.exitCode = failed === 0 ? 0 : 1
