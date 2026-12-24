import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'
import { collectOrcaMindMap, resetGateFromCache } from './orca-collector'
import type { PluginSettings } from './protocol'

const SETTINGS: PluginSettings = {
  supervisorTerminal: '',
  automationId: '',
  clockEnabled: false,
  intervalSeconds: 600,
  includePairedHosts: false,
  refreshSeconds: 15,
  excludedProjects: ''
}

type Row = Record<string, any>

interface FakeOrca {
  projects?: Row[]
  agents?: Row[]
  terminals?: Row[]
  messages?: Row[]
  runs?: Row[]
  runNextCursor?: string
}

// Stubbed CLI that mimics the real Orca 1.4.309 result shapes
function fakeCli(data: FakeOrca) {
  const calls: string[][] = []
  const cli = async (args: string[]): Promise<any> => {
    calls.push(args)
    const [a, b] = args
    if (a === 'project') return { projects: data.projects || [] }
    if (a === 'agent') return { agents: data.agents || [], truncated: false, hostScope: 'local' }
    if (a === 'terminal') {
      const all = data.terminals || []
      const limit = args.includes('--limit') ? Number(args[args.indexOf('--limit') + 1]) : 200
      const rows = all.slice(0, limit)
      return { terminals: rows, totalCount: all.length, truncated: rows.length < all.length }
    }
    if (b === 'inbox') return { messages: data.messages || [], count: (data.messages || []).length }
    if (b === 'run-list') return { runs: data.runs || [], nextCursor: data.runNextCursor }
    if (b === 'worker-list') return { workers: [], counts: {}, page: {} }
    if (b === 'gate-list') return { gates: [] }
    return {}
  }
  return { cli, calls }
}

const PROJECT = { id: 'p1', displayName: 'Alpha', kind: 'git', sourceRepoIds: ['r1'] }

function agentRow(i: number, extra: Row = {}): Row {
  return {
    orcaSessionId: `s${i}`,
    kind: 'agent',
    agent: 'claude',
    state: 'working',
    worktreeId: `r1::/work/alpha-${i}`,
    workspace: `ws${i}`,
    repo: 'alpha',
    hostId: 'local',
    paneKey: `tab${i}:leaf${i}`,
    title: `Agent ${i}`,
    ...extra
  }
}

function terminalRow(i: number, extra: Row = {}): Row {
  return {
    handle: `term_${i}`,
    worktreeId: `r1::/work/alpha-${i}`,
    worktreePath: `/work/alpha-${i}`,
    branch: `b${i}`,
    tabId: `tab${i}`,
    leafId: `leaf${i}`,
    connected: true,
    writable: true,
    ...extra
  }
}

const SUP_AGENT = agentRow(900, {
  title: 'Orca Backlog Supervisor run 1',
  agent: 'codex',
  paneKey: 'tabS:leafS',
  worktreeId: 'r1::/work/alpha'
})
const SUP_TERM = terminalRow(900, { handle: 'term_sup', tabId: 'tabS', leafId: 'leafS', worktreePath: '/work/alpha' })

const agentNodes = (res: Awaited<ReturnType<typeof collectOrcaMindMap>>) =>
  Object.values(res.nodes).filter((n) => n.kind === 'agent')

describe('orca-collector real CLI shapes', () => {
  it('keeps all 250 agents when terminal list needs --limit to return every row', async () => {
    const idx = Array.from({ length: 250 }, (_, i) => i)
    const { cli } = fakeCli({
      projects: [PROJECT],
      agents: idx.map((i) => agentRow(i)),
      terminals: idx.map((i) => terminalRow(i))
    })

    const res = await collectOrcaMindMap(SETTINGS, [], 1, cli)

    assert.equal(agentNodes(res).length, 250)
    assert.deepEqual(res.errors.filter((e) => /truncated/.test(e)), [])
  })

  it('reports truncation when the terminal list is still truncated', async () => {
    const cli = async (args: string[]): Promise<any> =>
      args[0] === 'terminal' ? { terminals: [], truncated: true } : {}

    const res = await collectOrcaMindMap(SETTINGS, [], 1, cli)

    assert.ok(res.errors.some((e) => /terminal list snapshot was truncated/.test(e)))
  })

  it('resolves the supervisor by title when supervisorTerminal is empty', async () => {
    const { cli } = fakeCli({
      projects: [PROJECT],
      agents: [SUP_AGENT, agentRow(1), agentRow(2, { paneKey: 'nope:nope' })],
      terminals: [SUP_TERM, terminalRow(1)]
    })

    const res = await collectOrcaMindMap(SETTINGS, [], 1, cli)

    const root = res.nodes[res.rootId]
    assert.equal(res.supervisorHandle, 'term_sup')
    assert.equal(root.terminalHandle, 'term_sup')
    assert.equal(root.agentType, 'codex')
    assert.ok(!agentNodes(res).some((n) => n.paneKey === 'tabS:leafS'))
    assert.equal(agentNodes(res).length, 2)
  })

  it('keeps an agent with no matching terminal as a node without terminalHandle', async () => {
    const { cli } = fakeCli({
      projects: [PROJECT],
      agents: [agentRow(1, { paneKey: 'ghost:ghost' })],
      terminals: []
    })

    const res = await collectOrcaMindMap(SETTINGS, [], 1, cli)

    const nodes = agentNodes(res)
    assert.equal(nodes.length, 1)
    assert.equal(nodes[0].terminalHandle, undefined)
    assert.equal(res.supervisorHandle, '')
    assert.equal(res.nodes[res.rootId].terminalHandle, undefined)
    assert.equal(res.nodes[res.rootId].agentType, undefined)
  })

  it('excludes the supervisor by pane even when its terminal is unknown', async () => {
    const { cli } = fakeCli({
      projects: [PROJECT],
      agents: [SUP_AGENT, agentRow(1)],
      terminals: [SUP_TERM, terminalRow(1)]
    })

    const res = await collectOrcaMindMap({ ...SETTINGS, supervisorTerminal: 'term_sup' }, [], 1, cli)

    assert.equal(agentNodes(res).length, 1)
  })

  it('calls gate-list with --from the supervisor handle when known', async () => {
    const { cli, calls } = fakeCli({ projects: [PROJECT], agents: [SUP_AGENT], terminals: [SUP_TERM] })

    const res = await collectOrcaMindMap(SETTINGS, [], 1, cli)

    const gateCall = calls.find((c) => c[1] === 'gate-list')
    assert.ok(gateCall)
    assert.equal(gateCall[gateCall.indexOf('--from') + 1], 'term_sup')
    assert.deepEqual(res.errors, [])
  })

  it('skips gate-list without error when no supervisor is known', async () => {
    const { cli, calls } = fakeCli({ projects: [PROJECT], agents: [agentRow(1)], terminals: [terminalRow(1)] })

    const res = await collectOrcaMindMap(SETTINGS, [], 1, cli)

    assert.equal(calls.some((c) => c[1] === 'gate-list'), false)
    assert.deepEqual(res.errors, [])
  })

  describe('gate-list fallback', () => {
    const gateCli = (data: FakeOrca, onGate: (args: string[]) => unknown) => {
      const { cli, calls } = fakeCli(data)
      const wrapped = async (args: string[], opts?: unknown): Promise<any> => {
        if (args[1] === 'gate-list') {
          calls.push(args)
          const out = onGate(args)
          if (out instanceof Error) throw out
          return out
        }
        return cli(args)
      }
      return { cli: wrapped, calls }
    }
    const gateCalls = (calls: string[][]) => calls.filter((c) => c[1] === 'gate-list')
    beforeEach(() => resetGateFromCache())

    it('does not retry a fenced --from on the next snapshot, and asks unfinished runs first', async () => {
      const runs = [
        ...Array.from({ length: 5 }, (_, i) => ({ id: `done_${i}`, status: 'completed', updatedAt: `2026-12-1${i}T00:00:00Z` })),
        { id: 'open_old', status: 'running', updatedAt: '2026-01-01T00:00:00Z' }
      ]
      const { cli, calls } = gateCli({ projects: [PROJECT], agents: [SUP_AGENT], terminals: [SUP_TERM], runs }, (args) =>
        args.includes('--from') ? new Error('consumer_fenced: attested as x') : { gates: [] }
      )

      await collectOrcaMindMap(SETTINGS, [], 1, cli)
      await collectOrcaMindMap(SETTINGS, [], 2, cli)

      assert.equal(gateCalls(calls).filter((c) => c.includes('--from')).length, 1)
      const firstRuns = gateCalls(calls).filter((c) => c.includes('--run')).slice(0, 5).map((c) => c[c.indexOf('--run') + 1])
      assert.ok(firstRuns.includes('open_old'), `unfinished run asked: ${firstRuns}`)
    })

    it('falls back to --run for each recent run when --from fails, merging gates by id with no error', async () => {
      const { cli, calls } = gateCli(
        { projects: [PROJECT], agents: [SUP_AGENT], terminals: [SUP_TERM], runs: [{ id: 'run_a' }, { id: 'run_b' }] },
        (args) => {
          if (args.includes('--from')) return new Error('consumer_fenced: This terminal is attested as x')
          const run = args[args.indexOf('--run') + 1]
          return { gates: run === 'run_a' ? [{ id: 'g1' }, { id: 'g2' }] : [{ id: 'g2' }, { id: 'g3' }] }
        }
      )

      const res = await collectOrcaMindMap(SETTINGS, [], 1, cli)

      assert.deepEqual(res.errors, [])
      assert.equal(gateCalls(calls).length, 3)
      assert.deepEqual(gateCalls(calls).filter((c) => c.includes('--run')).map((c) => c[c.indexOf('--run') + 1]).sort(), ['run_a', 'run_b'])
    })

    it('makes no gate-list call and records no error without a handle and without runs', async () => {
      const { cli, calls } = gateCli({ projects: [PROJECT], agents: [agentRow(1)], terminals: [terminalRow(1)] }, () => ({ gates: [] }))

      const res = await collectOrcaMindMap(SETTINGS, [], 1, cli)

      assert.equal(gateCalls(calls).length, 0)
      assert.deepEqual(res.errors, [])
    })

    it('records exactly one error when every attempt fails and caps the runs at five', async () => {
      const runs = Array.from({ length: 8 }, (_, i) => ({ id: `run_${i}` }))
      const { cli, calls } = gateCli(
        { projects: [PROJECT], agents: [SUP_AGENT], terminals: [SUP_TERM], runs },
        () => new Error('boom')
      )

      const res = await collectOrcaMindMap(SETTINGS, [], 1, cli)

      assert.equal(res.errors.filter((e) => e.includes('gate-list')).length, 1)
      assert.equal(gateCalls(calls).length, 6)
    })

    it('uses --run for the latest runs when no supervisor handle is known', async () => {
      const { cli, calls } = gateCli(
        { projects: [PROJECT], agents: [agentRow(1)], terminals: [terminalRow(1)], runs: [{ id: 'run_a' }] },
        () => ({ gates: [] })
      )

      const res = await collectOrcaMindMap(SETTINGS, [], 1, cli)

      assert.deepEqual(gateCalls(calls).map((c) => c.slice(-2)), [['--run', 'run_a']])
      assert.deepEqual(res.errors, [])
    })
  })

  it('resolves remote senders, shows recent delivered dispatches, and ignores self-addressed mail', async () => {
    const recent = new Date(Date.now() - 5 * 60 * 1000).toISOString()
    const { cli } = fakeCli({
      projects: [PROJECT],
      agents: [agentRow(1), agentRow(2)],
      terminals: [terminalRow(1), terminalRow(2)],
      messages: [
        {
          id: 'm1',
          from_handle: 'term_1 on admin-01',
          to_handle: 'term_2',
          type: 'dispatch',
          delivered_at: recent,
          read: 1,
          created_at: recent
        },
        { id: 'm2', from_handle: 'term_1', to_handle: 'term_1', type: 'status', created_at: recent },
        { id: 'm3', from_handle: 'term_1', to_handle: 'term_2', type: 'status', created_at: recent },
        { id: 'm4', from_handle: 'term_ghost', to_handle: 'term_2', type: 'status', created_at: recent }
      ]
    })

    const res = await collectOrcaMindMap(SETTINGS, [], 1, cli)

    const n1 = agentNodes(res).find((n) => n.terminalHandle === 'term_1')
    const n2 = agentNodes(res).find((n) => n.terminalHandle === 'term_2')
    const edge = res.relationships.find((r) => r.fromId === n1?.id && r.toId === n2?.id)
    assert.ok(edge)
    assert.equal(edge.label, '1 recent dispatch')
    assert.equal(res.unlinkedMessageCount, 1)
  })

  it('populates worktreePath on agent and project nodes', async () => {
    const { cli } = fakeCli({
      projects: [PROJECT],
      agents: [agentRow(1), agentRow(2, { paneKey: 'ghost:ghost', worktreeId: 'r1::/work/main' })],
      terminals: [terminalRow(1, { worktreePath: '/work/.worktrees/alpha-1' })]
    })

    const res = await collectOrcaMindMap(SETTINGS, [], 1, cli)

    const nodes = agentNodes(res)
    assert.equal(nodes.find((n) => n.sessionId === 's1')?.worktreePath, '/work/.worktrees/alpha-1')
    assert.equal(nodes.find((n) => n.sessionId === 's2')?.worktreePath, '/work/main')
    const project = Object.values(res.nodes).find((n) => n.kind === 'project')
    assert.equal(project?.worktreePath, '/work/main')
  })

  it('follows the run-list cursor, then warns when pages remain', async () => {
    const { cli, calls } = fakeCli({ runNextCursor: 'cur_2' })

    const res = await collectOrcaMindMap(SETTINGS, [], 1, cli)

    const paged = calls.filter((c) => c[1] === 'run-list' && c.includes('--cursor'))
    assert.equal(paged.length, 4)
    assert.ok(paged.every((c) => c[c.indexOf('--cursor') + 1] === 'cur_2'))
    assert.ok(res.errors.includes('run-list has more pages; showing the first 5 only'))
  })
})
