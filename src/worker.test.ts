import { DRIVER_SETTING_DEFAULTS } from './driver-settings'
import { REVIEW_PROCESS_FILE, defaultReviewProcess, readReviewProcessFile } from './pr-review-process'
import { ASK_POLICY_MARKER } from './ask-policy'
import { launchArgs, launchNote, readSelection, saveSelection } from './launch'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it, mock } from 'node:test'
import { hostError, mockHost, mountWorker } from 'orca/testing'
import { collectOrcaMindMap, normalizeAgentState } from './orca-collector'
import { DEFAULT_SELF_REVIEW_INSTRUCTIONS, DEFAULT_SUPERVISOR_PROMPT } from './default-supervisor'
import { readApprovedRecord, resolveActivePrompt } from './prompt-approval'
import type { PluginSettings } from './protocol'
import {
  acquireClockLock,
  defaultPaths,
  executeWake,
  getBriefingStatuses,
  getPlanCoverage,
  probeClockLock,
  readClockState,
  readCount,
  isProjectExcluded,
  readAskSessions,
  readLedger,
  readPausedState,
  recordBriefingAction,
  refreshOpenProjectIndex,
  releaseClockLock,
  runSupervisorPrecheck,
  updateOpenProjectTicketsOnAnswer,
  type SupervisorPaths
} from './supervisor-state'
import { BUILTIN_PROMPT_COPY_FILE, createDraftPromptVersion, readPromptVersion, switchPromptVersion } from './prompt-versions'
import activate, { deactivate, offeredActions, withScope } from './worker'
import { snapshotWorkspaceRoots } from './open-target'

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
  excludedProjects: 'itmc',
  ...DRIVER_SETTING_DEFAULTS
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
    assert.equal(readLedger(paths).length, 1)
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

  it('sends a self-review on the Nth wake, /compact on the next idle wake, then checks again', async () => {
    const paths = makeTempPaths()
    fs.writeFileSync(paths.completedPath, '6\n', 'utf8')
    fs.writeFileSync(paths.requestedPath, '6\n', 'utf8')
    const supervisor = { paneKey: 't1:l1', state: 'done', title: 'Supervisor' }
    const sent: string[] = []
    const mockCli = async (args: string[]) => {
      if (args[0] === 'automations' && args[1] === 'runs') return { runs: [] }
      if (args[0] === 'terminal' && args[1] === 'list') {
        return { terminals: [{ handle: 'term_sup', tabId: 't1', leafId: 'l1', connected: true, writable: true }] }
      }
      if (args[0] === 'agent' && args[1] === 'list') return { agents: [supervisor] }
      if (args[0] === 'orchestration' && args[1] === 'send') sent.push(args[args.indexOf('--subject') + 1])
      if (args[0] === 'terminal' && args[1] === 'send') sent.push(args[args.indexOf('--text') + 1])
      return { messageId: 'msg_1' }
    }
    const settings = { ...TEST_SETTINGS, selfReviewEveryWakes: 5 }
    let nowMs = 1_000_000
    // One wake a minute, so the /compact is past its 30 s grace after the self-review.
    const wake = () => executeWake(settings, 'auto', { paths, cli: mockCli, skipLockCheck: true, nowMs: (nowMs += 60_000) })

    // Wakes 1 to 4: a check is open and no review is due yet.
    fs.writeFileSync(paths.requestedPath, '7\n', 'utf8')
    for (let i = 0; i < 4; i++) assert.equal((await wake()).action, 'skipped')
    // Wake 5: the self-review, even though a check is open.
    const review = await wake()
    assert.equal(review.action, 'self-review', review.message)
    assert.equal(review.wake, 5)
    // Wake 6: the supervisor is still reviewing, so nothing goes out.
    supervisor.state = 'working'
    assert.equal((await wake()).action, 'skipped')
    // Wake 7: idle again, so the review is done: /compact.
    supervisor.state = 'done'
    assert.equal((await wake()).action, 'compact')
    // Wake 8: the next check.
    fs.writeFileSync(paths.completedPath, '7\n', 'utf8')
    const check = await wake()
    assert.equal(check.action, 'check', check.message)
    assert.deepEqual(sent, ['Supervisor self-review (after check 6)', '/compact', 'Scheduled backlog check 8'])
    assert.deepEqual(JSON.parse(fs.readFileSync(paths.wakeStatePath, 'utf8')), {
      wakes: 8,
      lastReviewWake: 5,
      lastReviewCheck: 6,
      compactPending: false,
      lastReviewAtMs: 1_300_000,
      sentCheck: 8,
      checkSentAtMs: 1_480_000,
      checkResends: 0,
      skippedSinceMs: 0,
      busyWarnedAtMs: 0,
      lastBusySkipMs: 0
    })
  })

  it('keeps a self-review due when its send fails, so the next wake retries', async () => {
    const paths = makeTempPaths()
    fs.writeFileSync(paths.completedPath, '6\n', 'utf8')
    fs.writeFileSync(paths.requestedPath, '6\n', 'utf8')
    const mockCli = async (args: string[]) => {
      if (args[0] === 'automations' && args[1] === 'runs') return { runs: [] }
      if (args[0] === 'terminal' && args[1] === 'list') {
        return { terminals: [{ handle: 'term_sup', tabId: 't1', leafId: 'l1', connected: true, writable: true }] }
      }
      if (args[0] === 'agent' && args[1] === 'list') return { agents: [{ paneKey: 't1:l1', state: 'done', title: 'Supervisor' }] }
      if (args[0] === 'orchestration' && args[1] === 'send') throw new Error('send failed')
      return {}
    }
    const settings = { ...TEST_SETTINGS, selfReviewEveryWakes: 1 }
    await assert.rejects(executeWake(settings, 'auto', { paths, cli: mockCli, skipLockCheck: true }), /send failed/)
    // The wake is counted, but the self-review it could not send is still due.
    const state = JSON.parse(fs.readFileSync(paths.wakeStatePath, 'utf8'))
    assert.equal(state.wakes, 1)
    assert.equal(state.lastReviewWake, 0)
    assert.equal(state.compactPending, false)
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

  it('lists prompt versions without their extension, switches symlink atomically, and handles setPromptVersion', async () => {
    const paths = makeTempPaths()
    fs.rmSync(paths.promptFile, { force: true })
    const body = (n: number) => `Prompt v${n} {cycle} {completed_path}`
    fs.writeFileSync(path.join(paths.promptDir, 'supervisor-prompt-v1.txt'), body(1), 'utf8')
    fs.writeFileSync(path.join(paths.promptDir, 'supervisor-prompt-v2.txt'), body(2), 'utf8')
    fs.writeFileSync(path.join(paths.promptDir, 'supervisor-prompt-v10.txt'), body(10), 'utf8')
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
        lastWakeAt: null,
        lastWakeMessage: 'Ready',
        automationEnabled: false,
        automationLastRunAt: null
      },
      paths
    )
    assert.equal(clock.activePromptVersion, 'supervisor-prompt-v2')
    assert.equal(clock.activePromptText, body(2))
    assert.deepEqual(
      clock.promptVersions.map((v) => v.label),
      ['supervisor-prompt-v10', 'supervisor-prompt-v2', 'supervisor-prompt-v1', 'supervisor-prompt-default (built-in)']
    )

    const viewed = (name: string) => readPromptVersion(name, paths).sha256
    assert.equal(switchPromptVersion('supervisor-prompt-v1', viewed('supervisor-prompt-v1'), paths).version, 'supervisor-prompt-v1')
    assert.equal(fs.readlinkSync(paths.promptFile), 'supervisor-prompt-v1.txt')
    assert.equal(switchPromptVersion('__builtin__', '', paths).version, 'supervisor-prompt-default (built-in)')
    assert.equal(fs.existsSync(paths.promptFile), false)
    assert.equal(switchPromptVersion('supervisor-prompt-v1', viewed('supervisor-prompt-v1'), paths).version, 'supervisor-prompt-v1')
    assert.throws(() => switchPromptVersion('../evil', 'x', paths), /Invalid prompt version/)
    assert.throws(() => switchPromptVersion('missing-v99', 'x', paths), /not found/)

    const host = mockHost({ settings: { supervisorTerminal: 'term_sup', clockEnabled: false } })
    const mockCli = async () => ({ projects: [], agents: [], terminals: [], messages: [], runs: [], workers: [], gates: [], automations: [] })
    const w = await mountWorker(
      {
        default: (orca) => activate(orca, { paths, cli: mockCli, probeLock: async () => false, disableTimers: true }),
        deactivate
      },
      { host }
    )
    await assert.rejects(() => w.request('supervisor.setPromptVersion', { version: 'supervisor-prompt-v10.txt' }), /view it/i)
    const shown: any = await w.request('supervisor.reviewPromptVersion', { version: 'supervisor-prompt-v10.txt' })
    assert.equal(shown.chars, body(10).length)
    assert.equal(shown.text, undefined)
    assert.match(shown.sha256, /^[0-9a-f]{64}$/)
    const snap: any = await w.request('supervisor.setPromptVersion', { version: 'supervisor-prompt-v10.txt', sha256: shown.sha256 })
    assert.equal(snap.clock.activePromptVersion, 'supervisor-prompt-v10')
    assert.equal(snap.clock.activePromptText, body(10))
    await w.deactivate()
  })

  it('stores a new version as a copy of the approved prompt without making it active', () => {
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-sup-custom-prompt-'))
    tempDirs.push(emptyHome)
    const paths = defaultPaths(emptyHome)

    // Empty dir -> supervisor-prompt-v1, a copy of the built-in default (the approved prompt here)
    assert.equal(createDraftPromptVersion(paths), 'supervisor-prompt-v1.md')
    assert.equal(fs.readFileSync(path.join(paths.promptDir, 'supervisor-prompt-v1.md'), 'utf8').trim(), DEFAULT_SUPERVISOR_PROMPT.trim())
    assert.equal(fs.existsSync(paths.promptFile), false)

    // Existing v4 -> supervisor-prompt-v5
    fs.writeFileSync(path.join(paths.promptDir, 'supervisor-prompt-v4.txt'), 'Prompt v4', 'utf8')
    assert.equal(createDraftPromptVersion(paths), 'supervisor-prompt-v5.md')
    assert.equal(fs.existsSync(paths.promptFile), false)
  })

  it('refuses to apply a version that is blank or lacks the placeholders', () => {
    const paths = makeTempPaths()
    const write = (text: string) => fs.writeFileSync(path.join(paths.promptDir, 'supervisor-prompt-v7.txt'), text, 'utf8')
    const apply = () => switchPromptVersion('supervisor-prompt-v7', readPromptVersion('supervisor-prompt-v7', paths).sha256, paths)
    const currentBefore = fs.readFileSync(paths.promptFile, 'utf8')

    write('   \n\t  ')
    assert.throws(apply, /cannot be applied: Prompt text cannot be empty/)
    write('No placeholders here')
    assert.throws(apply, /\{cycle\} and \{completed_path\}/)
    write('Check {{cycle}} {{completed_path}}')
    assert.throws(apply, /\{cycle\} and \{completed_path\}/)

    assert.equal(fs.readFileSync(paths.promptFile, 'utf8'), currentBefore)
  })

  it('boots, passes precheck, runs a check with inline default prompt, and lists built-in in empty $HOME', async () => {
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
        lastWakeAt: null,
        lastWakeMessage: 'Ready',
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

    const wakeRes = await executeWake(TEST_SETTINGS, 'auto', {
      paths,
      cli: mockCli,
      nowMs: 100_000,
      skipLockCheck: true
    })
    assert.equal(wakeRes.action, 'check')
    assert.equal(sentPayloads.length, 1)
    assert.ok(sentPayloads[0].stdin?.includes('Scheduled backlog check #1.'))
    assert.ok(sentPayloads[0].stdin?.includes(paths.completedPath))

    const reviewRes = await executeWake(TEST_SETTINGS, 'self-review', {
      paths,
      cli: mockCli,
      nowMs: 200_000,
      skipLockCheck: true
    })
    assert.equal(reviewRes.action, 'self-review')
    assert.equal(sentPayloads.length, 2)
    assert.ok(sentPayloads[1].stdin?.includes(DEFAULT_SELF_REVIEW_INSTRUCTIONS.slice(0, 40)))
    // The default self-review names the checks it covers and leaves no placeholder behind.
    assert.match(sentPayloads[1].stdin ?? '', /Review (checks \d+ to \d+|the supervisor's recent work)/)
    assert.doesNotMatch(sentPayloads[1].stdin ?? '', /\{checks\}|\{completed\}/)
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
  })

  it('tells the supervisor to choose agent, model and effort for each task, never to reuse what is saved for Mentat', () => {
    const note = launchNote()
    assert.match(note, /for each task/)
    assert.match(note, /orca agent installed/)
    assert.match(note, /orca agent models --agent/)
    assert.match(note, /not a default for task sessions/)
    assert.doesNotMatch(note, /Omit --model for the Orca default/)
  })

  it('persists validated launch flags and supports resetting to Default', async () => {
    const paths = makeTempPaths()
    const selection = { agent: 'beta', model: 'beta/one', effort: 'high' }
    await saveSelection(paths, cli, selection)
    const flags = ['--agent', 'beta', '--model', 'beta/one', '--effort', 'high']
    assert.deepEqual(await launchArgs(cli, readSelection(paths)), flags)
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

    const updated = await updateOpenProjectTicketsOnAnswer(['ALPHA-1', 'LIN-9'], 'Proceed with fix', paths, mockCli, 'proceed', 'alpha')
    assert.deepEqual(updated, { updated: ['ALPHA-1->commented', 'LIN-9->commented'], errors: [] })
    assert.ok(calls.some((c) => c[0] === 'jira' && c[1] === 'comment' && c[3] === 'ALPHA-1'))
    assert.ok(calls.some((c) => c[0] === 'linear' && c[1] === 'comment' && c[3] === 'LIN-9'))
  })
})

describe('Supervisor auto-launch', () => {
  it('launches a new supervisor agent in the selected project\'s existing mentat worktree', async () => {
    const paths = makeTempPaths()
    const launchedCalls: string[][] = []
    const created: string[][] = []
    const mockCli = async (args: string[]) => {
      if (args[0] === 'project' && args[1] === 'list') {
        return { projects: [{ id: 'proj_1', displayName: 'alpha', kind: 'git', sourceRepoIds: ['repo_1'] }] }
      }
      if (args[0] === 'worktree' && args[1] === 'list') {
        return {
          worktrees: [
            { projectId: 'proj_1', repoId: 'repo_1', isMainWorktree: true, path: '/tmp/alpha' },
            { projectId: 'proj_1', repoId: 'repo_1', isMainWorktree: false, path: '/tmp/ws/alpha/mentat' }
          ]
        }
      }
      if (args[0] === 'worktree' && args[1] === 'create') created.push(args)
      if (args[0] === 'agent' && args[1] === 'list') return { agents: [] }
      if (args[0] === 'terminal' && args[1] === 'list') return { terminals: [] }
      if (args[0] === 'agent' && args[1] === 'installed') return { agents: [{ id: 'codex', default: true }] }
      if (args[0] === 'agent' && args[1] === 'launch') {
        launchedCalls.push(args)
        return { outcome: { kind: 'terminal', handle: 'term_new_sup' } }
      }
      return {}
    }

    const res = await executeWake(
      { ...TEST_SETTINGS, supervisorTerminal: '', automationId: '', supervisorTarget: 'project:alpha' },
      'auto',
      {
        paths,
        cli: mockCli,
        skipLockCheck: true
      }
    )
    assert.equal(res.action, 'check')
    assert.equal(res.launchedHandle, 'term_new_sup')
    assert.equal(launchedCalls.length, 1)
    assert.ok(launchedCalls[0].includes('path:/tmp/ws/alpha/mentat'), launchedCalls[0].join(' '))
    assert.equal(created.length, 0)
    assert.ok(launchedCalls[0].includes('--agent') && launchedCalls[0].includes('codex'))
    assert.equal(readCount(paths.requestedPath), 1)
  })

  it('skips offline self-review/compact and skips launch when the selected project is not in Orca', async () => {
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

    const sr = await executeWake({ ...TEST_SETTINGS, supervisorTerminal: '', automationId: '' }, 'self-review', {
      paths,
      cli: mockCli,
      skipLockCheck: true
    })
    assert.equal(sr.action, 'skipped')
    assert.equal(launchedCalls.length, 0)

    const missingWt = await executeWake(
      { ...TEST_SETTINGS, supervisorTerminal: '', automationId: '', supervisorTarget: 'project:missing-proj' },
      'auto',
      { paths, cli: mockCli, skipLockCheck: true }
    )
    assert.equal(missingWt.action, 'skipped')
    assert.equal(missingWt.warning, true)
    assert.equal(launchedCalls.length, 0)
  })
})

describe('Supervisor session picked in the panel', () => {
  const PROJECT = { id: 'proj_1', displayName: 'alpha', kind: 'git', sourceRepoIds: ['repo_1'] }
  const MAIN = { id: 'repo_1::/tmp/alpha', projectId: 'proj_1', repoId: 'repo_1', isMainWorktree: true, path: '/tmp/alpha' }
  const MENTAT = { id: 'repo_1::/tmp/ws/alpha/mentat', projectId: 'proj_1', repoId: 'repo_1', isMainWorktree: false, path: '/tmp/ws/alpha/mentat' }
  const base = { ...TEST_SETTINGS, supervisorTerminal: '', automationId: '' }

  function targetCli(state: { worktrees: unknown[]; terminals?: unknown[]; agents?: unknown[]; createFails?: boolean }, calls: string[][]) {
    return async (args: string[], options?: { stdin?: string }) => {
      // A body sent on stdin is kept as the last element, so a test can read what was sent.
      calls.push(options?.stdin ? [...args, options.stdin] : args)
      if (args[0] === 'project' && args[1] === 'list') return { projects: [PROJECT] }
      if (args[0] === 'worktree' && args[1] === 'list') return { worktrees: state.worktrees }
      if (args[0] === 'worktree' && args[1] === 'create') {
        if (state.createFails) throw new Error('branch already exists')
        state.worktrees = [...state.worktrees, MENTAT]
        return { worktree: MENTAT }
      }
      if (args[0] === 'agent' && args[1] === 'list') return { agents: state.agents || [] }
      if (args[0] === 'terminal' && args[1] === 'list') return { terminals: state.terminals || [] }
      if (args[0] === 'agent' && args[1] === 'installed') return { agents: [{ id: 'codex', default: true }] }
      if (args[0] === 'agent' && args[1] === 'launch') return { outcome: { kind: 'terminal', handle: 'term_new_sup' } }
      return {}
    }
  }
  const of = (calls: string[][], a: string, b: string) => calls.filter((c) => c[0] === a && c[1] === b)

  it('creates the project\'s mentat worktree when it is missing, then launches the session there', async () => {
    const paths = makeTempPaths()
    const calls: string[][] = []
    const res = await executeWake({ ...base, supervisorTarget: 'project:proj_1' }, 'auto', {
      paths,
      cli: targetCli({ worktrees: [MAIN] }, calls),
      skipLockCheck: true
    })
    assert.equal(res.action, 'check', res.message)
    const created = of(calls, 'worktree', 'create')
    assert.equal(created.length, 1)
    assert.equal(created[0][created[0].indexOf('--name') + 1], 'mentat')
    assert.equal(created[0][created[0].indexOf('--project') + 1], 'proj_1')
    assert.ok(created[0].includes('--no-parent'))
    const launched = of(calls, 'agent', 'launch')
    assert.equal(launched.length, 1)
    assert.ok(launched[0].includes('path:/tmp/ws/alpha/mentat'), launched[0].join(' '))
    assert.match(res.message, /mentat worktree of alpha/)
    // The check tells the supervisor where a session for cross-task questions goes: its own worktree.
    const prompt = launched[0][launched[0].indexOf('--prompt') + 1]
    assert.match(prompt, /never ask the owner in this session/)
    assert.match(prompt, /--worktree path:'\/tmp\/ws\/alpha\/mentat'/)
  })

  it('does not launch, and warns, when the mentat worktree cannot be created', async () => {
    const paths = makeTempPaths()
    const calls: string[][] = []
    const res = await executeWake({ ...base, supervisorTarget: 'project:proj_1' }, 'auto', {
      paths,
      cli: targetCli({ worktrees: [MAIN], createFails: true }, calls),
      skipLockCheck: true
    })
    assert.equal(res.action, 'skipped')
    assert.equal(res.warning, true)
    assert.match(res.message, /branch already exists/)
    assert.equal(of(calls, 'agent', 'launch').length, 0)
    assert.equal(readCount(paths.requestedPath), 0)
  })

  it('uses the agent session already in the mentat worktree, not one elsewhere, and creates nothing', async () => {
    const paths = makeTempPaths()
    const calls: string[][] = []
    const terminals = [
      { handle: 'term_main', tabId: 't1', leafId: 'l', worktreeId: MAIN.id, connected: true, writable: true },
      { handle: 'term_mentat', tabId: 't2', leafId: 'l', worktreeId: MENTAT.id, worktreePath: MENTAT.path, connected: true, writable: true }
    ]
    const agents = [
      { paneKey: 't1:l', state: 'idle', title: 'Orca backlog supervisor' },
      { paneKey: 't2:l', state: 'idle', title: 'anything' }
    ]
    const res = await executeWake({ ...base, supervisorTerminal: 'term_main', supervisorTarget: 'project:proj_1' }, 'auto', {
      paths,
      cli: targetCli({ worktrees: [MAIN, MENTAT], terminals, agents }, calls),
      skipLockCheck: true
    })
    assert.equal(res.action, 'check', res.message)
    assert.equal(res.supervisorHandle, 'term_mentat')
    assert.equal(of(calls, 'worktree', 'create').length, 0)
    assert.equal(of(calls, 'agent', 'launch').length, 0)
    const sent = of(calls, 'orchestration', 'send')
    assert.equal(sent.length, 1)
    assert.equal(sent[0][sent[0].indexOf('--to') + 1], 'term_mentat')
    assert.match(sent[0][sent[0].length - 1], /--worktree path:'\/tmp\/ws\/alpha\/mentat'/)
  })

  describe('question hand-out by Mentat', () => {
    const brief = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      tasks: 'task',
      evidence: 'evidence',
      question: `Question ${id}?`,
      options: [{ label: 'Do it', pros: 'fast', cons: 'risk' }, { label: 'Wait', pros: 'safe', cons: 'slow' }],
      recommendation: 'Do it',
      impact: 'blocks',
      parallel: 'none',
      summary: `Summary ${id}`,
      context: 'Context',
      sources: ['msg_1'],
      verified_at: '2026-12-28T10:00:00Z',
      ...extra
    })
    const terminals = [
      { handle: 'term_sup', tabId: 't1', leafId: 'l', connected: true, writable: true, worktreePath: '/tmp/ws/sup' },
      { handle: 'term_w', tabId: 't2', leafId: 'l', connected: true, writable: true, worktreePath: '/tmp/ws/alpha/w' }
    ]
    const agents = [
      { paneKey: 't1:l', state: 'idle', title: 'Orca backlog supervisor' },
      { paneKey: 't2:l', state: 'working', title: 'worker' }
    ]
    // 10:00 local: the hourly batch of the default window (07:30 to 22:30) at 09:30 is past its grace, the 10:30 one not due.
    const at = (h: number, m: number): number => new Date(2026, 11, 28, h, m).getTime()
    const settings = { ...base, supervisorTerminal: 'term_sup', supervisorTarget: 'session:term_sup' }
    const wakeAt = (paths: SupervisorPaths, calls: string[][], nowMs: number, cliState: { failSendTo?: string } = {}) =>
      executeWake(settings, 'auto', {
        paths,
        nowMs,
        cli: async (args: string[], options?: { stdin?: string }) => {
          if (cliState.failSendTo && args[0] === 'orchestration' && args[args.indexOf('--to') + 1] === cliState.failSendTo) {
            calls.push(args)
            throw new Error('terminal closed')
          }
          return targetCli({ worktrees: [MAIN], terminals, agents }, calls)(args, options)
        },
        skipLockCheck: true
      })
    const writeBriefs = (paths: SupervisorPaths): void => {
      fs.writeFileSync(
        path.join(paths.plansDir, 'decisions', 'alpha.json'),
        JSON.stringify([brief('A1', { terminal: 'term_w' }), brief('A2'), brief('A3', { summary: '' })])
      )
    }
    const sentIds = (paths: SupervisorPaths): string[] =>
      readLedger(paths)
        .filter((e) => e.kind === 'sent')
        .flatMap((e) => e.ids)
        .sort()

    it('mails a task question to its session, starts one session in the supervisor worktree for the rest, and records both as sent', async () => {
      const paths = makeTempPaths()
      writeBriefs(paths)
      const calls: string[][] = []
      const res = await wakeAt(paths, calls, at(8, 32))
      assert.equal(res.action, 'check', res.message)
      assert.match(res.message, /handed out 2 owner question\(s\)$/)
      const mails = of(calls, 'orchestration', 'send')
      const toWorker = mails.filter((c) => c[c.indexOf('--to') + 1] === 'term_w')
      assert.equal(toWorker.length, 1)
      assert.equal(toWorker[0][toWorker[0].indexOf('--type') + 1], 'question')
      assert.equal(toWorker[0][toWorker[0].indexOf('--from') + 1], 'term_sup')
      assert.match(toWorker[0][toWorker[0].length - 1], /Item alpha\/A1/)
      const launched = of(calls, 'agent', 'launch')
      assert.equal(launched.length, 1)
      assert.ok(launched[0].includes('path:/tmp/ws/sup'), launched[0].join(' '))
      const prompt = launched[0][launched[0].indexOf('--prompt') + 1]
      assert.match(prompt, /Item alpha\/A2/)
      assert.doesNotMatch(prompt, /alpha\/A1|alpha\/A3/)
      assert.deepEqual(sentIds(paths), ['A1', 'A2'])
      // The check tells the supervisor what Mentat handed out and what it held back.
      const check = mails.find((c) => c[c.indexOf('--to') + 1] === 'term_sup') as string[]
      assert.match(check[check.length - 1], /Mentat hands it out itself/)
      assert.match(check[check.length - 1], /- mailed to term_w: alpha\/A1/)
      assert.match(check[check.length - 1], /alpha\/A3: the brief is incomplete/)
      assert.deepEqual(readAskSessions(paths), ['term_new_sup'])
    })

    it('has the sent check on disk before the hand-out, and keeps it when the hand-out throws', async () => {
      const paths = makeTempPaths()
      writeBriefs(paths)
      const nowMs = at(8, 32)
      let during: { sentCheck?: number; checkSentAtMs?: number } = {}
      const base = targetCli({ worktrees: [MAIN], terminals, agents }, [])
      const wake = executeWake(settings, 'auto', {
        paths,
        nowMs,
        skipLockCheck: true,
        cli: async (args: string[], options?: { stdin?: string }) => {
          if (args[0] === 'orchestration' && args[args.indexOf('--to') + 1] === 'term_w') {
            during = JSON.parse(fs.readFileSync(paths.wakeStatePath, 'utf8'))
            throw new Error('terminal closed')
          }
          return base(args, options)
        },
        logError: (source) => {
          if (source === 'ask-handoff') throw new Error('hand-out broke')
        }
      })
      await assert.rejects(wake, /hand-out broke/)
      const after = JSON.parse(fs.readFileSync(paths.wakeStatePath, 'utf8'))
      for (const state of [during, after]) assert.deepEqual([state.sentCheck, state.checkSentAtMs], [1, nowMs])
    })

    it('hands out nothing of a paused project or an item the owner put on hold', async () => {
      const paths = makeTempPaths()
      writeBriefs(paths)
      fs.writeFileSync(paths.pausedPath, JSON.stringify({ projects: ['alpha'], agents: [] }))
      const calls: string[][] = []
      const res = await wakeAt(paths, calls, at(8, 32))
      assert.equal(res.action, 'check', res.message)
      assert.equal(of(calls, 'agent', 'launch').length, 0)
      assert.equal(of(calls, 'orchestration', 'send').length, 1)
      assert.deepEqual(sentIds(paths), [])

      const held = makeTempPaths()
      writeBriefs(held)
      fs.writeFileSync(held.ledgerPath, `${JSON.stringify({ kind: 'reported', project: 'alpha', ids: ['A2'], detail: 'Held: later', at: 1 })}\n`)
      const heldCalls: string[][] = []
      await wakeAt(held, heldCalls, at(8, 32))
      assert.equal(of(heldCalls, 'agent', 'launch').length, 0)
      assert.deepEqual(sentIds(held), ['A1'])

      // A delivered audit is a "reported" event too, and holds nothing.
      const audited = makeTempPaths()
      writeBriefs(audited)
      fs.writeFileSync(audited.ledgerPath, `${JSON.stringify({ kind: 'reported', project: 'alpha', ids: ['A2'], detail: 'Audit delivered', at: 1 })}\n`)
      await wakeAt(audited, [], at(8, 32))
      assert.deepEqual(sentIds(audited), ['A1', 'A2'])
    })

    it('with the digest off hands out at a check and then keeps the one-hour cooldown', async () => {
      const paths = makeTempPaths()
      writeBriefs(paths)
      const off = { ...settings, askDigestEnabled: false }
      const cli = (calls: string[][]) => targetCli({ worktrees: [MAIN], terminals, agents }, calls)
      const first: string[][] = []
      await executeWake(off, 'auto', { paths, nowMs: at(10, 0), cli: cli(first), skipLockCheck: true })
      assert.deepEqual(sentIds(paths), ['A1', 'A2'])
      // A new question in the same project waits: the hand-out a moment ago started the cooldown.
      fs.writeFileSync(path.join(paths.plansDir, 'decisions', 'alpha.json'), JSON.stringify([brief('A1'), brief('A2'), brief('A4')]))
      fs.writeFileSync(paths.completedPath, '1\n')
      const second: string[][] = []
      const res = await executeWake(off, 'auto', { paths, nowMs: at(10, 10), cli: cli(second), skipLockCheck: true })
      assert.equal(res.action, 'check', res.message)
      assert.equal(of(second, 'agent', 'launch').length, 0)
      assert.deepEqual(sentIds(paths), ['A1', 'A2'])
    })

    it('never takes a question session it started for the supervisor of a project target', async () => {
      const paths = makeTempPaths()
      fs.writeFileSync(paths.askSessionsPath, JSON.stringify(['term_ask']))
      const calls: string[][] = []
      const inMentat = [{ handle: 'term_ask', tabId: 't9', leafId: 'l', connected: true, writable: true, worktreeId: MENTAT.id, worktreePath: MENTAT.path }]
      const res = await executeWake({ ...base, supervisorTarget: 'project:proj_1' }, 'auto', {
        paths,
        cli: targetCli({ worktrees: [MAIN, MENTAT], terminals: inMentat, agents: [{ paneKey: 't9:l', state: 'idle', title: 'Mentat question session' }] }, calls),
        skipLockCheck: true
      })
      // No supervisor in the worktree: one is launched, and the question session gets no check.
      assert.equal(res.action, 'check', res.message)
      assert.equal(of(calls, 'agent', 'launch').length, 1)
      assert.equal(of(calls, 'orchestration', 'send').length, 0)
    })

    for (const truncated of [false, true]) {
      it(`remembers a question session of long ago while its terminal is ${truncated ? 'not known to be gone' : 'there'}`, async () => {
        const paths = makeTempPaths()
        writeBriefs(paths)
        const old = Array.from({ length: 50 }, (_, i) => `term_old_${i}`)
        fs.writeFileSync(paths.askSessionsPath, JSON.stringify(old))
        const listed = [...terminals, { handle: 'term_old_0', tabId: 't8', leafId: 'l', connected: true, writable: true }]
        const cli = targetCli({ worktrees: [MAIN], terminals: listed, agents }, [])
        const cutCli = async (args: string[], options?: { stdin?: string }) => {
          const res = await cli(args, options)
          return truncated && args[0] === 'terminal' && args[1] === 'list' ? { ...res, truncated: true } : res
        }
        await executeWake(settings, 'auto', { paths, nowMs: at(8, 32), cli: cutCli, skipLockCheck: true })
        const kept = readAskSessions(paths)
        assert.deepEqual([kept[0], kept.length], ['term_old_0', 51])
      })
    }

    it('hands nothing out between batches', async () => {
      const paths = makeTempPaths()
      writeBriefs(paths)
      const calls: string[][] = []
      const res = await wakeAt(paths, calls, at(10, 0))
      assert.equal(res.action, 'check', res.message)
      assert.equal(of(calls, 'agent', 'launch').length, 0)
      assert.equal(of(calls, 'orchestration', 'send').length, 1)
      assert.deepEqual(sentIds(paths), [])
    })

    it('does not record a question whose mail failed, so it goes out with a later batch', async () => {
      const paths = makeTempPaths()
      writeBriefs(paths)
      const calls: string[][] = []
      const errors: string[] = []
      const res = await executeWake(settings, 'auto', {
        paths,
        nowMs: at(8, 32),
        logError: (_source: string, message: string) => void errors.push(message),
        cli: async (args: string[], options?: { stdin?: string }) => {
          if (args[0] === 'orchestration' && args[args.indexOf('--to') + 1] === 'term_w') throw new Error('terminal closed')
          return targetCli({ worktrees: [MAIN], terminals, agents }, calls)(args, options)
        },
        skipLockCheck: true
      })
      assert.match(res.message, /handed out 1 owner question\(s\), 1 failed and wait for the next batch$/)
      assert.deepEqual(sentIds(paths), ['A2'])
      assert.ok(errors.some((e) => /Could not hand alpha\/A1 to session term_w: terminal closed/.test(e)), errors.join('\n'))
    })
  })

  it('skips with a warning, launching nothing, when the picked session is gone', async () => {
    const paths = makeTempPaths()
    const calls: string[][] = []
    const terminals = [{ handle: 'term_other', tabId: 't1', leafId: 'l', connected: true, writable: true }]
    const agents = [{ paneKey: 't1:l', state: 'idle', title: 'Orca backlog supervisor' }]
    const res = await executeWake({ ...base, supervisorTerminal: 'term_gone', supervisorTarget: 'session:term_gone' }, 'auto', {
      paths,
      cli: targetCli({ worktrees: [MAIN], terminals, agents }, calls),
      skipLockCheck: true
    })
    assert.equal(res.action, 'skipped')
    assert.equal(res.warning, true)
    assert.match(res.message, /term_gone is not connected/)
    assert.equal(of(calls, 'agent', 'launch').length, 0)
    assert.equal(of(calls, 'orchestration', 'send').length, 0)
  })

  it('warns when the picked session has no agent in it, and sends nothing', async () => {
    const paths = makeTempPaths()
    const calls: string[][] = []
    const terminals = [{ handle: 'term_shell', tabId: 't1', leafId: 'l', connected: true, writable: true }]
    const res = await executeWake({ ...base, supervisorTerminal: 'term_shell', supervisorTarget: 'session:term_shell' }, 'auto', {
      paths,
      cli: targetCli({ worktrees: [MAIN], terminals, agents: [] }, calls),
      skipLockCheck: true
    })
    assert.equal(res.action, 'skipped')
    assert.equal(res.warning, true)
    assert.match(res.message, /no agent running/)
    assert.equal(of(calls, 'agent', 'launch').length + of(calls, 'orchestration', 'send').length, 0)
  })

  it('keeps the session it launched in the mentat worktree before its agent is listed, launching no second one', async () => {
    const paths = makeTempPaths()
    const calls: string[][] = []
    const terminals = [{ handle: 'term_mentat', tabId: 't2', leafId: 'l', worktreeId: MENTAT.id, connected: true, writable: true }]
    const res = await executeWake({ ...base, supervisorTerminal: 'term_mentat', supervisorTarget: 'project:proj_1' }, 'auto', {
      paths,
      cli: targetCli({ worktrees: [MAIN, MENTAT], terminals, agents: [] }, calls),
      skipLockCheck: true
    })
    assert.equal(res.action, 'skipped', res.message)
    assert.equal(res.supervisorHandle, 'term_mentat')
    assert.equal(of(calls, 'agent', 'launch').length + of(calls, 'worktree', 'create').length, 0)
  })
})

describe('worker: supervisor.setSupervisorTarget', () => {
  it('stores a picked session as the supervisor terminal and lists projects with sessions in the snapshot', async () => {
    const paths = makeTempPaths()
    const world: FakeWorld = {
      projects: [
        { id: 'p2', displayName: 'beta', kind: 'git', sourceRepoIds: ['r2'] },
        { id: 'p1', displayName: 'alpha', kind: 'git', sourceRepoIds: ['r1'] }
      ],
      terminals: [{ handle: 'term_w', title: 'Worker', tabId: 't2', leafId: 'l2', worktreeId: 'r1::/tmp/alpha', worktreePath: '/tmp/alpha', connected: true, writable: true }],
      agents: [{ orcaSessionId: 's2', agent: 'codex', state: 'idle', title: 'Worker', paneKey: 't2:l2', worktreeId: 'r1::/tmp/alpha' }]
    }
    const { host, w } = await mountWith(paths, worldCli(world, []))

    const snap: any = await w.request('supervisor.setSupervisorTarget', { target: 'session:term_w' })
    assert.equal(snap.clock.supervisorTarget, 'session:term_w')
    assert.equal(snap.clock.supervisorTerminal, 'term_w')
    assert.deepEqual(snap.clock.supervisorTargets.map((p: any) => p.name), ['alpha', 'beta'])
    assert.deepEqual(snap.clock.supervisorTargets[0].sessions.map((s: any) => s.handle), ['term_w'])
    assert.equal(host.data().settings.supervisorTarget, 'session:term_w')
    assert.equal(host.data().settings.supervisorTerminal, 'term_w')

    const next: any = await w.request('supervisor.setSupervisorTarget', { target: 'project:p1' })
    assert.equal(next.clock.supervisorTarget, 'project:p1')
    assert.equal(host.data().settings.supervisorTerminal, '')
    await w.deactivate()
  })

  it('does not turn the project an older version stored into a pick: the supervisor in use stays', async () => {
    const paths = makeTempPaths()
    const calls: CliCall[] = []
    const host = mockHost({
      settings: { supervisorTerminal: 'term_sup', supervisorProject: 'alpha', clockEnabled: false },
      results: { 'storage.get': ({ key }: { key: string }) => ({ value: key === 'supervisor.project' ? 'alpha' : null }) }
    })
    const w = await mountWorker(
      {
        default: (orca) =>
          activate(orca, {
            paths,
            cli: worldCli({ ...SUPERVISOR_WORLD }, calls),
            probeLock: async () => false,
            acquireLock: async () => null as any,
            releaseLock: () => {},
            disableTimers: true
          }),
        deactivate
      },
      { host }
    )
    const snap: any = await w.request('supervisor.snapshot')
    assert.equal(snap.clock.supervisorTarget, '')
    assert.equal(snap.clock.supervisorTerminal, 'term_sup')
    await w.deactivate()
  })

  it('refuses a malformed choice and a session that is not connected', async () => {
    const paths = makeTempPaths()
    const { host, w } = await mountWith(paths, worldCli({ ...SUPERVISOR_WORLD }, []))
    await assert.rejects(() => w.request('supervisor.setSupervisorTarget', { target: 'alpha' }), /not a supervisor session choice/)
    await assert.rejects(() => w.request('supervisor.setSupervisorTarget', { target: 'session:term_nope' }), /not connected/)
    assert.equal(host.data().settings.supervisorTarget ?? '', '')
    await w.deactivate()
  })
})

describe('Supervisor home as the default launch folder', () => {
  function launchCli(worktrees: unknown[], launched: string[][]) {
    return async (args: string[]) => {
      if (args[0] === 'project' && args[1] === 'list') return { projects: [] }
      if (args[0] === 'worktree' && args[1] === 'list') return { worktrees }
      if (args[0] === 'agent' && args[1] === 'list') return { agents: [] }
      if (args[0] === 'terminal' && args[1] === 'list') return { terminals: [] }
      if (args[0] === 'agent' && args[1] === 'installed') return { agents: [{ id: 'codex', default: true }] }
      if (args[0] === 'agent' && args[1] === 'launch') {
        launched.push(args)
        return { outcome: { kind: 'terminal', handle: 'term_new_sup' } }
      }
      return {}
    }
  }
  const unset = { ...TEST_SETTINGS, supervisorTerminal: '', automationId: '', supervisorTarget: '' }

  it('launches in the supervisor home main worktree, found by path, when no project is selected', async () => {
    const paths = makeTempPaths()
    fs.mkdirSync(paths.supervisorHome, { recursive: true })
    const launched: string[][] = []
    const cli = launchCli(
      [
        { repoId: 'other', isMainWorktree: true, path: path.join(paths.home, 'elsewhere', 'supervisor') },
        { repoId: 'sv', isMainWorktree: false, path: paths.supervisorHome },
        { repoId: 'sv', isMainWorktree: true, path: paths.supervisorHome }
      ],
      launched
    )
    const res = await executeWake(unset, 'auto', { paths, cli, skipLockCheck: true })
    assert.equal(res.action, 'check', res.message)
    assert.equal(launched.length, 1)
    assert.ok(launched[0].includes(`path:${paths.supervisorHome}`), launched[0].join(' '))
    assert.equal(launched[0].includes(`path:${paths.home}`), false)
  })

  it('launches Mentat\'s own session with the saved selection and keeps it out of what it tells the supervisor about task sessions', async () => {
    const paths = makeTempPaths()
    fs.mkdirSync(paths.supervisorHome, { recursive: true })
    const launched: string[][] = []
    const base = launchCli([{ repoId: 'sv', isMainWorktree: true, path: paths.supervisorHome }], launched)
    const cli = async (args: string[]) => {
      if (args[0] === 'agent' && args[1] === 'installed') return { agents: [{ id: 'codex', default: true }, { id: 'zeta', default: false }] }
      if (args[0] === 'agent' && args[1] === 'models') return { models: [{ id: 'zeta/one', efforts: [{ value: 'high' }] }] }
      return base(args)
    }
    await saveSelection(paths, cli, { agent: 'zeta', model: 'zeta/one', effort: 'high' })
    const res = await executeWake(unset, 'auto', { paths, cli, skipLockCheck: true })
    assert.equal(res.action, 'check', res.message)
    assert.equal(launched.length, 1)
    const args = launched[0]
    // Mentat's own launch carries the saved selection.
    assert.deepEqual(args.slice(args.indexOf('--agent'), args.indexOf('--agent') + 6), ['--agent', 'zeta', '--model', 'zeta/one', '--effort', 'high'])
    // What the check tells the supervisor about the sessions it starts does not.
    const prompt = args[args.indexOf('--prompt') + 1]
    assert.match(prompt, /for each task/)
    assert.doesNotMatch(prompt, /zeta/)
  })

  it('finds it through a link, matching real paths and not names', async () => {
    const paths = makeTempPaths()
    fs.mkdirSync(paths.supervisorHome, { recursive: true })
    const link = path.join(paths.home, 'sv-link')
    fs.symlinkSync(paths.supervisorHome, link)
    const launched: string[][] = []
    const cli = launchCli([{ repoId: 'sv', isMainWorktree: true, path: link }], launched)
    await executeWake(unset, 'auto', { paths, cli, skipLockCheck: true })
    assert.ok(launched[0].includes(`path:${link}`), launched[0].join(' '))
  })

  it('keeps the selected project when one is set', async () => {
    const paths = makeTempPaths()
    fs.mkdirSync(paths.supervisorHome, { recursive: true })
    const launched: string[][] = []
    const base = launchCli(
      [
        { projectId: 'proj_1', repoId: 'repo_1', isMainWorktree: true, path: '/tmp/alpha' },
        { projectId: 'proj_1', repoId: 'repo_1', isMainWorktree: false, path: '/tmp/ws/alpha/mentat' },
        { repoId: 'sv', isMainWorktree: true, path: paths.supervisorHome }
      ],
      launched
    )
    const cli = async (args: string[]) =>
      args[0] === 'project' && args[1] === 'list'
        ? { projects: [{ id: 'proj_1', displayName: 'alpha', kind: 'git', sourceRepoIds: ['repo_1'] }] }
        : base(args)
    await executeWake({ ...unset, supervisorTarget: 'project:proj_1' }, 'auto', { paths, cli, skipLockCheck: true })
    assert.ok(launched[0].includes('path:/tmp/ws/alpha/mentat'), launched[0].join(' '))
  })

  it('falls back to the home folder, and says so, when the supervisor home is not an Orca worktree', async () => {
    const paths = makeTempPaths()
    const launched: string[][] = []
    const errors: string[] = []
    const cli = launchCli([{ repoId: 'other', isMainWorktree: true, path: '/tmp/alpha' }], launched)
    const res = await executeWake(unset, 'auto', {
      paths,
      cli,
      skipLockCheck: true,
      logError: (source, message) => errors.push(`${source}: ${message}`)
    })
    assert.equal(res.action, 'check')
    assert.ok(launched[0].includes(`path:${paths.home}`), launched[0].join(' '))
    assert.ok(errors.some((e) => /supervisor home/i.test(e)), errors.join('\n'))
  })

  it('falls back when the worktree list cannot be read', async () => {
    const paths = makeTempPaths()
    const launched: string[][] = []
    const base = launchCli([], launched)
    const cli = async (args: string[]) => {
      if (args[0] === 'worktree') throw new Error('orca busy')
      return base(args)
    }
    const res = await executeWake(unset, 'auto', { paths, cli, skipLockCheck: true })
    assert.equal(res.action, 'check')
    assert.ok(launched[0].includes(`path:${paths.home}`))
  })
})

describe('Self-review commit point', () => {
  function reviewCli(supervisor: { state: string }) {
    return async (args: string[]) => {
      if (args[0] === 'automations' && args[1] === 'runs') return { runs: [] }
      if (args[0] === 'terminal' && args[1] === 'list') {
        return { terminals: [{ handle: 'term_sup', tabId: 't1', leafId: 'l1', connected: true, writable: true }] }
      }
      if (args[0] === 'agent' && args[1] === 'list') return { agents: [{ paneKey: 't1:l1', state: supervisor.state, title: 'Supervisor' }] }
      return { messageId: 'msg_1' }
    }
  }

  it('reports the finished self-review once, at the /compact that follows it, with the check it covered', async () => {
    const paths = makeTempPaths()
    fs.writeFileSync(paths.completedPath, '6\n', 'utf8')
    fs.writeFileSync(paths.requestedPath, '6\n', 'utf8')
    const supervisor = { state: 'done' }
    const finished: number[] = []
    const settings = { ...TEST_SETTINGS, selfReviewEveryWakes: 50 }
    let nowMs = 1_000_000
    const wake = (mode: 'auto' | 'self-review' = 'auto') =>
      executeWake(settings, mode, {
        paths,
        cli: reviewCli(supervisor),
        skipLockCheck: true,
        nowMs: (nowMs += 60_000),
        onSelfReviewFinished: (check) => {
          finished.push(check)
        }
      })

    assert.equal((await wake('self-review')).action, 'self-review')
    assert.deepEqual(finished, [], 'the review has only been asked for')
    supervisor.state = 'working'
    assert.equal((await wake()).action, 'skipped')
    assert.deepEqual(finished, [], 'still reviewing')
    supervisor.state = 'done'
    assert.equal((await wake()).action, 'compact')
    assert.deepEqual(finished, [6])
    fs.writeFileSync(paths.completedPath, '7\n', 'utf8')
    assert.equal((await wake()).action, 'check')
    assert.deepEqual(finished, [6], 'a later wake does not report it again')
  })

  it('reports it when a relaunched supervisor makes the /compact unnecessary', async () => {
    const paths = makeTempPaths()
    fs.writeFileSync(paths.completedPath, '6\n', 'utf8')
    fs.writeFileSync(paths.requestedPath, '6\n', 'utf8')
    fs.writeFileSync(paths.wakeStatePath, JSON.stringify({ wakes: 3, lastReviewWake: 3, lastReviewCheck: 6, compactPending: true, lastReviewAtMs: 1 }))
    const finished: number[] = []
    const cli = async (args: string[]) => {
      if (args[0] === 'agent' && args[1] === 'installed') return { agents: [{ id: 'codex', default: true }] }
      if (args[0] === 'agent' && args[1] === 'launch') return { outcome: { handle: 'term_new' } }
      return { agents: [], terminals: [], worktrees: [], projects: [], runs: [] }
    }
    const res = await executeWake({ ...TEST_SETTINGS, supervisorTerminal: '', automationId: '' }, 'auto', {
      paths,
      cli,
      skipLockCheck: true,
      onSelfReviewFinished: (check) => {
        finished.push(check)
      }
    })
    assert.equal(res.action, 'check', res.message)
    assert.deepEqual(finished, [6])
  })

  it('does not report on an ordinary check, and a failing report never fails the wake', async () => {
    const paths = makeTempPaths()
    fs.writeFileSync(paths.completedPath, '2\n', 'utf8')
    fs.writeFileSync(paths.requestedPath, '2\n', 'utf8')
    const errors: string[] = []
    let calls = 0
    const settings = { ...TEST_SETTINGS, selfReviewEveryWakes: 50 }
    const res = await executeWake(settings, 'auto', {
      paths,
      cli: reviewCli({ state: 'done' }),
      skipLockCheck: true,
      onSelfReviewFinished: () => {
        calls += 1
      }
    })
    assert.equal(res.action, 'check')
    assert.equal(calls, 0)

    fs.writeFileSync(paths.wakeStatePath, JSON.stringify({ wakes: 3, lastReviewWake: 3, lastReviewCheck: 2, compactPending: true, lastReviewAtMs: 1 }))
    const compact = await executeWake(settings, 'auto', {
      paths,
      cli: reviewCli({ state: 'done' }),
      skipLockCheck: true,
      logError: (source, message) => errors.push(`${source}: ${message}`),
      onSelfReviewFinished: () => {
        throw new Error('commit failed')
      }
    })
    assert.equal(compact.action, 'compact')
    assert.ok(errors.some((e) => /commit failed/.test(e)), errors.join('\n'))
  })
})

describe('Ticket transition safety', () => {
  it('uses --to for Jira/Linear close and does not close on "do not close" or hold', async () => {
    const paths = makeTempPaths()
    fs.mkdirSync(paths.briefingsDir, { recursive: true })
    fs.writeFileSync(
      paths.openprojectIndexPath,
      JSON.stringify({
        'ALPHA-1': ['alpha', 'Bug', 'In Progress', 'User', '', '', 'jira', 'site-1'],
        'LIN-9': ['alpha', 'Task', 'Todo', 'User', '', '', 'linear', 'ws-1']
      })
    )
    const calls: string[][] = []
    const mockCli = async (args: string[]) => {
      calls.push(args)
      return { ok: true }
    }

    const noClose = await updateOpenProjectTicketsOnAnswer(['ALPHA-1'], 'Please do not close this yet', paths, mockCli, undefined, 'alpha')
    assert.deepEqual(noClose, { updated: [], errors: [] })
    assert.equal(calls.length, 0)

    const held = await updateOpenProjectTicketsOnAnswer(['ALPHA-1'], 'Keep on hold', paths, mockCli, 'hold', 'alpha')
    assert.deepEqual(held, { updated: [], errors: [] })

    const closed = await updateOpenProjectTicketsOnAnswer(['ALPHA-1', 'LIN-9'], 'Close ticket', paths, mockCli, 'close', 'alpha')
    assert.deepEqual(closed, { updated: ['ALPHA-1->Done', 'LIN-9->Done'], errors: [] })
    assert.ok(calls.some((c) => c[0] === 'jira' && c[1] === 'status' && c.includes('--to') && !c.includes('--status')))
    assert.ok(calls.some((c) => c[0] === 'linear' && c[1] === 'status' && c.includes('--to') && !c.includes('--status')))
  })
})

// ---------------------------------------------------------------- worker review fixes

type Row = Record<string, unknown>

interface FakeWorld {
  projects?: Row[]
  agents?: Row[]
  terminals?: Row[]
  terminalsTruncated?: boolean
  /** null makes `worktree list` fail. */
  worktrees?: Row[] | null
  override?: (args: string[]) => unknown
}

interface CliCall {
  args: string[]
  stdin?: string
  at: number
}

function worldCli(world: FakeWorld, calls: CliCall[]) {
  return async (args: string[], options?: { stdin?: string }): Promise<any> => {
    calls.push({ args, stdin: options?.stdin, at: Date.now() })
    const overridden = world.override?.(args)
    if (overridden !== undefined) return overridden
    const [a, b] = args
    if (a === 'project' && b === 'list') return { projects: world.projects || [] }
    if (a === 'agent' && b === 'list') return { agents: world.agents || [] }
    if (a === 'terminal' && b === 'list') {
      const terminals = world.terminals || []
      return { terminals, truncated: world.terminalsTruncated === true, totalCount: terminals.length + (world.terminalsTruncated ? 500 : 0) }
    }
    if (a === 'worktree' && b === 'list') {
      if (world.worktrees === null) throw new Error('worktree list unavailable')
      return { worktrees: world.worktrees || [], truncated: false }
    }
    if (a === 'orchestration' && b === 'send') return { messageId: 'msg_1' }
    return { messages: [], runs: [], workers: [], gates: [], automations: [], ok: true }
  }
}

const callsOf = (calls: CliCall[], a: string, b: string) => calls.filter((c) => c.args[0] === a && c.args[1] === b)

async function mountWith(
  paths: SupervisorPaths,
  cli: (args: string[], options?: { stdin?: string }) => Promise<any>,
  settings: Record<string, string | boolean | number> = {},
  extra: Record<string, unknown> = {},
  results: Record<string, unknown> = {}
) {
  const host = mockHost({
    settings: { supervisorTerminal: '', clockEnabled: false, ...settings },
    results: { 'editor.open': { opened: true }, 'workspace.open': { opened: true }, ...results }
  })
  const w = await mountWorker(
    {
      default: (orca) =>
        activate(orca, {
          paths,
          cli,
          probeLock: async () => false,
          acquireLock: async () => null as any,
          releaseLock: () => {},
          disableTimers: true,
          ...extra
        }),
      deactivate
    },
    { host }
  )
  return { host, w }
}

describe('Agents tab counts', () => {
  it('includes live subagents in totals while coverage and agent nodes stay session-based', async () => {
    const paths = makeTempPaths()
    const calls: CliCall[] = []
    const session = { orcaSessionId: 's1', paneKey: 't1:l1', agent: 'claude', state: 'working', mainAgentState: 'done', worktreeId: 'r1::/work/topic' }
    const { w } = await mountWith(paths, worldCli({
      projects: [{ id: 'p1', displayName: 'Alpha', kind: 'git', sourceRepoIds: ['r1'] }],
      agents: [session],
      override: ([a, b]) => a === 'worktree' && b === 'ps' ? {
        worktrees: [{ agents: [{ ...session, subagentObservation: 'live', subagents: [
          { id: 'a', state: 'working' }, { id: 'b', state: 'working' }, { id: 'c', state: 'idle' }
        ] }] }]
      } : undefined
    }, calls))
    try {
      const snap: any = await w.request('supervisor.snapshot')
      const { totalAgents, runningSubagents, working, idle } = snap.summary
      assert.deepEqual({ totalAgents, runningSubagents, working, idle }, { totalAgents: 3, runningSubagents: 2, working: 2, idle: 1 })
      const nodes: any[] = Object.values(snap.nodes)
      assert.equal(nodes.filter(n => n.kind === 'agent').length, 1)
      assert.match(nodes.find(n => n.kind === 'agent').subtitle, /2 subagents/)
      const alpha = nodes.find(n => n.kind === 'project' && n.label === 'Alpha')
      assert.deepEqual([alpha.metrics.totalChildren, alpha.metrics.workingChildren, alpha.metrics.doneChildren], [3, 2, 1])
      assert.match(alpha.subtitle, /3 agents/)
      assert.equal(snap.coverage[0].duplicate, false)
      assert.equal(snap.coverage[0].working, 1)
      assert.ok(callsOf(calls, 'worktree', 'ps').some(({ args }) => args.includes('local') && args.includes('2000')))
    } finally {
      await w.deactivate()
    }
  })
})

const ISSUED_KEY = 'supervisor.issuedOptions'
const UNTRUSTED_CLOSE_RE = /Close refused: refresh the blocker document and try again/

interface StorageFaults {
  getFails?: boolean
  getHangs?: boolean
  /** Answers a get of the offered options only after this much (mocked) time. */
  getDelayMs?: number
  setFails?: boolean
  /** Resolves a storage.set of the offered options only when the returned promise settles. */
  setGate?: () => Promise<void>
}

/** A host whose storage lives in `store` (so it survives a worker restart) and fails on demand. */
function faultyStorageHost(store: Record<string, unknown>, faults: StorageFaults) {
  return mockHost({
    settings: { supervisorTerminal: '', clockEnabled: false },
    results: {
      'editor.open': { opened: true },
      'workspace.open': { opened: true },
      'storage.get': ({ key }: { key: string }) => {
        if (key === ISSUED_KEY && faults.getFails) throw new Error('storage unavailable')
        if (key === ISSUED_KEY && faults.getHangs) return new Promise(() => {})
        if (key === ISSUED_KEY && faults.getDelayMs) {
          return new Promise((resolve) => setTimeout(() => resolve({ value: store[key] ?? null }), faults.getDelayMs))
        }
        return { value: key in store ? store[key] : null }
      },
      'storage.set': async ({ key, value }: { key: string; value: unknown }) => {
        if (key === ISSUED_KEY && faults.setFails) throw new Error('storage full')
        if (key === ISSUED_KEY && faults.setGate) await faults.setGate()
        store[key] = value
        return { ok: true }
      }
    }
  })
}

/** Awaits `promise` while moving the mocked clock on in steps, failing instead of hanging. */
async function settleWithMockedTime<T>(promise: Promise<T>, stepMs = 5_000, maxSteps = 30): Promise<T> {
  let outcome = null as { ok: true; value: T } | { ok: false; err: unknown } | null
  promise.then((value) => { outcome = { ok: true, value } }, (err: unknown) => { outcome = { ok: false, err } })
  const turns = async (n: number) => {
    for (let j = 0; j < n; j++) await new Promise((r) => setImmediate(r))
  }
  for (let i = 0; i < maxSteps && !outcome; i++) {
    await turns(200)
    mock.timers.tick(stepMs)
  }
  await turns(200)
  const settled = outcome as typeof outcome
  if (!settled) throw new Error(`still pending after ${(stepMs * maxSteps) / 1000} s of mocked time`)
  if (!settled.ok) throw settled.err
  return settled.value
}

function mountOnHost(host: ReturnType<typeof mockHost>, paths: SupervisorPaths, calls: CliCall[], extra: Record<string, unknown> = {}) {
  return mountWorker(
    {
      default: (orca) =>
        activate(orca, {
          paths,
          cli: worldCli({}, calls),
          probeLock: async () => false,
          acquireLock: async () => null as any,
          releaseLock: () => {},
          disableTimers: true,
          ...extra
        }),
      deactivate
    },
    { host }
  )
}

const SUPERVISOR_WORLD: FakeWorld = {
  projects: [{ id: 'p1', displayName: 'alpha', kind: 'git', sourceRepoIds: ['r1'] }],
  terminals: [
    { handle: 'term_sup', tabId: 't1', leafId: 'l1', connected: true, writable: true },
    { handle: 'term_w', tabId: 't2', leafId: 'l2', connected: true, writable: true }
  ],
  agents: [
    { orcaSessionId: 's1', agent: 'claude', state: 'done', title: 'Orca backlog supervisor', paneKey: 't1:l1' },
    { orcaSessionId: 's2', agent: 'codex', state: 'working', title: 'Worker', paneKey: 't2:l2', worktreeId: 'r1::/tmp/alpha' }
  ]
}

describe('worker: supervisor handle and sendMail', () => {
  it('sends from the supervisor found by title and persists it when the setting is empty', async () => {
    const paths = makeTempPaths()
    const calls: CliCall[] = []
    const { host, w } = await mountWith(paths, worldCli(SUPERVISOR_WORLD, calls))

    const snap: any = await w.request('supervisor.snapshot')
    await w.request('supervisor.sendMail', { to: 'term_w', body: 'hello', subject: 'Hi' })

    assert.equal(snap.clock.supervisorTerminal, 'term_sup')
    const send = callsOf(calls, 'orchestration', 'send')
    assert.equal(send.length, 1)
    assert.equal(send[0].args[send[0].args.indexOf('--from') + 1], 'term_sup')
    assert.equal(host.data().settings.supervisorTerminal, 'term_sup')
    await w.deactivate()
  })

  it('refuses to send when no supervisor terminal is known, before any CLI send', async () => {
    const paths = makeTempPaths()
    const calls: CliCall[] = []
    const world: FakeWorld = { ...SUPERVISOR_WORLD, agents: [SUPERVISOR_WORLD.agents![1]] }
    const { w } = await mountWith(paths, worldCli(world, calls))

    await assert.rejects(
      () => w.request('supervisor.sendMail', { to: 'term_w', body: 'hello' }),
      /No supervisor terminal is known; cannot send/
    )
    assert.equal(callsOf(calls, 'orchestration', 'send').length, 0)
    await w.deactivate()
  })

  it('forgets the supervisor once a complete listing no longer shows it, but not on a failed listing', async () => {
    const paths = makeTempPaths()
    const calls: CliCall[] = []
    const world: FakeWorld = { ...SUPERVISOR_WORLD, agents: [...SUPERVISOR_WORLD.agents!] }
    const { w } = await mountWith(paths, worldCli(world, calls))
    await w.request('supervisor.refresh')

    world.override = (args) => {
      if (args[0] === 'terminal' && args[1] === 'list') throw new Error('terminal list timed out')
      return undefined
    }
    await w.request('supervisor.refresh')
    // A failed listing keeps the known handle: sending (to the supervisor itself) still works.
    await w.request('supervisor.sendMail', { to: 'term_sup', body: 'still here' })
    assert.equal(callsOf(calls, 'orchestration', 'send').length, 1)

    world.override = undefined
    world.agents = [SUPERVISOR_WORLD.agents![1]]
    world.terminals = [SUPERVISOR_WORLD.terminals![1]]
    await w.request('supervisor.refresh')
    await assert.rejects(() => w.request('supervisor.sendMail', { to: 'term_w', body: 'hello' }), /No supervisor terminal is known/)
    assert.equal(callsOf(calls, 'orchestration', 'send').length, 1)
    await w.deactivate()
  })

  it('rejects an unknown recipient', async () => {
    const paths = makeTempPaths()
    const calls: CliCall[] = []
    const { w } = await mountWith(paths, worldCli(SUPERVISOR_WORLD, calls))

    await assert.rejects(() => w.request('supervisor.sendMail', { to: 'term_nobody', body: 'x' }), /Unknown recipient/)
    assert.equal(callsOf(calls, 'orchestration', 'send').length, 0)
    await w.deactivate()
  })
})

describe('worker: briefingAction validation', () => {
  function seedTrackerBlockers(paths: SupervisorPaths) {
    const row = (title: string) => ['alpha', title, 'On hold', 'User', '', '', 'jira', 'site-1']
    fs.writeFileSync(
      paths.openprojectIndexPath,
      JSON.stringify({
        'ALPHA-1': row('One'),
        'ALPHA-2': row('Two'),
        'ALPHA-3': row('Three'),
        'ALPHA-4': row('Need archive access to past review comments')
      })
    )
    // Only ALPHA-4 has a brief, and that brief offers close.
    fs.writeFileSync(
      path.join(paths.plansDir, 'decisions/alpha.json'),
      JSON.stringify([
        {
          id: 'ALPHA-4',
          tasks: ['ALPHA-4'],
          evidence: 'ALPHA-4 is on hold in Jira',
          question: 'Grant archive access, or close ALPHA-4?',
          options: [
            { label: 'Grant archive access', pros: 'Review can continue', cons: 'Wider access' },
            { label: 'Close ALPHA-4 without access', pros: 'No access change', cons: 'Review stops', action: 'close' }
          ],
          recommendation: 'Option 1: the review needs the archive',
          impact: 'Review of past comments waits',
          parallel: 'Other alpha work continues'
        }
      ])
    )
  }
  const closeAnswer = (id: string) => ({ project: 'alpha', cmd: 'answer', ids: [id], detail: 'Close it', action: 'close' })

  it('treats a bogus action as custom with no tracker call, and accepts comma-separated ids', async () => {
    const paths = makeTempPaths()
    seedTrackerBlockers(paths)
    const calls: CliCall[] = []
    const { w } = await mountWith(paths, worldCli({}, calls))

    const res: any = await w.request('supervisor.briefingAction', {
      project: 'alpha', cmd: 'answer', ids: ' ALPHA-1 , ', detail: 'Do it my way', action: 'bogus'
    })

    const last = readLedger(paths).at(-1)!
    assert.deepEqual(last.ids, ['ALPHA-1'])
    assert.equal(last.action, 'custom')
    assert.deepEqual(res.trackerErrors, [])
    assert.equal(calls.filter((c) => c.args[0] === 'jira').length, 0)
    await w.deactivate()
  })

  it('rejects close for an item whose generated document offered no close option', async () => {
    const paths = makeTempPaths()
    seedTrackerBlockers(paths)
    const calls: CliCall[] = []
    const { w } = await mountWith(paths, worldCli({}, calls))

    const doc: any = await w.request('supervisor.openBlockerEditor', { project: 'alpha', open: false })
    const card = doc.data.blockers.find((b: any) => b.id === 'ALPHA-2')
    assert.ok(card.options.every((o: any) => o.action !== 'close'))

    await assert.rejects(
      () => w.request('supervisor.briefingAction', { project: 'alpha', cmd: 'answer', ids: ['ALPHA-2'], detail: 'Close', action: 'close' }),
      /Close was not offered for ALPHA-2/
    )
    assert.equal(readLedger(paths).length, 0)
    await w.deactivate()
  })

  it('still rejects a close the document never offered after the worker restarts', async () => {
    const paths = makeTempPaths()
    seedTrackerBlockers(paths)
    const calls: CliCall[] = []
    const host = mockHost({ settings: { supervisorTerminal: '', clockEnabled: false }, results: { 'editor.open': { opened: true } } })
    const mountOn = () =>
      mountWorker(
        {
          default: (orca) =>
            activate(orca, {
              paths,
              cli: worldCli({}, calls),
              probeLock: async () => false,
              acquireLock: async () => null as any,
              releaseLock: () => {},
              disableTimers: true
            }),
          deactivate
        },
        { host }
      )
    const first = await mountOn()
    await first.request('supervisor.openBlockerEditor', { project: 'alpha', open: false })
    await first.deactivate()

    const second = await mountOn()
    await assert.rejects(
      () => second.request('supervisor.briefingAction', { project: 'alpha', cmd: 'answer', ids: ['ALPHA-2'], detail: 'Close', action: 'close' }),
      /Close was not offered for ALPHA-2/
    )
    assert.equal(readLedger(paths).length, 0)
    assert.equal(calls.filter((c) => c.args[0] === 'jira').length, 0)
    await second.deactivate()
  })

  it('refuses close after a restart whose storage.get rejects, with no CLI call or ledger write', async () => {
    const paths = makeTempPaths()
    seedTrackerBlockers(paths)
    const store: Record<string, unknown> = {}
    const faults: StorageFaults = {}
    const host = faultyStorageHost(store, faults)
    const calls: CliCall[] = []
    const first = await mountOnHost(host, paths, calls)
    const doc: any = await first.request('supervisor.openBlockerEditor', { project: 'alpha', open: false })
    // No brief was written for ALPHA-2, so its card offers nothing beyond hold and a custom answer.
    assert.deepEqual(doc.data.blockers.find((b: any) => b.id === 'ALPHA-2').options, [])
    await first.deactivate()

    faults.getFails = true
    const second = await mountOnHost(host, paths, calls)
    const before = calls.length
    await assert.rejects(() => second.request('supervisor.briefingAction', closeAnswer('ALPHA-2')), UNTRUSTED_CLOSE_RE)
    assert.equal(calls.length, before)
    assert.equal(readLedger(paths).length, 0)
    await second.deactivate()
  })

  it('refuses close after a restart when storage.set failed while the document was generated', async () => {
    const paths = makeTempPaths()
    seedTrackerBlockers(paths)
    const store: Record<string, unknown> = {}
    const faults: StorageFaults = { setFails: true }
    const host = faultyStorageHost(store, faults)
    const calls: CliCall[] = []
    const first = await mountOnHost(host, paths, calls)
    await first.request('supervisor.openBlockerEditor', { project: 'alpha', open: false })
    await assert.rejects(() => first.request('supervisor.briefingAction', closeAnswer('ALPHA-2')), UNTRUSTED_CLOSE_RE)
    await first.deactivate()

    faults.setFails = false
    const second = await mountOnHost(host, paths, calls)
    await assert.rejects(() => second.request('supervisor.briefingAction', closeAnswer('ALPHA-2')), UNTRUSTED_CLOSE_RE)
    assert.equal(readLedger(paths).length, 0)
    assert.equal(calls.filter((c) => c.args[0] === 'jira').length, 0)
    await second.deactivate()
  })

  for (const malformed of [[], 'x', { alpha: 5 }]) {
    it(`refuses close on malformed stored options ${JSON.stringify(malformed)} until the document is regenerated`, async () => {
      const paths = makeTempPaths()
      seedTrackerBlockers(paths)
      const store: Record<string, unknown> = { [ISSUED_KEY]: malformed }
      const calls: CliCall[] = []
      const w = await mountOnHost(faultyStorageHost(store, {}), paths, calls)

      await assert.rejects(() => w.request('supervisor.briefingAction', closeAnswer('ALPHA-4')), UNTRUSTED_CLOSE_RE)
      const doc: any = await w.request('supervisor.openBlockerEditor', { project: 'alpha', open: false })
      assert.ok(doc.data.blockers.find((b: any) => b.id === 'ALPHA-4').options.some((o: any) => o.action === 'close'))
      await w.request('supervisor.briefingAction', closeAnswer('ALPHA-4'))

      assert.equal(readLedger(paths).at(-1)!.action, 'close')
      assert.ok(calls.some((c) => c.args[0] === 'jira' && c.args[1] === 'status' && c.args.includes('ALPHA-4')))
      assert.ok(!Array.isArray(store[ISSUED_KEY]) && typeof store[ISSUED_KEY] === 'object')
      await w.deactivate()
    })
  }

  it('still accepts a close for an id no document was ever generated for', async () => {
    const paths = makeTempPaths()
    seedTrackerBlockers(paths)
    const calls: CliCall[] = []
    const w = await mountOnHost(faultyStorageHost({}, {}), paths, calls)

    await w.request('supervisor.briefingAction', closeAnswer('ALPHA-1'))

    assert.equal(readLedger(paths).at(-1)!.action, 'close')
    assert.ok(calls.some((c) => c.args[0] === 'jira' && c.args[1] === 'status' && c.args.includes('ALPHA-1')))
    await w.deactivate()
  })

  it('times out a storage.get that never resolves and refuses close', async () => {
    const paths = makeTempPaths()
    seedTrackerBlockers(paths)
    const calls: CliCall[] = []
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const w = await mountOnHost(faultyStorageHost({}, { getHangs: true }), paths, calls)

      await assert.rejects(() => settleWithMockedTime(w.request('supervisor.briefingAction', closeAnswer('ALPHA-2'))), UNTRUSTED_CLOSE_RE)

      assert.equal(readLedger(paths).length, 0)
      assert.equal(calls.filter((c) => c.args[0] === 'jira').length, 0)
      // No w.deactivate(): the fake host would wait for the get that never answers; afterEach deactivates.
    } finally {
      mock.timers.reset()
    }
  })

  // The fake host answers calls in order, so a get that never answers would stall every later host
  // call; a get slower than the timeout shows that generation goes on and saves without it.
  it('generates and saves the document when storage.get answers only after the timeout', async () => {
    const paths = makeTempPaths()
    seedTrackerBlockers(paths)
    const store: Record<string, unknown> = {}
    const calls: CliCall[] = []
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const w = await mountOnHost(faultyStorageHost(store, { getDelayMs: 60_000 }), paths, calls)

      await assert.rejects(() => settleWithMockedTime(w.request('supervisor.briefingAction', closeAnswer('ALPHA-2'))), UNTRUSTED_CLOSE_RE)
      const doc: any = await settleWithMockedTime(w.request('supervisor.openBlockerEditor', { project: 'alpha', open: false }))

      assert.ok(doc.data.blockers.some((b: any) => b.id === 'ALPHA-2'))
      assert.ok(Object.keys(store[ISSUED_KEY] as object).includes('alpha\0ALPHA-2'))
      assert.ok(fs.existsSync(path.join(paths.briefingsDir, 'alpha.mentat')))
      await w.deactivate()
    } finally {
      mock.timers.reset()
    }
  })

  it('keeps the stored record and the file from the same document when two generations overlap', async () => {
    const paths = makeTempPaths()
    seedTrackerBlockers(paths)
    const host = mockHost({ settings: { supervisorTerminal: '', clockEnabled: false }, results: { 'editor.open': { opened: true } } })
    let releaseFirst: () => void = () => {}
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    let issuedSets = 0
    // The host applies each set when it is made; only the first one's answer comes back late.
    const lateFirstSet = (orca: any) => {
      const storage = {
        get: (key: string) => orca.storage.get(key),
        set: async (key: string, value: any) => {
          await orca.storage.set(key, value)
          if (key === ISSUED_KEY && ++issuedSets === 1) await firstGate
        }
      }
      return Object.create(orca, { storage: { value: storage } })
    }
    const w = await mountWorker(
      {
        default: (orca) =>
          activate(lateFirstSet(orca), {
            paths, cli: worldCli({}, []), probeLock: async () => false, acquireLock: async () => null as any, releaseLock: () => {}, disableTimers: true
          }),
        deactivate
      },
      { host }
    )
    const flushTurns = async () => {
      for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r))
    }

    const first = w.request('supervisor.openBlockerEditor', { project: 'alpha', open: false })
    await flushTurns()
    assert.equal(issuedSets, 1)
    // The brief is rewritten without its close option, so the second document no longer offers close for ALPHA-4.
    const briefPath = path.join(paths.plansDir, 'decisions/alpha.json')
    const briefs = JSON.parse(fs.readFileSync(briefPath, 'utf8'))
    const withoutClose = briefs.map((b: any) => ({ ...b, options: b.options.map(({ action: _action, ...o }: any) => o) }))
    fs.writeFileSync(briefPath, JSON.stringify(withoutClose))
    const second = w.request('supervisor.openBlockerEditor', { project: 'alpha', open: false })
    await flushTurns()
    releaseFirst()
    await Promise.all([first, second])

    const stored = host.data().storage[ISSUED_KEY] as Record<string, string[]>
    const recorded = Object.fromEntries(
      Object.entries(stored).filter(([k]) => k.startsWith('alpha\0')).map(([k, v]) => [k.slice(6), [...v].sort()])
    )
    const file = JSON.parse(fs.readFileSync(path.join(paths.briefingsDir, 'alpha.mentat'), 'utf8'))
    const onDisk = Object.fromEntries(
      [...file.blockers, ...file.decisions].map((i: any) => [i.id, [...new Set(i.options.map((o: any) => o.action))].sort()])
    )
    assert.deepEqual(recorded, onDisk)
    assert.ok(!onDisk['ALPHA-4'].includes('close'), 'the later document wins')
    await w.deactivate()
  })

  it('generates the document again after a generation for the same project failed', async () => {
    const paths = makeTempPaths()
    seedTrackerBlockers(paths)
    const w = await mountOnHost(faultyStorageHost({}, {}), paths, [])
    fs.rmSync(paths.briefingsDir, { recursive: true, force: true })
    fs.writeFileSync(paths.briefingsDir, 'not a folder')

    await assert.rejects(() => w.request('supervisor.openBlockerEditor', { project: 'alpha', open: false }))
    fs.rmSync(paths.briefingsDir)
    const doc: any = await w.request('supervisor.openBlockerEditor', { project: 'alpha', open: false })

    assert.equal(doc.ok, true)
    assert.ok(fs.existsSync(path.join(paths.briefingsDir, 'alpha.mentat')))
    await w.deactivate()
  })

  it('accepts a proceed answer while the offered-options record is untrustworthy', async () => {
    const paths = makeTempPaths()
    seedTrackerBlockers(paths)
    const calls: CliCall[] = []
    const w = await mountOnHost(faultyStorageHost({}, { getFails: true }), paths, calls)

    await assert.rejects(() => w.request('supervisor.briefingAction', closeAnswer('ALPHA-2')), UNTRUSTED_CLOSE_RE)
    await w.request('supervisor.briefingAction', { ...closeAnswer('ALPHA-2'), detail: 'Go ahead', action: 'proceed' })

    assert.equal(readLedger(paths).at(-1)!.action, 'proceed')
    await w.deactivate()
  })

  it('forwards scope to the ledger and returns tracker errors for an array of ids', async () => {
    const paths = makeTempPaths()
    seedTrackerBlockers(paths)
    const calls: CliCall[] = []
    const world: FakeWorld = {
      override: (args) => {
        if (args[0] === 'jira' && args[1] === 'comment') throw new Error('jira down')
        return undefined
      }
    }
    const { w } = await mountWith(paths, worldCli(world, calls))
    const scope = `Exact request text ${'x'.repeat(700)}`

    const res: any = await w.request('supervisor.briefingAction', {
      project: 'alpha', cmd: 'answer', ids: ['ALPHA-3', ' ALPHA-3'], detail: 'Proceed', action: 'proceed', scope
    })

    const last = readLedger(paths).at(-1)!
    assert.deepEqual(last.ids, ['ALPHA-3'])
    assert.equal(last.scope, scope)
    assert.equal(last.action, 'proceed')
    assert.equal(res.trackerErrors.length, 1)
    assert.match(res.trackerErrors[0], /ALPHA-3: jira down/)
    assert.match(res.message, /Ticket update failed/)
    await w.deactivate()
  })

  it("does not update another project's ticket when an answer in this project names its id", async () => {
    const paths = makeTempPaths()
    fs.writeFileSync(paths.openprojectIndexPath, JSON.stringify({ 'BETA-9': ['beta', 'Other', 'Todo', 'U', '', '', 'jira', 'site-1'] }))
    const draft = { id: 'BETA-9', tasks: ['T1'], evidence: 'ev', question: 'Q?', options: ['A', 'B'], recommendation: 'A', impact: 'low', parallel: 'yes' }
    fs.writeFileSync(path.join(paths.plansDir, 'decisions', 'alpha.json'), JSON.stringify([draft]))
    const calls: CliCall[] = []
    const { w } = await mountWith(paths, worldCli({}, calls))

    const res: any = await w.request('supervisor.briefingAction', { project: 'alpha', cmd: 'answer', ids: 'BETA-9', detail: 'A', action: 'proceed' })

    assert.equal(readLedger(paths).at(-1)!.kind, 'answer')
    assert.equal(calls.filter((c) => c.args[0] === 'jira').length, 0)
    assert.match(res.trackerErrors.join(';'), /BETA-9: belongs to scope 'beta', not project alpha/)
    await w.deactivate()
  })

  it('does not pass an action for non-answer commands', async () => {
    const paths = makeTempPaths()
    const { w } = await mountWith(paths, worldCli({}, []))

    await w.request('supervisor.briefingAction', { project: 'alpha', cmd: 'reported', ids: 'AUD-1', detail: 'done', action: 'close' })

    const last = readLedger(paths).at(-1)!
    assert.equal(last.kind, 'reported')
    assert.equal(last.action, undefined)
    await w.deactivate()
  })
})

describe('worker: document items', () => {
  const view = (over: Record<string, unknown> = {}): any => ({
    id: 'ALPHA-4',
    kind: 'blocker',
    briefStatus: 'complete',
    problems: [],
    options: [
      { label: 'Grant access', action: 'proceed', recommended: true },
      { label: 'Close it', action: 'close', recommended: false }
    ],
    facts: [],
    sources: [],
    sourceMessages: [],
    history: [],
    ...over
  })

  it('records the verbatim request and leaves the recommendation when nothing restricts action', () => {
    const item = withScope(view(), 'ALPHA-4: grant archive access to past review comments')
    assert.equal(item.scope, 'ALPHA-4: grant archive access to past review comments')
    assert.equal(item.restriction, undefined)
    assert.deepEqual(item.options.map((o) => o.recommended), [true, false])
  })

  it('clears every recommended mark and names the phrase when the request restricts action', () => {
    const item = withScope(view(), 'Plan only: do not apply the DNS change')
    assert.ok(item.restriction)
    assert.ok(item.options.every((o) => !o.recommended))
    assert.deepEqual(item.options.map((o) => o.action), ['proceed', 'close'])
  })

  it('adds nothing for an empty request', () => {
    const base = view()
    assert.equal(withScope(base, '  '), base)
  })

  it('lists the actions each item offered, with an empty action for an option that names none', () => {
    const offered = offeredActions([view(), { id: 'raw', options: [{}] }])
    assert.deepEqual([...offered.get('ALPHA-4')!].sort(), ['close', 'proceed'])
    assert.deepEqual([...offered.get('raw')!], [''])
  })

  it('writes scope into the generated document and sends a restricted item without a recommendation', async () => {
    const paths = makeTempPaths()
    fs.writeFileSync(
      paths.openprojectIndexPath,
      JSON.stringify({ 'ALPHA-4': ['alpha', 'Plan only: do not apply', 'On hold', 'User', '', '', 'jira', 'site-1'] })
    )
    fs.writeFileSync(
      path.join(paths.plansDir, 'decisions/alpha.json'),
      JSON.stringify([
        {
          id: 'ALPHA-4', tasks: ['ALPHA-4'], evidence: 'e', question: 'Apply it?',
          options: [{ label: 'Apply' }, { label: 'Wait' }], recommendation: 'Option 1: apply', impact: 'i', parallel: 'p'
        }
      ])
    )
    const { w } = await mountWith(paths, worldCli({}, []))

    const doc: any = await w.request('supervisor.openBlockerEditor', { project: 'alpha', open: false })

    const card = doc.data.blockers.find((b: any) => b.id === 'ALPHA-4')
    assert.match(card.scope, /Plan only: do not apply/)
    assert.equal(card.restriction, 'plan only')
    assert.ok(card.options.every((o: any) => o.recommended === false))
    await w.deactivate()
  })
})

describe('worker: openFile', () => {
  function seedFiles(home: string) {
    const proj = path.join(home, 'Developer', 'proj')
    fs.mkdirSync(path.join(proj, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(proj, 'a.md'), 'a')
    fs.writeFileSync(path.join(proj, 'sub', 'b.md'), 'b')
    fs.mkdirSync(path.join(home, '.ssh'), { recursive: true })
    fs.writeFileSync(path.join(home, '.ssh', 'id_ed25519'), 'secret')
    fs.symlinkSync(path.join(home, '.ssh', 'id_ed25519'), path.join(proj, 'escape'))
    return proj
  }

  function fileWorld(home: string, proj: string, worktrees: Row[] | null, withHomeAgent = true): FakeWorld {
    const world: FakeWorld = {
      projects: [{ id: 'p1', displayName: 'proj', kind: 'git', sourceRepoIds: ['r1', 'r2', 'r3'] }],
      terminals: [],
      agents: [
        { orcaSessionId: 's1', agent: 'codex', state: 'working', title: 'Root', paneKey: 'a:1', worktreeId: `r1::${proj}` },
        { orcaSessionId: 's2', agent: 'codex', state: 'working', title: 'Nested', paneKey: 'a:2', worktreeId: `r2::${proj}/sub` },
        { orcaSessionId: 's3', agent: 'codex', state: 'working', title: 'Home', paneKey: 'a:3', worktreeId: `r3::${home}` }
      ],
      worktrees
    }
    return withHomeAgent ? world : { ...world, agents: world.agents!.slice(0, 2) }
  }

  it('rejects unsafe links and paths', async () => {
    const paths = makeTempPaths()
    const proj = seedFiles(paths.home)
    const calls: CliCall[] = []
    const { w } = await mountWith(paths, worldCli(fileWorld(paths.home, proj, []), calls))
    await w.request('supervisor.snapshot')

    for (const target of [
      'http://evil.example/x',
      'https://user@github.com/x',
      'https://evil.example/x',
      'https://github.com:8443/x',
      'javascript:alert(1)',
      '/etc/passwd',
      path.join(proj, 'escape'),
      '~/.ssh/id_ed25519'
    ]) {
      await assert.rejects(() => w.request('supervisor.openFile', { target, project: 'proj' }), Error, target)
    }
    assert.equal(callsOf(calls, 'tab', 'create').length, 0)
    assert.equal(callsOf(calls, 'file', 'open').length, 0)
    await w.deactivate()
  })

  it('opens allow-listed links and files under the longest workspace root', async () => {
    const paths = makeTempPaths()
    const proj = seedFiles(paths.home)
    const calls: CliCall[] = []
    const { host, w } = await mountWith(paths, worldCli(fileWorld(paths.home, proj, []), calls), {
      allowedLinkHosts: 'Docs.Example.com, other.example:8443'
    })
    await w.request('supervisor.snapshot')

    await w.request('supervisor.openFile', { target: 'https://github.com/org/repo/pull/1' })
    await w.request('supervisor.openFile', { target: 'https://docs.example.com/page' })
    await w.request('supervisor.openFile', { target: 'https://other.example:8443/x' })
    await assert.rejects(() => w.request('supervisor.openFile', { target: 'https://other.example/x' }), /not allowed/)
    const nested: any = await w.request('supervisor.openFile', { target: path.join(proj, 'sub', 'b.md'), project: 'proj' })
    const root: any = await w.request('supervisor.openFile', { target: 'a.md', project: 'proj' })

    assert.deepEqual(callsOf(calls, 'tab', 'create').map((c) => c.args[3]), [
      'https://github.com/org/repo/pull/1',
      'https://docs.example.com/page',
      'https://other.example:8443/x'
    ])
    assert.equal(nested.kind, 'editor')
    assert.equal(root.kind, 'editor')
    assert.deepEqual(host.callsOf('editor.open'), [
      { workspaceId: `r2::${proj}/sub`, path: 'b.md' },
      { workspaceId: `r1::${proj}`, path: 'a.md' }
    ])
    await w.deactivate()
  })

  it('adds a project folder only for a project Mentat knows', async () => {
    const paths = makeTempPaths()
    for (const name of ['alpha', 'secret']) {
      fs.mkdirSync(path.join(paths.home, 'Developer', name), { recursive: true })
      fs.writeFileSync(path.join(paths.home, 'Developer', name, 'notes.md'), name)
    }
    const calls: CliCall[] = []
    const { w } = await mountWith(paths, worldCli({ worktrees: [] }, calls))

    const known: any = await w.request('supervisor.openFile', { target: 'notes.md', project: 'alpha' })
    assert.equal(known.ok, true)
    await assert.rejects(() => w.request('supervisor.openFile', { target: 'notes.md', project: 'secret' }), /Refusing to open/)
    await w.deactivate()
  })

  it('ignores workspace roots of nodes on paired hosts', () => {
    const node = (id: string, host: string, worktreePath: string) =>
      ({ id, kind: 'agent', label: id, parentId: null, subtitle: '', state: 'idle', host, childrenIds: [], worktreePath, workspaceId: `w-${id}::${worktreePath}` }) as any
    const roots = snapshotWorkspaceRoots({ nodes: { a: node('a', 'local', '/srv/local'), b: node('b', 'paired-1', '/srv/remote') } })
    assert.deepEqual([...new Set(roots.map((r) => r.root))], ['/srv/local'])
  })

  it('opens reports through the home workspace, or with file open when it cannot be resolved', async () => {
    const paths = makeTempPaths()
    const proj = seedFiles(paths.home)
    const report = path.join(paths.home, 'reports', 'orca-backlog.md')

    const resolvedCalls: CliCall[] = []
    const resolved = await mountWith(
      paths,
      worldCli(fileWorld(paths.home, proj, [{ id: `home-repo::${paths.home}`, path: paths.home }], false), resolvedCalls)
    )
    await resolved.w.request('supervisor.openFile', { target: report })
    assert.deepEqual(resolved.host.callsOf('editor.open'), [
      { workspaceId: `home-repo::${paths.home}`, path: path.join('reports', 'orca-backlog.md') }
    ])
    await resolved.w.deactivate()

    const fallbackCalls: CliCall[] = []
    const fallback = await mountWith(paths, worldCli(fileWorld(paths.home, proj, null, false), fallbackCalls))
    const res: any = await fallback.w.request('supervisor.openFile', { target: report })
    assert.equal(res.kind, 'cli')
    assert.deepEqual(callsOf(fallbackCalls, 'file', 'open').map((c) => c.args[2]), [report])
    // A briefing is never written while its location is unknown.
    await assert.rejects(
      () => fallback.w.request('supervisor.openBlockerEditor', { project: 'alpha', open: true }),
      /worktree list unavailable/
    )
    assert.equal(fs.existsSync(path.join(paths.briefingsDir, 'alpha.mentat')), false)
    assert.equal(fallback.host.callsOf('editor.open').length, 0)
    await fallback.w.deactivate()
  })

  /** A worker whose home folder is an Orca workspace, with v3 stored, approved and active. */
  async function mountPrompts(resolveHome = true, results: Record<string, unknown> = {}) {
    const paths = makeTempPaths()
    const proj = seedFiles(paths.home)
    const v3 = 'Version three. Check {cycle}, then write {completed_path}.'
    fs.writeFileSync(path.join(paths.promptDir, 'supervisor-prompt-v3.txt'), v3, 'utf8')
    fs.rmSync(paths.promptFile, { force: true })
    fs.symlinkSync('supervisor-prompt-v3.txt', paths.promptFile)
    const calls: CliCall[] = []
    const worktrees = resolveHome ? [{ id: `home-repo::${paths.home}`, path: paths.home }] : null
    const mounted = await mountWith(paths, worldCli(fileWorld(paths.home, proj, worktrees, false), calls), {}, {}, results)
    return { ...mounted, paths, calls, v3, homeId: `home-repo::${paths.home}` }
  }
  const promptRel = (name: string) => path.join('prompts', 'orca-supervisor', name)

  it('View opens the real file of the selected prompt version in an editor tab and shows its workspace', async () => {
    const { w, host, homeId } = await mountPrompts()

    const res: any = await w.request('supervisor.openPromptVersion', { version: 'supervisor-prompt-v3.txt' })
    await w.request('supervisor.openPromptVersion', { version: 'supervisor-prompt-v3' })

    assert.deepEqual(res, { ok: true, kind: 'editor', path: promptRel('supervisor-prompt-v3.txt'), readOnlyCopy: false })
    assert.deepEqual(host.callsOf('editor.open'), [
      { workspaceId: homeId, path: promptRel('supervisor-prompt-v3.txt') },
      { workspaceId: homeId, path: promptRel('supervisor-prompt-v3.txt') }
    ])
    assert.deepEqual(host.callsOf('workspace.open')[0], { workspaceId: homeId })
    await w.deactivate()
  })

  it('View falls back to a focused file open when no workspace holds the prompt directory', async () => {
    const { w, host, calls, paths } = await mountPrompts(false)

    const res: any = await w.request('supervisor.openPromptVersion', { version: 'supervisor-prompt-v3' })

    const file = fs.realpathSync(path.join(paths.promptDir, 'supervisor-prompt-v3.txt'))
    assert.equal(res.kind, 'cli')
    assert.deepEqual(callsOf(calls, 'file', 'open').map((c) => c.args.slice(2)), [[file, '--focus']])
    assert.equal(host.callsOf('editor.open').length, 0)
    await w.deactivate()
  })

  it('View takes a version name, never a path', async () => {
    const { w, host, calls, paths } = await mountPrompts()
    const secret = path.join(paths.home, '.ssh', 'id_ed25519')
    fs.symlinkSync(secret, path.join(paths.promptDir, 'sneaky.txt'))

    for (const version of ['../evil', '../../.ssh/id_ed25519', secret, 'a/b', 'a\\b', '..', 'current', 'current.txt']) {
      await assert.rejects(() => w.request('supervisor.openPromptVersion', { version }), /Invalid prompt version name|current\.txt/, version)
    }
    await assert.rejects(() => w.request('supervisor.openPromptVersion', { version: 'supervisor-prompt-v99' }), /not found/)
    await assert.rejects(() => w.request('supervisor.openPromptVersion', { version: 'sneaky' }), /outside the prompt directory/)
    await assert.rejects(() => w.request('supervisor.openPromptVersion', { version: '' }), /needs a prompt version name/)
    await assert.rejects(
      () => w.request('supervisor.openPromptVersion', { path: path.join(paths.promptDir, 'supervisor-prompt-v3.txt') }),
      /needs a prompt version name/
    )

    assert.equal(host.callsOf('editor.open').length, 0)
    assert.equal(callsOf(calls, 'file', 'open').length, 0)
    await w.deactivate()
  })

  it('View of the built-in default opens a marked read-only copy in the state directory', async () => {
    const { w, host, homeId, paths } = await mountPrompts()

    const res: any = await w.request('supervisor.openPromptVersion', { version: '__builtin__' })

    const copy = path.join(paths.stateDir, BUILTIN_PROMPT_COPY_FILE)
    assert.match(BUILTIN_PROMPT_COPY_FILE, /READ-ONLY-COPY\.md$/)
    assert.equal(res.readOnlyCopy, true)
    assert.deepEqual(host.callsOf('editor.open'), [{ workspaceId: homeId, path: path.relative(paths.home, copy) }])
    const [first, ...rest] = fs.readFileSync(copy, 'utf8').split('\n')
    assert.match(first, /Read-only copy/)
    assert.match(first, /Edits to this file have no effect/)
    assert.equal(rest.join('\n').trim(), DEFAULT_SUPERVISOR_PROMPT.trim())
    assert.deepEqual(fs.readdirSync(paths.stateDir).filter((f) => f.includes('.tmp')), [])

    // An edit to the copy is overwritten by the next View and never becomes a prompt version.
    fs.writeFileSync(copy, 'edited', 'utf8')
    await w.request('supervisor.openPromptVersion', { version: '__builtin__' })
    assert.match(fs.readFileSync(copy, 'utf8'), /^> Read-only copy/)
    assert.deepEqual(fs.readdirSync(paths.promptDir).sort(), ['current.txt', 'supervisor-prompt-v3.txt'])
    assert.equal(resolveActivePrompt(paths).version, 'supervisor-prompt-v3')
    await w.deactivate()
  })

  it('New version stores a copy of the approved prompt, opens it, and leaves the active prompt alone', async () => {
    const { w, host, homeId, paths, v3 } = await mountPrompts()
    await w.request('supervisor.refresh')
    const before = readApprovedRecord(paths).record

    const res: any = await w.request('supervisor.newPromptVersion')

    assert.equal(res.version, 'supervisor-prompt-v4.md')
    assert.equal(res.openError, undefined)
    assert.equal(fs.readFileSync(path.join(paths.promptDir, 'supervisor-prompt-v4.md'), 'utf8').trim(), v3)
    assert.deepEqual(host.callsOf('editor.open'), [{ workspaceId: homeId, path: promptRel('supervisor-prompt-v4.md') }])
    // Stored and listed, but neither active nor approved.
    assert.ok(res.snapshot.clock.promptVersions.some((v: any) => v.name === 'supervisor-prompt-v4.md'))
    assert.equal(res.snapshot.clock.activePromptVersion, 'supervisor-prompt-v3')
    assert.equal(res.snapshot.clock.unapprovedPrompt, undefined)
    assert.equal(fs.readlinkSync(paths.promptFile), 'supervisor-prompt-v3.txt')
    assert.equal(before?.fileName, 'supervisor-prompt-v3.txt')
    assert.deepEqual(readApprovedRecord(paths).record, before)
    await w.deactivate()
  })

  it('New version is kept and reported when the editor cannot open it', async () => {
    const { w, paths } = await mountPrompts(true, {
      'editor.open': () => {
        throw hostError('action_failed', 'no window')
      }
    })

    const res: any = await w.request('supervisor.newPromptVersion')

    assert.equal(res.version, 'supervisor-prompt-v4.md')
    assert.match(res.openError, /no window|action_failed/)
    assert.equal(fs.existsSync(path.join(paths.promptDir, 'supervisor-prompt-v4.md')), true)
    assert.ok(res.snapshot.clock.promptVersions.some((v: any) => v.name === 'supervisor-prompt-v4.md'))
    assert.equal(res.snapshot.clock.activePromptVersion, 'supervisor-prompt-v3')
    await w.deactivate()
  })

  it('an edit saved in the editor is not used until Apply is confirmed with the hash of that edit', async () => {
    const { w, paths, v3 } = await mountPrompts()
    const { version }: any = await w.request('supervisor.newPromptVersion')
    const file = path.join(paths.promptDir, version)
    const edited = `${v3}\nAdded by the owner in the editor.`

    // The owner saves an edit in the Orca editor: checks still use the approved text.
    fs.writeFileSync(file, edited, 'utf8')
    const afterEdit: any = await w.request('supervisor.refresh')
    assert.equal(afterEdit.clock.activePromptText, v3)
    assert.equal(resolveActivePrompt(paths).text, v3)

    // First press of Apply: the file as it is now, with its size and changes, and no prompt text.
    const review: any = await w.request('supervisor.reviewPromptVersion', { version })
    assert.equal(review.version, version)
    assert.equal(review.chars, edited.length)
    assert.equal(review.activeVersion, 'supervisor-prompt-v3')
    assert.deepEqual(review.diff, [
      { op: ' ', text: v3 },
      { op: '+', text: 'Added by the owner in the editor.' }
    ])
    assert.equal('text' in review, false)

    // The file changes after the confirmation was shown: refused, nothing changes.
    const later = `${edited}\nSlipped in afterwards.`
    fs.writeFileSync(file, later, 'utf8')
    await assert.rejects(() => w.request('supervisor.setPromptVersion', { version, sha256: review.sha256 }), /changed since you viewed it/)
    await assert.rejects(() => w.request('supervisor.setPromptVersion', { version }), /view it/i)
    assert.equal(resolveActivePrompt(paths).text, v3)

    // Reviewed again and confirmed: now it is the approved prompt.
    const again: any = await w.request('supervisor.reviewPromptVersion', { version })
    const snap: any = await w.request('supervisor.setPromptVersion', { version, sha256: again.sha256 })
    assert.equal(snap.clock.activePromptVersion, 'supervisor-prompt-v4')
    assert.equal(resolveActivePrompt(paths).text, later)
    assert.equal(readApprovedRecord(paths).record?.source, 'switch')
    await w.deactivate()
  })

  it('an edit to the active version in the editor raises the current.txt warning and needs the owner to approve it', async () => {
    const { w, paths, v3 } = await mountPrompts()
    await w.request('supervisor.openPromptVersion', { version: 'supervisor-prompt-v3' })
    const edited = `${v3}\nTyped into the editor.`
    fs.writeFileSync(path.join(paths.promptDir, 'supervisor-prompt-v3.txt'), edited, 'utf8')

    const warned: any = await w.request('supervisor.refresh')
    assert.equal(warned.clock.activePromptText, v3)
    assert.ok(warned.clock.unapprovedPrompt.remedies.includes('review'))
    assert.equal(resolveActivePrompt(paths).text, v3)

    const view: any = await w.request('supervisor.currentPrompt')
    assert.equal(view.text, edited)
    const approved: any = await w.request('supervisor.approveCurrentPrompt', { sha256: view.sha256 })
    assert.equal(approved.clock.unapprovedPrompt, undefined)
    assert.equal(approved.clock.activePromptText, edited)
    await w.deactivate()
  })

  it('reviews the built-in default and a version with problems', async () => {
    const { w, paths } = await mountPrompts()
    fs.writeFileSync(path.join(paths.promptDir, 'supervisor-prompt-v5.txt'), 'No placeholders', 'utf8')

    const builtin: any = await w.request('supervisor.reviewPromptVersion', { version: '__builtin__' })
    assert.equal(builtin.chars, DEFAULT_SUPERVISOR_PROMPT.trim().length)
    assert.deepEqual(builtin.problems, [])
    const bad: any = await w.request('supervisor.reviewPromptVersion', { version: 'supervisor-prompt-v5.txt' })
    assert.match(bad.problems.join(' '), /\{cycle\} and \{completed_path\}/)
    await assert.rejects(
      () => w.request('supervisor.setPromptVersion', { version: 'supervisor-prompt-v5.txt', sha256: bad.sha256 }),
      /cannot be applied/
    )
    await w.deactivate()
  })
})

describe('worker: handler input hardening', () => {
  it('gives clear errors for null input and reviews a prompt version without sending its text', async () => {
    const paths = makeTempPaths()
    const longPrompt = `Check {cycle} {completed_path} ${'p'.repeat(6000)}`.slice(0, 6000)
    fs.writeFileSync(path.join(paths.promptDir, 'supervisor-prompt-v3.txt'), longPrompt, 'utf8')
    const { w } = await mountWith(paths, worldCli({}, []))

    for (const name of ['supervisor.models', 'supervisor.saveLaunch', 'supervisor.reviewPromptVersion', 'supervisor.openPromptVersion', 'supervisor.togglePause']) {
      await assert.rejects(
        () => w.request(name, null),
        (err: unknown) => !(err instanceof TypeError) && /needs an object input|required/i.test(String((err as Error).message)),
        name
      )
    }
    const res: any = await w.request('supervisor.reviewPromptVersion', { version: 'supervisor-prompt-v3' })
    assert.equal(res.chars, 6000)
    assert.equal(res.version, 'supervisor-prompt-v3')
    assert.equal(res.sha256, readPromptVersion('supervisor-prompt-v3', paths).sha256)
    assert.deepEqual(res.problems, [])
    assert.equal('text' in res, false)
    await assert.rejects(() => w.request('supervisor.reviewPromptVersion', { version: '../evil' }), /Invalid prompt version/)
    await w.deactivate()
  })
})

describe('worker: wake warnings', () => {
  it('shows one notification for a repeated wake warning', async () => {
    const paths = makeTempPaths()
    const world: FakeWorld = { terminals: [{ handle: 'other', tabId: 'x', leafId: 'y' }], terminalsTruncated: true, agents: [] }
    const { host, w } = await mountWith(paths, worldCli(world, []))

    for (let i = 0; i < 3; i++) {
      const res: any = await w.request('mentat.wake', { mode: 'auto' })
      assert.equal(res.warning, true)
    }

    const warnings = (host.callsOf('notifications.show') as Array<{ title: string }>).filter((c) =>
      c.title.includes('supervisor clock needs attention')
    )
    assert.equal(warnings.length, 1)
    await w.deactivate()
  })
})

describe('worker: self-review interval setting', () => {
  it('saves a new self-review interval and shows it in the clock status', async () => {
    const paths = makeTempPaths()
    const { host, w } = await mountWith(paths, worldCli({ terminals: [], agents: [] }, []))
    const before: any = await w.request('supervisor.refresh')
    assert.equal(before.clock.selfReviewEveryWakes, 50)

    const snap: any = await w.request('supervisor.setSelfReviewEvery', { every: 12 })

    assert.equal(snap.clock.selfReviewEveryWakes, 12)
    assert.equal(snap.clock.wakesUntilSelfReview, 12)
    assert.equal(snap.clock.selfReviewWaitsForCheck, true)
    assert.equal(host.data().settings.selfReviewEveryWakes, 12)
    await w.deactivate()
  })

  for (const every of [0, -3, 2.5, 10001, 'abc', null]) {
    it(`refuses a self-review interval of ${JSON.stringify(every)} and keeps the old one`, async () => {
      const paths = makeTempPaths()
      const { host, w } = await mountWith(paths, worldCli({ terminals: [], agents: [] }, []), { selfReviewEveryWakes: 20 })
      await assert.rejects(w.request('supervisor.setSelfReviewEvery', { every } as any), /between 1 and 10000/)
      assert.equal(host.data().settings.selfReviewEveryWakes, 20)
      const snap: any = await w.request('supervisor.refresh')
      assert.equal(snap.clock.selfReviewEveryWakes, 20)
      await w.deactivate()
    })
  }
})

describe('worker: wake time limits and warnings', () => {
  const supervisorWorld = (state: string): FakeWorld => ({
    terminals: [{ handle: 'term_sup', tabId: 't1', leafId: 'l1', connected: true, writable: true }],
    agents: [{ orcaSessionId: 's1', agent: 'claude', state, title: 'Orca backlog supervisor', paneKey: 't1:l1' }]
  })
  const minutesAgo = (m: number) => Date.now() - m * 60_000
  const saveState = (paths: SupervisorPaths, over: Record<string, number>) =>
    fs.writeFileSync(paths.wakeStatePath, JSON.stringify({ wakes: 1, lastReviewWake: 1, lastReviewCheck: 6, compactPending: false, ...over }))
  const openCheck = (paths: SupervisorPaths) => {
    fs.writeFileSync(paths.completedPath, '6\n')
    fs.writeFileSync(paths.requestedPath, '7\n')
  }
  /** Mounts the worker and waits until it has read its settings (without timers a request does not). */
  const mountReady = async (...args: Parameters<typeof mountWith>) => {
    const mounted = await mountWith(...args)
    await mounted.w.request('supervisor.refresh')
    return mounted
  }
  type Host = Awaited<ReturnType<typeof mountWith>>['host']
  const warnings = (host: Host) =>
    (host.callsOf('notifications.show') as Array<{ title: string; body: string }>).filter((c) => c.title.includes('supervisor clock needs attention'))

  // [setting, whether a check open for that many minutes goes out again]
  const timeouts: Array<[unknown, number, string]> = [
    [undefined, 29, 'skipped'],
    [undefined, 31, 'check'],
    [90, 80, 'skipped'],
    [90, 91, 'check'],
    [1, 4, 'skipped'],
    [1, 6, 'check'],
    ['soon', 29, 'skipped'],
    ['soon', 30, 'check']
  ]
  for (const [value, age, want] of timeouts) {
    it(`checkTimeoutMinutes ${JSON.stringify(value)}: a check open for ${age} minutes is ${want}`, async () => {
      const paths = makeTempPaths()
      openCheck(paths)
      saveState(paths, { sentCheck: 7, checkSentAtMs: minutesAgo(age) })
      const settings = { supervisorTerminal: 'term_sup', ...(value === undefined ? {} : { checkTimeoutMinutes: value as number }) }
      const { w } = await mountReady(paths, worldCli(supervisorWorld('idle'), []), settings)
      const res: any = await w.request('mentat.wake', { mode: 'auto' })
      assert.equal(res.action, want, res.message)
      await w.deactivate()
    })
  }

  it('notifies once for the re-sends of a check and once more when it gives up', async () => {
    const paths = makeTempPaths()
    openCheck(paths)
    let n = 0
    const base = worldCli(supervisorWorld('idle'), [])
    const cli = async (args: string[], options?: { stdin?: string }) =>
      args[0] === 'orchestration' && args[1] === 'send' ? { messageId: `msg_${'abcdefgh'[n++]}` } : base(args, options)
    const { host, w } = await mountReady(paths, cli, { supervisorTerminal: 'term_sup' })
    for (const resends of [0, 1, 2]) {
      saveState(paths, { sentCheck: 7, checkSentAtMs: minutesAgo(35 + resends), checkResends: resends })
      const res: any = await w.request('mentat.wake', { mode: 'auto' })
      assert.equal(res.warning, true)
    }
    assert.equal(warnings(host).length, 1)
    assert.match(warnings(host)[0].body, /re-send 1 of 3/)
    for (let i = 0; i < 2; i++) {
      saveState(paths, { sentCheck: 7, checkSentAtMs: minutesAgo(35), checkResends: 3 })
      await w.request('mentat.wake', { mode: 'auto' })
    }
    assert.equal(warnings(host).length, 2)
    assert.match(warnings(host)[1].body, /does not complete checks/)
    await w.deactivate()
  })

  it('notifies for a busy supervisor once per supervisorBusyWarnMinutes, not at every wake', async () => {
    const paths = makeTempPaths()
    openCheck(paths)
    const { host, w } = await mountReady(paths, worldCli(supervisorWorld('waiting'), []), { supervisorTerminal: 'term_sup', supervisorBusyWarnMinutes: 20 })
    saveState(paths, { skippedSinceMs: minutesAgo(21), lastBusySkipMs: minutesAgo(5) })
    await w.request('mentat.wake', { mode: 'auto' })
    await w.request('mentat.wake', { mode: 'auto' })
    assert.equal(warnings(host).length, 1)
    saveState(paths, { skippedSinceMs: minutesAgo(42), busyWarnedAtMs: minutesAgo(21), lastBusySkipMs: minutesAgo(5) })
    await w.request('mentat.wake', { mode: 'auto' })
    assert.equal(warnings(host).length, 2, 'the same text is shown again after the interval')
    await w.deactivate()
  })

  const loggedWakes = (paths: SupervisorPaths) =>
    fs.readFileSync(paths.wakeLogPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l))

  it('logs a wake skipped because another clock holds clock.lock, and one skipped because a wake is running', async () => {
    const paths = makeTempPaths()
    openCheck(paths)
    let locked = true
    let release = () => {}
    const base = worldCli(supervisorWorld('idle'), [])
    let hold: Promise<void> | undefined
    const cli = async (args: string[], options?: { stdin?: string }) => {
      if (hold && args[0] === 'terminal' && args[1] === 'list') await hold
      return base(args, options)
    }
    const acquireLock = async () => {
      if (locked) throw new Error('clock.lock is already held')
      return null
    }
    const { w } = await mountReady(paths, cli, { supervisorTerminal: 'term_sup' }, { acquireLock })
    await w.request('mentat.wake', { mode: 'auto' })
    assert.deepEqual(
      loggedWakes(paths).map((e) => [e.mode, e.action, e.message, e.supervisor, e.completed, e.requested]),
      [['auto', 'skipped', 'clock.lock is already held', 'unknown', 6, 7]]
    )

    locked = false
    hold = new Promise((r) => (release = r))
    const first = w.request('mentat.wake', { mode: 'auto' })
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
    const second = w.request('mentat.wake', { mode: 'self-review' })
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
    release()
    await Promise.all([first, second])
    const log = loggedWakes(paths)
    assert.equal(log.length, 3)
    assert.deepEqual([log[1].mode, log[1].action], ['self-review', 'skipped'])
    assert.match(log[1].message, /already in progress/)

    // A log that cannot be written does not fail the skipped wake.
    locked = true
    fs.rmSync(paths.wakeLogPath)
    fs.mkdirSync(paths.wakeLogPath)
    const res: any = await w.request('mentat.wake', { mode: 'auto' })
    assert.equal(res.action, 'skipped')
    await w.deactivate()
  })

  it('shows the last wakes in the clock status', async () => {
    const paths = makeTempPaths()
    openCheck(paths)
    const { w } = await mountReady(paths, worldCli(supervisorWorld('waiting'), []), { supervisorTerminal: 'term_sup' })
    const res: any = await w.request('mentat.wake', { mode: 'auto' })
    assert.equal(res.snapshot.clock.lastWakes.length, 1)
    assert.equal(res.snapshot.clock.lastWakes[0].supervisor, 'busy')
    await w.deactivate()
  })
})

describe('worker: ask settings reach the supervisor check', () => {
  const idleWorld = (): FakeWorld => ({
    terminals: [{ handle: 'term_sup', tabId: 't1', leafId: 'l1', connected: true, writable: true }],
    agents: [{ orcaSessionId: 's1', agent: 'claude', state: 'idle', title: 'Orca backlog supervisor', paneKey: 't1:l1' }]
  })

  async function dispatchedBody(settings: Record<string, string | boolean | number>, promptText?: string): Promise<string> {
    const paths = makeTempPaths()
    if (promptText) {
      fs.mkdirSync(paths.promptDir, { recursive: true })
      fs.writeFileSync(paths.promptFile, promptText, 'utf8')
    }
    const calls: CliCall[] = []
    const { w } = await mountWith(paths, worldCli(idleWorld(), calls), { supervisorTerminal: 'term_sup', ...settings })
    // With timers off the worker reads its settings on the first snapshot.
    await w.request('supervisor.snapshot')
    const res: any = await w.request('mentat.wake', { mode: 'check' })
    await w.deactivate()
    assert.equal(res.action, 'check', res.message)
    const send = callsOf(calls, 'orchestration', 'send').find((c) => c.args.some((a) => a.startsWith('Scheduled backlog check')))
    return String(send?.stdin)
  }

  it('turns the digest off from settings', async () => {
    assert.match(await dispatchedBody({ askDigestEnabled: false }), /Ask digest: off/)
  })

  it('reads the batch window and clamps the interval', async () => {
    const body = await dispatchedBody({ askDigestStart: '08:00', askDigestEnd: '20:00', askDigestIntervalMinutes: 5 })
    assert.match(body, /every 15 minutes from 08:00 to 20:00 local time/)
  })

  it('an invalid window time falls back to the default', async () => {
    assert.match(await dispatchedBody({ askDigestStart: '7am' }), /hourly from 07:30 to 22:30 local time/)
  })

  it('a non-boolean digest switch keeps the default (on)', async () => {
    assert.doesNotMatch(await dispatchedBody({ askDigestEnabled: 'no' }), /Ask digest: off/)
  })

  it('leaves the policy out of a custom prompt when switched off', async () => {
    const custom = 'Custom {cycle} {completed_path}'
    assert.ok((await dispatchedBody({}, custom)).includes(ASK_POLICY_MARKER))
    assert.ok(!(await dispatchedBody({ askPolicyForCustomPrompts: false }, custom)).includes(ASK_POLICY_MARKER))
  })
})

describe('worker: ask sections in the .mentat briefing', () => {
  it('lists earlier answers for pending decisions and the standing defaults', async () => {
    const paths = makeTempPaths()
    fs.appendFileSync(
      paths.ledgerPath,
      JSON.stringify({ kind: 'answer', project: 'beta', ids: ['OLD-1'], detail: 'merge org/repo#5', at: 10 }) + '\n'
    )
    fs.writeFileSync(
      path.join(paths.plansDir, 'decisions', 'alpha.json'),
      JSON.stringify([
        {
          id: 'NEW-1',
          question: 'Merge org/repo#5?',
          options: ['Merge', 'Hold'],
          tasks: ['merge'],
          evidence: 'CI green',
          recommendation: 'Option 1: merge',
          impact: 'lands',
          parallel: 'other work'
        }
      ])
    )
    fs.mkdirSync(path.join(paths.plansDir, 'defaults'), { recursive: true })
    fs.writeFileSync(
      path.join(paths.plansDir, 'defaults', 'alpha.json'),
      JSON.stringify([
        { id: 'order', rule: 'Sequence follow-up work by dependency.' },
        { id: 'bad', rule: 'Delete stale branches.' }
      ])
    )
    const { w } = await mountWith(paths, worldCli({}, []))
    const doc: any = await w.request('supervisor.openBlockerEditor', { project: 'alpha', open: false })
    await w.deactivate()

    assert.deepEqual(
      doc.data.priorAnswers.map((p: any) => [p.id, p.answeredId, p.sharedRef]),
      [['NEW-1', 'OLD-1', 'org/repo#5']]
    )
    assert.equal(doc.data.standingDefaults.path, path.join(paths.plansDir, 'defaults', 'alpha.json'))
    assert.deepEqual(doc.data.standingDefaults.defaults.map((d: any) => d.id), ['order'])
    assert.deepEqual(doc.data.standingDefaults.refused.map((d: any) => d.id), ['bad'])
  })
})

describe('worker: clock wakes', () => {
  afterEach(() => mock.timers.reset())

  const flush = async () => {
    for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r))
  }
  const advance = async (seconds: number) => {
    for (let i = 0; i < seconds; i++) {
      mock.timers.tick(1000)
      await flush()
    }
  }

  it('sends the self-review and /compact on clock wakes, with no polling in between', async () => {
    const paths = makeTempPaths()
    fs.writeFileSync(paths.completedPath, '6\n')
    fs.writeFileSync(paths.requestedPath, '6\n')
    const world: FakeWorld = {
      terminals: [{ handle: 'term_sup', tabId: 't1', leafId: 'l1', connected: true, writable: true }],
      agents: [{ orcaSessionId: 's1', agent: 'claude', state: 'done', title: 'Orca backlog supervisor', paneKey: 't1:l1' }]
    }
    const calls: CliCall[] = []
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 })
    const { w } = await mountWith(paths, worldCli(world, calls), { clockEnabled: true, intervalSeconds: 60, selfReviewEveryWakes: 2 }, { disableTimers: false })
    await flush()
    const toSupervisor = () =>
      calls
        .filter((c) => (c.args[0] === 'orchestration' || c.args[0] === 'terminal') && c.args[1] === 'send')
        .map((c) => ({ at: c.at, what: c.args[c.args.indexOf(c.args[0] === 'terminal' ? '--text' : '--subject') + 1] }))

    await advance(59)
    assert.deepEqual(toSupervisor(), [], 'nothing before the first wake')
    await advance(1)
    // Wake 1: a check. Wake 2: the self-review is due. Wake 3: /compact.
    await advance(120)
    const sends = toSupervisor()
    assert.deepEqual(
      sends.map((x) => x.what),
      ['Scheduled backlog check 7', 'Supervisor self-review (after check 6)', '/compact']
    )
    for (const x of sends) assert.equal((x.at - 1_000_000) % 60_000, 0, `sent at a wake, not between wakes (${x.at})`)
    assert.equal(JSON.parse(fs.readFileSync(paths.wakeStatePath, 'utf8')).wakes, 3)
    await w.deactivate()
  })

  function busySupervisorWorld() {
    const supervisor = { orcaSessionId: 's1', agent: 'claude', state: 'working', title: 'Orca backlog supervisor', paneKey: 't1:l1' }
    const world: FakeWorld = {
      terminals: [{ handle: 'term_sup', tabId: 't1', leafId: 'l1', connected: true, writable: true }],
      agents: [supervisor]
    }
    return { supervisor, world }
  }

  interface ClockFaults {
    /** How many coming settings reads return `{}` (as a transient bad read would). */
    badReads: number
    /** Fields every read reports on top of the stored settings. */
    overlay: Record<string, unknown>
  }

  /** A host whose settings reads can go bad, and a fake lock that counts holders. */
  async function mountClock(paths: SupervisorPaths, faults: ClockFaults) {
    const ref: { host?: ReturnType<typeof mockHost> } = {}
    const host = mockHost({
      settings: { supervisorTerminal: '', clockEnabled: true, intervalSeconds: 120 },
      results: {
        'settings.get': () => {
          if (faults.badReads > 0) {
            faults.badReads -= 1
            return { settings: {} }
          }
          return { settings: { ...ref.host!.data().settings, ...faults.overlay } }
        }
      }
    })
    ref.host = host
    const lock = { held: 0, acquired: 0 }
    const w = await mountWorker(
      {
        default: (orca) =>
          activate(orca, {
            paths,
            cli: worldCli(busySupervisorWorld().world, []),
            probeLock: async () => false,
            acquireLock: async () => {
              lock.held += 1
              lock.acquired += 1
              return { pid: lock.acquired } as any
            },
            releaseLock: (holder) => {
              if (holder) lock.held -= 1
            }
          }),
        deactivate
      },
      { host }
    )
    const wakes = () => w.logs.filter((l) => l.startsWith('Mentat wake (')).length
    return { w, lock, wakes }
  }

  it('recovers the clock after one bad settings read in a settings change', async () => {
    const paths = makeTempPaths()
    const faults: ClockFaults = { badReads: 0, overlay: {} }
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 })
    const { w, lock, wakes } = await mountClock(paths, faults)
    await flush()
    await advance(250)
    assert.equal(wakes(), 2)

    faults.badReads = 1
    await w.request('supervisor.setSupervisorTarget', { target: '' })
    const before = wakes()
    await advance(400)

    assert.ok(wakes() - before >= 2, `wakes after one bad read: ${wakes() - before}`)
    assert.equal(lock.held, 1)
    const snap: any = await w.request('supervisor.refresh')
    assert.equal(snap.clock.builtInClockRunning, true)
    await w.deactivate()
  })

  it('stops for good on a toggle off, releasing the lock, and runs one interval after a toggle on', async () => {
    const paths = makeTempPaths()
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 })
    const { w, lock, wakes } = await mountClock(paths, { badReads: 0, overlay: {} })
    await flush()
    await advance(130)
    assert.equal(wakes(), 1)

    await w.request('supervisor.toggleClock', { enabled: false })
    const offAt = wakes()
    await advance(400)
    assert.equal(wakes(), offAt)
    assert.equal(lock.held, 0)

    await w.request('supervisor.toggleClock', { enabled: true })
    await w.request('supervisor.toggleClock', { enabled: true })
    const onAt = wakes()
    await advance(365)
    assert.equal(wakes() - onAt, 3)
    assert.equal(lock.held, 1)
    await w.deactivate()
  })

  it('reschedules on an interval change alone without losing or doubling the clock', async () => {
    const paths = makeTempPaths()
    const faults: ClockFaults = { badReads: 0, overlay: {} }
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 })
    const { w, lock, wakes } = await mountClock(paths, faults)
    await flush()
    await advance(130)

    faults.overlay = { intervalSeconds: 300 }
    await w.request('supervisor.setSupervisorTarget', { target: '' })
    const before = wakes()
    await advance(910)

    assert.equal(wakes() - before, 3)
    assert.equal(lock.held, 1)
    await w.deactivate()
  })
})

describe('worker: supervisorPromptDir setting', () => {
  const V1 = 'Custom one. Check {cycle}, then write {completed_path}.'
  const V2 = 'Custom two. Check {cycle}, then write {completed_path}.'
  const idleWorld = (): FakeWorld => ({
    terminals: [{ handle: 'term_sup', tabId: 't1', leafId: 'l1', connected: true, writable: true }],
    agents: [{ orcaSessionId: 's1', agent: 'claude', state: 'idle', title: 'Orca backlog supervisor', paneKey: 't1:l1' }]
  })
  const sha = (text: string) => createHash('sha256').update(text).digest('hex')

  /** A folder outside the home folder holding v1 (linked as current.txt) and v2; the default folder has other text. */
  function customFolder(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-sup-customdir-'))
    tempDirs.push(dir)
    fs.writeFileSync(path.join(dir, 'supervisor-prompt-v1.txt'), V1, 'utf8')
    fs.writeFileSync(path.join(dir, 'supervisor-prompt-v2.txt'), V2, 'utf8')
    fs.symlinkSync('supervisor-prompt-v1.txt', path.join(dir, 'current.txt'))
    return dir
  }

  async function mountCustom(setting: unknown, paths = makeTempPaths()) {
    const calls: CliCall[] = []
    const mounted = await mountWith(paths, worldCli(idleWorld(), calls), { supervisorTerminal: 'term_sup', supervisorPromptDir: setting as string })
    // With timers off the worker reads its settings on the first snapshot.
    const snap: any = await mounted.w.request('supervisor.snapshot')
    return { ...mounted, paths, calls, snap }
  }
  /** The default folder as makeTempPaths left it: current.txt only. */
  const untouched = (paths: SupervisorPaths) => {
    assert.deepEqual(fs.readdirSync(paths.promptDir).sort(), ['current.txt'])
    assert.equal(fs.readFileSync(paths.promptFile, 'utf8'), 'Check {cycle} write to {completed_path}')
  }

  it('keeps the default folder when the setting is blank', async () => {
    const { w, paths, snap } = await mountCustom('  ')
    assert.equal(snap.clock.activePromptText, 'Check {cycle} write to {completed_path}')
    assert.equal(paths.promptDir, path.join(paths.home, 'prompts/orca-supervisor'))
    await w.deactivate()
  })

  it('reads the active prompt and the versions from the configured folder, and sends that prompt', async () => {
    const dir = customFolder()
    const { w, paths, calls, snap } = await mountCustom(dir)
    assert.equal(snap.clock.activePromptText, V1)
    assert.deepEqual(snap.errors.filter((e: string) => e.includes('supervisorPromptDir')), [], 'a good setting reports nothing')
    assert.equal(snap.clock.activePromptVersion, 'supervisor-prompt-v1')
    assert.ok(snap.clock.promptVersions.some((v: any) => v.name === 'supervisor-prompt-v2.txt'))
    const res: any = await w.request('mentat.wake', { mode: 'check' })
    assert.equal(res.action, 'check', res.message)
    const send = callsOf(calls, 'orchestration', 'send').find((c) => c.args.some((a) => a.startsWith('Scheduled backlog check')))
    assert.ok(String(send?.stdin).includes('Custom one.'))
    untouched(paths)
    await w.deactivate()
  })

  it('expands ~/ with the home folder', async () => {
    const paths = makeTempPaths()
    const dir = path.join(paths.home, 'repo', 'prompts')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'supervisor-prompt-v1.txt'), V1, 'utf8')
    fs.symlinkSync('supervisor-prompt-v1.txt', path.join(dir, 'current.txt'))
    const { w, snap } = await mountCustom('~/repo/prompts', paths)
    assert.equal(snap.clock.activePromptText, V1)
    await w.deactivate()
  })

  it('approves and switches versions inside the configured folder only', async () => {
    const dir = customFolder()
    const { w, paths } = await mountCustom(dir)
    const edited = `${V1}\nEdited.`
    fs.writeFileSync(path.join(dir, 'supervisor-prompt-v1.txt'), edited, 'utf8')
    const view: any = await w.request('supervisor.currentPrompt')
    assert.equal(view.text, edited)
    const approved: any = await w.request('supervisor.approveCurrentPrompt', { sha256: view.sha256 })
    assert.equal(approved.clock.activePromptText, edited)

    const review: any = await w.request('supervisor.reviewPromptVersion', { version: 'supervisor-prompt-v2' })
    const switched: any = await w.request('supervisor.setPromptVersion', { version: 'supervisor-prompt-v2', sha256: review.sha256 })
    assert.equal(switched.clock.activePromptText, V2)
    assert.equal(fs.readlinkSync(path.join(dir, 'current.txt')), 'supervisor-prompt-v2.txt')

    const created: any = await w.request('supervisor.newPromptVersion')
    assert.equal(fs.existsSync(path.join(dir, created.version)), true)
    untouched(paths)
    await w.deactivate()
  })

  it('lists, shows and approves a self-review proposal from the configured folder', async () => {
    const dir = customFolder()
    const { w, paths } = await mountCustom(dir)
    const proposed = 'Proposed. Check {cycle}, then write {completed_path}.'
    fs.mkdirSync(path.join(dir, 'proposals'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'proposals', 'supervisor-prompt-proposal-1.txt'), proposed, 'utf8')
    const listed: any = await w.request('supervisor.refresh')
    assert.deepEqual(listed.clock.promptProposals.map((p: any) => p.fileName), ['supervisor-prompt-proposal-1.txt'])
    const shown: any = await w.request('supervisor.promptProposal', { fileName: 'supervisor-prompt-proposal-1.txt' })
    assert.equal(shown.text, proposed)
    const snap: any = await w.request('supervisor.approvePromptProposal', { fileName: 'supervisor-prompt-proposal-1.txt', sha256: shown.sha256 })
    assert.equal(snap.clock.activePromptText, proposed)
    assert.equal(fs.readFileSync(path.join(dir, 'supervisor-prompt-v3.md'), 'utf8').trim(), proposed)
    untouched(paths)
    assert.equal(fs.existsSync(path.join(paths.promptDir, 'proposals')), false)
    await w.deactivate()
  })

  it('keeps the briefing prompt in the configured folder', async () => {
    const dir = customFolder()
    const { w, paths } = await mountCustom(dir)
    const res: any = await w.request('briefing.openPrompt', { edit: true })
    assert.equal(res.created, true)
    assert.equal(fs.existsSync(path.join(dir, 'briefing-prompt.md')), true)
    assert.equal(fs.existsSync(path.join(paths.promptDir, 'briefing-prompt.md')), false)
    await w.deactivate()
  })

  it('refuses a relative path, says so in the log and uses the default folder', async () => {
    const { w, paths, snap } = await mountCustom('prompts/orca')
    assert.equal(snap.clock.activePromptText, 'Check {cycle} write to {completed_path}')
    assert.ok(w.logs.some((l) => /supervisorPromptDir: .*not an absolute path.*using the default folder/.test(l)), w.logs.join('\n'))
    assert.ok(snap.errors.some((e: string) => /supervisorPromptDir: .*not an absolute path.*using the default folder/.test(e)), snap.errors.join('\n'))
    untouched(paths)
    await w.deactivate()
  })

  it('refuses secret, state and home folders, also when reached through a symlink', async (t) => {
    const paths = makeTempPaths()
    fs.mkdirSync(path.join(paths.home, '.ssh'), { recursive: true })
    const link = `${paths.home}-sshlink`
    let canLink = true
    try {
      fs.symlinkSync(path.join(paths.home, '.ssh'), link, 'dir')
      tempDirs.push(link)
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err
      canLink = false
    }
    // A folder that does not exist yet under a link to a refused folder is refused too.
    const refusals = ['~/.ssh', paths.home, paths.stateDir, ...(canLink ? [link, path.join(link, 'not-yet', 'created')] : [])]
    for (const setting of refusals) {
      const { w, snap } = await mountCustom(setting, paths)
      assert.equal(snap.clock.activePromptText, 'Check {cycle} write to {completed_path}', setting)
      assert.ok(w.logs.some((l) => l.includes('supervisorPromptDir:')), setting)
      assert.ok(snap.errors.some((e: string) => e.startsWith('supervisorPromptDir:')), `${setting}: ${snap.errors.join('; ')}`)
      await w.deactivate()
    }
    // A link to a folder that does not exist yet inside a refused one, a link loop, and `..` after a missing segment.
    if (canLink) {
      const dangling = `${paths.home}-dangling`
      fs.symlinkSync(path.join(paths.home, '.ssh', 'future'), dangling)
      const loopA = `${paths.home}-loopa`
      const loopB = `${paths.home}-loopb`
      fs.symlinkSync(loopB, loopA)
      fs.symlinkSync(loopA, loopB)
      tempDirs.push(dangling, loopA, loopB)
      for (const [setting, why] of [
        [dangling, /not allowed/],
        [path.join(dangling, 'x'), /not allowed/],
        [loopA, /cannot be checked/],
        [path.join(link, 'missing', '..'), /not allowed/]
      ] as Array<[string, RegExp]>) {
        const { w, snap } = await mountCustom(setting, paths)
        assert.ok(snap.errors.some((e: string) => e.startsWith('supervisorPromptDir:') && why.test(e)), `${setting}: ${snap.errors.join('; ')}`)
        assert.equal(snap.clock.activePromptText, 'Check {cycle} write to {completed_path}', setting)
        await w.deactivate()
      }
    }
    if (!canLink) t.diagnostic('symlink creation is not permitted here: the link case was skipped')
  })

  it('applies the home rules to the real home when the home folder is reached through a link', async (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-sup-homelink-'))
    tempDirs.push(base)
    const outer = path.join(base, 'outer')
    const realHome = path.join(outer, 'user')
    const linkHome = path.join(base, 'home-link')
    fs.mkdirSync(realHome, { recursive: true })
    try {
      fs.symlinkSync(realHome, linkHome, 'dir')
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'EPERM') return t.skip('symlink creation is not permitted here')
      throw err
    }
    // The worker is given the home folder as the link; the owner types real paths.
    const paths = defaultPaths(linkHome)
    for (const dir of [paths.briefingsDir, path.join(paths.plansDir, 'decisions'), path.join(paths.plansDir, 'audits'), paths.promptDir, path.dirname(paths.backlogReportPath)]) {
      fs.mkdirSync(dir, { recursive: true })
    }
    fs.writeFileSync(path.join(paths.plansDir, 'projects'), 'alpha\n', 'utf8')
    fs.writeFileSync(paths.backlogReportPath, '# Backlog\n', 'utf8')
    fs.writeFileSync(paths.promptFile, 'Check {cycle} write to {completed_path}', 'utf8')

    for (const setting of [path.join(realHome, '.ssh'), path.join(realHome, '.local'), path.join(realHome, '.local', 'share'), realHome, outer, path.join(realHome, '.local/state'), path.join(realHome, '.local/state/orca-supervisor')]) {
      const { w, snap } = await mountCustom(setting, paths)
      assert.ok(snap.errors.some((e: string) => e.startsWith('supervisorPromptDir:')), `${setting} was accepted`)
      await w.deactivate()
    }
    const { w, snap } = await mountCustom(path.join(realHome, 'prompts'), paths)
    assert.deepEqual(snap.errors.filter((e: string) => e.includes('supervisorPromptDir')), [])
    await w.deactivate()
  })

  it('follows a change of the setting at once, with no stale folder', async () => {
    const first = customFolder()
    const second = customFolder()
    fs.writeFileSync(path.join(second, 'supervisor-prompt-v1.txt'), 'Second folder. {cycle} {completed_path}', 'utf8')
    const { w, host } = await mountCustom(first)
    const base = { supervisorTerminal: 'term_sup', clockEnabled: false }
    const settingsNow = (dir: string) => host.respond('settings.get', { settings: { ...base, supervisorPromptDir: dir } })

    settingsNow(second)
    // The second folder's current.txt differs from what the owner approved: it is shown for
    // approval and not used until then (the same rule as for any edit made outside Mentat).
    const moved: any = await w.request('supervisor.refresh')
    assert.equal(moved.clock.activePromptText, V1)
    assert.ok(moved.clock.unapprovedPrompt, 'the new folder holds an unapproved current.txt')
    const view: any = await w.request('supervisor.currentPrompt')
    assert.equal(view.text, 'Second folder. {cycle} {completed_path}')
    const approved: any = await w.request('supervisor.approveCurrentPrompt', { sha256: view.sha256 })
    assert.equal(approved.clock.activePromptText, 'Second folder. {cycle} {completed_path}')
    // The next action writes the new folder too.
    const created: any = await w.request('supervisor.newPromptVersion')
    assert.equal(fs.existsSync(path.join(second, created.version)), true)
    assert.equal(fs.existsSync(path.join(first, created.version)), false)

    settingsNow('relative/dir')
    const refused: any = await w.request('supervisor.refresh')
    assert.ok(refused.errors.some((e: string) => e.startsWith('supervisorPromptDir:')))
    settingsNow('')
    const back: any = await w.request('supervisor.refresh')
    assert.deepEqual(back.errors.filter((e: string) => e.startsWith('supervisorPromptDir:')), [], 'fixing the setting clears the message')
    assert.ok(back.clock.unapprovedPrompt, 'the default folder holds another current.txt, which is not the approved one')
    assert.equal((await w.request('supervisor.currentPrompt') as any).text, 'Check {cycle} write to {completed_path}')
    await w.deactivate()
  })

  it('works when the configured folder is a symlink to the real folder', async (t) => {
    const real = customFolder()
    const link = `${real}-link`
    try {
      fs.symlinkSync(real, link, 'dir')
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'EPERM') return t.skip('symlink creation is not permitted here')
      throw err
    }
    tempDirs.push(link)
    const { w, snap } = await mountCustom(link)
    assert.equal(snap.clock.activePromptText, V1)
    const edited = `${V1}\nEdited.`
    fs.writeFileSync(path.join(real, 'supervisor-prompt-v1.txt'), edited, 'utf8')
    const view: any = await w.request('supervisor.currentPrompt')
    assert.equal(view.sha256, sha(edited))
    await w.request('supervisor.approveCurrentPrompt', { sha256: view.sha256 })
    const review: any = await w.request('supervisor.reviewPromptVersion', { version: 'supervisor-prompt-v2' })
    const switched: any = await w.request('supervisor.setPromptVersion', { version: 'supervisor-prompt-v2', sha256: review.sha256 })
    assert.equal(switched.clock.activePromptText, V2)
    assert.equal(fs.readlinkSync(path.join(real, 'current.txt')), 'supervisor-prompt-v2.txt')
    await w.deactivate()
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

  it('handles corrupt mentat-launch.json', () => {
    const paths = makeTempPaths()
    fs.mkdirSync(paths.stateDir, { recursive: true })
    fs.writeFileSync(path.join(paths.stateDir, 'mentat-launch.json'), '{bad json', 'utf8')
    assert.deepEqual(readSelection(paths), { agent: '', model: '', effort: '' })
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

describe('worker: excluded projects', () => {
  const world: FakeWorld = {
    projects: [
      { id: 'p1', displayName: 'Alpha', kind: 'git', sourceRepoIds: ['r1'] },
      { id: 'p2', displayName: 'Beta Site', kind: 'git', sourceRepoIds: ['r2'] }
    ]
  }

  // The setting names the project once by slug and once by lower-cased display name.
  for (const excludedProjects of ['beta-site', 'Beta Site']) {
    it(`refuses to pause or open a briefing for a project excluded as "${excludedProjects}"`, async () => {
      const paths = makeTempPaths()
      const { host, w } = await mountWith(paths, worldCli(world, []), { excludedProjects })

      await assert.rejects(
        () => w.request('supervisor.togglePause', { kind: 'project', id: 'beta-site' }),
        /Unknown or excluded project: beta-site/
      )
      assert.deepEqual(readPausedState(paths).projects, [])

      await assert.rejects(
        () => w.request('supervisor.openBlockerEditor', { project: 'beta-site', open: true }),
        /Unknown or excluded project: beta-site/
      )
      assert.deepEqual(host.callsOf('editor.open'), [])
      await w.deactivate()
    })
  }

  it('matches a project slug against each setting entry as written and slugified', () => {
    assert.equal(isProjectExcluded('beta-site', 'beta-site'), true)
    assert.equal(isProjectExcluded('beta-site', ' Beta Site , other'), true)
    assert.equal(isProjectExcluded('beta-site', 'alpha, Beta_Site'), true)
    assert.equal(isProjectExcluded('beta-site', 'beta'), false)
    assert.equal(isProjectExcluded('beta', 'beta-site'), false)
    assert.equal(isProjectExcluded('beta-site', ''), false)
    assert.equal(isProjectExcluded('beta-site', undefined), false)
    assert.equal(isProjectExcluded('', ' , '), false)
  })

  it('refuses a project excluded by display name when no snapshot knows the project', async () => {
    const paths = makeTempPaths()
    // Orca lists no projects, so no snapshot can supply the display name.
    const { host, w } = await mountWith(paths, worldCli({}, []), { excludedProjects: 'Beta Site' })

    await assert.rejects(
      () => w.request('supervisor.togglePause', { kind: 'project', id: 'beta-site' }),
      /Unknown or excluded project: beta-site/
    )
    await assert.rejects(
      () => w.request('supervisor.openBlockerEditor', { project: 'beta-site', open: true }),
      /Unknown or excluded project: beta-site/
    )
    assert.deepEqual(readPausedState(paths).projects, [])
    assert.deepEqual(host.callsOf('editor.open'), [])
    await w.deactivate()
  })

  it('refuses a briefing action for a project excluded by display name, recording nothing', async () => {
    const paths = makeTempPaths()
    fs.writeFileSync(path.join(paths.plansDir, 'projects'), 'alpha beta-site\n', 'utf8')
    const { w } = await mountWith(paths, worldCli(world, []), { excludedProjects: 'Beta Site' })
    const before = readLedger(paths).length

    for (const cmd of ['block', 'answer', 'sent', 'reported']) {
      await assert.rejects(
        () => w.request('supervisor.briefingAction', { cmd, project: 'beta-site', ids: 'B-1', detail: 'waiting on access' }),
        /Unknown or excluded project: beta-site/,
        cmd
      )
    }
    assert.equal(readLedger(paths).length, before)
    await w.deactivate()

    // The ledger layer refuses on its own too, whoever calls it.
    await assert.rejects(
      () =>
        recordBriefingAction(
          { cmd: 'block', project: 'beta-site', ids: ['B-1'], detail: 'waiting on access', excludedProjects: 'Beta Site' },
          paths
        ),
      /Unknown or excluded project: beta-site/
    )
    await recordBriefingAction({ cmd: 'block', project: 'beta-site', ids: ['B-1'], detail: 'waiting on access', excludedProjects: 'other' }, paths)
    assert.equal(readLedger(paths).length, before + 1)
  })

  it('still pauses a project that is not excluded, and an agent whatever its id', async () => {
    const paths = makeTempPaths()
    const { w } = await mountWith(paths, worldCli(world, []), { excludedProjects: 'beta-site' })

    const proj: any = await w.request('supervisor.togglePause', { kind: 'project', id: 'alpha' })
    assert.equal(proj.paused, true)
    const agent: any = await w.request('supervisor.togglePause', { kind: 'agent', id: 'beta-site' })
    assert.equal(agent.paused, true)
    assert.deepEqual(readPausedState(paths), { projects: ['alpha'], agents: ['beta-site'] })
    await w.deactivate()
  })

  it('shows and lifts a pause on the session it was made for, whatever terminal that has now', async () => {
    const paths = makeTempPaths()
    const live: FakeWorld = { ...world }
    const show = (...list: Array<[id: string, handle: string]>): void => {
      live.agents = list.map(([id, handle]) => ({ orcaSessionId: id, agent: 'claude', state: 'done', worktreeId: `r1::/work/${id}`, paneKey: `tab-${id}:leaf`, title: `Session ${id}`, terminalHandle: handle }))
      live.terminals = list.map(([id, handle]) => ({ handle, tabId: `tab-${id}`, leafId: 'leaf', connected: true, writable: true }))
    }
    const { w } = await mountWith(paths, worldCli(live, []))
    const seen = async () => {
      const snap: any = await w.request('supervisor.refresh')
      return {
        sessions: Object.values(snap.nodes as Record<string, any>).filter((n) => n.kind === 'agent').map((n) => [n.sessionId, Boolean(n.paused), n.pauseKey ?? n.terminalHandle]),
        unseen: snap.unseenPauses
      }
    }
    show(['s1', 'term_1'])
    await seen()
    await w.request('supervisor.togglePause', { kind: 'agent', id: 'term_1' })
    assert.deepEqual(await seen(), { sessions: [['s1', true, 'term_1']], unseen: undefined })

    show(['s1', 'term_2'], ['s2', 'term_1'])
    assert.deepEqual(await seen(), { sessions: [['s1', true, 'term_1'], ['s2', true, 'term_1']], unseen: undefined })

    show(['s2', 'term_1'])
    assert.deepEqual(await seen(), { sessions: [['s2', true, 'term_1']], unseen: undefined })
    show(['s2', 'term_2'])
    assert.deepEqual(await seen(), { sessions: [['s2', true, 'term_1']], unseen: undefined })
    show(['s3', 'term_3'])
    assert.deepEqual((await seen()).unseen, [{ id: 'term_1', label: 'Session s1', gone: true }])
    await w.request('supervisor.togglePause', { kind: 'agent', id: 'term_1' })
    assert.deepEqual(await seen(), { sessions: [['s3', false, 'term_3']], unseen: undefined })
    assert.deepEqual(readPausedState(paths).agents, [])
    await w.deactivate()
  })

  it('never marks an excluded project paused, and leaves the paused list alone', async () => {
    const paths = makeTempPaths()
    fs.writeFileSync(paths.pausedPath, JSON.stringify({ projects: ['alpha', 'beta-site'], agents: [] }), 'utf8')
    const { w } = await mountWith(paths, worldCli(world, []), { excludedProjects: 'beta-site' })

    // Pausing an agent returns a fresh snapshot without touching the project list.
    const res: any = await w.request('supervisor.togglePause', { kind: 'agent', id: 'term_x' })
    const beta = Object.values(res.snapshot.nodes as Record<string, any>).find((n) => n.label === 'Beta Site')
    assert.ok(beta)
    assert.equal(beta.excluded, true)
    assert.ok(!beta.paused)
    assert.notEqual(beta.badge, 'paused')
    assert.deepEqual(readPausedState(paths).projects, ['alpha', 'beta-site'])
    await w.deactivate()
  })
})


describe('worker: owner briefing', () => {
  afterEach(() => mock.timers.reset())

  const briefingWorld = (extra: Partial<FakeWorld> = {}): FakeWorld => ({
    terminals: [{ handle: 'term_sup', tabId: 't1', leafId: 'l1', connected: true, writable: true }],
    agents: [{ orcaSessionId: 's1', agent: 'claude', state: 'done', title: 'Orca backlog supervisor', paneKey: 't1:l1' }],
    override: (args) => {
      if (args[0] === 'agent' && args[1] === 'installed') return { agents: [{ id: 'agent-a', name: 'Agent A', default: true }] }
      if (args[0] === 'agent' && args[1] === 'launch') return { outcome: { handle: 'term_brief' } }
      return undefined
    },
    ...extra
  })
  const ownerDir = (paths: SupervisorPaths) => path.join(paths.briefingsDir, 'owner')
  const writeBriefing = (paths: SupervisorPaths, id: string, text: string) => fs.writeFileSync(path.join(ownerDir(paths), `${id}.md`), text, 'utf8')

  it('is off by default and shows no owner briefing', async () => {
    const paths = makeTempPaths()
    const { w } = await mountWith(paths, worldCli(briefingWorld(), []))
    const snap: any = await w.request('supervisor.snapshot')
    assert.deepEqual(snap.ownerBriefing, {
      everyHours: 0,
      nextRunAtMs: null,
      clockRunning: false,
      running: false,
      runs: [],
      shown: null,
      prompt: { custom: false, problems: [] }
    })
    assert.equal(fs.existsSync(ownerDir(paths)), false, 'nothing is created until a briefing run starts')
    await w.deactivate()
  })

  it('saves the frequency as a setting and refuses a value out of range', async () => {
    const paths = makeTempPaths()
    const { w, host } = await mountWith(paths, worldCli(briefingWorld(), []))
    const snap: any = await w.request('briefing.setEveryHours', { hours: 24 })
    assert.equal(snap.ownerBriefing.everyHours, 24)
    assert.equal(host.data().settings.briefingEveryHours, 24)
    for (const hours of [-1, 169, 1.5, '24', null]) {
      await assert.rejects(() => w.request('briefing.setEveryHours', { hours }), /Briefing frequency must be/)
    }
    const off: any = await w.request('briefing.setEveryHours', { hours: 0 })
    assert.deepEqual([off.ownerBriefing.everyHours, off.ownerBriefing.nextRunAtMs], [0, null])
    await w.deactivate()
  })

  it('Run now starts a briefing run, shows the briefing once written, and refuses a second run meanwhile', async () => {
    const paths = makeTempPaths()
    const calls: CliCall[] = []
    const { w } = await mountWith(paths, worldCli(briefingWorld(), calls))
    const res: any = await w.request('briefing.runNow', {})
    assert.match(res.message, /Briefing run started/)
    const [run] = res.snapshot.ownerBriefing.runs
    assert.deepEqual([run.status, run.trigger, res.snapshot.ownerBriefing.running], ['running', 'manual', true])
    assert.equal(callsOf(calls, 'agent', 'launch').length, 1)
    await assert.rejects(() => w.request('briefing.runNow', {}), /A briefing run is already in progress/)

    writeBriefing(paths, run.id, '# Today\n\n- alpha: nothing needs you\n')
    const snap: any = await w.request('supervisor.refresh')
    assert.deepEqual([snap.ownerBriefing.runs[0].status, snap.ownerBriefing.running], ['completed', false])
    assert.equal(snap.ownerBriefing.shown.text, '# Today\n\n- alpha: nothing needs you\n')
    await w.deactivate()
  })

  it('takes a follow-up, shows its answer, and mails a proposed task to the supervisor only when the owner sends it', async () => {
    const paths = makeTempPaths()
    const calls: CliCall[] = []
    const world = briefingWorld()
    const { w } = await mountWith(paths, worldCli(world, calls), { supervisorTerminal: 'term_sup' })
    const started: any = await w.request('briefing.runNow', {})
    const id = started.snapshot.ownerBriefing.runs[0].id
    writeBriefing(paths, id, 'All quiet.\n')
    await w.request('supervisor.refresh')

    await assert.rejects(() => w.request('briefing.followUp', { id, text: '  ' }), /Type a follow-up/)
    await assert.rejects(() => w.request('briefing.followUp', { id: '../../etc', text: 'x' }), /Invalid briefing id/)
    await assert.rejects(() => w.request('briefing.get', { id: '../state' }), /Invalid briefing id/)

    world.terminals!.push({ handle: 'term_brief', tabId: 't2', leafId: 'l1', connected: true, writable: true })
    const asked: any = await w.request('briefing.followUp', { id, text: 'Please fix the alpha build.' })
    assert.deepEqual(asked.detail.followUps.map((f: any) => [f.id, f.status]), [['f1', 'pending']])
    const followUpMail = callsOf(calls, 'orchestration', 'send').find((c) => c.args.includes('term_brief'))
    assert.ok(followUpMail, 'the follow-up went to the live briefing session')

    const outbox = path.join(ownerDir(paths), `${id}.outbox`)
    fs.mkdirSync(outbox, { recursive: true })
    fs.writeFileSync(path.join(outbox, 'answer-f1.md'), 'Proposed for the supervisor.\n', 'utf8')
    fs.writeFileSync(path.join(outbox, 'assign-f1-1.json'), JSON.stringify({ subject: 'Fix the alpha build', task: 'Main is red; fix it.' }), 'utf8')
    const snap: any = await w.request('supervisor.refresh')
    const shown = snap.ownerBriefing.shown
    assert.deepEqual(shown.followUps.map((f: any) => [f.status, f.answer]), [['answered', 'Proposed for the supervisor.']])
    // Written by the agent, so only proposed: nothing is mailed until the owner sends it.
    const toSupervisor = () => callsOf(calls, 'orchestration', 'send').filter((c) => c.args[c.args.indexOf('--to') + 1] === 'term_sup')
    assert.deepEqual([shown.assignments.length, toSupervisor().length], [0, 0])
    const [proposal] = shown.proposals
    assert.deepEqual([proposal.file, proposal.subject, proposal.task], ['assign-f1-1.json', 'Fix the alpha build', 'Main is red; fix it.'])

    for (const bad of <Record<string, string>[]>[{ briefingId: id, file: proposal.file }, { briefingId: id, file: proposal.file, sha256: 'nope' }, { file: proposal.file, sha256: proposal.sha256 }]) {
      await assert.rejects(() => w.request('briefing.sendTask', bad), /needs a briefing id/)
    }
    await assert.rejects(() => w.request('briefing.sendTask', { briefingId: id, file: '../state.json', sha256: proposal.sha256 }), /Invalid assignment file name/)
    await assert.rejects(() => w.request('briefing.sendTask', { briefingId: id, file: proposal.file, sha256: 'a'.repeat(64) }), /changed since it was shown/)
    await assert.rejects(() => w.request('briefing.dismissTask', { briefingId: '../x', file: proposal.file }), /Invalid briefing id/)
    assert.equal(toSupervisor().length, 0)

    const sent: any = await w.request('briefing.sendTask', { briefingId: id, file: proposal.file, sha256: proposal.sha256 })
    assert.deepEqual(sent.detail.assignments.map((a: any) => [a.followUpId, a.subject, a.task, a.status]), [['f1', 'Fix the alpha build', 'Main is red; fix it.', 'sent']])
    assert.deepEqual(sent.snapshot.ownerBriefing.shown.proposals, [])
    assert.equal(toSupervisor().length, 1)
    const [mail] = toSupervisor()
    assert.equal(mail.args[mail.args.indexOf('--subject') + 1], 'Owner-approved task: Fix the alpha build')
    assert.match(String(mail.stdin), /^This task was written by Mentat's briefing agent/)
    assert.ok(String(mail.stdin).split('\n').includes('> Main is red; fix it.'))
    await assert.rejects(() => w.request('briefing.sendTask', { briefingId: id, file: proposal.file, sha256: proposal.sha256 }), /no longer there/)

    fs.writeFileSync(path.join(outbox, 'assign-f1-2.json'), JSON.stringify({ subject: 'Another', task: 'x' }), 'utf8')
    const dismissed: any = await w.request('briefing.dismissTask', { briefingId: id, file: 'assign-f1-2.json' })
    assert.deepEqual(dismissed.detail.proposals, [])
    assert.equal(toSupervisor().length, 1)
    await w.deactivate()
  })

  it('View opens a read-only copy of the built-in prompt; Edit creates the owner file from it and opens that', async () => {
    const paths = makeTempPaths()
    const homeId = `home-repo::${paths.home}`
    const world = briefingWorld({ worktrees: [{ id: homeId, path: paths.home }] })
    const { w, host } = await mountWith(paths, worldCli(world, []))
    const ownerPrompt = path.join(paths.promptDir, 'briefing-prompt.md')

    const viewed: any = await w.request('briefing.openPrompt', { edit: false })
    assert.deepEqual([viewed.readOnlyCopy, viewed.created, fs.existsSync(ownerPrompt)], [true, false, false])
    const edited: any = await w.request('briefing.openPrompt', { edit: true })
    assert.deepEqual([edited.readOnlyCopy, edited.created], [false, true])
    assert.ok(fs.readFileSync(ownerPrompt, 'utf8').includes('{briefing_path}'))
    assert.equal((host.callsOf('editor.open')[1] as { path?: string }).path, path.relative(fs.realpathSync(paths.home), fs.realpathSync(ownerPrompt)))

    fs.writeFileSync(ownerPrompt, 'Mine. Write to {briefing_path}.\n', 'utf8')
    const again: any = await w.request('briefing.openPrompt', { edit: true })
    assert.deepEqual([again.readOnlyCopy, again.created], [false, false])
    assert.equal(fs.readFileSync(ownerPrompt, 'utf8'), 'Mine. Write to {briefing_path}.\n', 'Edit never overwrites the owner file')
    const snap: any = await w.request('supervisor.refresh')
    assert.equal(snap.ownerBriefing.prompt.custom, true)
    // View now opens the owner's file, since that is the prompt in use.
    assert.equal((await w.request('briefing.openPrompt', { edit: false }) as any).readOnlyCopy, false)
    await w.deactivate()
  })

  it('the built-in clock starts a scheduled briefing run when one is due, and only one', async () => {
    const paths = makeTempPaths()
    const calls: CliCall[] = []
    // A busy supervisor: the wakes send nothing, so the only launch is the briefing agent's.
    const world = briefingWorld({ agents: [{ orcaSessionId: 's1', agent: 'claude', state: 'working', title: 'Orca backlog supervisor', paneKey: 't1:l1' }] })
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 })
    const { w } = await mountWith(paths, worldCli(world, calls), { clockEnabled: true, intervalSeconds: 60, briefingEveryHours: 24 }, { disableTimers: false })
    const flush = async () => {
      for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r))
    }
    await flush()
    assert.equal(callsOf(calls, 'agent', 'launch').length, 0, 'nothing before the clock first fires')
    for (let i = 0; i < 180; i++) {
      mock.timers.tick(1000)
      await flush()
    }
    assert.equal(callsOf(calls, 'agent', 'launch').length, 1, 'the clock fired three times: one briefing run')
    const state = JSON.parse(fs.readFileSync(path.join(ownerDir(paths), 'state.json'), 'utf8'))
    assert.deepEqual(state.runs.map((r: any) => [r.status, r.trigger, r.startedAtMs]), [['running', 'scheduled', 1_060_000]])
    await w.deactivate()
  })
})

describe('worker: review process', () => {
  const world = (): FakeWorld => ({
    terminals: [{ handle: 'term_sup', tabId: 't1', leafId: 'l1', connected: true, writable: true }],
    agents: [{ orcaSessionId: 's1', agent: 'claude', state: 'done', title: 'Orca backlog supervisor', paneKey: 't1:l1' }]
  })

  it('shows the default process, with no reviewer configured, before anything is saved', async () => {
    const paths = makeTempPaths()
    const { w } = await mountWith(paths, worldCli(world(), []))
    const snap: any = await w.request('supervisor.snapshot')
    assert.deepEqual(snap.review.process, defaultReviewProcess())
    assert.deepEqual(snap.review.defaults, defaultReviewProcess())
    assert.equal(snap.review.stored, false)
    assert.deepEqual(snap.review.errors, [])
    assert.deepEqual(snap.review.reviewers, [
      { name: 'codex', label: 'Codex', configured: false },
      { name: 'claude', label: 'Claude', configured: false },
      { name: 'google', label: 'Google', configured: false }
    ])
    assert.equal(fs.existsSync(path.join(paths.stateDir, REVIEW_PROCESS_FILE)), false, 'showing it stores nothing')
    await w.deactivate()
  })

  it('saves what the owner set, where the review tool reads it, and shows it', async () => {
    const paths = makeTempPaths()
    const { w } = await mountWith(paths, worldCli(world(), []))
    const wanted = { ...defaultReviewProcess(), wholeRoundCap: 2, deltaReviewCap: 7, minReviewers: 2, reviewers: { codex: true, claude: true, google: false } }
    const shown: any = await w.request('supervisor.snapshot')
    const snap: any = await w.request('review.saveProcess', { process: wanted, revision: shown.review.revision } as any)
    assert.notEqual(snap.review.revision, shown.review.revision)
    assert.deepEqual(snap.review.process, wanted)
    assert.equal(snap.review.stored, true)
    assert.deepEqual(readReviewProcessFile(paths.stateDir).process, wanted)
    assert.equal(snap.review.limits.deltaReviewCap, 20)
    await assert.rejects(w.request('review.saveProcess', { process: { ...wanted, deltaReviewCap: 21 }, revision: snap.review.revision } as any), /not saved: deltaReviewCap/)
    assert.equal(readReviewProcessFile(paths.stateDir).process.deltaReviewCap, 7)
    await w.deactivate()
  })

  it('refuses a process with an error and keeps the stored one', async () => {
    const paths = makeTempPaths()
    const { w } = await mountWith(paths, worldCli(world(), []))
    const first: any = await w.request('supervisor.snapshot')
    const saved: any = await w.request('review.saveProcess', { process: { ...defaultReviewProcess(), wholeRoundCap: 2 }, revision: first.review.revision } as any)
    const revision = saved.review.revision
    await assert.rejects(w.request('review.saveProcess', { process: { ...defaultReviewProcess(), blocking: { beforeCap: ['high'], atCap: ['critical'], delta: ['critical'] } }, revision } as any), /must include critical/)
    await assert.rejects(w.request('review.saveProcess', { process: 'x', revision } as any), /not saved/)
    await assert.rejects(w.request('review.saveProcess', { revision } as any), /not saved/)
    await assert.rejects(w.request('review.saveProcess', { process: defaultReviewProcess() } as any), /needs the revision/)
    await assert.rejects(w.request('review.saveProcess', { process: defaultReviewProcess(), revision: first.review.revision } as any), /changed elsewhere/)
    assert.equal(readReviewProcessFile(paths.stateDir).process.wholeRoundCap, 2)
    await w.deactivate()
  })

  it('names a broken stored file among the snapshot warnings and shows the defaults', async () => {
    const paths = makeTempPaths()
    fs.mkdirSync(paths.stateDir, { recursive: true })
    fs.writeFileSync(path.join(paths.stateDir, REVIEW_PROCESS_FILE), '{ broken')
    const { w } = await mountWith(paths, worldCli(world(), []))
    const snap: any = await w.request('supervisor.snapshot')
    assert.deepEqual(snap.review.process, defaultReviewProcess())
    assert.equal(snap.review.errors.length, 1)
    assert.ok(snap.errors.some((e: string) => e.startsWith('Review process: ')))
    await w.deactivate()
  })
})

it('separates an empty roster, a waiting lead and missing subagent counts', async () => {
  for (const mode of ['empty', 'waiting', 'blocked', 'unknown-parent', 'truncated', 'unavailable', 'unverifiable', 'malformed', 'mismatch']) {
    const session = { orcaSessionId: 's', paneKey: 't:l', state: 'working', mainAgentState: mode === 'unknown-parent' ? undefined : ['waiting', 'blocked'].includes(mode) ? mode : 'done', worktreeId: 'r::/topic' }
    const children = mode === 'empty' ? [] : [{ id: mode === 'malformed' ? undefined : 'a', kind: 'agent', state: 'working', membership: 'live' }]
    const observation = { ...session, paneKey: mode === 'mismatch' ? 'other' : session.paneKey, subagentObservation: mode === 'unverifiable' ? mode : 'live', children }
    const { w } = await mountWith(makeTempPaths(), worldCli({
      projects: [{ id: 'p', displayName: 'Alpha', kind: 'git', sourceRepoIds: ['r'] }],
      agents: [session],
      override: ([a,b]) => a === 'worktree' && b === 'ps' ? mode === 'unavailable' ? {} : {
        truncated: mode === 'truncated', worktrees: [{ agents: [observation] }]
      } : undefined
    }, []))
    try {
      const snap: any = await w.request('supervisor.snapshot')
      const { working, idle, waiting, missingSubagentHosts } = snap.summary
      const project = (Object.values(snap.nodes) as any[]).find(n => n.kind === 'project')
      const expected = mode === 'empty' ? [0, 1, 0] : mode === 'waiting' ? [1, 0, 1] : [1, 0, 0]
      assert.deepEqual([working, idle, waiting], expected, mode)
      if (mode === 'blocked') assert.equal(snap.summary.activeBlockers, 1)
      assert.deepEqual([project.metrics.workingChildren, project.metrics.doneChildren, project.metrics.waitingChildren], mode === 'blocked' ? [1, 0, 1] : expected, mode)
      assert.deepEqual(missingSubagentHosts, ['empty', 'waiting', 'blocked'].includes(mode) ? undefined : ['local'], mode)
    } finally {
      await w.deactivate()
    }
  }
})

it('keeps a grouped worker with a working child in the owning project’s alert, document and reconciliation', async () => {
  for (const state of ['waiting', 'blocked', 'idle', 'done']) {
    const worker = { orcaSessionId: 's', terminalHandle: 'term_w', title: 'Worker', paneKey: 't:l', state: 'working', mainAgentState: state, worktreeId: 'r::/topic' }
    const coordinator = { orcaSessionId: 'c', terminalHandle: 'term_c', paneKey: 'u:l', state: 'working', worktreeId: 'other::/other' }
    const { w, host } = await mountWith(makeTempPaths(), worldCli({
      projects: [{ id: 'p', displayName: 'Alpha', kind: 'git', sourceRepoIds: ['r'] }, { id: 'q', displayName: 'Other', kind: 'git', sourceRepoIds: ['other'] }],
      agents: [worker, coordinator],
      override: ([a,b]) => {
        if (a === 'orchestration' && b === 'worker-list') return { workers: [{ terminal: 'term_w', projection: { parent: 'term_c' } }] }
        if (a === 'worktree' && b === 'ps') return { worktrees: [{ agents: [{ ...worker, subagentObservation: 'live', subagents: [{ id: 'kid', state: 'working' }] }] }] }
      }
    }, []))
    try {
      const snap: any = await w.request('supervisor.snapshot')
      const agent = Object.values(snap.nodes).find((n: any) => n.terminalHandle === 'term_w') as any
      assert.equal(snap.nodes[agent.parentId].terminalHandle, 'term_c')
      assert.equal(agent.state, 'working')
      assert.equal(agent.leadState, state)
      if (state === 'blocked') assert.ok(host.callsOf('notifications.show').some((c: any) => c.body.includes('term_w')))
      const doc: any = await w.request('supervisor.openBlockerEditor', { project: 'alpha', open: false })
      if (state === 'idle' || state === 'done') {
        assert.deepEqual(doc.data.recentAgents.map((a: any) => a.state), ['working'])
        assert.deepEqual(doc.data.roadmap.inFlight.map((a: any) => a.status), ['working'])
        assert.match(doc.data.projectSummary[0], /1 active workstream, 0 waiting for input, and 0 completed/)
        assert.equal(doc.data.blockers.length, 0)
        continue
      }
      assert.deepEqual(doc.data.recentAgents.map((a: any) => a.state), [state])
      assert.deepEqual(doc.data.roadmap.inFlight.map((a: any) => a.status), [state])
      assert.match(doc.data.projectSummary[0], /0 active workstreams, 1 waiting for input/)
      assert.ok(doc.data.blockers.some((b: any) => b.id === 'agent-term_w'))
      const after: any = await w.request('supervisor.reconcileBriefing', { project: 'alpha', payload: doc.data })
      assert.ok(after.data.blockers.some((b: any) => b.id === 'agent-term_w'))
    } finally {
      await w.deactivate()
    }
  }
})

it('resolves a commit from a grouped local folder worker even with a paired folder listed first', async () => {
  const { execFileSync } = await import('node:child_process')
  const paths = makeTempPaths()
  const repo = path.join(paths.home, 'worker')
  fs.mkdirSync(repo)
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: paths.home, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_DATE: '2001-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2001-01-01T00:00:00Z'
  }
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Example', '-c', 'user.email=test@example.invalid', ...args], { cwd: repo, env, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  git('commit', '--allow-empty', '-q', '-m', 'Only in this folder')
  const hash = git('rev-parse', 'HEAD').slice(0, 12)
  const hand = { orcaSessionId: 'w', terminalHandle: 'term_w', paneKey: 'w:l', title: 'Check ' + hash, worktreeId: 'folder:notes', state: 'working' }
  const manager = { orcaSessionId: 'c', terminalHandle: 'term_c', paneKey: 'c:l', worktreeId: 'r::/other', state: 'working' }
  const remote = { ...hand, orcaSessionId: 'remote', title: 'Paired', paneKey: 'p:l', terminalHandle: 'term_remote' }
  const cli = worldCli({
    projects: [{ id: 'p', displayName: 'Other', kind: 'git', sourceRepoIds: ['r'] }],
    agents: [hand, manager],
    terminals: [{ handle: 'term_w', tabId: 'w', leafId: 'l', worktreePath: repo }],
    override: args => {
      const [a, b] = args
      if (a === 'environment') return { environments: [{ id: 'paired', name: 'desk' }] }
      if (a === 'orchestration' && b === 'worker-list') return { workers: [{ terminal: 'term_w', projection: { parent: 'term_c' } }] }
      if (!args.includes('desk')) return
      if (a === 'agent' && b === 'list') return { agents: [remote] }
      if (a === 'project') return { projects: [] }
      if (a === 'terminal') return { terminals: [{ handle: 'term_remote', tabId: 'p', leafId: 'l', worktreePath: paths.home }] }
    }
  }, [])
  const { w } = await mountWith(paths, async (args, opts) => {
    if (args[0] === 'agent' && args[1] === 'list' && args.includes('local')) await new Promise<void>(resolve => setImmediate(resolve))
    return cli(args, opts)
  }, { includePairedHosts: true })
  try {
    const snap: any = await w.request('supervisor.snapshot')
    const folder = snap.nodes['project:folder-agents']
    assert.equal(folder.worktreePath, undefined)
    const agents = Object.values(snap.nodes).filter((a: any) => a.projectId === folder.id) as any[]
    assert.deepEqual(agents.map(a => a.host), ['desk', 'local'])
    assert.equal(snap.nodes[agents[1].parentId].terminalHandle, 'term_c')
    const doc: any = await w.request('supervisor.openBlockerEditor', { project: 'workspace-folder-agents', open: false })
    assert.match(doc.data.taskDescriptions[hash], /^Git commit .*Only in this folder/)
  } finally {
    await w.deactivate()
  }
})
