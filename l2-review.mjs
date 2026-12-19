#!/usr/bin/env node
/**
 * Review L2 workspace rules.
 *
 * Usage:
 *   node l2-review.mjs list    [--workspace PATH] [--data-dir PATH] [--json]
 *   node l2-review.mjs approve ID [--text TEXT] [--check TEXT] [--workspace PATH] [--data-dir PATH]
 *   node l2-review.mjs reject  ID [--workspace PATH] [--data-dir PATH]
 *   node l2-review.mjs add     --text TEXT [--check TEXT] [--workspace PATH] [--data-dir PATH]
 *   node l2-review.mjs register --text TEXT (alias of add: explicit registration, active immediately)
 *   node l2-review.mjs forget   ID [--reason TEXT] [--workspace PATH] [--data-dir PATH]
 *   node l2-review.mjs lifecycle [--now MS] [--workspace PATH] [--data-dir PATH]
 *   node l2-review.mjs hit      ID [--kind use|hit] [--now MS] [--workspace PATH]
 *   node l2-review.mjs correct  ID [--reason TEXT] [--now MS] [--workspace PATH]
 *   node l2-review.mjs sync    [--workspace PATH] [--data-dir PATH]
 */
import { resolve } from 'node:path'
import {
  addManualRule,
  approveRule,
  computeRuleScore,
  forgetRule,
  loadWorkspaceRules,
  recordCorrection,
  recordModelUse,
  rejectRule,
  runLifecycle,
  syncWorkspaceRules,
} from './l2.js'

const argv = process.argv.slice(2)
const command = argv[0] && !argv[0].startsWith('-') ? argv.shift() : 'list'
const flags = {}
const positional = []
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i]
  if (arg === '--workspace' || arg === '-w') {
    flags.workspace = argv[++i]
  } else if (arg === '--data-dir') {
    flags.dataDir = argv[++i]
  } else if (arg === '--scope') {
    flags.scope = argv[++i]
  } else if (arg === '--global') {
    flags.scope = 'global'
  } else if (arg === '--text') {
    flags.text = argv[++i]
  } else if (arg === '--check') {
    flags.check = argv[++i]
  } else if (arg === '--supersedes') {
    flags.supersedes = argv[++i]
  } else if (arg === '--reason') {
    flags.reason = argv[++i]
  } else if (arg === '--kind') {
    flags.kind = argv[++i]
  } else if (arg === '--now') {
    flags.now = Number(argv[++i])
  } else if (arg === '--token-budget') {
    flags.tokenBudget = Number(argv[++i])
  } else if (arg === '--json') {
    flags.json = true
  } else if (arg === '--help' || arg === '-h') {
    flags.help = true
  } else if (arg.startsWith('-')) {
    console.error('unknown option: ' + arg)
    process.exit(1)
  } else {
    positional.push(arg)
  }
}

const help = [
  'Usage:',
  '  node l2-review.mjs list    [--workspace PATH] [--data-dir PATH] [--json]',
  '  node l2-review.mjs approve ID [--text TEXT] [--check TEXT] [--workspace PATH] [--data-dir PATH]',
  '  node l2-review.mjs reject  ID [--workspace PATH] [--data-dir PATH]',
  '  node l2-review.mjs add     --text TEXT [--check TEXT] [--workspace PATH] [--data-dir PATH]',
  '  node l2-review.mjs register --text TEXT [--check TEXT] (alias of add)',
  '  node l2-review.mjs forget  ID [--reason TEXT] [--workspace PATH] [--data-dir PATH]',
  '  node l2-review.mjs lifecycle [--now MS] [--workspace PATH] [--data-dir PATH]',
  '  node l2-review.mjs hit     ID [--kind use|hit] [--now MS] [--workspace PATH] [--data-dir PATH]',
  '  node l2-review.mjs correct ID [--reason TEXT] [--now MS] [--workspace PATH] [--data-dir PATH]',
  '  node l2-review.mjs sync    [--workspace PATH] [--data-dir PATH]',
  '  add/register/approve support --supersedes OLD_ID',
  '  global scope: add --scope global (or --global) to any command',
].join('\n')

if (flags.help || command === 'help') {
  console.log(help)
  process.exit(0)
}

const workspace = resolve(flags.workspace || process.cwd())
const common = {
  workspace,
  dataDir: flags.dataDir,
  scope: flags.scope === 'global' ? 'global' : 'workspace',
  tokenBudget: Number.isFinite(flags.tokenBudget) ? flags.tokenBudget : undefined,
}

function printRule(rule) {
  const evidence = Array.isArray(rule.evidence) ? rule.evidence.length : 0
  const bits = [
    'source=' + (rule.source || '?'),
    'sessions=' + (Array.isArray(rule.sessions) ? rule.sessions.length : 0),
    'evidence=' + evidence,
  ]
  if (rule.status === 'active' || rule.status === 'dormant' || rule.status === 'compressed') bits.push('score=' + computeRuleScore(rule))
  if (rule.status === 'dormant' && rule.dormantReason) bits.push('dormantReason=' + rule.dormantReason)
  if (rule.status === 'forgotten' && rule.forgetReason) bits.push('forgetReason=' + rule.forgetReason)
  if (rule.occurrences !== undefined) bits.push('occ=' + rule.occurrences)
  if (rule.modelUses || rule.modelHits) bits.push('modelUse=' + (rule.modelUses ?? 0) + ' modelHit=' + (rule.modelHits ?? 0))
  if (rule.correctionCount) bits.push('corrections=' + rule.correctionCount)
  if (rule.supersedes) bits.push('supersedes=' + rule.supersedes)
  if (rule.supersededBy) bits.push('supersededBy=' + rule.supersededBy)
  if (rule.check) bits.push('check=' + rule.check)
  const parts = [
    '[' + rule.status + '] ' + rule.id,
    '  ' + (rule.text || '(body cleared)'),
    '  ' + bits.join(' '),
  ]
  console.log(parts.join('\n'))
}

try {
  if (command === 'list') {
    const loaded = loadWorkspaceRules(common)
    const rules = loaded.registry.rules
    const conflicts = Array.isArray(loaded.registry.conflicts) ? loaded.registry.conflicts : []
    const openConflicts = conflicts.filter(item => item.status === 'open')
    const resolvedConflicts = conflicts.filter(item => item.status !== 'open')
    if (flags.json) {
      console.log(JSON.stringify({ workspace: loaded.cwdRaw, registryFile: loaded.registryFile, agentsFile: loaded.agentsFile, rules, conflicts }, null, 2))
    } else {
      const active = rules.filter(rule => rule.status === 'active')
      const dormant = rules.filter(rule => rule.status === 'dormant')
      const compressed = rules.filter(rule => rule.status === 'compressed')
      const candidates = rules.filter(rule => rule.status === 'candidate')
      const rejected = rules.filter(rule => rule.status === 'rejected')
      const forgotten = rules.filter(rule => rule.status === 'forgotten')
      console.log('workspace: ' + loaded.cwdRaw)
      console.log('registry:  ' + loaded.registryFile)
      console.log('active=' + active.length + ' compressed=' + compressed.length + ' dormant=' + dormant.length + ' candidate=' + candidates.length + ' rejected=' + rejected.length + ' forgotten=' + forgotten.length)
      console.log('conflicts: open=' + openConflicts.length + ' resolved=' + resolvedConflicts.length)
      if (candidates.length > 0) {
        console.log('\nPending candidates (use approve/reject):')
        for (const rule of candidates) printRule(rule)
      }
      if (active.length > 0) {
        console.log('\nActive workspace rules:')
        for (const rule of active) printRule(rule)
      }
      if (dormant.length > 0) {
        console.log('\nDormant (kept in history, not injected):')
        for (const rule of dormant) printRule(rule)
      }
      if (compressed.length > 0) {
        console.log('\nCompressed (low priority, not injected; can be restored):')
        for (const rule of compressed) printRule(rule)
      }
      if (rejected.length > 0) {
        console.log('\nRejected:')
        for (const rule of rejected) printRule(rule)
      }
      if (forgotten.length > 0) {
        console.log('\nForgotten (tombstones, body cleared):')
        for (const rule of forgotten) printRule(rule)
      }
      if (openConflicts.length > 0) {
        console.log('\nOpen conflicts (approve the new rule to keep it, or reject it to keep the old rule):')
        for (const item of openConflicts) {
          console.log('[' + item.id + '] new=' + item.newRuleId + ' old=' + item.oldRuleId + (item.manual ? ' (manual ' + item.oldSource + ': ' + JSON.stringify((item.oldText || '').slice(0, 80)) + ')' : '') + ' reason=' + item.reason + ' details=' + JSON.stringify(item.details))
        }
      }
      if (resolvedConflicts.length > 0) {
        console.log('\nResolved conflicts:')
        for (const item of resolvedConflicts) {
          console.log('[' + item.id + '] new=' + item.newRuleId + ' old=' + item.oldRuleId + ' reason=' + item.reason + ' outcome=' + (item.resolution?.outcome ?? '?') + ' kept=' + (item.resolution?.kept ?? '?'))
        }
      }
      if (rules.length === 0) console.log('\nNo rules yet.')
    }
  } else if (command === 'approve') {
    const id = positional[0]
    if (!id) throw new Error('approve requires a rule id')
    const result = approveRule({ ...common, id, text: flags.text, check: flags.check, supersedes: flags.supersedes })
    if (result.rule.status === 'active') {
      console.log('approved ' + result.rule.id + '; active=' + result.sync.selected.length + ' omitted=' + result.sync.omitted.length + (result.superseded ? ' superseded=' + result.superseded : ''))
    } else {
      console.log('held as ' + result.rule.status + ': ' + result.rule.id + ' (resolve open conflict first; see list)')
    }
    if (result.transitions?.length) console.log('lifecycle: ' + result.transitions.map(t => t.id + ':' + t.to + '(' + t.reason + ')').join(', '))
    console.log('AGENTS.md: ' + result.sync.agentsFile)
  } else if (command === 'reject') {
    const id = positional[0]
    if (!id) throw new Error('reject requires a rule id')
    const result = rejectRule({ ...common, id })
    console.log('rejected ' + result.rule.id + '; active=' + result.sync.selected.length + ' omitted=' + result.sync.omitted.length)
  } else if (command === 'add' || command === 'register') {
    if (typeof flags.text !== 'string' || flags.text.trim() === '') throw new Error('add/register requires --text')
    const result = addManualRule({ ...common, text: flags.text, check: flags.check, supersedes: flags.supersedes })
    if (result.rule.status === 'active') {
      console.log((command === 'register' ? 'registered ' : 'added ') + result.rule.id + '; active=' + result.sync.selected.length + ' omitted=' + result.sync.omitted.length + (result.superseded ? ' superseded=' + result.superseded : ''))
    } else {
      console.log('held as ' + result.rule.status + ': ' + result.rule.id + ' (resolve open conflict first; see list)')
    }
    if (result.transitions?.length) console.log('lifecycle: ' + result.transitions.map(t => t.id + ':' + t.to + '(' + t.reason + ')').join(', '))
    console.log('AGENTS.md: ' + result.sync.agentsFile)
  } else if (command === 'forget') {
    const id = positional[0]
    if (!id) throw new Error('forget requires a rule id')
    const result = forgetRule({ ...common, id, reason: flags.reason })
    console.log('forgotten ' + result.rule.id + '; active=' + result.sync.selected.length + ' omitted=' + result.sync.omitted.length)
    if (result.transitions?.length) console.log('lifecycle: ' + result.transitions.map(t => t.id + ':' + t.to + '(' + t.reason + ')').join(', '))
  } else if (command === 'lifecycle') {
    const now = Number.isFinite(flags.now) ? flags.now : Date.now()
    const result = runLifecycle({ ...common, now })
    const counts = { active: 0, dormant: 0, candidate: 0, rejected: 0, forgotten: 0 }
    for (const rule of result.registry.rules) counts[rule.status] = (counts[rule.status] ?? 0) + 1
    console.log('lifecycle now=' + new Date(now).toLocaleString() + ' changed=' + result.changed + ' transitions=' + result.transitions.length)
    if (result.transitions.length) console.log(result.transitions.map(t => t.id + ':' + t.to + '(' + t.reason + ')').join(', '))
    console.log('active=' + counts.active + ' dormant=' + counts.dormant + ' candidate=' + counts.candidate + ' rejected=' + counts.rejected + ' forgotten=' + counts.forgotten + ' selected=' + result.sync.selected.length + ' omitted=' + result.sync.omitted.length)
  } else if (command === 'hit') {
    const id = positional[0]
    if (!id) throw new Error('hit requires a rule id')
    const now = Number.isFinite(flags.now) ? flags.now : Date.now()
    const result = recordModelUse({ ...common, id, kind: flags.kind === 'use' ? 'use' : 'hit', now })
    console.log('recorded ' + (flags.kind === 'use' ? 'use' : 'hit') + ' for ' + result.rule.id + '; modelUses=' + (result.rule.modelUses ?? 0) + ' modelHits=' + (result.rule.modelHits ?? 0) + ' lastModelAt=' + new Date(result.rule.lastModelAt).toLocaleString())
  } else if (command === 'correct') {
    const id = positional[0]
    if (!id) throw new Error('correct requires a rule id')
    const now = Number.isFinite(flags.now) ? flags.now : Date.now()
    const result = recordCorrection({ ...common, id, reason: flags.reason, now })
    console.log('recorded correction for ' + result.rule.id + '; correctionCount=' + (result.rule.correctionCount ?? 0) + ' lastCorrectionAt=' + new Date(result.rule.lastCorrectionAt).toLocaleString())
  } else if (command === 'sync') {
    const result = syncWorkspaceRules(common)
    console.log('synced; active=' + result.sync.selected.length + ' omitted=' + result.sync.omitted.length + ' changed=' + result.sync.changed)
    if (result.transitions?.length) console.log('lifecycle: ' + result.transitions.map(t => t.id + ':' + t.to + '(' + t.reason + ')').join(', '))
    console.log('AGENTS.md: ' + result.sync.agentsFile)
  } else {
    console.error('unknown command: ' + command)
    console.error(help)
    process.exit(1)
  }
} catch (error) {
  console.error('error: ' + (error?.message ?? String(error)))
  process.exit(1)
}
