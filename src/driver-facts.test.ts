import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import {
  LAST_MESSAGE_MAX_CHARS,
  bootTimeMs,

  collectRoleSources,
  createProtectedMemory,
  holdFact,
  listSessions,
  openQuestionHandles,
  orcaRuntimeId,
  pruneSessionTimes,
  readFileFacts,
  readOpenDrafts,
  readOwnerDraft,
  readPermissionWaits,
  roleFact,
  sessionFact,
  sessionIdentity,
  statusSinceFor,
  terminalOf,
  turnOutcomeFromEvent,
  type FileReader,
  type ProtectedMemory,
  type RoleSourceDeps
} from './driver-facts'
import { collectHoldSources, type HoldSourceDeps } from './driver-hold-sources'
import { supervisorIs } from './fixtures/driver-fakes-pass'
import type { DecisionDraft, ProjectBriefingStatus } from './protocol'
import { defaultPaths, getBriefingStatuses, isProjectExcluded, type CliRunner } from './supervisor-state'

const NOW = 1_800_000_000_000
const TERMINAL = { handle: 'term_1', worktreePath: '/work/repo/x', tabId: 'tab', leafId: 'leaf', connected: true, writable: true, verdict: 'live' }
const AGENT = {
  orcaSessionId: 's1',
  kind: 'terminal',
  agent: 'claude',
  state: 'done',
  mainAgentState: 'done',
  worktreeId: 'repo-id::/work/repo/x',
  repo: 'Repo',
  hostId: 'local',
  paneKey: 'tab:leaf',
  title: 'Fix x',
  lastAssistantMessage: 'Finished.',
  updatedAt: NOW
}
const CHAT = { ...AGENT, orcaSessionId: 'c1', kind: 'chat', paneKey: 'structured-agent-session-c1:p' }
const SIGNALS = { statusSince: 5, permissionWait: null, ownerDraft: null }
const ident = () => sessionIdentity(AGENT, TERMINAL, 'local')!
const chatIdent = () => sessionIdentity(CHAT, undefined, 'local')!

describe('terminalOf', () => {
  it('joins by handle, then by pane, and never for a chat', () => {
    const other = { ...TERMINAL, handle: 'term_2', leafId: 'leaf2' }
    assert.equal(terminalOf({ ...AGENT, terminalHandle: 'term_2' }, [TERMINAL, other]), other)
    assert.equal(terminalOf(AGENT, [other, TERMINAL]), TERMINAL)
    assert.equal(terminalOf(AGENT, [other]), undefined)
    assert.equal(terminalOf({ ...CHAT, paneKey: 'tab:leaf' }, [TERMINAL]), undefined)
    assert.equal(terminalOf({ kind: 'terminal' }, [{}]), undefined, 'two missing pane keys are not a match')
  })
})

describe('sessionIdentity', () => {
  it('reads a terminal agent', () => {
    assert.deepEqual(ident(), {
      key: 'local:s1', host: 'local', sessionId: 's1', handle: 'term_1', kind: 'terminal', agent: 'claude', label: 'Fix x',
      project: 'repo', worktreePath: '/work/repo/x', paneKey: 'tab:leaf'
    })
  })
  it('reads a chat from its worktree ID', () => {
    const got = chatIdent()
    assert.equal(got.kind, 'chat')
    assert.equal(got.handle, undefined)
    assert.equal(got.worktreePath, '/work/repo/x')
  })
  it('falls back to the repository part of the worktree ID', () => {
    const { repo: _repo, ...noRepo } = AGENT
    assert.equal(sessionIdentity({ ...noRepo, worktreeId: 'group/Thing::/work/t' }, undefined, 'local')?.project, 'thing')
    assert.equal(sessionIdentity({ ...noRepo, worktreeId: '::/work/t' }, undefined, 'local'), null)
  })
  it('is null without a session ID or a worktree path', () => {
    assert.equal(sessionIdentity({ ...AGENT, orcaSessionId: undefined }, TERMINAL, 'local'), null)
    assert.equal(sessionIdentity({ ...CHAT, worktreeId: 'folder:abc' }, undefined, 'local'), null)
    assert.equal(sessionIdentity(null, undefined, 'local'), null)
  })
})

describe('sessionFact', () => {
  it('needs a connected, writable, running terminal, except for a chat', () => {
    const reach = (t: unknown) => sessionFact(AGENT, t, SIGNALS).reachable
    assert.equal(reach(TERMINAL), true)
    assert.equal(reach({ ...TERMINAL, verdict: undefined }), true)
    assert.equal(reach({ ...TERMINAL, connected: false }), false)
    assert.equal(reach({ ...TERMINAL, writable: undefined }), false)
    assert.equal(reach({ ...TERMINAL, verdict: 'exited' }), false)
    assert.equal(reach(undefined), false)
    const chat = sessionFact(CHAT, undefined, SIGNALS)
    assert.deepEqual([chat.reachable, chat.present, chat.kind], [true, true, 'chat'])
  })
  const combinations: Array<[string, string, string | undefined, string]> = [
    ['working', 'working', undefined, 'working'],
    ['Working', 'done', 'monitoring', 'done'],
    ['working', 'working', 'monitoring', 'working'],
    ['working', 'done', undefined, 'working'],
    ['done', 'done', undefined, 'done']
  ]
  for (const [state, mainAgentState, workingMode, want] of combinations) {
    it(`reads state ${state}, main agent ${mainAgentState}, mode ${workingMode ?? 'none'} as ${want}`, () => {
      const got = sessionFact({ ...AGENT, state, mainAgentState, workingMode }, TERMINAL, SIGNALS)
      assert.equal(got.rawState, state.toLowerCase())
      assert.equal(got.status, want)
    })
  }
  it('keeps a state that needs a person or failed, whatever the main agent does', () => {
    assert.equal(sessionFact({ ...AGENT, state: 'waiting', workingMode: 'monitoring' }, TERMINAL, SIGNALS).status, 'waiting')
    assert.equal(sessionFact({ ...AGENT, state: 'blocked', mainAgentState: 'working' }, TERMINAL, SIGNALS).status, 'blocked')
    assert.equal(sessionFact({ ...AGENT, state: 'error' }, TERMINAL, SIGNALS).status, 'error')
  })
  it('says what Orca itself reports when only the message made the status blocked', () => {
    const read = (state: string, lastAssistantMessage: string, more = {}) => {
      const { status, ownStatus } = sessionFact({ ...AGENT, state, lastAssistantMessage, ...more }, TERMINAL, SIGNALS)
      return [status, ownStatus]
    }
    assert.deepEqual(read('done', 'It is blocked on the token.'), ['blocked', 'done'])
    assert.deepEqual(read('idle', 'It is blocked on the token.'), ['blocked', 'idle'])
    assert.deepEqual(read('working', 'It is blocked on the token.', { mainAgentState: 'done', workingMode: 'monitoring' }), ['blocked', 'done'])
    assert.deepEqual(read('blocked', 'It is blocked on the token.'), ['blocked', undefined])
    assert.deepEqual(read('done', 'The change is in.', { mainAgentState: 'done' }), ['done', undefined])
  })
  it('uses the state alone when there is no main agent state, and is unknown without either', () => {
    assert.equal(sessionFact({ ...AGENT, state: 'working', mainAgentState: undefined }, TERMINAL, SIGNALS).status, 'working')
    assert.equal(sessionFact({ kind: 'chat' }, undefined, SIGNALS).status, 'unknown')
  })
  it('keeps the end of a long message, and passes the signals through', () => {
    const got = sessionFact({ ...AGENT, lastAssistantMessage: `${'x'.repeat(5000)} Shall I merge?` }, TERMINAL, { ...SIGNALS, permissionWait: true, ownerDraft: false, lastTurnOutcome: 'failure' })
    assert.equal(got.lastMessage.length, LAST_MESSAGE_MAX_CHARS)
    assert.ok(got.lastMessage.endsWith('Shall I merge?'))
    assert.deepEqual([got.statusSince, got.permissionWait, got.ownerDraft, got.lastTurnOutcome], [5, true, false, 'failure'])
    assert.ok(!('lastTurnOutcome' in sessionFact(AGENT, TERMINAL, SIGNALS)))
  })
})

describe('roleFact', () => {
  const sources = { supervisorHandles: ['sup'], askSessions: ['ask'], briefingHandles: ['brief'] }
  const none = { supervisor: false, question: false, briefing: false, unknown: false }
  it('gives each role', () => {
    assert.deepEqual(roleFact(ident(), sources), none)
    assert.deepEqual(roleFact(ident(), { ...sources, supervisorHandles: ['term_1'] }), { ...none, supervisor: true })
    assert.deepEqual(roleFact(ident(), { ...sources, askSessions: ['term_1'] }), { ...none, question: true })
    assert.deepEqual(roleFact(ident(), { ...sources, briefingHandles: ['term_1'] }), { ...none, briefing: true })
    assert.deepEqual(roleFact(chatIdent(), { ...sources, supervisorSessionIds: ['c1'] }), { ...none, supervisor: true })
  })
  it('tells the supervisor from the others in its worktree', () => {
    const id = ident()
    const beside = { ...sources, besideSupervisor: new Set([id.sessionId]) }
    assert.deepEqual(roleFact(id, beside), { ...none, supervisor: true, besideSupervisor: true })
    assert.deepEqual(roleFact(id, { ...beside, supervisorHandles: ['term_1'] }), { ...none, supervisor: true })
    assert.deepEqual(roleFact(id, { ...beside, protectedSessions: new Map([[id.sessionId, 'supervisor' as const]]) }), { ...none, supervisor: true })
  })
  it('is unknown when a source was not read, or a needed supervisor is not known', () => {
    for (const key of ['supervisorHandles', 'askSessions', 'briefingHandles']) assert.equal(roleFact(ident(), { ...sources, [key]: null }).unknown, true, key)
    assert.equal(roleFact(ident(), { ...sources, supervisorHandles: [] }).unknown, false)
    assert.equal(roleFact(ident(), { ...sources, supervisorHandles: [], requireSupervisor: true }).unknown, true)
    assert.equal(roleFact(ident(), { ...sources, supervisorHandles: [], supervisorSessionIds: ['z'], requireSupervisor: true }).unknown, false)
  })
})

describe('holdFact', () => {
  const none = { pausedProjects: new Set<string>(), pausedAgents: new Set<string>(), excluded: () => false, openQuestionHandles: new Set<string>() }
  it('inherits a paired coordinator pause when orchestration lists its global terminal UUID', () => {
    const coordinators = new Map([['term_1', { handle: 'term_c', projects: [] }]])
    assert.equal(holdFact(ident(), { ...none, pausedAgents: new Set(['builder:term_c']), coordinators }).agentPaused, true)
    assert.equal(holdFact(ident(), { ...none, pausedAgents: new Set(['agent:builder:term_c']), coordinators }).agentPaused, false)
  })

  it('isolates paired session holds in both directions even with identical session IDs', () => {
    const local = ident()
    const remote = sessionIdentity(AGENT, TERMINAL, 'builder')!
    for (const [held, free, key] of [[local, remote, local.sessionId], [remote, local, remote.key]] as const) {
      const sources = { ...none, heldSessions: { paused: new Set([key]), asked: new Set([key]) } }
      assert.equal(holdFact(held, sources).agentPaused, true)
      assert.equal(holdFact(held, sources).ownerQuestionOpen, true)
      assert.equal(holdFact(free, sources).agentPaused, false)
      assert.equal(holdFact(free, sources).ownerQuestionOpen, false)
    }
  })

  it('reports each hold', () => {
    assert.deepEqual(holdFact(ident(), none), { projectPaused: false, agentPaused: false, projectExcluded: false, ownerQuestionOpen: false })
    assert.equal(holdFact(ident(), { ...none, pausedProjects: new Set(['repo']) }).projectPaused, true)
    assert.equal(holdFact(ident(), { ...none, excluded: (p) => p === 'repo' }).projectExcluded, true)
    assert.equal(holdFact(ident(), { ...none, openQuestionHandles: new Set(['term_1']) }).ownerQuestionOpen, true)
  })
  it('knows an agent paused by handle or by its panel node', () => {
    assert.equal(holdFact(ident(), { ...none, pausedAgents: new Set(['term_1']) }).agentPaused, true)
    assert.equal(holdFact(ident(), { ...none, pausedAgents: new Set(['agent:local:tab:leaf']) }).agentPaused, true)
    assert.equal(holdFact(chatIdent(), { ...none, pausedAgents: new Set([`agent:local:${CHAT.paneKey}`]) }).agentPaused, true)
  })
  it('matches a project whose slug differs from its name', () => {
    const id = { ...ident(), project: 'my_repo' }
    const held = holdFact(id, { ...none, pausedProjects: new Set(['my-repo']), excluded: (p) => p === 'my-repo' })
    assert.deepEqual([held.projectPaused, held.projectExcluded], [true, true])
  })
})

describe('statusSinceFor', () => {
  it('keeps the time while the status is the same and resets on a change', () => {
    assert.equal(statusSinceFor({ status: 'done', since: 7 }, 'done', NOW - 1, NOW), 7)
    assert.equal(statusSinceFor({ status: 'working', since: 7 }, 'done', NOW - 1, NOW), NOW)
  })
  it('seeds a new session from a sane update time only', () => {
    assert.equal(statusSinceFor(undefined, 'done', NOW - 1000, NOW), NOW - 1000)
    for (const bad of [undefined, Number.NaN, 0, NOW / 1000, NOW + 1]) assert.equal(statusSinceFor(undefined, 'done', bad, NOW), NOW, String(bad))
  })
})

it('pruneSessionTimes drops sessions that are gone, then the oldest above the limit', () => {
  const times = new Map(['a', 'b', 'gone', 'c', 'd'].map((id, i) => [`local:${id}`, i]))
  pruneSessionTimes(times, new Set(['local:a', 'local:b', 'local:c', 'local:d']))
  assert.deepEqual([...times.keys()], ['local:a', 'local:b', 'local:c', 'local:d'])
  pruneSessionTimes(times, new Set(times.keys()), 2)
  assert.deepEqual([...times.keys()], ['local:c', 'local:d'])
})

it('openQuestionHandles collects the terminals of open drafts', () => {
  const open = [
    { project: 'alpha', drafts: [{ terminal: 'a' }, {}] as DecisionDraft[] },
    { project: 'beta', drafts: [{ terminal: 'b' }] as DecisionDraft[] }
  ]
  assert.deepEqual([...openQuestionHandles(open)], ['a', 'b'])
})

it('bootTimeMs', () => assert.equal(bootTimeMs(10_000, 4), 6_000))

/** Answers by the first two words of the call; an Error is thrown. */
function fakeCli(answers: Record<string, unknown>, calls: string[][] = []): CliRunner {
  return async (args) => {
    calls.push(args)
    const answer = answers[args.slice(0, 2).join(' ')]
    if (answer instanceof Error) throw answer
    return answer
  }
}

describe('listSessions', () => {
  const good = { 'agent list': { agents: [AGENT], truncated: false }, 'terminal list': { terminals: [TERMINAL], truncated: false, totalCount: 1 } }
  it('returns both lists', async () => {
    assert.deepEqual(await listSessions(fakeCli(good)), { ok: true, agents: [AGENT], terminals: [TERMINAL] })
  })
  const bad: Array<[string, Record<string, unknown>]> = [
    ['a failed agent list', { 'agent list': new Error('down') }],
    ['a failed terminal list', { 'terminal list': new Error('down') }],
    ['a truncated agent list', { 'agent list': { agents: [], truncated: true } }],
    ['a truncated terminal list', { 'terminal list': { terminals: [], truncated: true } }],
    ['fewer terminals than counted', { 'terminal list': { terminals: [TERMINAL], totalCount: 2 } }],
    ['an answer with no list', { 'terminal list': {} }]
  ]
  for (const [name, change] of bad) {
    it(`refuses ${name}`, async () => {
      const got = await listSessions(fakeCli({ ...good, ...change }))
      assert.ok(!got.ok && got.reason.length > 0)
    })
  }
})

describe('a session listed twice', () => {
  const listing = async (...agents: unknown[]) => {
    const got = await listSessions(fakeCli({ 'agent list': { agents }, 'terminal list': { terminals: [TERMINAL] } }))
    assert.ok(got.ok)
    return got
  }
  it('is one session when the rows are the same, whatever the order of their fields', async () => {
    const reordered = Object.fromEntries(Object.entries(AGENT).reverse())
    const got = await listing(AGENT, CHAT, reordered)
    assert.deepEqual([got.agents, got.ambiguous], [[AGENT, CHAT], undefined])
  })
  it('is unknown when the rows disagree, in either order, and is never driven', async () => {
    const working = { ...AGENT, state: 'working', lastAssistantMessage: 'On it.' }
    for (const rows of [[AGENT, working], [working, AGENT], [AGENT, { ...AGENT, lastAssistantMessage: 'Shall I merge?' }]]) {
      const got = await listing(...rows, CHAT)
      assert.equal(got.agents.length, 2, 'still listed')
      const identity = sessionIdentity(got.agents[0], terminalOf(got.agents[0], got.terminals), 'local')!
      const fact = sessionFact(got.agents[0], TERMINAL, SIGNALS)
      assert.deepEqual([identity.key, fact.status, fact.lastMessage], ['local:s1', 'unknown', ''])
      assert.deepEqual([...got.ambiguous!], ['s1'])
      const roles = await collectRoleSources({ findSupervisor: supervisorIs('sup'), readAskSessions: () => null, readBriefingRecord: async () => null }, got)
      assert.equal(roleFact(identity, roles).unknown, true)
      assert.equal(roleFact(chatIdent(), roles).unknown, false)
    }
  })
  it('has no worktree when the rows disagree about it', async () => {
    const got = await listing(AGENT, { ...AGENT, worktreeId: 'repo-id::/work/repo/y', paneKey: 'tab:other' })
    assert.equal(sessionIdentity(got.agents[0], terminalOf(got.agents[0], got.terminals), 'local'), null)
  })
  it('does not mix sessions without an ID, or of another host', async () => {
    const noId = { ...AGENT, orcaSessionId: undefined }
    const got = await listing(noId, { ...noId, state: 'working' }, AGENT, { ...AGENT, hostId: 'elsewhere', state: 'working' })
    assert.deepEqual([got.agents.length, got.ambiguous], [4, undefined])
  })
})

describe('readPermissionWaits', () => {
  const ps = (agents: unknown[]) => fakeCli({ 'worktree ps': { worktrees: [{ agents }] } })
  it('gives a verdict only where Orca looked', async () => {
    const got = await readPermissionWaits(ps([
      { address: 'term_a', agentWait: { source: 'hook', since: 1 } },
      { address: 'term_b', agentWait: null },
      { address: 'term_c' },
      { address: 'orca_session_id:x', agentWait: null }
    ]))
    assert.deepEqual([...got!], [['term_a', true], ['term_b', false]])
  })
  it('joins by pane when the caller has the terminals', async () => {
    assert.deepEqual([...(await readPermissionWaits(ps([{ paneKey: 'tab:leaf', agentWait: null }]), [TERMINAL]))!], [['term_1', false]])
  })
  it('is null when the list is truncated or shorter than its count', async () => {
    const worktrees = [{ agents: [{ address: 'term_a', agentWait: null }] }]
    assert.equal(await readPermissionWaits(fakeCli({ 'worktree ps': { worktrees, truncated: true } })), null)
    assert.equal(await readPermissionWaits(fakeCli({ 'worktree ps': { worktrees, truncated: false, totalCount: 2 } })), null)
    assert.equal((await readPermissionWaits(fakeCli({ 'worktree ps': { worktrees, truncated: false, totalCount: 1 } })))?.size, 1)
  })
  it('is null when the call fails or has no list', async () => {
    assert.equal(await readPermissionWaits(fakeCli({ 'worktree ps': new Error('down') })), null)
    assert.equal(await readPermissionWaits(fakeCli({ 'worktree ps': {} })), null)
  })
})

describe('readOwnerDraft', () => {
  const read = (terminal: unknown) => readOwnerDraft(fakeCli({ 'terminal read': { terminal } }), 'term_1')
  it('is true for text, false for a rendered screen without any, null otherwise', async () => {
    assert.equal(await read({ source: 'screen', draft: 'half a sent' }), true)
    assert.equal(await read({ source: 'screen' }), false)
    assert.equal(await read({ source: 'screen-unavailable' }), null)
    assert.equal(await read({}), null)
    assert.equal(await readOwnerDraft(fakeCli({ 'terminal read': new Error('gone') }), 'term_1'), null)
  })
  it('does not call Orca without a handle', async () => {
    const calls: string[][] = []
    assert.equal(await readOwnerDraft(fakeCli({}, calls), ''), null)
    assert.equal(calls.length, 0)
  })
})

describe('collectRoleSources', () => {
  const deps: RoleSourceDeps = {
    findSupervisor: supervisorIs('sup', 'configured'),
    readAskSessions: () => '["ask"]',
    readBriefingRecord: async () => ({ sessions: { b1: ['brief1'], b2: ['brief2', 'brief1'] }, sent: {} })
  }
  const boom = () => {
    throw new Error('unreadable')
  }
  it('reads every source', async () => {
    assert.deepEqual(await collectRoleSources(deps), { supervisorHandles: ['sup', 'configured'], askSessions: ['ask'], briefingHandles: ['brief1', 'brief2'] })
  })
  it('reads what does not exist yet as empty', async () => {
    const got = await collectRoleSources({ ...deps, findSupervisor: supervisorIs(), readAskSessions: () => null, readBriefingRecord: async () => undefined })
    assert.deepEqual(got, { supervisorHandles: [], askSessions: [], briefingHandles: [] })
  })
  it('gives null for a source that cannot be read, and still reads the others', async () => {
    assert.equal((await collectRoleSources({ ...deps, findSupervisor: async () => ({ problem: 'not looked for yet' }) })).supervisorHandles, null)
    assert.equal((await collectRoleSources({ ...deps, findSupervisor: async () => boom() })).supervisorHandles, null)
    for (const text of ['', '{', '{}', '["a", 1]', 'null']) assert.equal((await collectRoleSources({ ...deps, readAskSessions: () => text })).askSessions, null, text)
    const got = await collectRoleSources({ ...deps, readAskSessions: boom, readBriefingRecord: async () => boom() })
    assert.deepEqual(got, { supervisorHandles: ['sup', 'configured'], askSessions: null, briefingHandles: null })
    for (const raw of ['x', [], { sessions: [] }, { sessions: { b1: 'h' } }, { sessions: { b1: [1] } }]) {
      assert.equal((await collectRoleSources({ ...deps, readBriefingRecord: async () => raw })).briefingHandles, null, JSON.stringify(raw))
    }
  })
})

describe('sessions once seen with a role', () => {
  const DAY = 24 * 60 * 60_000
  /** The memory over a text kept here, as a file would keep it across a reload of the plugin. */
  function memoryFile(text: string | null = null) {
    const file = { text, now: NOW }
    const open = (): ProtectedMemory =>
      createProtectedMemory({ read: () => file.text, write: (next) => void (file.text = next), now: () => file.now })
    return { file, open }
  }
  const listed = (id: string, handle: string) => ({
    agents: [{ ...AGENT, orcaSessionId: id, paneKey: `tab-${id}:leaf` }],
    terminals: [{ ...TERMINAL, handle, tabId: `tab-${id}` }]
  })
  const joined = (...lists: Array<ReturnType<typeof listed>>) => ({ agents: lists.flatMap((l) => l.agents), terminals: lists.flatMap((l) => l.terminals) })
  const who = (list: ReturnType<typeof listed>, at = 0) => sessionIdentity(list.agents[at], terminalOf(list.agents[at], list.terminals), 'local')!
  const base = (memory: ProtectedMemory): RoleSourceDeps => ({
    findSupervisor: supervisorIs('term_other'), readAskSessions: () => null, readBriefingRecord: async () => undefined, protectedMemory: memory
  })

  const roles: Array<['supervisor' | 'question' | 'briefing', Partial<RoleSourceDeps>]> = [
    ['supervisor', { findSupervisor: supervisorIs('term_a') }],
    ['question', { readAskSessions: () => '["term_a"]' }],
    ['briefing', { readBriefingRecord: async () => ({ sessions: { b1: ['term_a'] } }) }]
  ]
  for (const [role, source] of roles) {
    it(`keeps the ${role} role when a reconnect gives a new handle, also after a reload`, async () => {
      const { open } = memoryFile()
      const before = listed('s1', 'term_a')
      assert.equal(roleFact(who(before), await collectRoleSources({ ...base(open()), ...source }, before))[role], true)
      const after = listed('s1', 'term_new')
      const got = await collectRoleSources({ ...base(open()), ...source }, after)
      assert.deepEqual(roleFact(who(after), got), { supervisor: false, question: false, briefing: false, unknown: false, [role]: true })
      const other = listed('s2', 'term_b')
      assert.equal(roleFact(who(other), got)[role], false, 'another session has no role')
    })
  }
  it('keeps the first of 51 question sessions that are all still open', async () => {
    const { open } = memoryFile()
    const all = joined(...Array.from({ length: 51 }, (_, i) => listed(`q${i}`, `term_q${i}`)))
    const registry = (from: number, to: number) => () => JSON.stringify(Array.from({ length: to - from }, (_, i) => `term_q${from + i}`))
    await collectRoleSources({ ...base(open()), readAskSessions: registry(0, 50) }, all)
    const got = await collectRoleSources({ ...base(open()), readAskSessions: registry(1, 51) }, all)
    assert.ok(all.agents.every((_, i) => roleFact(who(all, i), got).question))
  })
  it('keeps a briefing session whose terminal left the ledger while Orca still lists it', async () => {
    const { open } = memoryFile()
    const list = listed('s1', 'term_a')
    await collectRoleSources({ ...base(open()), readBriefingRecord: async () => ({ sessions: { b1: ['term_a'] } }) }, list)
    const got = await collectRoleSources({ ...base(open()), readBriefingRecord: async () => ({ sessions: {} }) }, list)
    assert.equal(roleFact(who(list), got).briefing, true)
  })
  it('gives the session ID of the supervisor', async () => {
    const list = listed('s1', 'term_a')
    const got = await collectRoleSources({ ...base(memoryFile().open()), findSupervisor: supervisorIs('term_a') }, list)
    assert.deepEqual(got.supervisorSessionIds, ['s1'])
    const byAgent = { agents: [{ ...list.agents[0], terminalHandle: 'term_a' }], terminals: [] }
    assert.deepEqual((await collectRoleSources({ ...base(memoryFile().open()), findSupervisor: supervisorIs('term_a') }, byAgent)).supervisorSessionIds, ['s1'])
  })
  it('makes every role unknown when the memory cannot be read or written, or the sessions were not passed', async () => {
    const list = listed('s1', 'term_a')
    const unknown = async (memory: ProtectedMemory, sessions?: typeof list) =>
      roleFact(who(list), await collectRoleSources({ ...base(memory), readAskSessions: () => '["term_a"]' }, sessions)).unknown
    const fails = () => {
      throw new Error('disk')
    }
    assert.equal(await unknown(memoryFile().open(), list), false)
    assert.equal(await unknown(memoryFile().open()), true)
    assert.equal(await unknown(createProtectedMemory({ read: fails, write: () => {}, now: () => NOW }), list), true)
    assert.equal(await unknown(createProtectedMemory({ read: () => null, write: fails, now: () => NOW }), list), true)
    for (const text of ['', '{', '[]', '{"schema":2,"sessions":{}}', '{"schema":1,"sessions":{"s1":{"role":"boss","seenAt":1}}}', '{"schema":1,"sessions":{"s1":{"role":"question"}}}']) {
      assert.equal(await unknown(memoryFile(text).open(), list), true, text)
    }
  })
  it('forgets a session only long after Orca stopped listing it', () => {
    const { file, open } = memoryFile()
    open().rememberProtected('gone', 'question')
    open().rememberProtected('open', 'question')
    for (let day = 1; day <= 31; day++) {
      file.now = NOW + day * DAY
      open().noteListed(new Set(['open']))
    }
    assert.deepEqual([...open().readProtected()], [['open', 'question']])
  })
  it('has a size limit that drops only sessions no longer listed, and refuses when all are', () => {
    const { file, open } = memoryFile()
    const small = () => createProtectedMemory({ read: () => file.text, write: (next) => void (file.text = next), now: () => file.now }, 2)
    small().rememberProtected('a', 'question')
    small().rememberProtected('b', 'briefing')
    assert.throws(() => small().rememberProtected('c', 'question'))
    file.now = NOW + DAY
    small().noteListed(new Set(['a']))
    small().rememberProtected('c', 'question')
    assert.deepEqual([...open().readProtected().keys()].sort(), ['a', 'c'])
  })
})

describe('collectHoldSources', () => {
  const status = (extra: Partial<ProjectBriefingStatus>) => ({ project: 'alpha', pendingDrafts: [], ...extra }) as unknown as ProjectBriefingStatus
  const deps: HoldSourceDeps = {
    readPaused: () => ({ projects: ['alpha'], agents: ['term_9'] }),
    excluded: (project) => isProjectExcluded(project, 'Beta Site'),
    readBriefingStatuses: () => [status({ pendingDrafts: [{ terminal: 'term_1' }] as DecisionDraft[] })]
  }
  it('reads pauses, exclusions and open questions', () => {
    const got = collectHoldSources(deps)
    assert.ok('sources' in got)
    assert.deepEqual([[...got.sources.pausedProjects], [...got.sources.pausedAgents], [...got.sources.openQuestionHandles]], [['alpha'], ['term_9'], ['term_1']])
    assert.deepEqual([got.sources.excluded('beta-site'), got.sources.excluded('alpha')], [true, false])
  })
  it('is an error when any of them could not be read', () => {
    const boom = () => {
      throw new Error('disk\ngone')
    }
    const bad: Array<Partial<HoldSourceDeps>> = [
      { readPaused: () => ({ projects: [], agents: [], error: 'Corrupt paused.json' }) },
      { readPaused: boom },
      { readBriefingStatuses: () => [status({}), status({ error: 'bad decisions file' })] },
      { readBriefingStatuses: boom }
    ]
    for (const change of bad) {
      const got = collectHoldSources({ ...deps, ...change })
      assert.ok('error' in got && got.error.length > 0 && !got.error.includes('\n'))
    }
  })
})

describe('an owner question', () => {
  const draft = (id: string, terminal: string) => ({ id, tasks: 'T1', evidence: 'e', question: 'Go on?', options: ['yes', 'no'], recommendation: 'yes', impact: 'i', parallel: 'p', terminal })
  const inPlans = (test: (world: { deps: HoldSourceDeps; decisions: (project: string, text: string) => void; ledger: (kind: string, ids: string[], project?: string) => void }) => void) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'driver-facts-'))
    try {
      const root = defaultPaths(home)
      const paths = { ...root, stateDir: path.join(home, 'state'), plansDir: path.join(home, 'plans'), ledgerPath: path.join(home, 'state', 'ledger.jsonl') }
      for (const dir of [paths.stateDir, path.join(paths.plansDir, 'decisions')]) fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(paths.plansDir, 'projects'), 'alpha\nbeta\n')
      test({
        deps: {
          readPaused: () => ({ projects: [], agents: [] }),
          excluded: (project) => isProjectExcluded(project, 'beta'),
          readBriefingStatuses: () => getBriefingStatuses('beta', paths),
          readOpenDrafts: () => readOpenDrafts(paths, 'beta')
        },
        decisions: (project, text) => fs.writeFileSync(path.join(paths.plansDir, 'decisions', `${project}.json`), text),
        ledger: (kind, ids, project = 'alpha') => fs.appendFileSync(paths.ledgerPath, `${JSON.stringify({ kind, project, ids, detail: 'd', at: NOW })}\n`)
      })
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  }
  const open = (deps: HoldSourceDeps): boolean => {
    const got = collectHoldSources(deps)
    assert.ok('sources' in got, 'error' in got ? got.error : '')
    return holdFact(ident(), got.sources).ownerQuestionOpen
  }

  it('holds its session as a draft and while it is handed out, until it is answered', () => {
    inPlans(({ deps, decisions, ledger }) => {
      assert.equal(open(deps), false)
      decisions('alpha', JSON.stringify([draft('D1', 'term_1')]))
      assert.equal(open(deps), true, 'draft')
      ledger('sent', ['D1'])
      assert.equal(open(deps), true, 'sent')
      ledger('reported', ['D1'])
      assert.equal(open(deps), true, 'kept on hold by the owner')
      ledger('answer', ['D1'], 'other')
      assert.equal(open(deps), true, 'an answer in another project')
      ledger('answer', ['D1'])
      assert.equal(open(deps), false, 'answered')
    })
  })
  it('is an error when a decisions file or the ledger cannot be read, except of an excluded project', () => {
    inPlans(({ deps, decisions }) => {
      const only = { ...deps, readBriefingStatuses: () => [] }
      decisions('beta', '{')
      assert.ok('sources' in collectHoldSources(only))
      decisions('alpha', '{')
      assert.ok('error' in collectHoldSources(only))
    })
  })
  it('is an error once a question was handed out and nothing reads the ones that are still open', () => {
    inPlans(({ deps, decisions, ledger }) => {
      const { readOpenDrafts: _reader, ...old } = deps
      decisions('alpha', JSON.stringify([draft('D1', 'term_1')]))
      assert.equal(open(old), true)
      ledger('sent', ['D1'])
      assert.ok('error' in collectHoldSources(old))
    })
  })
})

describe('readFileFacts', () => {
  const failure = (code: string) => Object.assign(new Error(code), { code })
  /** Real path and size by path; a missing key is ENOENT, a string starting with `!` is another error. */
  const reader = (files: Record<string, { real?: string; size?: number; file?: boolean } | string>): FileReader => {
    const at = (p: string) => {
      const key = p.replaceAll('\\', '/').replace(/^[A-Za-z]:/, '')
      const f = files[key]
      if (typeof f === 'string') throw failure(f.slice(1))
      if (!f) throw failure('ENOENT')
      return { key, ...f }
    }
    return {
      realpath: (p) => at(p).real ?? at(p).key,
      stat: (p) => ({ isFile: () => at(p).file ?? true, size: at(p).size ?? 0 })
    }
  }
  const files = {
    '/link': { real: '/work/repo' },
    '/work/repo': { file: false },
    '/work/repo/ok.md': { size: 3 },
    '/work/repo/empty.md': { size: 0 },
    '/work/repo/dir': { file: false, size: 4096 },
    '/work/repo/..odd': { size: 1 },
    '/link/ok.md': { real: '/work/repo/ok.md' },
    '/link/empty.md': { real: '/work/repo/empty.md' },
    '/link/dir': { real: '/work/repo/dir' },
    '/link/..odd': { real: '/work/repo/..odd' },
    '/link/out.md': { real: '/work/repo-other/secret' },
    '/work/repo-other/secret': { size: 9 },
    '/link/denied.md': '!EACCES',
    '/link/file/child': '!ENOTDIR'
  }
  it('is true only for a non-empty regular file inside the worktree', () => {
    const paths = ['ok.md', 'empty.md', 'dir', '..odd', 'gone.md', 'file/child', 'out.md', '../x', 'a/../ok.md', 'a\\..\\ok.md', '/work/repo/ok.md', 'C:\\x', '']
    const got = readFileFacts('/link', paths, reader(files))
    assert.deepEqual(Object.keys(got).filter((p) => got[p]), ['ok.md', '..odd'])
    assert.deepEqual(Object.keys(got), paths)
  })
  it('leaves out what it could not look at', () => {
    assert.deepEqual(readFileFacts('/link', ['ok.md', 'denied.md'], reader(files)), { 'ok.md': true })
    assert.deepEqual(readFileFacts('/gone', ['ok.md', '../x'], reader(files)), { '../x': false })
  })
})

it('orcaRuntimeId reads the runtime ID, or null', async () => {
  assert.equal(await orcaRuntimeId(fakeCli({ 'status --environment': { runtime: { runtimeId: 'r1' } } })), 'r1')
  assert.equal(await orcaRuntimeId(fakeCli({ 'status --environment': { runtime: {} } })), null)
  assert.equal(await orcaRuntimeId(fakeCli({ 'status --environment': new Error('down') })), null)
})

describe('turnOutcomeFromEvent', () => {
  const event = { paneKey: 'tab:leaf', state: 'done', receivedAt: 1, sessionId: 'p1', mainAgent: { state: 'done', outcome: 'interruption', stateStartedAt: 1 } }
  it('reads the outcome, with or without a session ID', () => {
    assert.deepEqual(turnOutcomeFromEvent(event), { paneKey: 'tab:leaf', sessionId: 'p1', outcome: 'interruption' })
    assert.deepEqual(turnOutcomeFromEvent({ ...event, sessionId: undefined }), { paneKey: 'tab:leaf', outcome: 'interruption' })
  })
  it('is null for anything else', () => {
    const bad = [null, 'x', {}, { ...event, paneKey: '' }, { ...event, mainAgent: undefined }, { ...event, mainAgent: { state: 'working' } }, { ...event, mainAgent: { outcome: 'toString' } }, { ...event, mainAgent: { outcome: 1 } }]
    for (const payload of bad) assert.equal(turnOutcomeFromEvent(payload), null, JSON.stringify(payload))
  })
})
