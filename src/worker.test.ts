import { launchArgs, launchNote, readSelection, saveSelection } from './launch'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { mockHost, mountWorker } from 'orca/testing'
import { collectOrcaMindMap, normalizeAgentState } from './orca-collector'
import { DEFAULT_SELF_REVIEW_INSTRUCTIONS, DEFAULT_SUPERVISOR_PROMPT } from './default-supervisor'
import type { PluginSettings } from './protocol'
import {
  acquireClockLock,
  createCustomPromptVersion,
  defaultPaths,
  executeSupervisorTick,
  getBriefingStatuses,
  getPlanCoverage,
  probeClockLock,
  readClockState,
  readCount,
  readLedger,
  recordBriefingAction,
  refreshOpenProjectIndex,
  releaseClockLock,
  runSupervisorPrecheck,
  switchPromptVersion,
  updateOpenProjectTicketsOnAnswer,
  type SupervisorPaths
} from './supervisor-state'
import activate, { deactivate } from './worker'

const tempDirs: string[] = []

function makeTempPaths(): SupervisorPaths {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-sup-test-'))
  tempDirs.push(dir)
  const paths = defaultPaths(dir)
  fs.mkdirSync(paths.briefingsDir, { recursive: true })
  fs.mkdirSync(path.join(paths.plansDir, 'decisions'), { recursive: true })
  fs.mkdirSync(path.join(paths.plansDir, 'audits'), { recursive: true })
  fs.mkdirSync(paths.promptDir, { recursive: true })
  fs.mkdirSync(path.dirname(paths.backlogReportPath), { recursive: true })
  fs.writeFileSync(path.join(paths.plansDir, 'projects'), 'alpha beta itmc\n', 'utf8')
  fs.writeFileSync(path.join(paths.plansDir, 'alpha.md'), '# Alpha Plan\nOP-101\n', 'utf8')
  fs.writeFileSync(paths.backlogReportPath, '# Backlog\n', 'utf8')
  fs.writeFileSync(paths.promptFile, 'Check {cycle} write to {completed_path}', 'utf8')
  return paths
}

const TEST_SETTINGS: PluginSettings = {
  supervisorTerminal: 'term_sup',
  automationId: 'auto_1',
  clockEnabled: false,
  intervalSeconds: 600,
  includePairedHosts: false,
  refreshSeconds: 15,
  excludedProjects: 'itmc'
}

afterEach(() => {
  deactivate()
  while (tempDirs.length) {
    const d = tempDirs.pop()!
    fs.rmSync(d, { recursive: true, force: true })
  }
})

describe('supervisor-state', () => {
  it('fails closed on corrupt count and ledger files', () => {
    const paths = makeTempPaths()
    fs.writeFileSync(paths.completedPath, 'corrupt', 'utf8')
    assert.throws(() => readCount(paths.completedPath))

    fs.writeFileSync(paths.ledgerPath, '{"kind":"sent"}\nnot-json\n', 'utf8')
    assert.throws(() => readLedger(paths), /Corrupt ledger/)
  })

  it('enforces real flock on clock.lock', async () => {
    const paths = makeTempPaths()
    assert.equal(await probeClockLock(paths), false)
    const holder = await acquireClockLock(paths)
    try {
      assert.equal(await probeClockLock(paths), true)
      await assert.rejects(() => acquireClockLock(paths), /already held/)
    } finally {
      releaseClockLock(holder)
    }
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(await probeClockLock(paths), false)
  })

  it('enforces self-review 30s grace period before /compact and precheck', async () => {
    const paths = makeTempPaths()
    fs.writeFileSync(paths.completedPath, '6\n', 'utf8')
    fs.writeFileSync(paths.requestedPath, '6\n', 'utf8')

    const mockCli = async (args: string[]) => {
      if (args[0] === 'automations' && args[1] === 'runs') return { runs: [] }
      if (args[0] === 'terminal' && args[1] === 'list') {
        return { terminals: [{ handle: 'term_sup', tabId: 't1', leafId: 'l1', connected: true, writable: true }] }
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        return { agents: [{ paneKey: 't1:l1', state: 'done', title: 'Supervisor' }] }
      }
      return { messageId: 'msg_1' }
    }

    const r1 = await executeSupervisorTick(TEST_SETTINGS, 'auto', { paths, cli: mockCli, nowMs: 100_000, skipLockCheck: true })
    assert.equal(r1.action, 'self-review')

    const r2 = await executeSupervisorTick(TEST_SETTINGS, 'auto', {
      paths,
      cli: mockCli,
      lastReviewSentAtMs: 100_000,
      nowMs: 110_000,
      skipLockCheck: true
    })
    assert.equal(r2.action, 'skipped')

    const r3 = await executeSupervisorTick(TEST_SETTINGS, 'auto', {
      paths,
      cli: mockCli,
      lastReviewSentAtMs: 100_000,
      nowMs: 135_000,
      skipLockCheck: true
    })
    assert.equal(r3.action, 'compact')
  })

  it('validates briefing drafts, U+2028 escaping, and block deduplication', async () => {
    const paths = makeTempPaths()
    fs.writeFileSync(
      path.join(paths.plansDir, 'decisions/alpha.json'),
      JSON.stringify([
        {
          id: 'D1',
          tasks: ['T1'],
          evidence: 'ev',
          question: 'q?',
          options: ['A', 'B'],
          recommendation: 'A',
          impact: 'low',
          parallel: 'yes'
        }
      ])
    )
    const r = await recordBriefingAction(
      { cmd: 'sent', project: 'alpha', ids: ['D1'], detail: 'Line\u2028break' },
      paths
    )
    assert.equal(r.event.kind, 'sent')
    const raw = fs.readFileSync(paths.ledgerPath, 'utf8')
    assert.ok(raw.includes('\\u2028'))
    assert.ok(!raw.includes('\u2028'))

    await assert.rejects(
      () => recordBriefingAction({ cmd: 'sent', project: 'alpha', ids: ['D1'], detail: 'again' }, paths),
      /cooldown/i
    )

    await recordBriefingAction({ cmd: 'block', project: 'alpha', ids: ['INC-1'], detail: 'blocked' }, paths)
    await recordBriefingAction({ cmd: 'answer', project: 'alpha', ids: ['INC-1'], detail: 'resolved' }, paths)
    await assert.rejects(
      () => recordBriefingAction({ cmd: 'block', project: 'alpha', ids: ['INC-1'], detail: 'again' }, paths),
      /already logged/
    )
  })

  it('computes plan coverage with exclusions', () => {
    const paths = makeTempPaths()
    fs.writeFileSync(
      paths.openprojectIndexPath,
      JSON.stringify({
        '101': ['alpha', 'Subj', 'New', null, '2026-12-14'],
        '102': ['beta', 'Unmapped', 'New', null, '2026-12-14']
      })
    )
    const pc = getPlanCoverage('itmc', paths)
    assert.equal(pc.mappedOpenProject, 1)
    assert.equal(pc.totalOpenProject, 2)
    assert.deepEqual(pc.unmappedByScope.beta, ['102'])
    assert.deepEqual(pc.awaitingPlans, ['beta'])
  })
})

describe('orca-collector', () => {
  it('classifies done before WAIT_RE and resolves full inbox + worker nesting', async () => {
    assert.equal(normalizeAgentState('done', 'waiting for your approval'), 'done')
    assert.equal(normalizeAgentState('working', 'waiting for your approval'), 'waiting')

    const mockCli = async (args: string[]) => {
      if (args[0] === 'project') {
        return {
          projects: [
            { id: 'p1', displayName: 'Alpha', kind: 'git', sourceRepoIds: ['r1'] },
            { id: 'p2', displayName: 'Alpha', kind: 'git', sourceRepoIds: ['r2'] },
            { id: 'f1', displayName: '~', kind: 'folder', sourceRepoIds: ['rf'] }
          ]
        }
      }
      if (args[0] === 'terminal') {
        return {
          terminals: [
            { handle: 'term_lead', tabId: 't1', leafId: 'l1', branch: 'main', connected: true, writable: true },
            { handle: 'term_child', tabId: 't2', leafId: 'l2', branch: 'feat', connected: true, writable: true }
          ]
        }
      }
      if (args[0] === 'agent') {
        return {
          agents: [
            { orcaSessionId: 's1', agent: 'codex', state: 'working', worktreeId: 'r1::/a', paneKey: 't1:l1', title: 'Lead' },
            {
              orcaSessionId: 's2',
              agent: 'claude',
              state: 'done',
              worktreeId: 'r1::/a2',
              paneKey: 't2:l2',
              title: 'Child',
              lastAssistantMessage: 'waiting for your approval'
            },
            { orcaSessionId: 's3', agent: 'codex', state: 'done', worktreeId: 'rf::~', paneKey: 't3:l3', title: 'Folder' },
            { orcaSessionId: 's4', agent: 'codex', state: 'working', worktreeId: 'rx::/unmapped', paneKey: 't4:l4', title: 'Unmapped' }
          ]
        }
      }
      if (args[1] === 'worker-list') {
        return { workers: [{ dispatchId: 'ctx_1', terminal: 'term_child', coordinatedFrom: 'term_lead' }] }
      }
      if (args[1] === 'inbox') {
        return {
          messages: [
            {
              id: 'm1',
              from_handle: 'term_lead',
              to_handle: 'dispatch:ctx_1',
              type: 'dispatch',
              subject: 'Do task',
              created_at: '2026-12-14T18:00:00Z'
            }
          ]
        }
      }
      return { runs: [], gates: [], automations: [] }
    }

    const res = await collectOrcaMindMap(TEST_SETTINGS, [], 5, mockCli)
    assert.equal(res.coverage.length, 2)
    assert.equal(res.ignoredFolderAgents, 1)
    assert.equal(res.unmappedAgents.length, 1)
    const child = Object.values(res.nodes).find((n) => n.terminalHandle === 'term_child')
    const lead = Object.values(res.nodes).find((n) => n.terminalHandle === 'term_lead')
    assert.equal(child?.parentId, lead?.id)
    assert.equal(child?.state, 'done')
    assert.ok(res.relationships.some((r) => r.fromId === lead?.id && r.toId === child?.id))
  })
})

describe('worker integration', () => {
  it('mounts cleanly with zero host refusals and handles requests', async () => {
    const paths = makeTempPaths()
    const host = mockHost({
      settings: { supervisorTerminal: 'term_sup', clockEnabled: false }
    })
    const mockCli = async () => ({ projects: [], agents: [], terminals: [], messages: [], runs: [], workers: [], gates: [], automations: [] })

    const w = await mountWorker(
      {
        default: (orca) => activate(orca, { paths, cli: mockCli, probeLock: async () => false, disableTimers: true }),
        deactivate
      },
      { host }
    )
    const snap: any = await w.request('supervisor.snapshot')
    assert.equal(snap.rootId, 'supervisor:main')
    assert.equal(snap.clock.completed, 0)
    assert.ok(snap.hourlySummary && snap.hourlySummary.lastHour && snap.hourlySummary.nextHour)
    assert.deepEqual(host.refusals, [])
    await w.deactivate()
  })

  it('sends every UI-facing worker and client error to errors.jsonl, once while it persists', async () => {
    const paths = makeTempPaths()
    fs.writeFileSync(path.join(paths.plansDir, 'decisions', 'alpha.json'), '{not json', 'utf8')
    fs.writeFileSync(paths.pausedPath, '{broken', 'utf8')
    const host = mockHost({ settings: { supervisorTerminal: 'term_sup', clockEnabled: false } })
    const mockCli = async (args: string[]) => {
      if (args[0] === 'agent' && args[1] === 'list') throw new Error('agent list timed out')
      if (args[0] === 'terminal' && args[1] === 'list') return { terminals: [], truncated: true }
      return { projects: [], agents: [], terminals: [], messages: [], runs: [], workers: [], gates: [], automations: [] }
    }
    const w = await mountWorker(
      {
        default: (orca) => activate(orca, { paths, cli: mockCli, probeLock: async () => false, disableTimers: true }),
        deactivate
      },
      { host }
    )
    const snap: any = await w.request('supervisor.snapshot')
    await w.request('supervisor.refresh')
    await w.request('mentat.logClientError', { source: 'panel:open-project', message: 'Could not open project editor: no workspace' })
    await w.deactivate()

    const file = path.join(paths.stateDir, 'errors.jsonl')
    const entries = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const text = entries.map((e) => `${e.source} ${e.message}`)
    for (const e of snap.errors) assert.ok(text.includes(`snapshot ${e}`), `snapshot error not logged: ${e}`)
    assert.ok(snap.errors.some((e: string) => /agent list/.test(e)), 'collector CLI failure is a snapshot error')
    assert.ok(snap.errors.some((e: string) => /truncated/.test(e)), 'truncated snapshot is a snapshot error')
    assert.ok(snap.errors.some((e: string) => /Corrupt paused\.json/.test(e)), 'corrupt paused.json is a snapshot error')
    const alpha = snap.briefings.find((b: any) => b.project === 'alpha')
    assert.ok(alpha?.error, 'alpha has a briefing error')
    assert.ok(text.includes(`briefing:alpha ${alpha.error}`))
    assert.ok(text.includes('client:panel:open-project Could not open project editor: no workspace'))
    assert.equal(new Set(text).size, text.length, 'a persisting error is logged once, not on every refresh')
  })

  it('opens the blocker editor tab and shows its workspace so the pane comes into view', async () => {
    const paths = makeTempPaths()
    const host = mockHost({
      settings: { supervisorTerminal: 'term_sup', clockEnabled: false },
      results: { 'editor.open': { opened: true }, 'workspace.open': { opened: true } }
    })
    const repoDir = path.join(paths.home, 'src', 'demo-proj')
    fs.mkdirSync(path.join(repoDir, '.git', 'info'), { recursive: true })
    const mockCli = async (args: string[]) => {
      if (args[0] === 'project' && args[1] === 'list') {
        return { projects: [{ id: 'github:o/demo', displayName: 'demo-proj', kind: 'git', sourceRepoIds: ['repo_1'] }] }
      }
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { worktrees: [{ id: `repo_1::${repoDir}`, repoId: 'repo_1', projectId: 'github:o/demo', isMainWorktree: true, hostId: 'local', path: repoDir }] }
      }
      return { agents: [], terminals: [], messages: [], runs: [], workers: [], gates: [], automations: [] }
    }
    const w = await mountWorker(
      {
        default: (orca) => activate(orca, { paths, cli: mockCli, probeLock: async () => false, disableTimers: true }),
        deactivate
      },
      { host }
    )
    const res: any = await w.request('supervisor.openBlockerEditor', { project: 'demo-proj', open: true })
    assert.equal(res.ok, true)
    assert.equal(res.path, path.join(repoDir, '.mentat', 'demo-proj.mentat'))
    assert.ok(fs.existsSync(res.path))
    assert.match(fs.readFileSync(path.join(repoDir, '.git', 'info', 'exclude'), 'utf8'), /^\/\.mentat\/$/m)
    assert.deepEqual(host.callsOf('editor.open')[0], { workspaceId: `repo_1::${repoDir}`, path: path.join('.mentat', 'demo-proj.mentat') })
    const order = host.calls.map((c) => c.method).filter((m) => m === 'editor.open' || m === 'workspace.open')
    assert.deepEqual(order, ['editor.open', 'workspace.open'])
    const editorCall = host.callsOf('editor.open')[0] as { workspaceId: string }
    const wsCall = host.callsOf('workspace.open')[0] as { workspaceId: string }
    assert.equal(wsCall.workspaceId, editorCall.workspaceId)
    assert.deepEqual(host.refusals, [])
    await w.deactivate()
  })

  it('explains, instead of guessing a workspace, when no Orca workspace contains the briefing', async () => {
    const paths = makeTempPaths()
    const host = mockHost({ settings: { supervisorTerminal: 'term_sup', clockEnabled: false } })
    const mockCli = async () => ({ projects: [], agents: [], terminals: [], messages: [], runs: [], workers: [], gates: [], automations: [], worktrees: [] })
    const w = await mountWorker(
      {
        default: (orca) => activate(orca, { paths, cli: mockCli, probeLock: async () => false, disableTimers: true }),
        deactivate
      },
      { host }
    )
    await assert.rejects(
      () => w.request('supervisor.openBlockerEditor', { project: 'demo-proj', open: true }),
      /no Orca workspace on this machine contains it: add demo-proj's repository to Orca/
    )
    assert.deepEqual(host.callsOf('editor.open'), [])
    await w.deactivate()
  })

  it('lists prompt versions without .txt, switches symlink atomically, and handles setPromptVersion', async () => {
    const paths = makeTempPaths()
    fs.rmSync(paths.promptFile, { force: true })
    fs.writeFileSync(path.join(paths.promptDir, 'supervisor-prompt-v1.txt'), 'Prompt v1', 'utf8')
    fs.writeFileSync(path.join(paths.promptDir, 'supervisor-prompt-v2.txt'), 'Prompt v2', 'utf8')
    fs.writeFileSync(path.join(paths.promptDir, 'supervisor-prompt-v10.txt'), 'Prompt v10', 'utf8')
    fs.writeFileSync(path.join(paths.promptDir, 'supervisor-prompt-v2.txt.tmp.1'), 'Ignore tmp', 'utf8')
    fs.symlinkSync('supervisor-prompt-v2.txt', paths.promptFile)

    const clock = readClockState(
      TEST_SETTINGS,
      {
        builtInClockRunning: false,
        externalLockActive: false,
        activeSupervisors: [],
        terminalConnected: false,
        terminalWritable: false,
        supervisorAgentState: 'done',
        lastTickAt: null,
        lastTickMessage: 'Ready',
        automationEnabled: false,
        automationLastRunAt: null
      },
      paths
    )
    assert.equal(clock.activePromptVersion, 'supervisor-prompt-v2')
    assert.equal(clock.activePromptText, 'Prompt v2')
    assert.deepEqual(
      clock.promptVersions.map((v) => v.label),
      ['supervisor-prompt-v10', 'supervisor-prompt-v2', 'supervisor-prompt-v1', 'supervisor-prompt-default (built-in)']
    )

    assert.equal(switchPromptVersion('supervisor-prompt-v1', paths), 'supervisor-prompt-v1')
    assert.equal(fs.readlinkSync(paths.promptFile), 'supervisor-prompt-v1.txt')
    assert.equal(switchPromptVersion('__builtin__', paths), 'supervisor-prompt-default (built-in)')
    assert.equal(fs.existsSync(paths.promptFile), false)
    assert.equal(switchPromptVersion('supervisor-prompt-v1', paths), 'supervisor-prompt-v1')
    assert.throws(() => switchPromptVersion('../evil', paths), /Invalid prompt version/)
    assert.throws(() => switchPromptVersion('missing-v99', paths), /not found/)

    const host = mockHost({ settings: { supervisorTerminal: 'term_sup', clockEnabled: false } })
    const mockCli = async () => ({ projects: [], agents: [], terminals: [], messages: [], runs: [], workers: [], gates: [], automations: [] })
    const w = await mountWorker(
      {
        default: (orca) => activate(orca, { paths, cli: mockCli, probeLock: async () => false, disableTimers: true }),
        deactivate
      },
      { host }
    )
    const snap: any = await w.request('supervisor.setPromptVersion', { version: 'supervisor-prompt-v10.txt' })
    assert.equal(snap.clock.activePromptVersion, 'supervisor-prompt-v10')
    assert.equal(snap.clock.activePromptText, 'Prompt v10')
    await w.deactivate()
  })

  it('creates custom prompt versions atomically and rejects blank text', () => {
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-sup-custom-prompt-'))
    tempDirs.push(emptyHome)
    const paths = defaultPaths(emptyHome)

    assert.throws(() => createCustomPromptVersion('   \n\t  ', paths), /cannot be empty/i)

    // Empty dir -> supervisor-prompt-v1
    assert.equal(createCustomPromptVersion('Custom prompt 1 {cycle} {completed_path}', paths), 'supervisor-prompt-v1')
    assert.equal(fs.readlinkSync(paths.promptFile), 'supervisor-prompt-v1.txt')
    assert.equal(
      fs.readFileSync(path.join(paths.promptDir, 'supervisor-prompt-v1.txt'), 'utf8').trim(),
      'Custom prompt 1 {cycle} {completed_path}'
    )

    // Existing v4 -> supervisor-prompt-v5
    fs.writeFileSync(path.join(paths.promptDir, 'supervisor-prompt-v4.txt'), 'Prompt v4', 'utf8')
    assert.equal(createCustomPromptVersion('Custom prompt 5 {cycle} {completed_path}', paths), 'supervisor-prompt-v5')
    assert.equal(fs.readlinkSync(paths.promptFile), 'supervisor-prompt-v5.txt')
    assert.equal(
      fs.readFileSync(path.join(paths.promptDir, 'supervisor-prompt-v5.txt'), 'utf8').trim(),
      'Custom prompt 5 {cycle} {completed_path}'
    )
  })

  it('boots, passes precheck, runs tick with inline default prompt, and lists built-in in empty $HOME', async () => {
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-sup-empty-'))
    tempDirs.push(emptyHome)
    const paths = defaultPaths(emptyHome)

    // No prompts/, no reports/, no backlog.md
    assert.equal(fs.existsSync(paths.promptDir), false)
    assert.equal(fs.existsSync(paths.plansDir), false)
    assert.equal(fs.existsSync(paths.backlogReportPath), false)

    // getBriefingStatuses returns [] gracefully when plans/projects is missing
    assert.deepEqual(getBriefingStatuses(undefined, paths), [])

    const sentPayloads: Array<{ args: string[]; stdin?: string }> = []
    const mockCli = async (args: string[], options?: { stdin?: string }) => {
      if (args[0] === 'automations' && args[1] === 'runs') return { runs: [] }
      if (args[0] === 'terminal' && args[1] === 'list') {
        return { terminals: [{ handle: 'term_sup', tabId: 't1', leafId: 'l1', connected: true, writable: true }] }
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        return { agents: [{ paneKey: 't1:l1', state: 'done', title: 'Supervisor' }] }
      }
      if (args[0] === 'orchestration' && args[1] === 'send') {
        sentPayloads.push({ args, stdin: options?.stdin })
        return { messageId: 'msg_builtin_1' }
      }
      return { projects: [], agents: [], terminals: [], messages: [], runs: [], workers: [], gates: [], automations: [] }
    }

    const precheck = await runSupervisorPrecheck(TEST_SETTINGS, paths, mockCli)
    assert.equal(precheck.ok, true)

    const clock = readClockState(
      TEST_SETTINGS,
      {
        builtInClockRunning: false,
        externalLockActive: false,
        activeSupervisors: [],
        terminalConnected: true,
        terminalWritable: true,
        supervisorAgentState: 'done',
        lastTickAt: null,
        lastTickMessage: 'Ready',
        automationEnabled: false,
        automationLastRunAt: null
      },
      paths
    )
    assert.equal(clock.activePromptVersion, 'supervisor-prompt-default (built-in)')
    assert.equal(clock.activePromptText, DEFAULT_SUPERVISOR_PROMPT.trim())
    assert.deepEqual(
      clock.promptVersions.map((v) => ({ name: v.name, label: v.label })),
      [{ name: '__builtin__', label: 'supervisor-prompt-default (built-in)' }]
    )

    const tickRes = await executeSupervisorTick(TEST_SETTINGS, 'auto', {
      paths,
      cli: mockCli,
      nowMs: 100_000,
      skipLockCheck: true
    })
    assert.equal(tickRes.action, 'tick')
    assert.equal(sentPayloads.length, 1)
    assert.ok(sentPayloads[0].stdin?.includes('Scheduled backlog check #1.'))
    assert.ok(sentPayloads[0].stdin?.includes(paths.completedPath))

    const reviewRes = await executeSupervisorTick(TEST_SETTINGS, 'self-review', {
      paths,
      cli: mockCli,
      nowMs: 200_000,
      skipLockCheck: true
    })
    assert.equal(reviewRes.action, 'self-review')
    assert.equal(sentPayloads.length, 2)
    assert.ok(sentPayloads[1].stdin?.includes(DEFAULT_SELF_REVIEW_INSTRUCTIONS.slice(0, 40)))
    assert.ok(!sentPayloads[1].stdin?.includes('~/reports/orca-backlog.md'))

    const host = mockHost({ settings: { supervisorTerminal: 'term_sup', clockEnabled: false } })
    const w = await mountWorker(
      {
        default: (orca) => activate(orca, { paths, cli: mockCli, probeLock: async () => false, disableTimers: true }),
        deactivate
      },
      { host }
    )
    const snap: any = await w.request('supervisor.snapshot')
    assert.equal(snap.clock.activePromptVersion, 'supervisor-prompt-default (built-in)')
    assert.deepEqual(host.refusals, [])
    await w.deactivate()
  })
})

describe('Mentat launch settings', () => {
  let preferred = 'alpha'
  const cli = async (args: string[]) => args[1] === 'installed'
    ? { agents: ['alpha', 'beta'].map(id => ({ id, default: id === preferred })) }
    : { models: [{ id: args[3] + '/one', efforts: [{ value: 'high' }] }] }

  it('follows changing Orca defaults without pinning a model or effort', async () => {
    const paths = makeTempPaths()
    const selection = readSelection(paths)
    assert.deepEqual(await launchArgs(cli, selection), ['--agent', 'alpha'])
    preferred = 'beta'
    assert.deepEqual(await launchArgs(cli, selection), ['--agent', 'beta'])
    preferred = 'alpha'
    assert.match(launchNote(paths), /default ID/)
  })

  it('persists validated launch flags and supports resetting to Default', async () => {
    const paths = makeTempPaths()
    const selection = { agent: 'beta', model: 'beta/one', effort: 'high' }
    await saveSelection(paths, cli, selection)
    const flags = ['--agent', 'beta', '--model', 'beta/one', '--effort', 'high']
    assert.deepEqual(await launchArgs(cli, readSelection(paths)), flags)
    assert.ok(launchNote(paths).includes(flags.join(' ')))
    for (const change of [{ agent: 'alpha' }, { effort: 'unknown' }, { model: '' }, { model: 'one;exit' }]) {
      await assert.rejects(saveSelection(paths, cli, { ...selection, ...change }))
      assert.deepEqual(readSelection(paths), selection)
    }
    await saveSelection(paths, cli, { agent: '', model: '', effort: '' })
    assert.deepEqual(await launchArgs(cli, readSelection(paths)), ['--agent', 'alpha'])
  })
})

describe('Jira and Linear integration', () => {
  it('refreshes assigned Jira/Linear tickets without OpenProject, surfaces blockers, and updates on answer', async () => {
    const paths = makeTempPaths()
    // Ensure OpenProject script does not exist in temp home
    assert.equal(fs.existsSync(paths.opScriptPath), false)
    fs.writeFileSync(path.join(paths.plansDir, 'alpha.md'), '# Alpha\nTracks ALPHA-1 and LIN-9\n', 'utf8')

    const calls: string[][] = []
    const mockCli = async (args: string[]) => {
      calls.push(args)
      if (args[0] === 'jira' && args[1] === 'connection') return { connected: true }
      if (args[0] === 'jira' && args[1] === 'list') {
        assert.ok(args.includes('--filter') && args.includes('assigned'))
        return {
          issues: [
            {
              key: 'ALPHA-1',
              summary: 'Fix auth token refresh',
              status: { name: 'On hold' },
              project: { key: 'ALPHA', name: 'alpha' },
              assignee: { displayName: 'Test User' },
              updated: '2026-12-14T22:00:00Z',
              url: 'https://example.atlassian.net/browse/ALPHA-1'
            }
          ]
        }
      }
      if (args[0] === 'linear' && args[1] === 'team') return { teams: [{ id: 't1', key: 'LIN' }] }
      if (args[0] === 'linear' && args[1] === 'list') {
        assert.ok(args.includes('--filter') && args.includes('assigned'))
        return {
          issues: [
            {
              identifier: 'LIN-9',
              title: 'Add webhook retry backoff',
              state: { name: 'Blocked' },
              project: { name: 'alpha' },
              team: { key: 'LIN' },
              assignee: { name: 'Test User' },
              updatedAt: '2026-12-14T22:05:00Z',
              url: 'https://linear.app/test/issue/LIN-9'
            }
          ]
        }
      }
      return {}
    }

    const res = await refreshOpenProjectIndex(paths, mockCli)
    assert.equal(res.count, 2)

    const briefings = getBriefingStatuses(undefined, paths)
    const alpha = briefings.find((b) => b.project === 'alpha')
    assert.ok(alpha)
    assert.deepEqual(alpha.activeBlockers.sort(), ['ALPHA-1', 'LIN-9'])

    const pc = getPlanCoverage(undefined, paths)
    assert.equal(pc.totalOpenProject, 2)
    assert.equal(pc.mappedOpenProject, 2)

    const updated = await updateOpenProjectTicketsOnAnswer(['ALPHA-1', 'LIN-9'], 'Proceed with fix', paths, mockCli)
    assert.deepEqual(updated, ['ALPHA-1->commented', 'LIN-9->commented'])
    assert.ok(calls.some((c) => c[0] === 'jira' && c[1] === 'comment' && c[3] === 'ALPHA-1'))
    assert.ok(calls.some((c) => c[0] === 'linear' && c[1] === 'comment' && c[3] === 'LIN-9'))
  })
})

describe('Supervisor auto-launch', () => {
  it('launches a new supervisor agent in the selected project (or ~ when unset)', async () => {
    const paths = makeTempPaths()
    const launchedCalls: string[][] = []
    const mockCli = async (args: string[]) => {
      if (args[0] === 'project' && args[1] === 'list') {
        return { projects: [{ id: 'proj_1', displayName: 'alpha', kind: 'git', sourceRepoIds: ['repo_1'] }] }
      }
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { worktrees: [{ projectId: 'proj_1', repoId: 'repo_1', isMainWorktree: true, path: '/tmp/alpha' }] }
      }
      if (args[0] === 'agent' && args[1] === 'list') return { agents: [] }
      if (args[0] === 'terminal' && args[1] === 'list') return { terminals: [] }
      if (args[0] === 'agent' && args[1] === 'installed') return { agents: [{ id: 'codex', default: true }] }
      if (args[0] === 'agent' && args[1] === 'launch') {
        launchedCalls.push(args)
        return { outcome: { kind: 'terminal', handle: 'term_new_sup' } }
      }
      return {}
    }

    const res = await executeSupervisorTick(
      { ...TEST_SETTINGS, supervisorTerminal: '', automationId: '', supervisorProject: 'alpha' },
      'auto',
      {
        paths,
        cli: mockCli,
        skipLockCheck: true
      }
    )
    assert.equal(res.action, 'tick')
    assert.equal(res.launchedHandle, 'term_new_sup')
    assert.equal(launchedCalls.length, 1)
    assert.ok(launchedCalls[0].includes('path:/tmp/alpha'))
    assert.ok(launchedCalls[0].includes('--agent') && launchedCalls[0].includes('codex'))
    assert.equal(readCount(paths.requestedPath), 1)
  })

  it('skips offline self-review/compact and skips launch when selected project has no worktree', async () => {
    const paths = makeTempPaths()
    const launchedCalls: string[][] = []
    const mockCli = async (args: string[]) => {
      if (args[0] === 'project' && args[1] === 'list') return { projects: [] }
      if (args[0] === 'worktree' && args[1] === 'list') return { worktrees: [] }
      if (args[0] === 'agent' && args[1] === 'list') return { agents: [] }
      if (args[0] === 'terminal' && args[1] === 'list') return { terminals: [] }
      if (args[0] === 'agent' && args[1] === 'launch') {
        launchedCalls.push(args)
        return {}
      }
      return {}
    }

    const sr = await executeSupervisorTick({ ...TEST_SETTINGS, supervisorTerminal: '', automationId: '' }, 'self-review', {
      paths,
      cli: mockCli,
      skipLockCheck: true
    })
    assert.equal(sr.action, 'skipped')
    assert.equal(launchedCalls.length, 0)

    const missingWt = await executeSupervisorTick(
      { ...TEST_SETTINGS, supervisorTerminal: '', automationId: '', supervisorProject: 'missing-proj' },
      'auto',
      { paths, cli: mockCli, skipLockCheck: true }
    )
    assert.equal(missingWt.action, 'skipped')
    assert.equal(launchedCalls.length, 0)
  })
})

describe('Ticket transition safety', () => {
  it('uses --to for Jira/Linear close and does not close on "do not close" or hold', async () => {
    const paths = makeTempPaths()
    fs.mkdirSync(paths.briefingsDir, { recursive: true })
    fs.writeFileSync(
      paths.openprojectIndexPath,
      JSON.stringify({
        'ALPHA-1': ['ALPHA-1', 'Bug', 'In Progress', 'User', '', '', 'jira', 'site-1'],
        'LIN-9': ['LIN-9', 'Task', 'Todo', 'User', '', '', 'linear', 'ws-1']
      })
    )
    const calls: string[][] = []
    const mockCli = async (args: string[]) => {
      calls.push(args)
      return { ok: true }
    }

    const noClose = await updateOpenProjectTicketsOnAnswer(['ALPHA-1'], 'Please do not close this yet', paths, mockCli)
    assert.deepEqual(noClose, ['ALPHA-1->commented'])
    assert.ok(!calls.some((c) => c[1] === 'status'))

    const held = await updateOpenProjectTicketsOnAnswer(['ALPHA-1'], 'Keep on hold', paths, mockCli, 'hold')
    assert.deepEqual(held, [])

    const closed = await updateOpenProjectTicketsOnAnswer(['ALPHA-1', 'LIN-9'], 'Close ticket', paths, mockCli, 'close')
    assert.deepEqual(closed, ['ALPHA-1->Done', 'LIN-9->Done'])
    assert.ok(calls.some((c) => c[0] === 'jira' && c[1] === 'status' && c.includes('--to') && !c.includes('--status')))
    assert.ok(calls.some((c) => c[0] === 'linear' && c[1] === 'status' && c.includes('--to') && !c.includes('--status')))
  })
})

describe('Collector real CLI & state resilience', () => {
  it('matches agents without terminalHandle via paneKey, passes --limit 2000 and --from to gate-list, and strips host suffix', async () => {
    const paths = makeTempPaths()
    const calls: string[][] = []
    const mockCli = async (args: string[]) => {
      calls.push(args)
      if (args[0] === 'project' && args[1] === 'list') {
        return { projects: [{ id: 'p1', name: 'alpha', kind: 'git', sourceRepoIds: ['r1'] }] }
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        return {
          agents: [
            { orcaSessionId: 's_sup', title: 'Orca Backlog Supervisor', paneKey: 'tab0:leaf0', state: 'working', agent: 'claude' },
            { orcaSessionId: 's_a1', title: 'Worker A', paneKey: 'tab1:leaf1', worktreeId: 'r1::/tmp/alpha', state: 'working', agent: 'codex' }
          ]
        }
      }
      if (args[0] === 'terminal' && args[1] === 'list') {
        return {
          terminals: [
            { handle: 'term_sup', tabId: 'tab0', leafId: 'leaf0', connected: true, writable: true },
            { handle: 'term_a1', tabId: 'tab1', leafId: 'leaf1', connected: true, writable: true, worktreePath: '/tmp/alpha' }
          ]
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'inbox') {
        return {
          messages: [
            { id: 'm1', from_handle: 'term_sup', to_handle: 'term_a1 on admin-01', type: 'dispatch', subject: 'Run task', created_at: new Date().toISOString() }
          ]
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'gate-list') {
        return { gates: [] }
      }
      return {}
    }

    const res = await collectOrcaMindMap({ ...TEST_SETTINGS, supervisorTerminal: '', includePairedHosts: false }, [], 1, mockCli)
    assert.equal(res.discoveredSupervisorTerminal, 'term_sup')
    assert.ok(calls.some((c) => c[0] === 'terminal' && c.includes('--limit') && c.includes('2000')))
    assert.ok(calls.some((c) => c[0] === 'orchestration' && c[1] === 'gate-list' && c.includes('--from') && c.includes('term_sup')))
    const agentNode = Object.values(res.nodes).find((n) => n.sessionId === 's_a1')
    assert.ok(agentNode)
    assert.equal(agentNode.worktreePath, '/tmp/alpha')
    assert.ok(res.relationships.some((r) => r.toId === agentNode.id))
  })

  it('handles corrupt mentat-launch.json and rejects custom prompts missing placeholders', () => {
    const paths = makeTempPaths()
    fs.mkdirSync(paths.stateDir, { recursive: true })
    fs.writeFileSync(path.join(paths.stateDir, 'mentat-launch.json'), '{bad json', 'utf8')
    assert.deepEqual(readSelection(paths), { agent: '', model: '', effort: '' })
    assert.throws(() => createCustomPromptVersion('No placeholders here', paths), /\{cycle\}/)
  })

  it('surfaces done agents with explicit blocker messages as blocked in collectOrcaMindMap', async () => {
    const mockCli = async (args: string[]) => {
      if (args[0] === 'project') {
        return { projects: [{ id: 'p1', displayName: 'Alpha', kind: 'git', sourceRepoIds: ['r1'] }] }
      }
      if (args[0] === 'terminal') {
        return { terminals: [{ handle: 't1', tabId: 'tab1', leafId: 'leaf1', connected: true, writable: true }] }
      }
      if (args[0] === 'agent') {
        return {
          agents: [
            {
              orcaSessionId: 's1',
              agent: 'codex',
              state: 'done',
              worktreeId: 'r1::/a',
              paneKey: 'tab1:leaf1',
              title: 'Blocked worker',
              lastAssistantMessage: 'Cannot proceed: missing credentials for staging deploy.'
            }
          ]
        }
      }
      return {}
    }
    const res = await collectOrcaMindMap({ ...TEST_SETTINGS, includePairedHosts: false }, [], 1, mockCli)
    const node = Object.values(res.nodes).find((n) => n.sessionId === 's1')
    assert.ok(node)
    assert.equal(node.state, 'blocked')
  })
})
