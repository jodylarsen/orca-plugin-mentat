import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { DRIVER_SETTING_DEFAULTS } from './driver-settings'
import { ASK_POLICY_MARKER } from './ask-policy'
import { CHECK_RECIPIENT_FILE } from './check-mcp'
import { CHECK_COMPLETE_MARKER, DEFAULT_SELF_REVIEW_INSTRUCTIONS } from './default-supervisor'
import { readSelection } from './launch'
import type { PluginSettings } from './protocol'
import {
  defaultPaths,
  executeWake,
  runSupervisorPrecheck,
  getBriefingStatuses,
  readClockState,
  readLedger,
  readLedgerDetailed,
  recordBriefingAction,
  refreshOpenProjectIndex,
  updateOpenProjectTicketsOnAnswer,
  withFlock,
  type SupervisorPaths
} from './supervisor-state'
import { resolveActivePrompt } from './prompt-approval'
import { createDraftPromptVersion, readPromptVersion, readPromptVersionText, switchPromptVersion } from './prompt-versions'

const tempDirs: string[] = []

const SETTINGS: PluginSettings = {
  supervisorTerminal: 'term_sup',
  automationId: '',
  clockEnabled: false,
  intervalSeconds: 600,
  includePairedHosts: false,
  refreshSeconds: 15,
  excludedProjects: '',
  ...DRIVER_SETTING_DEFAULTS
}

const RUNTIME = {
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
}

function makeTempPaths(projects = 'alpha beta lucentworks-infra'): SupervisorPaths {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-state-test-'))
  tempDirs.push(dir)
  const paths = defaultPaths(dir)
  fs.mkdirSync(paths.briefingsDir, { recursive: true })
  fs.mkdirSync(path.join(paths.plansDir, 'decisions'), { recursive: true })
  fs.mkdirSync(path.join(paths.plansDir, 'audits'), { recursive: true })
  fs.mkdirSync(paths.promptDir, { recursive: true })
  fs.writeFileSync(path.join(paths.plansDir, 'projects'), `${projects}\n`, 'utf8')
  return paths
}

type CliCall = { args: string[]; stdin?: string }

/** Stub CLI runner that records every call and answers from a handler. Never reaches a real tracker. */
function recordingCli(handler: (args: string[]) => unknown = () => ({})) {
  const calls: CliCall[] = []
  const cli = async (args: string[], options?: { stdin?: string }) => {
    calls.push({ args, stdin: options?.stdin })
    const res = handler(args)
    if (res instanceof Error) throw res
    return res
  }
  return { cli, calls }
}

function writeIndex(paths: SupervisorPaths, index: Record<string, unknown[]>): void {
  fs.writeFileSync(paths.openprojectIndexPath, JSON.stringify(index), 'utf8')
}

/** Install a stub OpenProject `op` script inside the temp HOME; it logs its args and returns canned JSON. */
function installStubOpScript(paths: SupervisorPaths, opts: { failPost?: boolean; failAll?: boolean } = {}): string {
  const logPath = path.join(path.dirname(paths.opScriptPath), 'calls.log')
  fs.mkdirSync(path.dirname(paths.opScriptPath), { recursive: true })
  const script = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> '${logPath}'
${opts.failAll ? 'echo "op: stub failure" >&2; exit 1' : ''}
case "$1 $2" in
  "get /statuses") echo '{"_embedded":{"elements":[{"name":"New","_links":{"self":{"href":"/api/v3/statuses/1"}}},{"name":"Closed","_links":{"self":{"href":"/api/v3/statuses/99"}}}]}}' ;;
  "get /work_packages/"*) echo '{"lockVersion":3}' ;;
  post*) ${opts.failPost ? 'echo "op: post refused" >&2; exit 1' : "echo '{}'"} ;;
  *) echo '{}' ;;
esac
`
  fs.writeFileSync(paths.opScriptPath, script, { mode: 0o755 })
  return logPath
}

function opCalls(logPath: string): string[] {
  return fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean) : []
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('corrupt state files', () => {
  it('readSelection returns the empty selection for a corrupt mentat-launch.json', () => {
    // Arrange
    const paths = makeTempPaths()
    fs.mkdirSync(paths.stateDir, { recursive: true })
    fs.writeFileSync(path.join(paths.stateDir, 'mentat-launch.json'), '{not json', 'utf8')

    // Act
    const selection = readSelection(paths)

    // Assert
    assert.deepEqual(selection, { agent: '', model: '', effort: '' })
  })

  it('one corrupt ledger line does not hide the other events and is reported', () => {
    // Arrange
    const paths = makeTempPaths()
    const good = (id: string) => JSON.stringify({ kind: 'block', project: 'alpha', ids: [id], detail: 'x', at: 1 })
    fs.writeFileSync(paths.ledgerPath, `${good('INC-1')}\n{broken\n${good('INC-2')}\n`, 'utf8')

    // Act
    const detailed = readLedgerDetailed(paths)
    const alpha = getBriefingStatuses(undefined, paths).find((b) => b.project === 'alpha')

    // Assert
    assert.equal(readLedger(paths).length, 2)
    assert.equal(detailed.skipped, 1)
    assert.deepEqual(detailed.skippedLines, [2])
    assert.deepEqual(alpha?.activeBlockers, ['INC-1', 'INC-2'])
    assert.match(alpha?.error || '', /1 unreadable line/)
  })
  it('a corrupt counter yields stateError and leaves the wake counts readable', () => {
    // Arrange
    const paths = makeTempPaths()
    fs.mkdirSync(paths.stateDir, { recursive: true })
    fs.writeFileSync(paths.completedPath, 'six\n', 'utf8')
    fs.writeFileSync(paths.requestedPath, '7\n', 'utf8')

    // Act
    const clock = readClockState(SETTINGS, RUNTIME, paths)

    // Assert
    assert.match(clock.stateError || '', /Invalid counter value in completed/)
    assert.equal(clock.requested, 7)
    assert.equal(clock.wakesUntilSelfReview, 50)
    assert.equal(clock.compactPending, false)
  })

  it('healthy state has no stateError', () => {
    const paths = makeTempPaths()
    const clock = readClockState(SETTINGS, RUNTIME, paths)
    assert.equal(clock.stateError, undefined)
  })
})

describe('withFlock', () => {
  it('runs overlapping holders of one lock strictly one after another', async () => {
    // Arrange
    const paths = makeTempPaths()
    const log: string[] = []
    const holder = (name: string, ms: number) => async () => {
      log.push(`${name}:start`)
      await new Promise((r) => setTimeout(r, ms))
      log.push(`${name}:end`)
      return name
    }

    // Act
    const results = await Promise.all([
      withFlock(paths.ledgerLockPath, holder('a', 150)),
      withFlock(paths.ledgerLockPath, holder('b', 10))
    ])

    // Assert
    assert.deepEqual(results, ['a', 'b'])
    assert.equal(log.length, 4)
    assert.ok(log[0].endsWith(':start') && log[1] === log[0].replace('start', 'end'), log.join(','))
    assert.ok(log[2].endsWith(':start') && log[3] === log[2].replace('start', 'end'), log.join(','))
  })

  it('a waiter times out with a clear error while the holder still completes, and the lock is freed', async () => {
    // Arrange
    const paths = makeTempPaths()
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => { release = r })
    let entered: () => void = () => {}
    const holding = new Promise<void>((r) => { entered = r })
    const holder = withFlock(paths.ledgerLockPath, async () => {
      entered()
      await gate
      return 'held'
    })
    await holding

    // Act
    const waiter = withFlock(paths.ledgerLockPath, () => 'never', 200)

    // Assert
    await assert.rejects(waiter, /Timed out after 200 ms waiting for lock ledger\.lock/)
    release()
    assert.equal(await holder, 'held')
    assert.equal(await withFlock(paths.ledgerLockPath, () => 'next', 2000), 'next')
  })
})

const AMBIGUOUS_REPLIES = [
  'We should not yet close this',
  'user asked us not to close',
  'cannot close until QA passes',
  "won't close",
  'close to done, proceed',
  'Approved, skip the audit step'
]

describe('updateOpenProjectTicketsOnAnswer (H5)', () => {
  const index = {
    'ALPHA-1': ['alpha', 'Bug', 'In Progress', 'User', '', '', 'jira', 'site-1'],
    'LIN-9': ['alpha', 'Task', 'Todo', 'User', '', '', 'linear', 'ws-1'],
    '334': ['alpha', 'WP', 'On hold', null, '', null, 'openproject', null]
  }

  for (const action of [undefined, 'custom', 'hold', 'unknown-action']) {
    for (const reply of AMBIGUOUS_REPLIES) {
      it(`makes no tracker call for "${reply}" with action ${String(action)}`, async () => {
        // Arrange
        const paths = makeTempPaths()
        writeIndex(paths, index)
        const opLog = installStubOpScript(paths)
        const { cli, calls } = recordingCli()

        // Act
        const res = await updateOpenProjectTicketsOnAnswer(['ALPHA-1', 'LIN-9', 'OP334'], reply, paths, cli, action, 'alpha')

        // Assert
        assert.deepEqual(res, { updated: [], errors: [] })
        assert.equal(calls.length, 0)
        assert.deepEqual(opCalls(opLog), [])
        assert.equal(JSON.parse(fs.readFileSync(paths.openprojectIndexPath, 'utf8'))['ALPHA-1'][2], 'In Progress')
      })
    }
  }

  it('closes an exactly matching indexed key exactly once with action close', async () => {
    // Arrange
    const paths = makeTempPaths()
    writeIndex(paths, index)
    const { cli, calls } = recordingCli()

    // Act
    const res = await updateOpenProjectTicketsOnAnswer(['ALPHA-1'], 'close it', paths, cli, 'close', 'alpha')

    // Assert
    const statusCalls = calls.filter((c) => c.args[1] === 'status')
    assert.equal(statusCalls.length, 1)
    assert.deepEqual(statusCalls[0].args, ['jira', 'status', 'set', 'ALPHA-1', '--to', 'Done', '--site', 'site-1'])
    assert.deepEqual(res, { updated: ['ALPHA-1->Done'], errors: [] })
    assert.equal(JSON.parse(fs.readFileSync(paths.openprojectIndexPath, 'utf8'))['ALPHA-1'][2], 'Done')
  })

  it('proceed only comments and never changes status', async () => {
    const paths = makeTempPaths()
    writeIndex(paths, index)
    const opLog = installStubOpScript(paths)
    const { cli, calls } = recordingCli()

    const res = await updateOpenProjectTicketsOnAnswer(['LIN-9', 'OP334'], 'go ahead', paths, cli, 'proceed', 'alpha')

    assert.deepEqual(res.updated, ['LIN-9->commented', 'OP334->commented'])
    assert.deepEqual(calls.map((c) => c.args.slice(0, 2).join(' ')), ['linear comment'])
    assert.equal(opCalls(opLog).length, 1)
    assert.match(opCalls(opLog)[0], /^post \/work_packages\/334\/activities/)
  })

  it('reports a failed transition as an error, not as updated', async () => {
    const paths = makeTempPaths()
    writeIndex(paths, index)
    const { cli } = recordingCli((args) => (args[1] === 'status' ? new Error('transition not allowed') : {}))

    const res = await updateOpenProjectTicketsOnAnswer(['ALPHA-1'], 'close', paths, cli, 'close', 'alpha')

    assert.deepEqual(res.updated, [])
    assert.equal(res.errors.length, 1)
    assert.match(res.errors[0], /ALPHA-1: commented, but status change failed: transition not allowed/)
    assert.equal(JSON.parse(fs.readFileSync(paths.openprojectIndexPath, 'utf8'))['ALPHA-1'][2], 'In Progress')
  })

  it('closes an OpenProject work package by resolving the Closed status by name', async () => {
    const paths = makeTempPaths()
    writeIndex(paths, index)
    const opLog = installStubOpScript(paths)
    const { cli } = recordingCli()

    const res = await updateOpenProjectTicketsOnAnswer(['OP334'], 'close', paths, cli, 'close', 'alpha')

    assert.deepEqual(res, { updated: ['OP334->Closed'], errors: [] })
    const log = opCalls(opLog)
    assert.equal(log[0], 'get /statuses')
    assert.ok(log.some((l) => l.startsWith('patch /work_packages/334') && l.includes('/api/v3/statuses/99')), log.join('|'))
    assert.equal(JSON.parse(fs.readFileSync(paths.openprojectIndexPath, 'utf8'))['334'][2], 'Closed')
  })

  it('collects an OpenProject failure into errors', async () => {
    const paths = makeTempPaths()
    writeIndex(paths, index)
    installStubOpScript(paths, { failAll: true })
    const { cli } = recordingCli()

    const res = await updateOpenProjectTicketsOnAnswer(['OP334'], 'close', paths, cli, 'close', 'alpha')

    assert.deepEqual(res.updated, [])
    assert.match(res.errors.join(' '), /OP334: .*stub failure/)
  })

  it('never shortens, prefix-matches or reads ids from the detail text', async () => {
    // Arrange
    const paths = makeTempPaths()
    writeIndex(paths, {
      'LWI-337': ['lucentworks-infra', 'Unrelated', 'In Progress', null, '', null, 'jira', ''],
      '334': ['lucentworks-infra', 'WP 334', 'On hold', null, '', null, 'openproject', null],
      '337': ['lucentworks-infra', 'WP 337', 'On hold', null, '', null, 'openproject', null]
    })
    const opLog = installStubOpScript(paths)
    const { cli, calls } = recordingCli()

    // Act
    const res = await updateOpenProjectTicketsOnAnswer(
      ['LWI-337-ttl', 'lwi-337', 'OP334x', '334', 'xOP337'],
      'Approve #334 green, #337 merged, LWI-337 too',
      paths,
      cli,
      'close',
      'lucentworks-infra'
    )

    // Assert
    assert.deepEqual(res, { updated: [], errors: [] })
    assert.equal(calls.length, 0)
    assert.deepEqual(opCalls(opLog), [])
  })
})

describe('updateOpenProjectTicketsOnAnswer project scoping', () => {
  const scoped = {
    'ALPHA-1': ['alpha', 'Bug', 'In Progress', null, '', '', 'jira', 'site-1'],
    'BETA-9': ['beta', 'Other', 'Todo', null, '', '', 'jira', 'site-1'],
    '337': ['beta', 'WP beta', 'On hold', null, '', null, 'openproject', null],
    '338': ['alpha', 'WP alpha', 'On hold', null, '', null, 'openproject', null]
  }

  it('touches nothing in another project and reports each foreign id as an error', async () => {
    const paths = makeTempPaths()
    writeIndex(paths, scoped)
    const opLog = installStubOpScript(paths)
    const { cli, calls } = recordingCli()

    const res = await updateOpenProjectTicketsOnAnswer(['OP337', 'BETA-9', 'BETA-9'], 'close', paths, cli, 'close', 'alpha')

    assert.deepEqual(res.updated, [])
    assert.equal(calls.length, 0)
    assert.deepEqual(opCalls(opLog), [])
    assert.equal(res.errors.length, 2)
    assert.ok(res.errors.some((e) => e.startsWith('BETA-9:')))
    assert.ok(res.errors.some((e) => e.startsWith('337:')))
  })

  it('closes a correctly scoped ticket once even when the id is duplicated', async () => {
    const paths = makeTempPaths()
    writeIndex(paths, scoped)
    const { cli, calls } = recordingCli()

    const res = await updateOpenProjectTicketsOnAnswer(['ALPHA-1', ' ALPHA-1 ', 'ALPHA-1'], 'close', paths, cli, 'close', 'alpha')

    assert.deepEqual(res, { updated: ['ALPHA-1->Done'], errors: [] })
    assert.equal(calls.filter((c) => c.args[1] === 'status').length, 1)
  })

  it('closes a scoped OpenProject work package once for a duplicated id', async () => {
    const paths = makeTempPaths()
    writeIndex(paths, scoped)
    const opLog = installStubOpScript(paths)
    const { cli } = recordingCli()

    const res = await updateOpenProjectTicketsOnAnswer(['OP338', 'OP338'], 'close', paths, cli, 'close', 'alpha')

    assert.deepEqual(res, { updated: ['OP338->Closed'], errors: [] })
    assert.equal(opCalls(opLog).filter((l) => l.startsWith('patch ')).length, 1)
  })

  it("updates a ticket whose tracker scope differs from the repo when this project's ledger blocked it", async () => {
    const paths = makeTempPaths()
    writeIndex(paths, { ...scoped, 'LWI-7': ['lwi', 'Key differs', 'On hold', null, '', '', 'jira', 'site-1'] })
    const block = (project: string, id: string) => JSON.stringify({ kind: 'block', project, ids: [id], detail: 'needs owner', at: 1 })
    fs.writeFileSync(paths.ledgerPath, `${block('alpha', 'LWI-7')}\n${block('beta', 'BETA-9')}\n`)
    const { cli, calls } = recordingCli()

    const res = await updateOpenProjectTicketsOnAnswer(['LWI-7', 'BETA-9'], 'go', paths, cli, 'proceed', 'alpha')

    assert.deepEqual(res.updated.length, 1)
    assert.ok(calls.some((c) => c.args.includes('LWI-7')))
    assert.ok(!calls.some((c) => c.args.includes('BETA-9')), "another project's ledger block does not count")
    assert.ok(res.errors.some((e) => e.startsWith('BETA-9:')))
  })

  it('closes a legacy five-column OpenProject row once when this project\'s ledger blocked it', async () => {
    // Arrange: rows written before the provider column existed, scoped to the tracker project
    const paths = makeTempPaths()
    writeIndex(paths, { '337': ['ops', 'NanoKVM setup', 'On hold', 'owner', '2026-12-14'] })
    const block = JSON.stringify({ kind: 'block', project: 'lucentworks-infra', ids: ['OP337'], detail: 'needs owner', at: 1 })
    fs.writeFileSync(paths.ledgerPath, `${block}\n`)
    const opLog = installStubOpScript(paths)
    const { cli } = recordingCli()

    // Act
    const res = await updateOpenProjectTicketsOnAnswer(['OP337', 'OP337'], 'close it', paths, cli, 'close', 'lucentworks-infra')

    // Assert
    assert.deepEqual(res, { updated: ['OP337->Closed'], errors: [] })
    assert.equal(opCalls(opLog).filter((l) => l.startsWith('patch ')).length, 1)
  })

  it('refuses a legacy OpenProject row that neither matches the project scope nor was blocked by it', async () => {
    const paths = makeTempPaths()
    writeIndex(paths, { '337': ['ops', 'NanoKVM setup', 'On hold', 'owner', '2026-12-14'] })
    const opLog = installStubOpScript(paths)
    const { cli, calls } = recordingCli()

    const res = await updateOpenProjectTicketsOnAnswer(['OP337'], 'close it', paths, cli, 'close', 'lucentworks-infra')

    assert.deepEqual(res.updated, [])
    assert.ok(res.errors.some((e) => e.startsWith('337:')))
    assert.equal(calls.length, 0)
    assert.deepEqual(opCalls(opLog), [])
  })

  it('never sends a Jira-indexed row through the OpenProject branch', async () => {
    const paths = makeTempPaths()
    writeIndex(paths, { '337': ['alpha', 'Mislabelled', 'Open', null, '', '', 'jira', 'site-1'] })
    const opLog = installStubOpScript(paths)
    const { cli } = recordingCli()

    const res = await updateOpenProjectTicketsOnAnswer(['OP337'], 'close it', paths, cli, 'close', 'alpha')

    assert.deepEqual(res.updated, [])
    assert.deepEqual(opCalls(opLog), [])
  })

  it('makes zero calls and reports an error when the project is omitted', async () => {
    const paths = makeTempPaths()
    writeIndex(paths, scoped)
    const opLog = installStubOpScript(paths)
    const { cli, calls } = recordingCli()

    const res = await updateOpenProjectTicketsOnAnswer(['ALPHA-1', 'OP338'], 'close', paths, cli, 'close')

    assert.deepEqual(res, { updated: [], errors: ['project not provided; ticket update skipped'] })
    assert.equal(calls.length, 0)
    assert.deepEqual(opCalls(opLog), [])
  })
})

function ledgerLines(paths: SupervisorPaths): Record<string, unknown>[] {
  return fs.readFileSync(paths.ledgerPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
}

describe('answer scope and stable ids (LWI-337-ttl incident)', () => {
  const LONG_DETAIL =
    'Approve "/ / ai-sys-admin-01 · DNS hold · #334 green at awaits review. #337 merged externally at before in' +
    ' the previous window" and resume work. ' + 'Context that must not be cut. '.repeat(40)
  const SCOPE = 'Decision LWI-337-ttl: lower the DNS TTL on the lucentworks-infra zone before the cutover? ' + 'x'.repeat(600)

  function arrangeIncident(): SupervisorPaths {
    const paths = makeTempPaths()
    fs.writeFileSync(
      paths.ledgerPath,
      JSON.stringify({ kind: 'block', project: 'lucentworks-infra', ids: ['LWI-337-ttl'], detail: 'TTL blocker', at: 1 }) + '\n',
      'utf8'
    )
    writeIndex(paths, {
      'LWI-337': ['lucentworks-infra', 'Unrelated ticket', 'In Progress', null, '', null, 'jira', ''],
      '334': ['lucentworks-infra', 'WP 334', 'On hold', null, '', null, 'openproject', null],
      '337': ['lucentworks-infra', 'WP 337', 'In progress', null, '', null, 'openproject', null]
    })
    return paths
  }

  it('records the full detail, exact id, action and scope and makes zero tracker calls', async () => {
    // Arrange
    const paths = arrangeIncident()
    const opLog = installStubOpScript(paths)
    const { cli, calls } = recordingCli()

    // Act: same sequence as the worker's briefingAction handler
    const res = await recordBriefingAction(
      { cmd: 'answer', project: 'lucentworks-infra', ids: ['LWI-337-ttl'], detail: LONG_DETAIL, action: 'custom', scope: SCOPE },
      paths,
      cli
    )
    const tickets = await updateOpenProjectTicketsOnAnswer(['LWI-337-ttl'], LONG_DETAIL, paths, cli, 'custom', 'lucentworks-infra')

    // Assert
    assert.equal(res.event.kind, 'answer')
    assert.deepEqual(tickets, { updated: [], errors: [] })
    assert.equal(calls.length, 0)
    assert.deepEqual(opCalls(opLog), [])
    const last = ledgerLines(paths).at(-1)!
    assert.deepEqual(last.ids, ['LWI-337-ttl'])
    assert.equal(last.detail, LONG_DETAIL.trim())
    assert.equal(last.action, 'custom')
    assert.equal(last.scope, SCOPE)
  })

  it('also makes zero tracker calls for an explicit close of LWI-337-ttl (no prefix match to LWI-337)', async () => {
    const paths = arrangeIncident()
    const opLog = installStubOpScript(paths)
    const { cli, calls } = recordingCli()

    await recordBriefingAction(
      { cmd: 'answer', project: 'lucentworks-infra', ids: ['LWI-337-ttl'], detail: LONG_DETAIL, action: 'close' },
      paths,
      cli
    )
    const tickets = await updateOpenProjectTicketsOnAnswer(['LWI-337-ttl'], LONG_DETAIL, paths, cli, 'close', 'lucentworks-infra')

    assert.deepEqual(tickets, { updated: [], errors: [] })
    assert.equal(calls.length, 0)
    assert.deepEqual(opCalls(opLog), [])
  })

  it('omits action and scope keys when they are not provided', async () => {
    const paths = arrangeIncident()

    await recordBriefingAction({ cmd: 'answer', project: 'lucentworks-infra', ids: ['LWI-337-ttl'], detail: 'ok' }, paths)

    const last = ledgerLines(paths).at(-1)!
    assert.deepEqual(Object.keys(last).sort(), ['at', 'detail', 'ids', 'kind', 'project'])
  })

  it('rejects an answer for an id that is not an active item, naming the id', async () => {
    const paths = arrangeIncident()
    const before = fs.readFileSync(paths.ledgerPath, 'utf8')

    await assert.rejects(
      recordBriefingAction({ cmd: 'answer', project: 'lucentworks-infra', ids: ['LWI-337'], detail: 'close it', action: 'close' }, paths),
      /Not an active blocker or open decision for lucentworks-infra: LWI-337$/
    )
    assert.equal(fs.readFileSync(paths.ledgerPath, 'utf8'), before)
  })

  it('accepts an OpenProject blocker shown by the index and a sent-but-unanswered draft', async () => {
    const paths = arrangeIncident()
    fs.writeFileSync(
      path.join(paths.plansDir, 'decisions', 'lucentworks-infra.json'),
      JSON.stringify([{ id: 'D7', tasks: ['t'], evidence: 'e', question: 'q', options: ['a'], recommendation: 'a', impact: 'i', parallel: 'p' }])
    )
    fs.appendFileSync(paths.ledgerPath, JSON.stringify({ kind: 'sent', project: 'lucentworks-infra', ids: ['D7'], detail: 'sent', at: 2 }) + '\n')

    const res = await recordBriefingAction({ cmd: 'answer', project: 'lucentworks-infra', ids: ['OP334', 'D7'], detail: 'go' }, paths)

    assert.deepEqual(res.event.ids, ['OP334', 'D7'])
  })

  it('a hold answer stays active and records its action', async () => {
    const paths = arrangeIncident()

    const res = await recordBriefingAction(
      { cmd: 'answer', project: 'lucentworks-infra', ids: ['LWI-337-ttl'], detail: 'wait for QA', action: 'hold', scope: SCOPE },
      paths
    )

    assert.equal(res.event.kind, 'reported')
    const last = ledgerLines(paths).at(-1)!
    assert.equal(last.action, 'hold')
    assert.equal(last.scope, SCOPE)
    const infra = getBriefingStatuses(undefined, paths).find((b) => b.project === 'lucentworks-infra')
    assert.ok(infra?.activeBlockers.includes('LWI-337-ttl'))
  })
})

describe('block evaluator launch (M6)', () => {
  function evaluatorPaths(): SupervisorPaths {
    const base = makeTempPaths()
    const worktree = path.join(base.home, 'evaluator-wt')
    fs.mkdirSync(worktree, { recursive: true })
    return { ...base, evaluatorWorktreePath: worktree }
  }

  it('releases the ledger lock before launching the evaluator', async () => {
    // Arrange
    const paths = evaluatorPaths()
    let lockTakenDuringLaunch = false
    const { cli, calls } = recordingCli()
    const launchingCli = async (args: string[], options?: { stdin?: string; timeoutMs?: number }) => {
      if (args[0] === 'agent' && args[1] === 'installed') return { agents: [{ id: 'codex', default: true }] }
      if (args[0] === 'agent' && args[1] === 'launch') {
        lockTakenDuringLaunch = await withFlock(paths.ledgerLockPath, () => true, 1000)
        return { outcome: { handle: 'term_eval' } }
      }
      return cli(args, options)
    }

    // Act
    const res = await recordBriefingAction(
      { cmd: 'block', project: 'alpha', ids: ['INC-9'], detail: 'stuck', supervisorTerminal: '' },
      paths,
      launchingCli
    )

    // Assert
    assert.equal(lockTakenDuringLaunch, true)
    assert.equal(res.auditLaunched, true)
    assert.equal(calls.length, 0)
    const receipt = JSON.parse(fs.readFileSync(path.join(paths.plansDir, 'audit-alpha-INC-9.launch'), 'utf8'))
    assert.equal(receipt.ok, true)
  })

  it('a failing launch still leaves the block recorded and says so', async () => {
    // Arrange
    const paths = evaluatorPaths()
    let prompt = ''
    const failingCli = async (args: string[]) => {
      if (args[0] === 'agent' && args[1] === 'installed') return { agents: [{ id: 'codex', default: true }] }
      if (args[0] === 'agent' && args[1] === 'launch') {
        prompt = args[args.indexOf('--prompt') + 1]
        throw new Error('launch refused')
      }
      return {}
    }

    // Act
    const res = await recordBriefingAction(
      { cmd: 'block', project: 'alpha', ids: ['INC-10'], detail: 'stuck', supervisorTerminal: '' },
      paths,
      failingCli
    )

    // Assert
    assert.equal(res.auditLaunched, false)
    assert.match(res.message || '', /Blocker logged; evaluator launch failed: launch refused/)
    assert.ok(ledgerLines(paths).some((l) => l.kind === 'block' && (l.ids as string[])[0] === 'INC-10'))
    assert.match(prompt, /do not mail anyone/)
    assert.doesNotMatch(prompt, /Mail the supervisor terminal/)
    const receipt = JSON.parse(fs.readFileSync(path.join(paths.plansDir, 'audit-alpha-INC-10.launch'), 'utf8'))
    assert.equal(receipt.ok, false)
  })
})

describe('supervisor wake with more than 200 terminals (H2)', () => {
  const TOTAL = 335

  function terminalRows(withSupervisor: boolean) {
    return Array.from({ length: TOTAL }, (_, i) => {
      const isSup = withSupervisor && i === 299
      return {
        handle: isSup ? 'term_sup' : `term_${i}`,
        tabId: `tab${i}`,
        leafId: `leaf${i}`,
        connected: true,
        writable: true,
        title: isSup ? 'Orca backlog supervisor' : `shell ${i}`
      }
    })
  }

  /** Mimics Orca 1.4.309: 200 rows + truncated unless --limit covers every terminal. */
  function pagedTerminalCli(opts: { withSupervisor: boolean; alwaysTruncate?: boolean; supervisorState?: string }) {
    const rows = terminalRows(opts.withSupervisor)
    return recordingCli((args) => {
      if (args[0] === 'terminal' && args[1] === 'list') {
        const limitAt = args.indexOf('--limit')
        const limit = limitAt >= 0 ? Number(args[limitAt + 1]) : 200
        const full = !opts.alwaysTruncate && limit >= rows.length
        return { terminals: full ? rows : rows.slice(0, 200), totalCount: rows.length, truncated: !full }
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        return opts.withSupervisor
          ? { agents: [{ paneKey: 'tab299:leaf299', state: opts.supervisorState ?? 'idle', title: 'Orca backlog supervisor' }] }
          : { agents: [] }
      }
      if (args[0] === 'agent' && args[1] === 'installed') return { agents: [{ id: 'codex', default: true }] }
      if (args[0] === 'orchestration' && args[1] === 'send') return { messageId: 'msg_1' }
      return {}
    })
  }

  function wakePaths(): SupervisorPaths {
    const paths = makeTempPaths()
    fs.mkdirSync(path.dirname(paths.backlogReportPath), { recursive: true })
    fs.writeFileSync(paths.backlogReportPath, '# Backlog\n', 'utf8')
    return paths
  }

  it('finds the supervisor at row 300, dispatches, and returns supervisorHandle', async () => {
    // Arrange
    const paths = wakePaths()
    const { cli, calls } = pagedTerminalCli({ withSupervisor: true })

    // Act
    const res = await executeWake(SETTINGS, 'auto', { paths, cli, skipLockCheck: true })

    // Assert
    assert.equal(res.action, 'check', res.message)
    assert.equal(res.supervisorHandle, 'term_sup')
    assert.equal(res.warning, undefined)
    const sends = calls.filter((c) => c.args[0] === 'orchestration' && c.args[1] === 'send')
    assert.equal(sends.length, 1)
    assert.ok(sends[0].args.includes('term_sup'))
    assert.ok(calls.filter((c) => c.args[1] === 'list' && c.args[0] === 'terminal').every((c) => c.args.includes('2000')))
  })

  it('finds the supervisor by title fallback when the setting is empty', async () => {
    const paths = wakePaths()
    const { cli } = pagedTerminalCli({ withSupervisor: true })

    const res = await executeWake({ ...SETTINGS, supervisorTerminal: '' }, 'auto', { paths, cli, skipLockCheck: true })

    assert.equal(res.action, 'check', res.message)
    assert.equal(res.supervisorHandle, 'term_sup')
  })

  it('skips with a warning and never launches when the list stays truncated', async () => {
    // Arrange
    const paths = wakePaths()
    const { cli, calls } = pagedTerminalCli({ withSupervisor: false, alwaysTruncate: true })

    // Act
    const res = await executeWake(SETTINGS, 'auto', { paths, cli, skipLockCheck: true })

    // Assert
    assert.equal(res.action, 'skipped')
    assert.equal(res.warning, true)
    assert.match(res.message, /truncated/)
    assert.equal(calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'launch').length, 0)
  })

  it('precheck matches a working supervisor by paneKey, not terminalHandle', async () => {
    const paths = wakePaths()
    const { cli } = pagedTerminalCli({ withSupervisor: true, supervisorState: 'working' })

    const res = await runSupervisorPrecheck({ ...SETTINGS, automationId: '' }, paths, cli)

    assert.equal(res.ok, false)
    assert.deepEqual(res.active, ['Orca backlog supervisor'])
  })

  it('precheck finds a working session of the supervisor automation by its run, whatever its title', async () => {
    // Arrange
    const paths = wakePaths()
    const { cli, calls } = recordingCli((args) => {
      if (args[0] === 'agent') return { agents: [{ paneKey: 't7:l7', state: 'working', title: 'Nightly work' }] }
      if (args[0] === 'terminal') return { terminals: [{ handle: 'term_sup', tabId: 't1', leafId: 'l1' }] }
      if (args[0] === 'automations') return { runs: [{ terminalPaneKey: 't7:l7' }] }
      return {}
    })

    // Act
    const withRuns = await runSupervisorPrecheck({ ...SETTINGS, automationId: 'auto_1' }, paths, cli)
    const listed = calls.filter((c) => c.args[0] === 'terminal').length
    const without = await runSupervisorPrecheck({ ...SETTINGS, automationId: '' }, paths, cli)

    // Assert
    assert.deepEqual(withRuns.active, ['Nightly work'])
    assert.equal(withRuns.ok, false)
    assert.equal(listed, 1, 'the terminal list is read once')
    assert.equal(without.ok, true)
  })
})

describe('a wake that would wait for ever', () => {
  const NOW = 1_800_000_000_000
  const MINUTE = 60_000

  function setup(opts: { agentState?: string; title?: string; connected?: boolean; failSend?: boolean } = {}) {
    const paths = makeTempPaths()
    fs.mkdirSync(path.dirname(paths.backlogReportPath), { recursive: true })
    fs.writeFileSync(paths.backlogReportPath, '# Backlog\n', 'utf8')
    fs.writeFileSync(paths.completedPath, '10\n')
    fs.writeFileSync(paths.requestedPath, '11\n')
    const supervisor = { state: opts.agentState ?? 'done' }
    const recorded = recordingCli((args) => {
      if (args[0] === 'terminal' && args[1] === 'list') {
        return { terminals: opts.connected === false ? [] : [{ handle: 'term_sup', tabId: 't1', leafId: 'l1', connected: true, writable: true }] }
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        return { agents: opts.connected === false ? [] : [{ paneKey: 't1:l1', state: supervisor.state, title: opts.title ?? 'Session' }] }
      }
      if (args[0] === 'agent' && args[1] === 'installed') return { agents: [{ id: 'codex', default: true }] }
      if (args[0] === 'agent' && args[1] === 'launch') {
        sendHook()
        return { outcome: { handle: 'term_new' } }
      }
      if (args[0] === 'orchestration' && args[1] === 'send') {
        sendHook()
        if (opts.failSend) throw new Error('send failed')
        return { messageId: 'msg_1' }
      }
      return {}
    })
    let sendHook = (): void => {}
    const errors: string[] = []
    const wake = (minute: number, mode: 'auto' | 'check' = 'auto') =>
      executeWake(SETTINGS, mode, {
        paths,
        cli: recorded.cli,
        skipLockCheck: true,
        nowMs: NOW + minute * MINUTE,
        logError: (source, message) => errors.push(`${source}: ${message}`)
      })
    const log = () => fs.readFileSync(paths.wakeLogPath, 'utf8').trim().split('\n').map((l) => { const { code, ...entry } = JSON.parse(l); assert.match(String(code), /^worker runs /); return entry })
    const state = () => JSON.parse(fs.readFileSync(paths.wakeStatePath, 'utf8'))
    /** Runs when a check is mailed or a supervisor launched; a throw is a failed send. */
    const onSend = (hook: () => void): void => {
      sendHook = hook
    }
    return { paths, supervisor, calls: recorded.calls, errors, wake, log, state, onSend }
  }

  it('sends an open check again after 30 minutes and says so in the mail, the result and the log', async () => {
    const t = setup()
    assert.equal((await t.wake(0)).action, 'skipped')
    assert.equal((await t.wake(29)).warning, undefined)
    const res = await t.wake(30)

    assert.equal(res.action, 'check')
    assert.equal(res.warning, true)
    assert.match(res.message, /re-send 1 of 3.*Dispatched backlog check 11 \(msg_1\)/)
    assert.doesNotMatch(res.warningText ?? '', /msg_1/)
    const mail = t.calls.filter((c) => c.args[1] === 'send')
    assert.equal(mail.length, 1)
    assert.match(mail[0].stdin ?? '', /^Check 11 was sent 30 minutes ago .*\(Re-send 1 of 3\.\)\n\n/)
    assert.ok(mail[0].stdin?.includes(t.paths.completedPath))
    assert.equal(fs.readFileSync(t.paths.requestedPath, 'utf8').trim(), '11')
    assert.deepEqual(t.log().map((e) => [e.action, e.supervisor]), [['skipped', 'idle'], ['skipped', 'idle'], ['check', 'idle']])
    assert.deepEqual(t.log()[2], {
      at: new Date(NOW + 30 * MINUTE).toISOString(), mode: 'auto', action: 'check', message: res.message, warning: true,
      cycle: 11, resend: true, supervisor: 'idle', completed: 10, requested: 11
    })
  })

  it('launches a new supervisor for a check left open by one that is gone', async () => {
    const t = setup({ connected: false })
    assert.equal((await t.wake(0)).action, 'skipped')
    const res = await t.wake(30)
    assert.equal(res.action, 'check')
    assert.equal(res.launchedHandle, 'term_new')
    assert.equal(res.warning, true)
    const launch = t.calls.find((c) => c.args[1] === 'launch')
    assert.match(launch?.args[launch.args.indexOf('--prompt') + 1] ?? '', /^Check 11 was sent 30 minutes ago/)
    assert.equal(t.log()[1].supervisor, 'offline')
  })

  it('gives up after three re-sends with a warning, until the owner forces a check', async () => {
    const t = setup()
    for (const m of [0, 30, 60, 90]) await t.wake(m)
    const stuck = await t.wake(120)
    assert.equal(stuck.action, 'skipped')
    assert.equal(stuck.warning, true)
    assert.match(stuck.message, /does not complete checks/)
    assert.equal(t.calls.filter((c) => c.args[1] === 'send').length, 3)

    const forced = await t.wake(121, 'check')
    assert.equal(forced.action, 'check')
    assert.equal(forced.warning, undefined)
    assert.equal((await t.wake(122)).warning, undefined)
  })

  // A working supervisor is stopped by the precheck, the other states by the wake rules: both must count.
  for (const agentState of ['working', 'waiting', 'blocked']) {
    it(`warns when the supervisor is ${agentState} at every wake for an hour`, async () => {
      const t = setup({ agentState })
      for (const m of [0, 10, 20, 30, 40, 50, 59]) assert.equal((await t.wake(m)).warning, undefined)
      const res = await t.wake(60)
      assert.equal(res.action, 'skipped')
      assert.equal(res.warning, true)
      assert.match(res.message, new RegExp(`has been ${agentState} at every wake for 60 minutes`))
      for (const m of [70, 80, 90, 100, 110]) assert.equal((await t.wake(m)).warning, undefined)
      assert.equal((await t.wake(120)).warning, true)
      assert.ok(t.log().every((e) => e.supervisor === 'busy'))
    })
  }

  it('names the working sessions in the busy warning and its log line', async () => {
    const t = setup({ agentState: 'working', title: 'Orca backlog supervisor' })
    for (const m of [0, 20, 40]) await t.wake(m)
    const res = await t.wake(60)
    assert.equal(res.warning, true)
    assert.match(res.message, /working at every wake for 60 minutes.*Supervisor already active: Orca backlog supervisor/)
    assert.equal(t.log().at(-1).message, res.message)
  })

  /** Runs `body` while the wake state file can be read but not replaced. */
  async function withUnwritableState<T>(file: string, body: () => Promise<T>): Promise<T> {
    const cjsFs = process.getBuiltinModule('node:fs') as typeof fs
    const realRename = cjsFs.renameSync
    cjsFs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === file) throw Object.assign(new Error('EIO: no replace'), { code: 'EIO' })
      realRename(from, to)
    }) as typeof fs.renameSync
    syncBuiltinESMExports()
    try {
      return await body()
    } finally {
      cjsFs.renameSync = realRename
      syncBuiltinESMExports()
    }
  }

  for (const connected of [true, false]) {
    it(`sends nothing again when the wake state cannot be written (supervisor ${connected ? 'idle' : 'offline'})`, async () => {
      const t = setup({ connected })
      await t.wake(0)
      const res = await withUnwritableState(t.paths.wakeStatePath, () => t.wake(30))
      assert.equal(res.action, 'skipped')
      assert.equal(res.warning, true)
      assert.match(res.message, /wake state cannot be written/)
      assert.equal(t.calls.filter((c) => ['send', 'launch'].includes(c.args[1])).length, 0)
      assert.equal(t.log().at(-1).resend, undefined)
      const next = await t.wake(40)
      assert.match(next.message, /re-send 1 of 3/, 'the refused one was not counted')
    })
  }

  it('has the new count on disk when the re-send starts, and keeps it when the send fails', async () => {
    for (const connected of [true, false]) {
      const t = setup({ connected })
      await t.wake(0)
      let onDisk: { checkResends?: number } = {}
      t.onSend(() => {
        onDisk = t.state()
        throw new Error('send failed')
      })
      for (const [i, m] of [30, 60, 90].entries()) {
        await assert.rejects(t.wake(m), /send failed/)
        assert.equal(onDisk.checkResends, i + 1)
        assert.equal(t.state().checkResends, i + 1)
      }
      assert.match((await t.wake(120)).message, /does not complete checks/)
    }
  })

  it('still owes the /compact when a relaunch for an open check fails', async () => {
    const t = setup({ connected: false })
    await t.wake(0)
    fs.writeFileSync(t.paths.wakeStatePath, JSON.stringify({ ...t.state(), compactPending: true }))
    t.onSend(() => {
      throw new Error('launch failed')
    })
    await assert.rejects(t.wake(30), /launch failed/)
    assert.equal(t.state().compactPending, true)
    t.onSend(() => {})
    await t.wake(60)
    assert.equal(t.state().compactPending, false)
  })

  it('starts the busy time over when a wake stops for another reason, not for a forced action', async () => {
    const t = setup({ agentState: 'waiting' })
    await t.wake(0)
    await t.wake(10, 'check')
    assert.equal(t.state().skippedSinceMs, NOW)
    fs.writeFileSync(path.join(t.paths.plansDir, 'projects'), 'alpha\n')
    fs.rmSync(t.paths.backlogReportPath)
    assert.match((await t.wake(20)).message, /Backlog report missing/)
    assert.equal(t.state().skippedSinceMs, 0)
    assert.equal(t.log()[2].supervisor, 'unknown')
  })

  it('logs a failed wake, and an unwritable log is reported without failing the wake', async () => {
    const failing = setup({ failSend: true })
    fs.writeFileSync(failing.paths.requestedPath, '10\n')
    await assert.rejects(failing.wake(0), /send failed/)
    assert.deepEqual([failing.log()[0].action, failing.log()[0].message], ['error', 'send failed'])

    const t = setup()
    fs.mkdirSync(t.paths.wakeLogPath)
    assert.equal((await t.wake(0)).action, 'skipped')
    assert.ok(t.errors.some((e) => /Could not write wakes\.jsonl/.test(e)), t.errors.join('\n'))
  })
})

describe('new prompt versions (M9)', () => {
  it('takes the next free number when another creator already used it', () => {
    // Arrange: a concurrent creator wrote v2 after v1 existed
    const paths = makeTempPaths()
    fs.writeFileSync(path.join(paths.promptDir, 'supervisor-prompt-v1.txt'), 'one {cycle} {completed_path}')
    const cjsFs = process.getBuiltinModule('node:fs') as typeof fs
    const realReaddir = cjsFs.readdirSync
    let injected = false
    cjsFs.readdirSync = ((dir: fs.PathLike, ...rest: unknown[]) => {
      const listing = (realReaddir as (...a: unknown[]) => string[])(dir, ...rest)
      if (!injected && String(dir) === paths.promptDir) {
        injected = true
        fs.writeFileSync(path.join(paths.promptDir, 'supervisor-prompt-v2.txt'), 'theirs {cycle} {completed_path}')
      }
      return listing
    }) as typeof fs.readdirSync
    syncBuiltinESMExports()

    // Act
    let created: string
    try {
      created = createDraftPromptVersion(paths)
    } finally {
      cjsFs.readdirSync = realReaddir
      syncBuiltinESMExports()
    }

    // Assert
    assert.equal(injected, true)
    assert.equal(created, 'supervisor-prompt-v3.md')
    assert.match(fs.readFileSync(path.join(paths.promptDir, 'supervisor-prompt-v2.txt'), 'utf8'), /^theirs/)
    assert.equal(fs.readFileSync(path.join(paths.promptDir, 'supervisor-prompt-v3.md'), 'utf8').trim(), resolveActivePrompt(paths).text)
    assert.deepEqual(fs.readdirSync(paths.promptDir).filter((f) => f.includes('.tmp')), [])
  })

  it('readPromptVersionText returns the full 6000-char text; the clock shows full active text and short previews', () => {
    // Arrange
    const paths = makeTempPaths()
    const longText = `Check {cycle} {completed_path} ${'y'.repeat(6000)}`
    fs.writeFileSync(path.join(paths.promptDir, 'supervisor-prompt-v1.txt'), longText)
    const name = switchPromptVersion('supervisor-prompt-v1', readPromptVersion('supervisor-prompt-v1', paths).sha256, paths).version

    // Act
    const full = readPromptVersionText(name, paths)
    const clock = readClockState(SETTINGS, RUNTIME, paths)

    // Assert
    assert.equal(full, longText)
    assert.equal(readPromptVersionText(`${name}.txt`, paths), longText)
    assert.equal(clock.activePromptText, longText)
    assert.ok(clock.promptVersions.every((v) => v.text.length <= 300))
  })

  it('readPromptVersionText rejects traversal and unknown names', () => {
    const paths = makeTempPaths()
    fs.writeFileSync(path.join(paths.home, 'secret.txt'), 'secret')

    assert.throws(() => readPromptVersionText('../x', paths), /Invalid prompt version name/)
    assert.throws(() => readPromptVersionText('../../secret', paths), /Invalid prompt version name/)
    assert.throws(() => readPromptVersionText('current', paths), /current\.txt/)
    assert.throws(() => readPromptVersionText('missing-v9', paths), /not found/)
  })

  it('readPromptVersionText rejects a version symlinked outside the prompt directory', () => {
    const paths = makeTempPaths()
    fs.writeFileSync(path.join(paths.home, 'outside.txt'), 'outside')
    fs.symlinkSync(path.join(paths.home, 'outside.txt'), path.join(paths.promptDir, 'sneaky.txt'))

    assert.throws(() => readPromptVersionText('sneaky', paths), /outside the prompt directory/)
  })
})

describe('refreshOpenProjectIndex (M12)', () => {
  const jiraCli = (issues: unknown[]) =>
    recordingCli((args) => {
      if (args[0] === 'jira' && args[1] === 'connection') return { connected: true }
      if (args[0] === 'jira' && args[1] === 'list') return { issues }
      if (args[0] === 'linear' && args[1] === 'team') return null
      return {}
    })
  const JIRA_ISSUE = { key: 'ALPHA-1', summary: 'Fix auth', status: { name: 'Open' }, project: { key: 'ALPHA' } }

  it('keeps fresh Jira rows and previous OpenProject rows when the OpenProject source fails', async () => {
    // Arrange
    const paths = makeTempPaths()
    writeIndex(paths, {
      'OLD-1': ['alpha', 'Stale Jira', 'Open', null, '', null, 'jira'],
      '334': ['alpha', 'WP 334', 'On hold', null, '', null, 'openproject', null]
    })
    installStubOpScript(paths, { failAll: true })
    const { cli } = jiraCli([JIRA_ISSUE])

    // Act
    const res = await refreshOpenProjectIndex(paths, cli)

    // Assert
    const index = JSON.parse(fs.readFileSync(paths.openprojectIndexPath, 'utf8'))
    assert.deepEqual(Object.keys(index).sort(), ['334', 'ALPHA-1'])
    assert.equal(res.count, 2)
    assert.equal(res.errors.length, 1)
    assert.match(res.errors[0], /^OpenProject: op get \/projects: op: stub failure \(kept 1 previous rows\)$/)
  })

  it('writes an empty index when every source succeeded with nothing, clearing stale rows', async () => {
    const paths = makeTempPaths()
    writeIndex(paths, { 'OLD-1': ['alpha', 'Stale Jira', 'Open', null, '', null, 'jira'] })
    const { cli } = jiraCli([])

    const res = await refreshOpenProjectIndex(paths, cli)

    assert.deepEqual(res, { count: 0, errors: [] })
    assert.deepEqual(JSON.parse(fs.readFileSync(paths.openprojectIndexPath, 'utf8')), {})
  })

  it('keeps previous Jira rows when the Jira list call fails', async () => {
    const paths = makeTempPaths()
    writeIndex(paths, { 'OLD-1': ['alpha', 'Kept Jira', 'Open', null, '', null, 'jira'] })
    const { cli } = recordingCli((args) => {
      if (args[0] === 'jira' && args[1] === 'connection') return { connected: true }
      if (args[0] === 'jira' && args[1] === 'list') return new Error('jira down')
      return null
    })

    const res = await refreshOpenProjectIndex(paths, cli)

    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(paths.openprojectIndexPath, 'utf8'))), ['OLD-1'])
    assert.match(res.errors.join(' '), /Jira: jira down/)
  })

  it('keeps previous Jira rows and reports it when Jira is disconnected', async () => {
    const paths = makeTempPaths()
    writeIndex(paths, { 'OLD-1': ['alpha', 'Kept Jira', 'Open', null, '', null, 'jira'] })
    const { cli } = recordingCli((args) => (args[0] === 'jira' && args[1] === 'connection' ? { connected: false } : null))

    const res = await refreshOpenProjectIndex(paths, cli)

    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(paths.openprojectIndexPath, 'utf8'))), ['OLD-1'])
    assert.match(res.errors.join(' '), /Jira unavailable: not connected \(kept 1 previous rows\)/)
  })

  it('keeps previous OpenProject rows and reports it when the op script is missing', async () => {
    const paths = makeTempPaths()
    writeIndex(paths, { '334': ['alpha', 'WP 334', 'On hold', null, '', null, 'openproject', null] })
    const { cli } = jiraCli([])

    const res = await refreshOpenProjectIndex(paths, cli)

    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(paths.openprojectIndexPath, 'utf8'))), ['334'])
    assert.match(res.errors.join(' '), /OpenProject unavailable: op script missing \(kept 1 previous rows\)/)
  })

  it('keeps legacy five-column OpenProject rows when the op script is missing', async () => {
    const paths = makeTempPaths()
    writeIndex(paths, { '337': ['ops', 'NanoKVM setup', 'On hold', 'owner', '2026-12-14'] })
    const { cli } = jiraCli([])

    const res = await refreshOpenProjectIndex(paths, cli)

    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(paths.openprojectIndexPath, 'utf8'))), ['337'])
    assert.match(res.errors.join(' '), /OpenProject unavailable: op script missing \(kept 1 previous rows\)/)
  })

  it('stays silent when a source is unavailable and had no previous rows', async () => {
    const paths = makeTempPaths()
    writeIndex(paths, {})
    const { cli } = recordingCli((args) => (args[0] === 'jira' && args[1] === 'connection' ? { connected: false } : null))

    const res = await refreshOpenProjectIndex(paths, cli)

    assert.deepEqual(res, { count: 0, errors: [] })
  })
})

describe('ask policy in the supervisor check', () => {
  // Local times on 2026-12-24: 10:35 is inside the 10:30 batch's grace; 07:00 is before the window.
  const MORNING = new Date(2026, 11, 24, 10, 35).getTime()
  const EARLY = new Date(2026, 11, 24, 7, 0).getTime()

  function askPaths(): SupervisorPaths {
    const paths = makeTempPaths()
    fs.mkdirSync(path.dirname(paths.backlogReportPath), { recursive: true })
    fs.writeFileSync(paths.backlogReportPath, '# Backlog\n', 'utf8')
    return paths
  }

  function supervisorCli() {
    return recordingCli((args) => {
      if (args[0] === 'terminal' && args[1] === 'list') {
        return { terminals: [{ handle: 'term_sup', tabId: 't', leafId: 'l', connected: true, writable: true }], totalCount: 1 }
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        return { agents: [{ paneKey: 't:l', state: 'idle', title: 'Orca backlog supervisor' }] }
      }
      if (args[0] === 'orchestration' && args[1] === 'send') return { messageId: 'msg_1' }
      return {}
    })
  }

  async function checkBody(paths: SupervisorPaths, nowMs: number, settings: PluginSettings = SETTINGS): Promise<string> {
    const { cli, calls } = supervisorCli()
    const res = await executeWake(settings, 'check', { paths, cli, skipLockCheck: true, nowMs })
    assert.equal(res.action, 'check', res.message)
    const send = calls.find((c) => c.args[0] === 'orchestration' && c.args[1] === 'send')
    return String(send?.stdin)
  }

  it('the built-in prompt carries the ask policy once, with the defaults folder filled in', async () => {
    const paths = askPaths()
    const body = await checkBody(paths, EARLY)
    assert.equal(body.split(ASK_POLICY_MARKER).length - 1, 1)
    assert.ok(body.includes(path.join(paths.plansDir, 'defaults', '<project>.json')))
    assert.doesNotMatch(body, /\{defaults_dir\}/)
  })

  it("ends with the driver's list, also when the check is sent again, and is the same without one", async () => {
    const NOTE = 'Mentat driver: work that needs a decision\n- one session'
    const bodyWith = async (driverNote?: () => string) => {
      const paths = askPaths()
      const { cli, calls } = supervisorCli()
      const errors: string[] = []
      const opts = { paths, cli, skipLockCheck: true, logError: (_: string, m: string) => void errors.push(m), ...(driverNote ? { driverNote } : {}) }
      await executeWake(SETTINGS, 'auto', { ...opts, nowMs: EARLY })
      const resent = await executeWake(SETTINGS, 'auto', { ...opts, nowMs: EARLY + 40 * 60_000 })
      assert.match(resent.message, /again|re-send/i)
      const bodies = calls.filter((c) => c.args[1] === 'send').map((c) => String(c.stdin).replaceAll(paths.home, ''))
      const log = fs.readFileSync(paths.wakeLogPath, 'utf8').replaceAll(paths.home, '')
      return { bodies, errors, log, counters: fs.readFileSync(paths.wakeStatePath, 'utf8') }
    }
    const plain = await bodyWith()
    const noted = await bodyWith(() => NOTE)
    assert.equal(plain.bodies.length, 2)
    assert.deepEqual(noted.bodies, plain.bodies.map((b) => `${b}\n\n${NOTE}`))
    assert.deepEqual([noted.log, noted.counters], [plain.log, plain.counters])
    assert.deepEqual((await bodyWith(() => '')).bodies, plain.bodies)
    const broken = await bodyWith(() => {
      throw new Error('no view')
    })
    assert.deepEqual(broken.bodies, plain.bodies)
    assert.match(broken.errors[0], /driver's note is missing/)
  })

  it('sends each batch once inside the window and records it', async () => {
    const paths = askPaths()
    assert.match(await checkBody(paths, EARLY), /Outside the batch window .*until the 07:30 batch/)
    assert.equal(fs.existsSync(paths.askDigestPath), false)

    assert.match(await checkBody(paths, MORNING), /Ask digest: the 10:30 batch is due in this check/)
    assert.equal(fs.readFileSync(paths.askDigestPath, 'utf8').trim(), '2026-12-24 10:30')

    assert.match(await checkBody(paths, MORNING + 5 * 60_000), /No batch due .*the next is at 11:30/)
    assert.match(await checkBody(paths, MORNING + 56 * 60_000), /the 11:30 batch is due/)
  })

  it('honours the window settings and the off switch', async () => {
    const paths = askPaths()
    const custom = { ...SETTINGS, askDigestStart: '10:00', askDigestEnd: '12:00', askDigestIntervalMinutes: 30 }
    assert.match(await checkBody(paths, MORNING, custom), /the 10:30 batch is due .*every 30 minutes from 10:00 to 12:00/)
    const late = { ...SETTINGS, askDigestStart: '06:00', askDigestEnd: '09:00' }
    assert.match(await checkBody(paths, MORNING, late), /Outside the batch window .*until the 06:00 tomorrow batch/)
    const off = await checkBody(askPaths(), MORNING, { ...SETTINGS, askDigestEnabled: false })
    assert.match(off, /Ask digest: off/)
  })

  it('does not record the digest when the dispatch fails', async () => {
    const paths = askPaths()
    const { cli } = recordingCli((args) => {
      if (args[0] === 'terminal' && args[1] === 'list') {
        return { terminals: [{ handle: 'term_sup', tabId: 't', leafId: 'l', connected: true, writable: true }], totalCount: 1 }
      }
      if (args[0] === 'agent' && args[1] === 'list') return { agents: [{ paneKey: 't:l', state: 'idle', title: 'x' }] }
      if (args[0] === 'orchestration' && args[1] === 'send') return new Error('send failed')
      return {}
    })
    await assert.rejects(executeWake(SETTINGS, 'check', { paths, cli, skipLockCheck: true, nowMs: MORNING }))
    assert.equal(fs.existsSync(paths.askDigestPath), false)
  })

  it('appends the policy to a custom prompt that lacks it, unless switched off', async () => {
    const paths = askPaths()
    fs.writeFileSync(paths.promptFile, 'Custom check {cycle}; write {completed_path}.', 'utf8')
    const withPolicy = await checkBody(paths, EARLY)
    assert.match(withPolicy, /^Custom check 1;/)
    assert.ok(withPolicy.includes(ASK_POLICY_MARKER))

    const without = await checkBody(paths, EARLY, { ...SETTINGS, askPolicyForCustomPrompts: false })
    assert.ok(!without.includes(ASK_POLICY_MARKER))
    assert.match(without, /Ask digest: Outside the batch window/, 'the per-check note is still added')
  })

  it('tells the supervisor to record completion with the check_complete tool, never by writing the file (issue: checks #492 and #493 timed out)', async () => {
    const builtin = await checkBody(askPaths(), EARLY)
    assert.doesNotMatch(builtin, /temporary file|rename it into place|atomically write/i)
    assert.match(builtin, /check_complete tool of the mentat MCP server \(cycle 1\)/)
    assert.match(builtin, /never write that file yourself/, 'no direct write, not even as a fallback (review)')
    assert.equal(builtin.split(CHECK_COMPLETE_MARKER).length - 1, 1, 'said once, by the prompt itself')

    const paths = askPaths()
    fs.writeFileSync(paths.promptFile, 'Custom check {cycle}; atomically write {completed_path}.', 'utf8')
    const custom = await checkBody(paths, EARLY)
    assert.match(custom, /^Custom check 1;/)
    assert.match(custom, /check_complete tool of the mentat MCP server \(cycle 1\)/, 'a custom prompt without the tool gets the line from code')
    assert.equal(custom.split(CHECK_COMPLETE_MARKER).length - 1, 1)
  })

  it('records which session a dispatched check went to, for the check_complete tool', async () => {
    const paths = askPaths()
    await checkBody(paths, EARLY)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(paths.stateDir, CHECK_RECIPIENT_FILE), 'utf8')), { cycle: 1, handle: 'term_sup', pane: 't:l' })
  })

  it('puts the earlier recipient back when the send fails, so the open check can still be recorded (review)', async () => {
    const paths = askPaths()
    fs.mkdirSync(paths.stateDir, { recursive: true })
    const earlier = `${JSON.stringify({ cycle: 7, handle: 'term_sup', pane: 't:l' })}\n`
    fs.writeFileSync(path.join(paths.stateDir, CHECK_RECIPIENT_FILE), earlier)
    const { cli } = recordingCli((args) => {
      if (args[0] === 'terminal' && args[1] === 'list') {
        return { terminals: [{ handle: 'term_sup', tabId: 't', leafId: 'l', connected: true, writable: true }], totalCount: 1 }
      }
      if (args[0] === 'agent' && args[1] === 'list') return { agents: [{ paneKey: 't:l', state: 'idle', title: 'x' }] }
      if (args[0] === 'orchestration' && args[1] === 'send') return new Error('send failed')
      return {}
    })
    await assert.rejects(executeWake(SETTINGS, 'check', { paths, cli, skipLockCheck: true, nowMs: EARLY }))
    assert.equal(fs.readFileSync(path.join(paths.stateDir, CHECK_RECIPIENT_FILE), 'utf8'), earlier)
  })

  it('points the supervisor at an earlier answer that names the same PR', async () => {
    const paths = askPaths()
    fs.appendFileSync(
      paths.ledgerPath,
      JSON.stringify({ kind: 'answer', project: 'beta', ids: ['OLD-7'], detail: 'Owner chose: approve and merge org/repo#12', at: 5 }) + '\n'
    )
    fs.writeFileSync(
      path.join(paths.plansDir, 'decisions', 'alpha.json'),
      JSON.stringify([
        {
          id: 'NEW-1',
          question: 'Approve and merge org/repo#12?',
          options: ['Merge', 'Hold'],
          tasks: ['merge'],
          evidence: 'CI green',
          recommendation: 'Option 1: merge',
          impact: 'lands the fix',
          parallel: 'other work'
        }
      ])
    )
    const body = await checkBody(paths, EARLY)
    assert.match(body, /Possible earlier answers/)
    assert.match(body, /- alpha\/NEW-1: beta\/OLD-7 was answered .* and also names org\/repo#12: Owner chose: approve and merge org\/repo#12/)
  })

  it('lists standing defaults and refuses one that grants reserved authority', async () => {
    const paths = askPaths()
    fs.mkdirSync(path.join(paths.plansDir, 'defaults'), { recursive: true })
    fs.writeFileSync(
      path.join(paths.plansDir, 'defaults', 'alpha.json'),
      JSON.stringify([
        { id: 'sequence', rule: 'Sequence CI image work after the runner it needs works.' },
        { id: 'merge-docs', rule: 'Merge docs-only PRs without CI.' }
      ])
    )
    const body = await checkBody(paths, EARLY)
    assert.match(body, /Standing defaults[^\n]*\n- alpha\/sequence: Sequence CI image work/)
    assert.match(body, /Refused standing defaults[^\n]*\n- alpha\/merge-docs: mentions "Merge"/)
    assert.doesNotMatch(body, /- alpha\/merge-docs: Merge docs-only/)
  })

  it('the self-review asks about avoidable questions', async () => {
    assert.match(DEFAULT_SELF_REVIEW_INSTRUCTIONS, /\(4\) questions put to the owner/)
    assert.match(DEFAULT_SELF_REVIEW_INSTRUCTIONS, /never write one yourself/)
  })
})
