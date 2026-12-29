import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, describe, it } from 'node:test'
import { mockHost, mountWorker } from 'orca/testing'
import { DRIVER_SETTING_DEFAULTS } from './driver-settings'
import { collectOrcaMindMap } from './orca-collector'
import type { AgentState, MindMapNode, PluginSettings } from './protocol'
import {
  ANY_STATE,
  SESSION_STATE_MACHINE,
  deriveSessionState,
  isExplicitAgentBlocker,
  normalizeAgentState,
  sessionStateMachineView,
  trackSessionStates,
  type SessionStateRecord
} from './session-states'
import { defaultPaths } from './supervisor-state'
import activate, { deactivate } from './worker'

// Every member of the AgentState union. The Record type makes the compiler reject a missing or extra key.
const ALL_STATES_RECORD: Record<AgentState, true> = {
  working: true,
  waiting: true,
  blocked: true,
  done: true,
  idle: true,
  error: true,
  unknown: true
}
const ALL_STATES = Object.keys(ALL_STATES_RECORD) as AgentState[]

// --- Frozen copies of the status code as it was before the definition was extracted ---
const OLD_WAIT_RE = /\b(?:waiting for|awaiting|needs?|requires?|pending)\s+(?:your |user |manual )?(?:approval|permission|confirmation)\b/i
const OLD_EXPLICIT_BLOCKER_RE =
  /\b(?:blocked on|blocker:|cannot proceed|unable to proceed|missing (?:credentials?|token|access|permission)|awaiting your decision)\b/i
const OLD_NO_BLOCKER_RE = /\b(?:nothing (?:was |is )?blocked|not blocked|no blockers?)\b/i

function oldIsExplicitAgentBlocker(lastMsg?: string | null): boolean {
  if (!lastMsg) return false
  return OLD_EXPLICIT_BLOCKER_RE.test(lastMsg) && !OLD_NO_BLOCKER_RE.test(lastMsg)
}

function oldNormalizeAgentState(rawState: string | undefined, lastMsg?: string | null): AgentState {
  const s = String(rawState || '').toLowerCase()
  if (s === 'done') return 'done'
  if (s === 'idle' || s === 'completed') return 'idle'
  if (s === 'blocked') return 'blocked'
  if (s === 'waiting' || s === 'approval' || s === 'waiting_for_approval' || s === 'awaiting_approval') return 'waiting'
  if (s === 'error' || s === 'failed') return 'error'
  if (lastMsg && OLD_WAIT_RE.test(lastMsg)) return 'waiting'
  if (s === 'working' || s === 'running') return 'working'
  return 'unknown'
}

/** What the collector did for an agent node: normalise, then let an explicit blocker override done or idle. */
function oldAgentNodeState(rawState: string | undefined, lastMsg?: string | null): AgentState {
  const state = oldNormalizeAgentState(rawState, lastMsg)
  return (state === 'done' || state === 'idle') && oldIsExplicitAgentBlocker(lastMsg) ? 'blocked' : state
}

const RAW_STATES: Array<string | undefined> = [
  undefined,
  '',
  'done',
  'DONE',
  'idle',
  'completed',
  'blocked',
  'waiting',
  'approval',
  'waiting_for_approval',
  'awaiting_approval',
  'error',
  'failed',
  'working',
  'Working',
  'running',
  'shell',
  'offline',
  'starting',
  'something-new'
]

const MESSAGES: Array<string | null | undefined> = [
  undefined,
  null,
  '',
  'All tests pass.',
  'Waiting for your approval to push.',
  'This needs manual confirmation before I continue.',
  'Pending user permission.',
  'Blocked on the staging credentials.',
  'Cannot proceed: missing credentials for staging deploy.',
  'Blocker: the CI runner is offline. Awaiting your decision.',
  'Nothing is blocked. I cannot proceed any faster.',
  'No blockers. Blocked on nothing, awaiting approval.',
  'Unable to proceed and waiting for approval.'
]

const TEST_SETTINGS: PluginSettings = {
  supervisorTerminal: 'term_sup',
  automationId: '',
  clockEnabled: false,
  intervalSeconds: 600,
  includePairedHosts: false,
  refreshSeconds: 15,
  excludedProjects: '',
  ...DRIVER_SETTING_DEFAULTS
}

describe('session state definition', () => {
  const machine = SESSION_STATE_MACHINE
  const stateIds = machine.states.map((s) => s.id)

  it('has exactly one node for every status the code can produce', () => {
    assert.deepEqual([...stateIds].sort(), [...ALL_STATES].sort())
    assert.equal(new Set(stateIds).size, stateIds.length)
    // Every outcome a classification rule or override names is a declared state.
    for (const rule of machine.rules) assert.ok(stateIds.includes(rule.state), `rule state ${rule.state}`)
    for (const o of machine.overrides) {
      assert.ok(stateIds.includes(o.state), `override state ${o.state}`)
      for (const from of o.from) assert.ok(stateIds.includes(from), `override source ${from}`)
    }
  })

  it('can produce every declared state, and nothing else, from Orca statuses and messages', () => {
    const produced = new Set<string>()
    for (const raw of RAW_STATES) {
      for (const msg of MESSAGES) {
        produced.add(normalizeAgentState(raw, msg))
        produced.add(deriveSessionState(raw, msg))
      }
    }
    assert.deepEqual([...produced].sort(), [...stateIds].sort())
  })

  it('gives every state a label, a plain-language meaning and an entry condition', () => {
    for (const s of machine.states) {
      assert.ok(s.label, `${s.id} label`)
      assert.ok(s.meaning.length > 10 && !s.meaning.includes('\n'), `${s.id} meaning is one line`)
      assert.ok(s.enterWhen.length > 10, `${s.id} entry condition`)
    }
  })

  it('declares transitions whose ends exist and that carry a label', () => {
    assert.ok(machine.transitions.length > 0)
    for (const t of machine.transitions) {
      assert.ok(t.from === ANY_STATE || stateIds.includes(t.from), `from ${t.from}`)
      assert.ok(stateIds.includes(t.to), `to ${t.to}`)
      assert.ok(t.label.trim(), `label of ${t.from} -> ${t.to}`)
    }
  })

  it('leaves no state unreachable except the initial one', () => {
    for (const id of stateIds) {
      if (id === machine.initial) continue
      const reachable = machine.transitions.some(
        (t) => t.to === id && (t.from === ANY_STATE ? stateIds.some((other) => other !== id) : t.from !== id)
      )
      assert.ok(reachable, `${id} has an incoming transition`)
    }
    assert.ok(machine.initial === null || stateIds.includes(machine.initial))
  })

  it('serialises to plain JSON for the snapshot without losing states or transitions', () => {
    const view = sessionStateMachineView()
    assert.deepEqual(JSON.parse(JSON.stringify(view)), view)
    assert.deepEqual(
      view.states.map((s) => s.id),
      stateIds
    )
    assert.equal(view.transitions.length, machine.transitions.length)
    assert.equal(view.anyState, ANY_STATE)
  })
})

describe('session status logic uses the definition without changing behaviour', () => {
  it('normalizeAgentState matches the previous implementation for every status and message', () => {
    for (const raw of RAW_STATES) {
      for (const msg of MESSAGES) {
        assert.equal(normalizeAgentState(raw, msg), oldNormalizeAgentState(raw, msg), `raw=${raw} msg=${msg}`)
      }
    }
  })

  it('deriveSessionState matches what the collector did for agent nodes', () => {
    for (const raw of RAW_STATES) {
      for (const msg of MESSAGES) {
        assert.equal(deriveSessionState(raw, msg), oldAgentNodeState(raw, msg), `raw=${raw} msg=${msg}`)
      }
    }
  })

  it('isExplicitAgentBlocker matches the previous implementation', () => {
    for (const msg of MESSAGES) assert.equal(isExplicitAgentBlocker(msg), oldIsExplicitAgentBlocker(msg), `msg=${msg}`)
  })

  it('reads "Blocker: text" as a blocker, and "Blocker: none" as no blocker', () => {
    for (const msg of ['Blocker: the test database is down.', 'Done so far.\nBLOCKER: no access to the registry']) {
      assert.equal(isExplicitAgentBlocker(msg), true, msg)
      assert.equal(deriveSessionState('done', msg), 'blocked', msg)
    }
    for (const msg of ['Blocker: none', 'Blocker: none.\nAll tests pass.', 'Blocker: n/a', 'Blocker: nothing.']) assert.equal(isExplicitAgentBlocker(msg), false, msg)
  })

  it('keeps the label the session list shows for every state', () => {
    // Before the extraction the panel showed `done` as "idle" and every other state under its own name.
    for (const s of SESSION_STATE_MACHINE.states) assert.equal(s.label, s.id === 'done' ? 'idle' : s.id, s.id)
  })

  it('the collector still labels agent and supervisor nodes as before', async () => {
    const agentRows = RAW_STATES.flatMap((raw, i) =>
      MESSAGES.slice(3).map((msg, j) => ({
        orcaSessionId: `s-${i}-${j}`,
        agent: 'codex',
        state: raw,
        worktreeId: 'r1::/a',
        paneKey: `tab${i}:leaf${j}`,
        title: `Agent ${i}-${j}`,
        lastAssistantMessage: msg
      }))
    )
    const cli = async (args: string[]) => {
      if (args[0] === 'project') return { projects: [{ id: 'p1', displayName: 'Alpha', kind: 'git', sourceRepoIds: ['r1'] }] }
      if (args[0] === 'terminal') return { terminals: [] }
      if (args[0] === 'agent') return { agents: agentRows }
      return {}
    }
    const res = await collectOrcaMindMap(TEST_SETTINGS, [], 1, cli)
    const bySession = new Map(Object.values(res.nodes).map((n) => [n.sessionId, n]))
    for (const row of agentRows) {
      const node = bySession.get(row.orcaSessionId)
      assert.ok(node, row.orcaSessionId)
      assert.equal(node.state, oldAgentNodeState(row.state, row.lastAssistantMessage), `${row.state} / ${row.lastAssistantMessage}`)
    }
    assert.equal(res.nodes[res.rootId].state, oldNormalizeAgentState(res.supervisorAgentState))
  })
})

describe('session state history', () => {
  // Agent nodes get the id the collector gives a session with a pane: agent:<host>:<paneKey>.
  const node = (
    id: string,
    state: AgentState,
    kind: MindMapNode['kind'] = 'agent',
    over: Partial<MindMapNode> = {}
  ): MindMapNode => ({
    id: kind === 'agent' ? `agent:local:${id}` : id,
    parentId: null,
    kind,
    label: id,
    subtitle: '',
    state,
    host: 'local',
    ...(kind === 'agent' ? { paneKey: id } : {}),
    childrenIds: [],
    ...over
  })

  it('records when a session was first seen and leaves the input untouched', () => {
    const nodes = { a: node('a', 'working'), p: node('p', 'working', 'project') }
    const out = trackSessionStates(new Map(), nodes, 1000)
    assert.equal(out.nodes.a.stateSince, 1000)
    assert.equal(out.nodes.a.previousState, undefined)
    assert.equal(out.nodes.p.stateSince, undefined, 'project nodes are not sessions')
    assert.equal(nodes.a.stateSince, undefined)
    assert.deepEqual(out.history.get('a'), { state: 'working', since: 1000, seenAt: 1000 })
    assert.equal(out.history.has('p'), false)
  })

  it('keeps the time while the state holds and records the previous state on a change', () => {
    let history: ReadonlyMap<string, SessionStateRecord> = new Map()
    history = trackSessionStates(history, { a: node('a', 'working') }, 1000).history
    const same = trackSessionStates(history, { a: node('a', 'working') }, 2000)
    assert.equal(same.nodes.a.stateSince, 1000)
    assert.equal(same.nodes.a.previousState, undefined)

    const changed = trackSessionStates(same.history, { a: node('a', 'done') }, 3000)
    assert.equal(changed.nodes.a.stateSince, 3000)
    assert.equal(changed.nodes.a.previousState, 'working')

    const held = trackSessionStates(changed.history, { a: node('a', 'done') }, 4000)
    assert.equal(held.nodes.a.stateSince, 3000)
    assert.equal(held.nodes.a.previousState, 'working')
  })

  it('tracks the supervisor session too', () => {
    const out = trackSessionStates(new Map(), { s: node('s', 'unknown', 'supervisor') }, 5)
    assert.equal(out.nodes.s.stateSince, 5)
  })

  it('remembers a missing session for a while, then forgets it', () => {
    const first = trackSessionStates(new Map(), { a: node('a', 'working') }, 1000)
    const gone = trackSessionStates(first.history, {}, 2000)
    assert.ok(gone.history.has('a'), 'kept through a short gap')
    const back = trackSessionStates(gone.history, { a: node('a', 'waiting') }, 3000)
    assert.equal(back.nodes.a.previousState, 'working')

    const longGone = trackSessionStates(first.history, {}, 1000 + 2 * 3600_000)
    assert.equal(longGone.history.has('a'), false)
  })

  it('starts again when another session or another agent takes over the pane', () => {
    const first = trackSessionStates(new Map(), { a: node('a', 'working', 'agent', { sessionId: 's1', agentType: 'claude' }) }, 1000)
    const newSession = trackSessionStates(first.history, { a: node('a', 'done', 'agent', { sessionId: 's2', agentType: 'claude' }) }, 2000)
    assert.equal(newSession.nodes.a.previousState, undefined, 'the new session never was working')
    assert.equal(newSession.nodes.a.stateSince, 2000)

    const newAgent = trackSessionStates(first.history, { a: node('a', 'working', 'agent', { sessionId: 's1', agentType: 'codex' }) }, 3000)
    assert.equal(newAgent.nodes.a.stateSince, 3000)
    assert.equal(newAgent.nodes.a.previousState, undefined)

    // The same session carries on, and a snapshot that lacks a value does not break the history.
    const same = trackSessionStates(first.history, { a: node('a', 'done', 'agent', { sessionId: 's1', agentType: 'claude' }) }, 4000)
    assert.equal(same.nodes.a.previousState, 'working')
    const unnamed = trackSessionStates(first.history, { a: node('a', 'done') }, 5000)
    assert.equal(unnamed.nodes.a.previousState, 'working')
    // ...and the known session is still remembered after it, so a newcomer is noticed.
    const later = trackSessionStates(unnamed.history, { a: node('a', 'idle', 'agent', { sessionId: 's9', agentType: 'claude' }) }, 6000)
    assert.equal(later.nodes.a.previousState, undefined)
    // With no value ever seen on the earlier side there is nothing to compare, and the history carries on.
    const bare = trackSessionStates(new Map(), { a: node('a', 'working') }, 1000)
    const named = trackSessionStates(bare.history, { a: node('a', 'idle', 'agent', { sessionId: 's9', agentType: 'codex' }) }, 7000)
    assert.equal(named.nodes.a.previousState, 'working')
  })

  it('records nothing for a session whose id is only its place in the list', () => {
    const byIndex = node('x', 'working', 'agent', { id: 'agent:local:3', paneKey: undefined })
    const suffixed = node('y', 'working', 'agent', { id: 'agent:local:y:4' })
    const first = trackSessionStates(new Map(), { x: byIndex, y: suffixed }, 1000)
    assert.equal(first.nodes.x.stateSince, undefined)
    assert.equal(first.nodes.y.stateSince, undefined)
    assert.equal(first.history.size, 0)
    const second = trackSessionStates(first.history, { x: { ...byIndex, state: 'done' }, y: { ...suffixed, state: 'done' } }, 2000)
    assert.equal(second.nodes.x.previousState, undefined)
    assert.equal(second.nodes.y.previousState, undefined)

    // A session without a pane is still followed by its session id.
    const bySession = node('z', 'working', 'agent', { id: 'agent:local:s7', paneKey: undefined, sessionId: 's7' })
    assert.equal(trackSessionStates(new Map(), { z: bySession }, 1000).nodes.z.stateSince, 1000)
  })
})

describe('snapshot', () => {
  const tempDirs: string[] = []
  after(() => {
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
  })

  it('carries the state machine, and the previous state once a session changes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-session-states-'))
    tempDirs.push(dir)
    const paths = defaultPaths(dir)
    fs.mkdirSync(paths.briefingsDir, { recursive: true })
    fs.mkdirSync(path.join(paths.plansDir, 'decisions'), { recursive: true })
    fs.mkdirSync(paths.promptDir, { recursive: true })
    fs.writeFileSync(path.join(paths.plansDir, 'projects'), 'alpha\n', 'utf8')
    fs.writeFileSync(paths.promptFile, 'Check {cycle} write to {completed_path}', 'utf8')

    let agentState = 'working'
    const cli = async (args: string[]) => {
      if (args[0] === 'project') return { projects: [{ id: 'p1', displayName: 'Alpha', kind: 'git', sourceRepoIds: ['r1'] }] }
      if (args[0] === 'terminal') return { terminals: [{ handle: 't1', tabId: 'tab1', leafId: 'leaf1', connected: true, writable: true }] }
      if (args[0] === 'agent') {
        return {
          agents: [{ orcaSessionId: 's1', agent: 'codex', state: agentState, worktreeId: 'r1::/a', paneKey: 'tab1:leaf1', title: 'Worker' }]
        }
      }
      return {}
    }
    const host = mockHost({ settings: { supervisorTerminal: 'term_sup', clockEnabled: false } })
    const w = await mountWorker(
      { default: (orca) => activate(orca, { paths, cli, probeLock: async () => false, disableTimers: true }), deactivate },
      { host }
    )
    const sessionOf = (snap: any): MindMapNode => {
      const node = (Object.values(snap.nodes) as MindMapNode[]).find((n) => n.sessionId === 's1')
      assert.ok(node)
      return node
    }

    const first: any = await w.request('supervisor.refresh')
    assert.deepEqual(first.sessionStateMachine, sessionStateMachineView())
    assert.equal(sessionOf(first).state, 'working')
    assert.equal(sessionOf(first).previousState, undefined)
    assert.equal(sessionOf(first).stateSince, first.generatedAt)
    assert.equal(first.nodes[first.rootId].stateSince, first.generatedAt, 'the supervisor session is tracked too')

    agentState = 'done'
    const second: any = await w.request('supervisor.refresh')
    assert.equal(sessionOf(second).state, 'done')
    assert.equal(sessionOf(second).previousState, 'working')
    assert.equal(sessionOf(second).stateSince, second.generatedAt)

    const third: any = await w.request('supervisor.refresh')
    assert.equal(sessionOf(third).previousState, 'working')
    assert.equal(sessionOf(third).stateSince, second.generatedAt)
    assert.deepEqual(host.refusals, [])
    await w.deactivate()
  })
})
