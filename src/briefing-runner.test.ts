import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { BRIEFING_RUN_TIMEOUT_MS, briefingFiles, briefingPaths, readBriefingState, readBriefingThread } from './briefing-agent'
import { createBriefingRunner } from './briefing-runner'
import type { PluginSettings } from './protocol'
import { defaultPaths, type SupervisorPaths } from './supervisor-state'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const HOUR = 3_600_000
const T0 = Date.UTC(2031, 0, 2, 3, 4, 5)
const SETTINGS: PluginSettings = {
  supervisorTerminal: 'term_sup',
  automationId: '',
  clockEnabled: true,
  intervalSeconds: 600,
  includePairedHosts: false,
  refreshSeconds: 15,
  excludedProjects: 'gamma',
  briefingEveryHours: 0
}

type Call = { args: string[]; stdin?: string }

/** A runner on a temp state dir with a scripted Orca CLI; `h.now` is its clock. */
function harness(over: { settings?: Partial<PluginSettings>; supervisor?: string; fail?: (args: string[]) => string | undefined } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-briefing-run-'))
  dirs.push(dir)
  const paths: SupervisorPaths = defaultPaths(dir)
  const calls: Call[] = []
  const errors: string[] = []
  const h = {
    paths,
    bp: briefingPaths(paths),
    calls,
    errors,
    now: T0,
    settings: { ...SETTINGS, ...over.settings } as PluginSettings,
    supervisor: over.supervisor ?? 'term_sup',
    /** Terminals `terminal list` reports. */
    terminals: [] as Array<{ handle: string; connected: boolean; writable: boolean }>,
    launches: 0
  }
  const cli = async (args: string[], options?: { stdin?: string }) => {
    calls.push({ args, stdin: options?.stdin })
    const failure = over.fail?.(args)
    if (failure) throw new Error(failure)
    if (args[0] === 'agent' && args[1] === 'installed') return { agents: [{ id: 'agent-a', name: 'Agent A', default: true }] }
    if (args[0] === 'agent' && args[1] === 'launch') return { outcome: { handle: `term_brief_${++h.launches}` } }
    if (args[0] === 'terminal' && args[1] === 'list') return { terminals: h.terminals }
    if (args[0] === 'orchestration' && args[1] === 'send') return { messageId: `msg_${calls.length}` }
    return {}
  }
  const runner = createBriefingRunner({
    paths,
    cli,
    settings: () => h.settings,
    supervisorHandle: () => h.supervisor,
    logError: (source, err) => errors.push(`${source}: ${err instanceof Error ? err.message : String(err)}`),
    now: () => h.now
  })
  return { ...h, h, runner }
}

const of = (calls: Call[], a: string, b: string) => calls.filter((c) => c.args[0] === a && c.args[1] === b)
const arg = (call: Call, flag: string) => call.args[call.args.indexOf(flag) + 1]

/** Start a briefing run and have the "agent" write its briefing. */
async function completedRun(t: ReturnType<typeof harness>, text = '# Briefing\n\nAll quiet.\n'): Promise<string> {
  const { run } = await t.runner.runNow()
  fs.writeFileSync(briefingFiles(t.bp, run.id).text, text, 'utf8')
  t.h.now += 60_000
  await t.runner.poll()
  return run.id
}

describe('briefing runner: a briefing run', () => {
  it('launches the briefing agent with the launch settings and a prompt that names the briefing file', async () => {
    const t = harness()
    const { run, message } = await t.runner.runNow()
    assert.match(message, /Briefing run started/)
    const [launch] = of(t.calls, 'agent', 'launch')
    assert.deepEqual(launch.args.slice(0, 10), ['agent', 'launch', '--environment', 'local', '--worktree', `path:${t.paths.home}`, '--surface', 'terminal', '--agent', 'agent-a'])
    const prompt = arg(launch, '--prompt')
    assert.ok(prompt.includes(briefingFiles(t.bp, run.id).text), 'the prompt names the file to write')
    assert.doesNotMatch(prompt, /\{briefing_path\}|\{lookback_hours\}/)
    assert.match(prompt, /last 36 hours/)
    assert.match(prompt, /Excluded projects[^\n]*gamma/)
    const [recorded] = readBriefingState(t.bp).state.runs
    assert.deepEqual([recorded.status, recorded.trigger, recorded.terminalHandle], ['running', 'manual', 'term_brief_1'])
    assert.deepEqual(t.errors, [])
  })

  it("uses the owner's prompt file when there is one", async () => {
    const t = harness()
    fs.mkdirSync(path.dirname(t.bp.promptFile), { recursive: true })
    fs.writeFileSync(t.bp.promptFile, 'My briefing: weather first. Write it to {briefing_path}.\n', 'utf8')
    await t.runner.runNow()
    const prompt = arg(of(t.calls, 'agent', 'launch')[0], '--prompt')
    assert.match(prompt, /^My briefing: weather first\./)
  })

  it('lists the open blockers and decisions Mentat knows of in the prompt', async () => {
    const t = harness()
    fs.mkdirSync(path.join(t.paths.plansDir, 'decisions'), { recursive: true })
    fs.writeFileSync(path.join(t.paths.plansDir, 'projects'), 'alpha gamma\n', 'utf8')
    fs.writeFileSync(path.join(t.paths.plansDir, 'alpha.md'), '# Alpha\n', 'utf8')
    fs.writeFileSync(
      path.join(t.paths.plansDir, 'decisions', 'alpha.json'),
      JSON.stringify([
        { id: 'DEC-7', question: 'Ship the alpha release today?', tasks: ['T1'], evidence: 'CI is green', recommendation: 'yes', options: ['yes', 'no'], impact: 'release', parallel: 'none' }
      ]),
      'utf8'
    )
    await t.runner.runNow()
    const prompt = arg(of(t.calls, 'agent', 'launch')[0], '--prompt')
    assert.match(prompt, /alpha[^\n]*DEC-7[^\n]*Ship the alpha release today\?/)
  })

  it('refuses a second briefing run while one is in progress, with a clear message', async () => {
    const t = harness()
    await t.runner.runNow()
    await assert.rejects(() => t.runner.runNow(), /A briefing run is already in progress/)
    assert.equal(of(t.calls, 'agent', 'launch').length, 1)
    assert.equal(readBriefingState(t.bp).state.runs.length, 1)
  })

  it('records a launch that fails as a failed briefing run, so the next one can start', async () => {
    let failing = true
    const t = harness({ fail: (args) => (failing && args[1] === 'launch' ? 'agent refused to start' : undefined) })
    await assert.rejects(() => t.runner.runNow(), /agent refused to start/)
    const [failed] = readBriefingState(t.bp).state.runs
    assert.deepEqual([failed.status, failed.error], ['failed', 'agent refused to start'])
    failing = false
    t.h.now += 1000
    await t.runner.runNow()
    assert.deepEqual(readBriefingState(t.bp).state.runs.map((r) => r.status), ['running', 'failed'])
  })

  it('poll completes the run when the briefing is written, and times it out when it never is', async () => {
    const t = harness()
    const id = await completedRun(t)
    assert.equal(t.runner.view(true).shown?.text, '# Briefing\n\nAll quiet.\n')
    assert.equal(t.runner.view(true).runs[0].status, 'completed')
    assert.equal(id, t.runner.view(true).runs[0].id)

    await t.runner.runNow()
    t.h.now += BRIEFING_RUN_TIMEOUT_MS
    assert.equal(await t.runner.poll(), true)
    const view = t.runner.view(true)
    assert.deepEqual([view.runs[0].status, view.running], ['timed-out', false])
    // The last good briefing stays on screen.
    assert.equal(view.shown?.run.id, id)
  })
})

describe('briefing runner: the schedule', () => {
  it('starts nothing while the frequency is off', async () => {
    const t = harness()
    assert.deepEqual(await t.runner.runIfDue(), { started: false, message: 'Scheduled briefing runs are off.' })
    assert.deepEqual(t.calls, [])
  })

  it('starts a scheduled briefing run when one is due, once', async () => {
    const t = harness({ settings: { briefingEveryHours: 24 } })
    assert.equal((await t.runner.runIfDue()).started, true)
    assert.equal(readBriefingState(t.bp).state.runs[0].trigger, 'scheduled')
    // Running: nothing more starts. Completed: nothing until the interval has passed.
    assert.equal((await t.runner.runIfDue()).started, false)
    fs.writeFileSync(briefingFiles(t.bp, readBriefingState(t.bp).state.runs[0].id).text, 'done\n', 'utf8')
    t.h.now += 23 * HOUR
    assert.equal((await t.runner.runIfDue()).started, false)
    // Four days later, after the clock was off: one run, not four.
    t.h.now += 100 * HOUR
    assert.equal((await t.runner.runIfDue()).started, true)
    assert.equal((await t.runner.runIfDue()).started, false)
    assert.equal(of(t.calls, 'agent', 'launch').length, 2)
  })

  it('reports a scheduled launch that fails and waits a full interval before the next', async () => {
    const t = harness({ settings: { briefingEveryHours: 6 }, fail: (args) => (args[1] === 'launch' ? 'no agent' : undefined) })
    const res = await t.runner.runIfDue()
    assert.deepEqual([res.started, /no agent/.test(res.message)], [false, true])
    assert.ok(t.errors.some((e) => /no agent/.test(e)))
    t.h.now += HOUR
    await t.runner.runIfDue()
    assert.equal(of(t.calls, 'agent', 'launch').length, 1)
  })
})

describe('briefing runner: follow-ups', () => {
  it('refuses an empty follow-up without calling Orca', async () => {
    const t = harness()
    const id = await completedRun(t)
    const before = t.calls.length
    await assert.rejects(() => t.runner.followUp(id, '   '), /Type a follow-up/)
    await assert.rejects(() => t.runner.followUp('../x', 'hello'), /Invalid briefing id/)
    assert.equal(t.calls.length, before)
  })

  it("sends the follow-up to the run's session while it is alive", async () => {
    const t = harness()
    const id = await completedRun(t)
    t.h.terminals = [{ handle: 'term_brief_1', connected: true, writable: true }]
    const detail = await t.runner.followUp(id, 'What changed in alpha?')
    assert.deepEqual(detail.followUps.map((f) => [f.id, f.text, f.status]), [['f1', 'What changed in alpha?', 'pending']])
    const [mail] = of(t.calls, 'orchestration', 'send')
    assert.deepEqual([arg(mail, '--from'), arg(mail, '--to'), arg(mail, '--type')], ['term_brief_1', 'term_brief_1', 'dispatch'])
    assert.match(String(mail.stdin), /What changed in alpha\?/)
    assert.ok(String(mail.stdin).includes(path.join(briefingFiles(t.bp, id).outbox, 'answer-f1.md')))
    // The live session has the briefing already: it is not sent again.
    assert.doesNotMatch(String(mail.stdin), /All quiet/)
    assert.equal(of(t.calls, 'agent', 'launch').length, 1)

    // The answer the agent writes is appended under the briefing.
    fs.mkdirSync(briefingFiles(t.bp, id).outbox, { recursive: true })
    fs.writeFileSync(path.join(briefingFiles(t.bp, id).outbox, 'answer-f1.md'), 'Two merges.\n', 'utf8')
    await t.runner.poll()
    assert.deepEqual(t.runner.detail(id).followUps.map((f) => [f.status, f.answer]), [['answered', 'Two merges.']])
  })

  it('starts a new session with the briefing and the thread when the session is gone, and reuses it', async () => {
    const t = harness()
    const id = await completedRun(t)
    await t.runner.followUp(id, 'Anything urgent?')
    const launches = of(t.calls, 'agent', 'launch')
    assert.equal(launches.length, 2)
    const prompt = arg(launches[1], '--prompt')
    assert.match(prompt, /Anything urgent\?/)
    assert.match(prompt, /All quiet\./)
    assert.equal(readBriefingThread(t.bp, id).sessionHandle, 'term_brief_2')

    fs.mkdirSync(briefingFiles(t.bp, id).outbox, { recursive: true })
    fs.writeFileSync(path.join(briefingFiles(t.bp, id).outbox, 'answer-f1.md'), 'No.\n', 'utf8')
    await t.runner.poll()
    t.h.terminals = [{ handle: 'term_brief_2', connected: true, writable: true }]
    await t.runner.followUp(id, 'And tomorrow?')
    assert.equal(of(t.calls, 'agent', 'launch').length, 2)
    assert.equal(arg(of(t.calls, 'orchestration', 'send')[0], '--to'), 'term_brief_2')
  })

  it('marks the follow-up failed when it cannot be delivered', async () => {
    const t = harness({ fail: (args) => (args[0] === 'orchestration' ? 'mail refused' : undefined) })
    const id = await completedRun(t)
    t.h.terminals = [{ handle: 'term_brief_1', connected: true, writable: true }]
    await assert.rejects(() => t.runner.followUp(id, 'Hello?'), /mail refused/)
    const [f1] = t.runner.detail(id).followUps
    assert.deepEqual([f1.status, f1.error], ['failed', 'mail refused'])
    // A failed follow-up does not block the next one.
    await assert.rejects(() => t.runner.followUp(id, 'Hello again?'), /mail refused/)
  })
})

describe('briefing runner: assignments to the supervisor', () => {
  const assign = (t: ReturnType<typeof harness>, id: string, name: string, value: unknown) => {
    const { outbox } = briefingFiles(t.bp, id)
    fs.mkdirSync(outbox, { recursive: true })
    fs.writeFileSync(path.join(outbox, name), JSON.stringify(value), 'utf8')
  }

  it("mails the agent's assignment to the supervisor with the owner's words, and records what was sent", async () => {
    const t = harness()
    const id = await completedRun(t)
    await t.runner.followUp(id, 'Please fix the alpha build.')
    assign(t, id, 'assign-f1-1.json', { subject: 'Fix the alpha build', task: 'The main branch build is red; fix it.' })
    t.h.now += 5000
    assert.equal(await t.runner.poll(), true)

    const [mail] = of(t.calls, 'orchestration', 'send')
    assert.deepEqual(
      [arg(mail, '--environment'), arg(mail, '--from'), arg(mail, '--to'), arg(mail, '--type'), arg(mail, '--subject')],
      ['local', 'term_sup', 'term_sup', 'dispatch', 'Owner task: Fix the alpha build']
    )
    assert.match(String(mail.stdin), /Please fix the alpha build\./)
    assert.match(String(mail.stdin), /The main branch build is red; fix it\./)
    const [a] = t.runner.detail(id).assignments
    assert.deepEqual([a.followUpId, a.subject, a.task, a.status, a.atMs], ['f1', 'Fix the alpha build', 'The main branch build is red; fix it.', 'sent', t.h.now])
    assert.ok(a.messageId)

    // Polling again sends nothing more.
    await t.runner.poll()
    assert.equal(of(t.calls, 'orchestration', 'send').length, 1)
  })

  it('keeps an assignment waiting while no supervisor terminal is known, then sends it', async () => {
    const t = harness({ supervisor: '' })
    const id = await completedRun(t)
    await t.runner.followUp(id, 'Do it.')
    assign(t, id, 'assign-f1-1.json', { subject: 'A task', task: 'x' })
    await t.runner.poll()
    assert.equal(of(t.calls, 'orchestration', 'send').length, 0)
    assert.deepEqual([t.runner.detail(id).assignments.length, t.runner.detail(id).waitingAssignments], [0, 1])
    t.h.supervisor = 'term_sup'
    await t.runner.poll()
    assert.deepEqual(t.runner.detail(id).assignments.map((a) => a.status), ['sent'])
  })

  it('records a send that fails, and never sends that assignment again', async () => {
    const t = harness({ fail: (args) => (args[0] === 'orchestration' ? 'supervisor mailbox full' : undefined) })
    const id = await completedRun(t)
    await t.runner.followUp(id, 'Do it.').catch(() => undefined) // the follow-up itself goes by launch here
    assign(t, id, 'assign-f1-1.json', { subject: 'A task', task: 'x' })
    await t.runner.poll()
    await t.runner.poll()
    const [a] = t.runner.detail(id).assignments
    assert.deepEqual([a.status, a.error], ['failed', 'supervisor mailbox full'])
    assert.equal(of(t.calls, 'orchestration', 'send').length, 1)
    assert.ok(t.errors.some((e) => /supervisor mailbox full/.test(e)))
  })

  it('sets aside and reports an assignment no follow-up of the owner stands behind', async () => {
    const t = harness()
    const id = await completedRun(t)
    assign(t, id, 'assign-f1-1.json', { subject: 'Nobody asked', task: 'x' })
    await t.runner.poll()
    assert.equal(of(t.calls, 'orchestration', 'send').length, 0)
    assert.deepEqual(fs.readdirSync(briefingFiles(t.bp, id).outbox), ['assign-f1-1.json.rejected'])
    assert.ok(t.errors.some((e) => /assign-f1-1\.json/.test(e) && /no follow-up/.test(e)))
  })
})
