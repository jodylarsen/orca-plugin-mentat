import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { mockHost, mountWorker } from 'orca/testing'
import { reconcileBanner } from '../editor/reconcile-view.js'
import { blockerCountLine, computeBlockerState, reconcileMentatFile as reconcileFile, reconcilePayload } from './reconcile'
import { defaultPaths, getBriefingStatuses, readLedger, type SupervisorPaths } from './supervisor-state'
import activate, { deactivate } from './worker'

const tempDirs: string[] = []

// Assertions read optional payload fields freely.
async function reconcileMentatFile(
  project: string,
  paths: SupervisorPaths,
  blockedAgentHandles?: Set<string>
): Promise<{ changed: boolean; data: any }> {
  return reconcileFile(project, paths, undefined, { blockedAgentHandles })
}

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true })
})

function makePaths(): SupervisorPaths {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-reconcile-'))
  tempDirs.push(dir)
  const paths = defaultPaths(dir)
  fs.mkdirSync(paths.briefingsDir, { recursive: true })
  fs.mkdirSync(path.join(paths.plansDir, 'decisions'), { recursive: true })
  fs.writeFileSync(path.join(paths.plansDir, 'projects'), 'alpha beta\n', 'utf8')
  return paths
}

let clock = 1_700_000_000
function ledgerLine(kind: string, ids: string[], detail: string, project = 'alpha'): string {
  clock += 60
  return JSON.stringify({ kind, project, ids, detail, at: clock })
}

function writeLedger(paths: SupervisorPaths, lines: string[]): void {
  fs.writeFileSync(paths.ledgerPath, lines.join('\n') + '\n', 'utf8')
}

function writeOpIndex(paths: SupervisorPaths, index: Record<string, unknown[]>): void {
  fs.writeFileSync(paths.openprojectIndexPath, JSON.stringify(index), 'utf8')
}

function writeDrafts(paths: SupervisorPaths, ids: string[]): void {
  const drafts = ids.map((id) => ({
    id,
    tasks: ['T1'],
    evidence: 'ev',
    question: `Decide ${id}?`,
    options: ['A', 'B'],
    recommendation: 'A',
    impact: 'low',
    parallel: 'yes'
  }))
  fs.writeFileSync(path.join(paths.plansDir, 'decisions/alpha.json'), JSON.stringify(drafts), 'utf8')
}

function staleMentat(paths: SupervisorPaths, blockers: string[], decisions: string[] = []): string {
  const filePath = path.join(paths.briefingsDir, 'alpha.mentat')
  const payload = {
    project: 'alpha',
    hasPlan: true,
    projectSummary: [
      'alpha currently has 1 active workstream, 0 waiting for input, and 0 completed sessions.',
      blockerCountLine(blockers.length, decisions.length),
      `Top items on hold or blocked: ${blockers.join('; ')}.`
    ],
    blockers: blockers.map((id) => ({ id, detail: `blocked ${id}`, businessTitle: `Title ${id}`, summaryTitle: `Title ${id}` })),
    decisions: decisions.map((id) => ({ id, question: `Decide ${id}?` })),
    roadmap: { inFlight: [], backlog: [] },
    recentLedger: []
  }
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8')
  return filePath
}

describe('blocker reconciliation rules', () => {
  it('drops an id when an answer follows its block, and records the evidence', () => {
    const paths = makePaths()
    writeLedger(paths, [ledgerLine('block', ['INC-1'], 'db down'), ledgerLine('answer', ['INC-1'], 'restored from backup')])
    const state = computeBlockerState(readLedger(paths), {}, 'alpha')
    assert.deepEqual(state.active, [])
    assert.equal(state.evidence['INC-1']?.resolvedBy, 'answer')
    assert.equal(state.evidence['INC-1']?.detail, 'restored from backup')
    assert.ok(state.evidence['INC-1']?.at > 0)
  })

  it('keeps an id that is blocked again after an answer', () => {
    const paths = makePaths()
    writeLedger(paths, [
      ledgerLine('block', ['INC-1'], 'db down'),
      ledgerLine('answer', ['INC-1'], 'restored'),
      ledgerLine('block', ['INC-1'], 'db down again')
    ])
    const state = computeBlockerState(readLedger(paths), {}, 'alpha')
    assert.deepEqual(state.active, ['INC-1'])
    assert.equal(state.evidence['INC-1'], undefined)
    const statuses = getBriefingStatuses(undefined, paths)
    assert.deepEqual(statuses.find((s) => s.project === 'alpha')?.activeBlockers, ['INC-1'])
  })

  it('does not resolve from free text: an answer for a different id or a detail mentioning the id is ignored', () => {
    const paths = makePaths()
    writeLedger(paths, [
      ledgerLine('block', ['INC-1'], 'db down'),
      ledgerLine('answer', ['INC-10'], 'INC-1 is resolved and closed'),
      ledgerLine('reported', ['INC-1'], 'audit says INC-1 resolved')
    ])
    const state = computeBlockerState(readLedger(paths), {}, 'alpha')
    assert.deepEqual(state.active, ['INC-1'])
  })

  it('drops an OpenProject blocker when its cached status moves from On hold to Scheduled', () => {
    const paths = makePaths()
    writeOpIndex(paths, { '412': ['alpha', 'Upgrade router', 'On hold', 'Ops', '2026-12-01T10:00:00Z'] })
    assert.deepEqual(computeBlockerState([], JSON.parse(fs.readFileSync(paths.openprojectIndexPath, 'utf8')), 'alpha').active, ['OP412'])

    writeOpIndex(paths, { '412': ['alpha', 'Upgrade router', 'Scheduled', 'Ops', '2026-12-02T10:00:00Z'] })
    const state = computeBlockerState([], JSON.parse(fs.readFileSync(paths.openprojectIndexPath, 'utf8')), 'alpha')
    assert.deepEqual(state.active, [])
    assert.equal(state.evidence.OP412?.resolvedBy, 'ticket-status')
    assert.match(state.evidence.OP412?.detail || '', /Scheduled/)
    assert.equal(state.evidence.OP412?.at, Date.parse('2026-12-02T10:00:00Z'))
  })
})

describe('reconcileMentatFile', () => {
  it('rewrites a stale .mentat atomically, lists the resolved id with evidence, and recounts the summary', async () => {
    const paths = makePaths()
    writeLedger(paths, [
      ledgerLine('block', ['INC-1'], 'db down'),
      ledgerLine('block', ['INC-2'], 'dns down'),
      ledgerLine('answer', ['INC-1'], 'restored from backup')
    ])
    writeDrafts(paths, ['D1'])
    const filePath = staleMentat(paths, ['INC-1', 'INC-2'], ['D1'])

    const res = await reconcileMentatFile('alpha', paths)
    assert.equal(res.changed, true)
    assert.deepEqual(
      res.data.blockers.map((b: any) => b.id),
      ['INC-2']
    )
    assert.deepEqual(
      res.data.resolvedSinceLastBriefing.map((r: any) => [r.id, r.resolvedBy, r.detail]),
      [['INC-1', 'answer', 'restored from backup']]
    )
    assert.ok(res.data.reconciledAt > 0)
    assert.equal(res.data.projectSummary[1], blockerCountLine(1, 1))
    assert.equal(res.data.projectSummary.filter((l: string) => /^There /.test(l)).length, 1)
    assert.match(res.data.projectSummary.join('\n'), /Top items on hold or blocked: Title INC-2\./)

    const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    assert.deepEqual(onDisk, res.data)
    assert.deepEqual(
      fs.readdirSync(paths.briefingsDir).filter((f: string) => f.endsWith('.tmp')),
      []
    )

    const again = await reconcileMentatFile('alpha', paths)
    assert.equal(again.changed, false)
  })

  it('drops answered decisions and recounts to the no-blockers line when everything is resolved', async () => {
    const paths = makePaths()
    writeLedger(paths, [ledgerLine('block', ['INC-1'], 'db down'), ledgerLine('answer', ['INC-1', 'D1'], 'go with A')])
    writeDrafts(paths, ['D1'])
    staleMentat(paths, ['INC-1'], ['D1'])
    const res = await reconcileMentatFile('alpha', paths)
    assert.deepEqual(res.data.blockers, [])
    assert.deepEqual(res.data.decisions, [])
    assert.deepEqual(
      res.data.resolvedSinceLastBriefing.map((r: any) => r.id).sort(),
      ['D1', 'INC-1']
    )
    assert.equal(res.data.projectSummary[1], blockerCountLine(0, 0))
    assert.ok(!res.data.projectSummary.some((l: string) => /^Top items on hold/.test(l)))
  })

  it('adds a blocker logged after the briefing was written', async () => {
    const paths = makePaths()
    writeLedger(paths, [ledgerLine('block', ['INC-3'], 'disk full')])
    staleMentat(paths, [])
    const res = await reconcileMentatFile('alpha', paths)
    assert.deepEqual(
      res.data.blockers.map((b: any) => [b.id, b.detail]),
      [['INC-3', 'disk full']]
    )
    assert.equal(res.data.projectSummary[1], blockerCountLine(1, 0))
  })

  it('removes an id from the resolved list when it is blocked again', async () => {
    const paths = makePaths()
    writeLedger(paths, [ledgerLine('block', ['INC-1'], 'db down'), ledgerLine('answer', ['INC-1'], 'restored')])
    staleMentat(paths, ['INC-1'])
    await reconcileMentatFile('alpha', paths)
    fs.appendFileSync(paths.ledgerPath, ledgerLine('block', ['INC-1'], 'db down again') + '\n')
    const res = await reconcileMentatFile('alpha', paths)
    assert.deepEqual(res.data.blockers.map((b: any) => b.id), ['INC-1'])
    assert.deepEqual(res.data.resolvedSinceLastBriefing, [])
  })

  it('fails closed on a corrupt ledger and leaves the file untouched', async () => {
    const paths = makePaths()
    fs.writeFileSync(paths.ledgerPath, '{not json\n', 'utf8')
    const filePath = staleMentat(paths, ['INC-1'])
    const before = fs.readFileSync(filePath, 'utf8')
    await assert.rejects(() => reconcileMentatFile('alpha', paths), /Corrupt ledger/)
    assert.equal(fs.readFileSync(filePath, 'utf8'), before)
  })
})

describe('reconciling agent-reported blockers and briefs', () => {
  function withAgentItem(paths: SupervisorPaths): string {
    const filePath = staleMentat(paths, [], ['D1'])
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    data.blockers = [
      {
        id: 'agent-term_a',
        kind: 'agent',
        title: 'Calibrate perf budget',
        briefStatus: 'missing',
        agent: { handle: 'term_a', host: 'local', label: 'worker', state: 'blocked', message: 'Blocked on the owner.' }
      }
    ]
    data.decisions = [{ id: 'D1', kind: 'decision', briefStatus: 'complete', question: 'Decide D1?', summary: 'kept' }]
    fs.writeFileSync(filePath, JSON.stringify(data), 'utf8')
    return filePath
  }

  it('keeps an agent item while the agent still reports a blocker, and keeps brief fields', async () => {
    const paths = makePaths()
    writeLedger(paths, [])
    writeDrafts(paths, ['D1'])
    withAgentItem(paths)
    const res = await reconcileMentatFile('alpha', paths, new Set(['term_a']))
    assert.deepEqual(res.data.blockers.map((b: any) => b.id), ['agent-term_a'])
    assert.deepEqual(res.data.resolvedSinceLastBriefing ?? [], [])
    assert.equal(res.data.decisions[0].summary, 'kept')
  })

  it('does not list a brief again as a decision when it is already shown as a blocker', async () => {
    const paths = makePaths()
    writeLedger(paths, [])
    writeDrafts(paths, ['D1', 'TFS-PERF'])
    const filePath = withAgentItem(paths)
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    data.blockers[0].id = 'TFS-PERF'
    fs.writeFileSync(filePath, JSON.stringify(data), 'utf8')
    const res = await reconcileMentatFile('alpha', paths, new Set(['term_a']))
    assert.deepEqual(res.data.blockers.map((b: any) => b.id), ['TFS-PERF'])
    assert.deepEqual(res.data.decisions.map((d: any) => d.id), ['D1'])
  })

  it('keeps agent items when the caller does not know agent state', async () => {
    const paths = makePaths()
    writeLedger(paths, [])
    writeDrafts(paths, ['D1'])
    withAgentItem(paths)
    const res = await reconcileMentatFile('alpha', paths)
    assert.deepEqual(res.data.blockers.map((b: any) => b.id), ['agent-term_a'])
  })

  it('drops an agent item once the agent no longer reports a blocker', async () => {
    const paths = makePaths()
    writeLedger(paths, [])
    writeDrafts(paths, ['D1'])
    withAgentItem(paths)
    const res = await reconcileMentatFile('alpha', paths, new Set())
    assert.deepEqual(res.data.blockers, [])
    assert.deepEqual(
      res.data.resolvedSinceLastBriefing.map((r: any) => [r.id, r.resolvedBy, r.detail]),
      [['agent-term_a', 'no-longer-reported', 'The agent no longer reports a blocker']]
    )
    assert.equal(res.data.projectSummary[1], blockerCountLine(0, 1))
  })
})

describe('editor reconciliation wiring', () => {
  async function mount(paths: SupervisorPaths) {
    const host = mockHost({ settings: { supervisorTerminal: 'term_sup', clockEnabled: false } })
    const mockCli = async () => ({ projects: [], agents: [], terminals: [], messages: [], runs: [], workers: [], gates: [], automations: [] })
    return mountWorker(
      {
        default: (orca) => activate(orca, { paths, cli: mockCli, probeLock: async () => false, disableTimers: true }),
        deactivate
      },
      { host }
    )
  }

  it('reconciles the stale file on open via supervisor.reconcileBriefing', async () => {
    const paths = makePaths()
    writeLedger(paths, [ledgerLine('block', ['INC-1'], 'db down'), ledgerLine('answer', ['INC-1'], 'restored')])
    const filePath = staleMentat(paths, ['INC-1'])
    const w = await mount(paths)
    const res: any = await w.request('supervisor.reconcileBriefing', { project: 'alpha' })
    assert.equal(res.ok, true)
    assert.equal(res.changed, true)
    assert.deepEqual(res.data.blockers, [])
    assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')).blockers, [])
    assert.equal(reconcileBanner(res, null), null)
    await w.deactivate()
  })

  it('reports a failed reconciliation with its reason so the editor shows a banner', async () => {
    const paths = makePaths()
    fs.writeFileSync(paths.ledgerPath, '{not json\n', 'utf8')
    staleMentat(paths, ['INC-1'])
    const w = await mount(paths)
    const res: any = await w.request('supervisor.reconcileBriefing', { project: 'alpha' })
    assert.equal(res.ok, false)
    assert.match(res.reason, /Corrupt ledger/)
    assert.equal(res.data, undefined)
    const banner = reconcileBanner(res, null)
    assert.ok(banner)
    assert.match(banner?.text || '', /^Not reconciled: .*Corrupt ledger/)
    assert.match(reconcileBanner(null, new Error('worker unavailable'))?.text || '', /^Not reconciled: worker unavailable/)
    await w.deactivate()
  })
})

describe('reconcile keeps earlier-answer hints in step with the decisions', () => {
  it('drops the hint of a decision that is no longer pending', () => {
    const prev = {
      project: 'alpha',
      blockers: [],
      decisions: [{ id: 'D1' }, { id: 'D2' }],
      priorAnswers: [
        { id: 'D1', answeredId: 'OLD' },
        { id: 'D2', answeredId: 'OLD' }
      ]
    }
    const sources = { events: [], ticketIndex: {}, ticketIndexUpdatedAt: 0, drafts: [{ id: 'D2' }] as any, now: 5 }
    const { payload, changed } = reconcilePayload(prev as any, sources)
    assert.equal(changed, true)
    assert.deepEqual((payload.priorAnswers || []).map((p) => p.id), ['D2'])
  })
})
