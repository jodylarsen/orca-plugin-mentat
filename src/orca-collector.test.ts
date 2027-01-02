import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'
import { renderMindMap } from '../panel/mindmap.js'
import { DRIVER_SETTING_DEFAULTS } from './driver-settings'
import { collectOrcaMindMap, resetGateFromCache } from './orca-collector'
import type { MindMapNode, PluginSettings, SupervisorSnapshot } from './protocol'

const SETTINGS: PluginSettings = {
  supervisorTerminal: '',
  automationId: '',
  clockEnabled: false,
  intervalSeconds: 600,
  includePairedHosts: false,
  refreshSeconds: 15,
  excludedProjects: '',
  ...DRIVER_SETTING_DEFAULTS
}

type Row = Record<string, any>

interface FakeOrca {
  projects?: Row[]
  /** Rows of `orca repo list`, or per host when keyed by environment name. */
  repos?: Row[] | Record<string, Row[]>
  /** Hosts whose `orca repo list` fails. */
  repoListFails?: string[]
  /** Hosts whose `orca project list` fails. */
  projectListFails?: string[]
  /** Hosts whose `orca project list` answers with `truncated: true`. */
  projectListTruncated?: string[]
  environments?: Row[]
  /** `orca environment list` fails. */
  environmentListFails?: boolean
  /** Rows of `orca orchestration worker-list`. */
  workers?: Row[]
  rosters?: Record<string, Row[]>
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
    const host = args.includes('--environment') ? args[args.indexOf('--environment') + 1] : 'local'
    if (a === 'environment') {
      if (data.environmentListFails) throw new Error('environment list unavailable')
      return { environments: data.environments || [] }
    }
    if (a === 'project') {
      if ((data.projectListFails || []).includes(host)) throw new Error('project list unavailable')
      const rows = data.projects || []
      return {
        projects: rows.filter((p) => !p.onHost || p.onHost === host),
        ...((data.projectListTruncated || []).includes(host) ? { truncated: true } : {})
      }
    }
    if (a === 'repo') {
      if ((data.repoListFails || []).includes(host)) throw new Error('repo list unavailable')
      const rows = Array.isArray(data.repos) ? (host === 'local' ? data.repos : []) : data.repos?.[host] || []
      return { repos: rows, repoIconIds: {} }
    }
    if (a === 'worktree' && b === 'ps') return { worktrees: [{ agents: data.rosters?.[host] ?? [] }] }
    if (a === 'agent') return { agents: data.agents || [], truncated: false, hostScope: 'local' }
    if (a === 'terminal') {
      const all = data.terminals || []
      const limit = args.includes('--limit') ? Number(args[args.indexOf('--limit') + 1]) : 200
      const rows = all.slice(0, limit)
      return { terminals: rows, totalCount: all.length, truncated: rows.length < all.length }
    }
    if (b === 'inbox') return { messages: data.messages || [], count: (data.messages || []).length }
    if (b === 'run-list') return { runs: data.runs || [], nextCursor: data.runNextCursor }
    if (b === 'worker-list') return { workers: data.workers || [], counts: {}, page: {} }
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

describe('excluded projects on the mind-map', () => {
  const BETA = { id: 'p2', displayName: 'Beta Site', kind: 'git', sourceRepoIds: ['r2'] }
  const betaAgent = (i: number, extra: Row = {}) =>
    agentRow(i, { worktreeId: `r2::/work/beta-${i}`, repo: 'beta', ...extra })
  const projectNodes = (res: Awaited<ReturnType<typeof collectOrcaMindMap>>) =>
    Object.values(res.nodes).filter((n) => n.kind === 'project')

  async function collect(excludedProjects: string) {
    const { cli } = fakeCli({
      projects: [PROJECT, BETA],
      agents: [agentRow(1), betaAgent(2), betaAgent(3, { state: 'blocked' })],
      terminals: [terminalRow(1), terminalRow(2, { worktreeId: 'r2::/work/beta-2' })]
    })
    return collectOrcaMindMap({ ...SETTINGS, excludedProjects }, [], 1, cli)
  }

  function render(res: Awaited<ReturnType<typeof collectOrcaMindMap>>, layoutMode: 'graph' | 'outline', selectedId: string | null = null) {
    const container = { clientWidth: 1200, innerHTML: '', querySelector: () => null }
    renderMindMap(container as unknown as HTMLElement, res as unknown as SupervisorSnapshot, {
      expanded: new Set(Object.keys(res.nodes)),
      selectedId,
      search: '',
      showActive: false,
      showRelationships: false,
      layoutMode,
      zoom: 1
    })
    return container.innerHTML
  }

  /** The markup of one node's card or outline row. */
  function nodeMarkup(html: string, node: MindMapNode): string {
    const start = html.indexOf(`data-node-id="${node.id}"`)
    assert.notEqual(start, -1, `node ${node.id} is not rendered`)
    const next = html.indexOf('data-node-id="', start + 1)
    return html.slice(start, next === -1 ? undefined : next)
  }

  it('keeps an excluded project as a node marked excluded, with no agents under it', async () => {
    const res = await collect('beta-site')

    const beta = projectNodes(res).find((n) => n.label === 'Beta Site')
    assert.ok(beta, 'excluded project has a node')
    assert.equal(beta.excluded, true)
    assert.deepEqual(beta.childrenIds, [])
    assert.equal(beta.state, 'idle')
    assert.equal(beta.worktreePath, undefined)
    assert.match(beta.subtitle, /excluded/i)
    assert.ok(res.nodes[res.rootId].childrenIds.includes(beta.id))

    const alpha = projectNodes(res).find((n) => n.label === 'Alpha')
    assert.ok(alpha)
    assert.ok(!alpha.excluded)
    assert.equal(alpha.childrenIds.length, 1)
  })

  it('keeps an excluded project that has no agents', async () => {
    const { cli } = fakeCli({ projects: [PROJECT, BETA], agents: [agentRow(1)], terminals: [terminalRow(1)] })

    const res = await collectOrcaMindMap({ ...SETTINGS, excludedProjects: 'beta-site' }, [], 1, cli)

    assert.equal(projectNodes(res).find((n) => n.label === 'Beta Site')?.excluded, true)
  })

  it('matches by lower-cased display name as well as by slug', async () => {
    const res = await collect(' Beta Site ')

    assert.equal(projectNodes(res).find((n) => n.label === 'Beta Site')?.excluded, true)
  })

  it('keeps an excluded project out of agent nodes and attention counters', async () => {
    const res = await collect('beta-site')

    assert.deepEqual(
      agentNodes(res).map((n) => n.sessionId),
      ['s1']
    )
    const beta = projectNodes(res).find((n) => n.label === 'Beta Site')
    assert.ok(beta)
    const metrics = beta.metrics || {}
    for (const key of ['openDrafts', 'blockers', 'workingChildren', 'waitingChildren', 'doneChildren', 'totalChildren'] as const) {
      assert.ok(!metrics[key], `${key} is not counted for an excluded project`)
    }
    assert.equal(res.coverage.find((c) => c.project === 'Beta Site')?.excluded, true)
  })

  it('still shows the project with its agents when it is not excluded', async () => {
    const res = await collect('')

    const beta = projectNodes(res).find((n) => n.label === 'Beta Site')
    assert.ok(beta)
    assert.ok(!beta.excluded)
    assert.equal(beta.childrenIds.length, 2)
    assert.equal(beta.state, 'blocked')
  })

  for (const mode of ['graph', 'outline'] as const) {
    it(`marks the excluded project in the ${mode} view with a text label and no pause button`, async () => {
      const res = await collect('beta-site')
      const beta = projectNodes(res).find((n) => n.label === 'Beta Site')
      const alpha = projectNodes(res).find((n) => n.label === 'Alpha')
      assert.ok(beta && alpha)

      const html = render(res, mode)
      const betaHtml = nodeMarkup(html, beta)
      const alphaHtml = nodeMarkup(html, alpha)

      assert.match(betaHtml, /mm-excluded-badge[^>]*>excluded</)
      assert.ok(!betaHtml.includes('data-pause-kind'), 'no pause button on an excluded project')
      assert.ok(!betaHtml.includes('data-toggle-id'), 'nothing to expand under an excluded project')
      assert.ok(!alphaHtml.includes('mm-excluded-badge'))
      assert.ok(alphaHtml.includes('data-pause-kind="project"'))
      // The class sits on the element that carries data-node-id.
      const openTag = html.slice(html.lastIndexOf('<', html.indexOf(`data-node-id="${beta.id}"`)), html.indexOf(`data-node-id="${beta.id}"`))
      assert.match(openTag, /\bexcluded\b/)
    })
  }

  it('leaves the excluded project out when Show Active is on, and shows it when it is off', async () => {
    const { cli } = fakeCli({
      projects: [PROJECT, BETA, { id: 'p3', displayName: 'Gamma', kind: 'git', sourceRepoIds: ['r3'] }],
      agents: [agentRow(1), betaAgent(2), agentRow(4, { worktreeId: 'r3::/work/gamma-4', repo: 'gamma', state: 'done' })],
      terminals: [terminalRow(1)]
    })
    const res = await collectOrcaMindMap({ ...SETTINGS, excludedProjects: 'beta-site' }, [], 1, cli)
    const byLabel = (label: string) => projectNodes(res).find((n) => n.label === label)
    const [alpha, beta, gamma] = [byLabel('Alpha'), byLabel('Beta Site'), byLabel('Gamma')]
    assert.ok(alpha && beta && gamma)

    for (const layoutMode of ['graph', 'outline'] as const) {
      const container = { clientWidth: 1200, innerHTML: '', querySelector: () => null }
      renderMindMap(container as unknown as HTMLElement, res as unknown as SupervisorSnapshot, {
        expanded: new Set(Object.keys(res.nodes)),
        selectedId: null,
        search: '',
        showActive: true,
        showRelationships: false,
        layoutMode,
        zoom: 1
      })
      const html = container.innerHTML
      assert.ok(!html.includes(`data-node-id="${beta.id}"`), `${layoutMode}: excluded project is left out`)
      assert.ok(!html.includes('Beta Site'), `${layoutMode}: nothing names the excluded project`)
      assert.ok(html.includes(`data-node-id="${alpha.id}"`), `${layoutMode}: working project is shown`)
      assert.ok(!html.includes(`data-node-id="${gamma.id}"`), `${layoutMode}: idle project stays hidden`)
      assert.ok(render(res, layoutMode).includes(`data-node-id="${beta.id}"`), `${layoutMode}: shown with Show Active off`)
    }
  })

  it('shows only the excluded badge on an excluded project that is also marked paused', async () => {
    const res = await collect('beta-site')
    const beta = projectNodes(res).find((n) => n.label === 'Beta Site')
    assert.ok(beta)
    beta.paused = true
    beta.badge = 'paused'

    for (const mode of ['graph', 'outline'] as const) {
      const betaHtml = nodeMarkup(render(res, mode), beta)
      assert.match(betaHtml, /mm-excluded-badge[^>]*>excluded</)
      assert.ok(!betaHtml.includes('>paused<'), `${mode}: no paused badge`)
    }
  })

  it('says in the detail view that an excluded project is not supervised, and offers no actions', async () => {
    const res = await collect('beta-site')
    const beta = projectNodes(res).find((n) => n.label === 'Beta Site')
    assert.ok(beta)

    const html = render(res, 'graph', beta.id)
    const inspector = html.slice(html.indexOf('<aside class="mm-inspector'))

    assert.match(inspector, /Excluded from supervision/)
    assert.ok(!inspector.includes('<form'))
    assert.ok(!inspector.includes('data-open-blockers'))
    assert.ok(!inspector.includes('data-open-node'))
  })
})

describe('projects hidden in the Orca sidebar', () => {
  // The shape `orca repo list --json` returns in its `result` (Orca 1.4.x), reduced to the fields a
  // hidden and a shown repo differ in: a hidden repo carries `hiddenAt` (epoch ms), a shown one has no such key.
  const repoRow = (id: string, extra: Row = {}): Row => ({
    id,
    path: `/work/${id}`,
    displayName: id,
    badgeColor: '#737373',
    addedAt: 1700000000000,
    kind: 'git',
    externalWorktreeVisibility: 'show',
    ...extra
  })
  const HIDDEN_AT = 1700000500000
  const BETA = { id: 'p2', displayName: 'Beta Site', kind: 'git', sourceRepoIds: ['r2'] }
  const betaAgent = (i: number, extra: Row = {}) =>
    agentRow(i, { worktreeId: `r2::/work/beta-${i}`, repo: 'beta', ...extra })
  const projectNode = (res: Awaited<ReturnType<typeof collectOrcaMindMap>>, label: string) =>
    Object.values(res.nodes).find((n) => n.kind === 'project' && n.label === label)

  it('marks a project whose repo has hiddenAt, and leaves the others unmarked', async () => {
    const { cli, calls } = fakeCli({
      projects: [PROJECT, BETA],
      repos: [repoRow('r1'), repoRow('r2', { hiddenAt: HIDDEN_AT })],
      agents: [agentRow(1), betaAgent(2)],
      terminals: [terminalRow(1), terminalRow(2, { worktreeId: 'r2::/work/beta-2' })]
    })

    const res = await collectOrcaMindMap(SETTINGS, [], 1, cli)

    assert.deepEqual(
      calls.filter((c) => c[0] === 'repo'),
      [['repo', 'list', '--environment', 'local']]
    )
    const beta = projectNode(res, 'Beta Site')
    assert.equal(beta?.hiddenInOrca, true)
    // Hiding changes the view only: the agents are still collected and counted.
    assert.equal(beta?.childrenIds.length, 1)
    assert.equal(beta?.metrics?.workingChildren, 1)
    assert.equal(projectNode(res, 'Alpha')?.hiddenInOrca, undefined)
    assert.deepEqual(res.errors, [])
  })

  it('marks an excluded project that is also hidden', async () => {
    const { cli } = fakeCli({ projects: [PROJECT, BETA], repos: [repoRow('r1'), repoRow('r2', { hiddenAt: HIDDEN_AT })] })

    const res = await collectOrcaMindMap({ ...SETTINGS, excludedProjects: 'beta-site' }, [], 1, cli)

    const beta = projectNode(res, 'Beta Site')
    assert.equal(beta?.excluded, true)
    assert.equal(beta?.hiddenInOrca, true)
  })

  it('treats a missing, null or zero hiddenAt as shown', async () => {
    for (const extra of [{}, { hiddenAt: null }, { hiddenAt: 0 }]) {
      const { cli } = fakeCli({ projects: [PROJECT], repos: [repoRow('r1', extra)], agents: [agentRow(1)], terminals: [terminalRow(1)] })

      const res = await collectOrcaMindMap(SETTINGS, [], 1, cli)

      assert.equal(projectNode(res, 'Alpha')?.hiddenInOrca, undefined)
    }
  })

  it('reads each paired host, and hides a project only when every copy of it is hidden', async () => {
    const remote = { canonicalKey: 'example.test/team/alpha' }
    const world = (remoteHidden: boolean): FakeOrca => ({
      environments: [{ name: 'box-2' }],
      projects: [
        { ...PROJECT, gitRemoteIdentity: remote, onHost: 'local' },
        { id: 'p9', displayName: 'Alpha', kind: 'git', sourceRepoIds: ['r9'], gitRemoteIdentity: remote, onHost: 'box-2' }
      ],
      repos: {
        local: [repoRow('r1', { hiddenAt: HIDDEN_AT })],
        'box-2': [repoRow('r9', remoteHidden ? { hiddenAt: HIDDEN_AT } : {})]
      },
      agents: [agentRow(1)],
      terminals: [terminalRow(1)]
    })
    const paired = { ...SETTINGS, includePairedHosts: true }

    const one = fakeCli(world(false))
    const partly = await collectOrcaMindMap(paired, [], 1, one.cli)
    assert.deepEqual(
      one.calls.filter((c) => c[0] === 'repo').map((c) => c[3]).sort(),
      ['box-2', 'local']
    )
    assert.equal(projectNode(partly, 'Alpha')?.hiddenInOrca, undefined)

    const all = await collectOrcaMindMap(paired, [], 1, fakeCli(world(true)).cli)
    assert.equal(projectNode(all, 'Alpha')?.hiddenInOrca, true)
  })

  it('shows the project and records the error when repo list fails', async () => {
    const { cli } = fakeCli({
      projects: [PROJECT],
      repos: [repoRow('r1', { hiddenAt: HIDDEN_AT })],
      repoListFails: ['local'],
      agents: [agentRow(1)],
      terminals: [terminalRow(1)]
    })

    const res = await collectOrcaMindMap(SETTINGS, [], 1, cli)

    assert.equal(projectNode(res, 'Alpha')?.hiddenInOrca, undefined)
    assert.ok(res.errors.some((e) => e.startsWith('local repo list:')))
  })

  describe('when a host could not be read', () => {
    const remote = { canonicalKey: 'example.test/team/alpha' }
    // Both copies are hidden, so with every host read the project is hidden.
    const world: FakeOrca = {
      environments: [{ name: 'box-2' }],
      projects: [
        { ...PROJECT, gitRemoteIdentity: remote, onHost: 'local' },
        { id: 'p9', displayName: 'Alpha', kind: 'git', sourceRepoIds: ['r9'], gitRemoteIdentity: remote, onHost: 'box-2' }
      ],
      repos: { local: [repoRow('r1', { hiddenAt: HIDDEN_AT })], 'box-2': [repoRow('r9', { hiddenAt: HIDDEN_AT })] },
      agents: [agentRow(1)],
      terminals: [terminalRow(1)]
    }
    const paired = { ...SETTINGS, includePairedHosts: true }

    it('hides the project when every host was read', async () => {
      const res = await collectOrcaMindMap(paired, [], 1, fakeCli(world).cli)

      assert.equal(projectNode(res, 'Alpha')?.hiddenInOrca, true)
    })

    it('shows a locally hidden project when project list fails on a paired host', async () => {
      const res = await collectOrcaMindMap(paired, [], 1, fakeCli({ ...world, projectListFails: ['box-2'] }).cli)

      assert.equal(projectNode(res, 'Alpha')?.hiddenInOrca, undefined)
      assert.ok(res.errors.some((e) => e.startsWith('box-2 project list:')))
    })

    it('shows a locally hidden project when repo list fails on a paired host', async () => {
      const res = await collectOrcaMindMap(paired, [], 1, fakeCli({ ...world, repoListFails: ['box-2'] }).cli)

      assert.equal(projectNode(res, 'Alpha')?.hiddenInOrca, undefined)
    })

    it('shows a locally hidden project when a paired host answered a truncated project list', async () => {
      const res = await collectOrcaMindMap(paired, [], 1, fakeCli({ ...world, projectListTruncated: ['box-2'] }).cli)

      assert.equal(projectNode(res, 'Alpha')?.hiddenInOrca, undefined)
    })

    it('shows a locally hidden project when the paired hosts could not be listed', async () => {
      const res = await collectOrcaMindMap(paired, [], 1, fakeCli({ ...world, environmentListFails: true }).cli)

      assert.equal(projectNode(res, 'Alpha')?.hiddenInOrca, undefined)
      assert.ok(res.errors.some((e) => e.startsWith('environment list:')))
    })
  })

  describe('workers nested under a coordinator of another project', () => {
    // Alpha is shown, Beta Site is hidden. Session 3 belongs to Alpha and is coordinated from Beta's
    // session 2; session 4 belongs to Beta and is coordinated from Alpha's session 1.
    async function collectCrossed() {
      const { cli } = fakeCli({
        projects: [PROJECT, BETA],
        repos: [repoRow('r1'), repoRow('r2', { hiddenAt: HIDDEN_AT })],
        agents: [agentRow(1), betaAgent(2), agentRow(3), betaAgent(4)],
        terminals: [
          terminalRow(1),
          terminalRow(2, { worktreeId: 'r2::/work/beta-2' }),
          terminalRow(3),
          terminalRow(4, { worktreeId: 'r2::/work/beta-4' })
        ],
        workers: [
          { terminal: 'term_3', coordinatedFrom: 'term_2' },
          { terminal: 'term_4', coordinatedFrom: 'term_1' }
        ]
      })
      const res = await collectOrcaMindMap(SETTINGS, [], 1, cli)
      const session = (id: string) => {
        const node = agentNodes(res).find((n) => n.sessionId === id)
        assert.ok(node, `session ${id} has a node`)
        return node
      }
      const alpha = projectNode(res, 'Alpha')
      const beta = projectNode(res, 'Beta Site')
      assert.ok(alpha && beta)
      return { res, session, alpha, beta }
    }

    it('records the project a session belongs to, whatever it is nested under', async () => {
      const { session, alpha, beta } = await collectCrossed()

      assert.equal(session('s3').parentId, session('s2').id)
      assert.equal(session('s3').projectId, alpha.id)
      assert.equal(session('s4').parentId, session('s1').id)
      assert.equal(session('s4').projectId, beta.id)
      assert.equal(session('s1').projectId, alpha.id)
      assert.equal(session('s2').projectId, beta.id)
    })

    it('draws each session by its own project while Show Active is on, in both views', async () => {
      const { res, session, alpha, beta } = await collectCrossed()
      const has = (html: string, id: string) => html.includes(`data-node-id="${id}"`)

      for (const layoutMode of ['graph', 'outline'] as const) {
        const render = (showActive: boolean) => {
          const container = { clientWidth: 1200, innerHTML: '', querySelector: () => null }
          renderMindMap(container as unknown as HTMLElement, res as unknown as SupervisorSnapshot, {
            expanded: new Set(Object.keys(res.nodes)),
            selectedId: null,
            search: '',
            showActive,
            showRelationships: false,
            layoutMode,
            zoom: 1
          })
          return container.innerHTML
        }

        const on = render(true)
        assert.ok(has(on, alpha.id), `${layoutMode}: shown project`)
        assert.ok(has(on, session('s1').id), `${layoutMode}: shown coordinator`)
        assert.ok(has(on, session('s3').id), `${layoutMode}: shown worker of a hidden coordinator`)
        assert.ok(!has(on, beta.id), `${layoutMode}: hidden project`)
        assert.ok(!has(on, session('s2').id), `${layoutMode}: hidden coordinator`)
        assert.ok(!has(on, session('s4').id), `${layoutMode}: hidden worker of a shown coordinator`)

        const off = render(false)
        for (const id of [alpha.id, beta.id, session('s1').id, session('s2').id, session('s3').id, session('s4').id]) {
          assert.ok(has(off, id), `${layoutMode}: ${id} is shown with Show Active off`)
        }
      }
    })
  })

  describe('folder projects', () => {
    const NOTES = { id: 'pf', displayName: 'Notes', kind: 'folder', sourceRepoIds: ['rf'] }
    const folderRepo = (extra: Row = {}) => repoRow('rf', { kind: 'folder', ...extra })
    const agents = [agentRow(1), agentRow(5, { worktreeId: 'rf::/work/notes' }), agentRow(6, { worktreeId: 'folder:ws-6' })]
    const sessionsUnder = (res: Awaited<ReturnType<typeof collectOrcaMindMap>>, id: string) =>
      (res.nodes[id]?.childrenIds || []).map((cid) => res.nodes[cid]?.sessionId)

    it('groups the agents of a hidden folder under a project node marked hidden', async () => {
      const { cli } = fakeCli({
        projects: [PROJECT, NOTES],
        repos: [repoRow('r1'), folderRepo({ hiddenAt: HIDDEN_AT })],
        agents
      })

      const res = await collectOrcaMindMap(SETTINGS, [], 1, cli)

      assert.equal(res.nodes['project:hidden-folder-agents']?.hiddenInOrca, true)
      assert.deepEqual(sessionsUnder(res, 'project:hidden-folder-agents'), ['s5'])
      assert.equal(res.nodes['project:hidden-folder-agents']?.metrics?.totalChildren, 1)
      // A `folder:<id>` worktree id names no repo, so that agent cannot be matched to a hidden folder.
      assert.equal(res.nodes['project:folder-agents']?.hiddenInOrca, undefined)
      assert.deepEqual(sessionsUnder(res, 'project:folder-agents'), ['s6'])
      assert.equal(res.nodes['project:folder-agents']?.metrics?.totalChildren, 1)
    })

    it('keeps the agents of a hidden folder with the shown ones when a host could not be read', async () => {
      const { cli } = fakeCli({
        projects: [PROJECT, NOTES],
        repos: [repoRow('r1'), folderRepo({ hiddenAt: HIDDEN_AT })],
        agents,
        environmentListFails: true
      })

      const res = await collectOrcaMindMap({ ...SETTINGS, includePairedHosts: true }, [], 1, cli)

      assert.equal(res.nodes['project:hidden-folder-agents'], undefined)
      assert.deepEqual(sessionsUnder(res, 'project:folder-agents'), ['s5', 's6'])
    })

    it('keeps the agents of a shown folder with the other folder agents', async () => {
      const { cli } = fakeCli({ projects: [PROJECT, NOTES], repos: [repoRow('r1'), folderRepo()], agents })

      const res = await collectOrcaMindMap(SETTINGS, [], 1, cli)

      assert.equal(res.nodes['project:hidden-folder-agents'], undefined)
      assert.deepEqual(sessionsUnder(res, 'project:folder-agents'), ['s5', 's6'])
    })
  })

  it('tags a hidden project in both views', async () => {
    const { cli } = fakeCli({
      projects: [BETA],
      repos: [repoRow('r2', { hiddenAt: HIDDEN_AT })],
      agents: [betaAgent(2)],
      terminals: [terminalRow(2, { worktreeId: 'r2::/work/beta-2' })]
    })
    const res = await collectOrcaMindMap(SETTINGS, [], 1, cli)

    for (const layoutMode of ['graph', 'outline'] as const) {
      for (const showActive of [true, false]) {
        const container = { clientWidth: 1200, innerHTML: '', querySelector: () => null }
        renderMindMap(container as unknown as HTMLElement, res as unknown as SupervisorSnapshot, {
          expanded: new Set(Object.keys(res.nodes)),
          selectedId: null,
          search: '',
          showActive,
          showRelationships: false,
          layoutMode,
          zoom: 1
        })
        assert.equal(container.innerHTML.includes('Beta Site'), !showActive, `${layoutMode} showActive=${showActive}`)
        assert.equal(container.innerHTML.includes('>hidden in Orca</span>'), !showActive, `${layoutMode} showActive=${showActive}`)
      }
    }
  })
})

describe('running subagents in the Agents tab', () => {
  const roster = (count: number) => ({
    orcaSessionId: 's1', paneKey: 'tab1:leaf1', subagentObservation: 'live',
    subagents: Array.from({ length: count }, (_, i) => ({ id: String(i), state: 'working' }))
  })
  it('shows the parent in the inspector and hides an idle lead only after its last child finishes', async () => {
    for (const count of [1, 0]) {
      const { cli } = fakeCli({ projects: [PROJECT], agents: [agentRow(1, { mainAgentState: 'done' })], rosters: { local: [roster(count)] } })
      const result = await collectOrcaMindMap(SETTINGS, [], 1, cli)
      const [agent] = agentNodes(result)
      assert.equal(agent.leadState, 'done')
      for (const layoutMode of ['graph', 'outline']) {
        const container = { clientWidth: 1200, innerHTML: '', querySelector: () => null }
        const draw = (showActive: boolean) => renderMindMap(container as unknown as HTMLElement, result as unknown as SupervisorSnapshot, {
          expanded: new Set(Object.keys(result.nodes)), selectedId: agent.id, search: '', showActive, showRelationships: false, layoutMode
        } as any)
        draw(false)
        assert.match(container.innerHTML, new RegExp(count + ' · parent idle'))
        assert.match(container.innerHTML, /mm-state-pill">idle</)
        draw(true)
        assert.equal(container.innerHTML.includes('data-node-id="' + agent.id + '"'), count > 0)
        assert.equal(agent.state, 'working')
      }
    }
  })

  it('includes working children of folder sessions and applies the session rules to a finished parent', async () => {
    for (const [lastAssistantMessage, expected] of [['Which option?', 'done'], ['Blocked on approval', 'blocked']]) {
      const { cli } = fakeCli({
        agents: [agentRow(1, { worktreeId: 'folder:notes', mainAgentState: 'done', lastAssistantMessage })],
        rosters: { local: [roster(1)] }
      })
      const result = await collectOrcaMindMap(SETTINGS, [], 1, cli)
      assert.equal(result.nodes['project:folder-agents'].metrics?.totalChildren, 2)
      assert.equal(result.nodes['project:folder-agents'].metrics?.workingChildren, 1)
      assert.equal(agentNodes(result)[0].leadState, expected)
    }
  })

  it('joins rosters within each host and combines the project copies', async () => {
    const { cli } = fakeCli({
      projects: [{ ...PROJECT, gitRemoteIdentity: { canonicalKey: 'host/owner/alpha' } }],
      environments: [{ id: 'remote1', name: 'desk' }],
      agents: [agentRow(1, { mainAgentState: 'working' })],
      rosters: { local: [roster(1)], desk: [roster(3)] }
    })
    const result = await collectOrcaMindMap({ ...SETTINGS, includePairedHosts: true }, [], 1, cli)
    assert.deepEqual(agentNodes(result).map(n => [n.host, n.runningSubagents]).sort(), [['desk', 3], ['local', 1]])
    const project = Object.values(result.nodes).find(n => n.kind === 'project')!
    assert.equal(project.metrics?.totalChildren, 6)
    assert.equal(project.metrics?.workingChildren, 6)
    for (const layoutMode of ['graph', 'outline'] as const) {
      const container = { clientWidth: 1200, innerHTML: '', querySelector: () => null }
      renderMindMap(container as unknown as HTMLElement, result as unknown as SupervisorSnapshot, {
        expanded: new Set(Object.keys(result.nodes)), selectedId: project.id, search: '', showActive: false,
        showRelationships: false, layoutMode
      } as any)
      assert.match(container.innerHTML, /4 subagents/)
      assert.match(container.innerHTML, /3 subagents/)
      assert.match(container.innerHTML, /Running subagents/)
    }
  })
})
