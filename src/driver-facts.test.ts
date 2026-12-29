import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  LAST_MESSAGE_MAX_CHARS,
  bootTimeMs,
  holdFact,
  listSessions,
  openQuestionHandles,
  readOwnerDraft,
  readPermissionWaits,
  roleFact,
  sessionFact,
  sessionIdentity,
  statusSinceFor,
  terminalOf
} from './driver-facts'
import type { DecisionDraft, ProjectBriefingStatus } from './protocol'
import type { CliRunner } from './supervisor-state'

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
  it('reads a main agent that is idle behind a monitoring loop as done', () => {
    const got = sessionFact({ ...AGENT, state: 'Working', workingMode: 'monitoring' }, TERMINAL, SIGNALS)
    assert.equal(got.rawState, 'working')
    assert.equal(got.status, 'done')
  })
  it('keeps a state that needs a person or failed, whatever the main agent does', () => {
    assert.equal(sessionFact({ ...AGENT, state: 'waiting' }, TERMINAL, SIGNALS).status, 'waiting')
    assert.equal(sessionFact({ ...AGENT, state: 'blocked', mainAgentState: 'working' }, TERMINAL, SIGNALS).status, 'blocked')
    assert.equal(sessionFact({ ...AGENT, state: 'error' }, TERMINAL, SIGNALS).status, 'error')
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
  it('is unknown when a source was not read, or a needed supervisor is not known', () => {
    for (const key of ['supervisorHandles', 'askSessions', 'briefingHandles']) assert.equal(roleFact(ident(), { ...sources, [key]: null }).unknown, true, key)
    assert.equal(roleFact(ident(), { ...sources, supervisorHandles: [] }).unknown, false)
    assert.equal(roleFact(ident(), { ...sources, supervisorHandles: [], requireSupervisor: true }).unknown, true)
    assert.equal(roleFact(ident(), { ...sources, supervisorHandles: [], supervisorSessionIds: ['z'], requireSupervisor: true }).unknown, false)
  })
})

describe('holdFact', () => {
  const none = { pausedProjects: new Set<string>(), pausedAgents: new Set<string>(), excluded: () => false, openQuestionHandles: new Set<string>() }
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

it('openQuestionHandles collects the terminals of pending drafts', () => {
  const statuses = [
    { pendingDrafts: [{ terminal: 'a' }, {}] as DecisionDraft[] },
    { pendingDrafts: [{ terminal: 'b' }] as DecisionDraft[] }
  ] as ProjectBriefingStatus[]
  assert.deepEqual([...openQuestionHandles(statuses)], ['a', 'b'])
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
