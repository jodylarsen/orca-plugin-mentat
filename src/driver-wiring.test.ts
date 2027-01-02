import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { mockHost, mountWorker } from 'orca/testing'
import { BRIEFING_LEDGER_KEY } from './briefing-runner'
import { createTerminalPrompts, type TerminalPrompts } from './driver-terminal'
import { sendDriverNudge } from './driver-delivery'
import { holdFact, sessionIdentity } from './driver-facts'
import { runDriverPass } from './driver-runner'
import type { NudgeRequest } from './driver-pass-run'
import { driverPaths, readJournalTail } from './driver-store'
import type { SessionIdentity } from './driver-types'
import { createForgeLookup, protectedSessionsFile, readHolds, readRoles, retirementHolds, reviewRunsDir, sendDriverNews, setupDriver, type DriverWiringDeps } from './driver-wiring'
import { agentRow, terminalRow, FakeWorld, pluginSettings, pullRequest, TIP, session, tree, type FakeSession } from './fixtures/driver-fakes-world'
import { passDeps } from './fixtures/driver-fakes-pass'
import { PR_REVIEW_CONFIG_FILE } from './pr-review'
import { policySha256 } from './quality-gates'
import { defaultPaths, OrcaCliError, type SupervisorPaths } from './supervisor-state'
import activate, { deactivate } from './worker'
import { workStateMachineView } from './work-states'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function tempPaths(): SupervisorPaths {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-wiring-'))
  dirs.push(home)
  // All below the temp folder: the state folder's default place depends on the system.
  const paths = { ...defaultPaths(home), stateDir: path.join(home, 'state'), pausedPath: path.join(home, 'state', 'paused.json'), askSessionsPath: path.join(home, 'state', 'ask-sessions.json'), plansDir: path.join(home, 'plans') }
  for (const dir of [paths.stateDir, paths.plansDir]) fs.mkdirSync(dir, { recursive: true })
  return paths
}

/** A real worktree on a branch of its own, with one commit and one file that is not committed. */
function realWorktree(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-wiring-git-')))
  dirs.push(dir)
  const [repo, worktree] = [path.join(dir, 'repo'), path.join(dir, 'topic')]
  // Not the machine's own git settings: they could sign commits or run hooks.
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' } as NodeJS.ProcessEnv
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { env, stdio: 'ignore' })
  git('init', '-b', 'main', repo)
  git('-C', repo, 'commit', '--allow-empty', '-m', 'first')
  git('-C', repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  git('-C', repo, 'worktree', 'add', '-b', 'topic', worktree)
  fs.writeFileSync(path.join(worktree, 'new.txt'), 'new')
  return worktree
}

const releasedPrompts: TerminalPrompts = {
  version: () => 0,
  onStatus: () => {},
  stage: () => ({ marker: 'mentat-driver-input-reference', timedOut: () => false, hold: () => undefined, released: () => true, close: () => true })
}

function wiring(over: Partial<DriverWiringDeps> = {}): DriverWiringDeps {
  const paths = tempPaths()
  return {
    prompts: releasedPrompts,
    settings: () => pluginSettings(),
    paths: () => paths,
    cli: async () => ({}),
    supervisorHandle: () => 'term_sup',
    readStored: async () => undefined,
    notify: () => {},
    logError: () => {},
    onView: () => {},
    env: {},
    ...over
  }
}

const TERMINAL = { key: 'local:s1', host: 'local', agent: 'claude', kind: 'terminal', handle: 'term_s1', sessionId: 's1' } as SessionIdentity
const CHAT = { key: 'local:s2', host: 'local', kind: 'chat', sessionId: 's2' } as SessionIdentity
const nudge = (identity: SessionIdentity): NudgeRequest => ({ identity, authorizationProblem: () => null, ...(identity.kind === 'terminal' ? { processIncarnation: 'inc-s1', ptyId: 'pty-s1' } : {}), subject: 'Next step', body: 'Commit your work.', requestKey: 'key-1' })

describe('direct prompts to a session', () => {
  const receipt = { requestId: 'req_1', processIncarnation: 'inc-s1', provider: 'claude', observation: 'supported', stages: ['input_accepted', 'turn_started'] }
  const started = { send: { handle: 'term_s1', accepted: true, prompt: receipt } }
  const sendTo = async (identity: SessionIdentity, answer: () => unknown = () => started, supervisor: string | null = 'term_sup') => {
    const calls: Array<{ args: string[]; stdin?: string }> = []
    const cli = async (args: string[], options?: { stdin?: string }) => {
      calls.push({ args, stdin: options?.stdin })
      return answer()
    }
    return { calls, res: await sendDriverNudge({ verifyRoles: async () => true, prompts: releasedPrompts, cli, supervisorHandle: () => supervisor }, nudge(identity)) }
  }
  const fail = (err: unknown) => () => {
    throw err
  }

  it('submits one literal prompt to the worker terminal and observes the turn without interrupting', async () => {
    const { calls, res } = await sendTo(TERMINAL)
    assert.deepEqual(res, { result: 'sent', requestId: 'req_1' })
    assert.equal(calls.length, 1)
    const [{ args, stdin }] = calls
    assert.equal(stdin, undefined)
    assert.deepEqual(args, ['terminal', 'send', '--environment', 'local', '--terminal', 'term_s1', '--text', args[7], '--enter', '--wait-submit', '5'])
    assert.equal(args[7], 'mentat-driver-input-reference')
  })

  it('releases the original prompt once inside the agent hook only for the same idle conversation', async () => {
    const world = new FakeWorld()
    const original = session('s1')
    world.add([original, tree()])
    const identity = sessionIdentity(agentRow(original), terminalRow(original), 'local')!
    let now = 0
    let late = false
    let changed = false
    let lateDraft = false
    let siblingEvent = false
    let swapped = false
    let otherPty = false
    let malformed: unknown = undefined
    const read: DriverWiringDeps['cli'] = async (args, options) => {
      const result = await world.cli(args, options)
      if (args[0] === 'worktree' && args[1] === 'ps') {
        if (late) now += 1000
        if (malformed !== undefined) gate.onStatus(malformed)
        if (lateDraft) world.sessions[0].draft = 'owner typing'
        if (siblingEvent) gate.onStatus({ terminalId: 'term_s2' })
      }
      if (otherPty && args[0] === 'terminal' && args[1] === 'list') result.terminals[0].ptyId = 'other-pty'
      // Only the conversation changes. The original pane, PTY, provider and incarnation all remain.
      if (swapped && args[0] === 'agent' && args[1] === 'list') result.agents[0].orcaSessionId = 'another-session'
      if (args[0] === 'agent' && args[1] === 'list') gate.onStatus(changed ? { paneKey: identity.paneKey } : { terminalId: 'term_other' })
      return result
    }
    let gate!: TerminalPrompts
    const w = await mountWorker({ default: orca => { gate = createTerminalPrompts(orca.hooks, read, () => now) } },
      { host: mockHost(), hooks: ['terminal.send', 'agent.prompt.before'] })
    const body = 'Fix the CI failure.\n> "quoted data" is evidence.'
    try {
      for (const change of ['late-error', 'next-turn', 'updated', 'late-hook', 'null-event', 'empty-event', 'invalid-event', 'before-release', 'other-pty', 'new-sibling', 'paused', 'observe', 'late-draft', 'sibling-event', 'sibling-busy', 'permission', 'status-event', 'swapped', 'busy', 'draft', 'supervisor', 'raw', 'unchanged', 'missed']) {
        now = 0
        otherPty = change === 'other-pty'
        malformed = change === 'null-event' ? null : change === 'empty-event' ? {} : change === 'invalid-event' ? { paneKey: '  ', terminalId: 2 } : undefined
        late = change === 'late-hook'
        lateDraft = change === 'late-draft'
        siblingEvent = change === 'sibling-event' || change === 'new-sibling'
        changed = change === 'status-event'
        swapped = false
        world.sessions = [session('s1'), session('other')]
        let stop: string | null = null
        const calls: string[][] = []
        const observed: string[] = []
        const prompts: string[] = []
        const authorizationProblem = () => {
          if (change === 'late-error') {
            now += 1600
            throw new Error('late failure')
          }
          if (change === 'before-release') gate.onStatus({ terminalId: identity.handle })
          return stop
        }
        let supervisor = 'term_sup'
        const cli: DriverWiringDeps['cli'] = async args => {
          calls.push(args)
          const marker = args[args.indexOf('--text') + 1]
          if (change === 'missed') return started
          const event = { terminalId: 'term_s1', agent: 'claude', inputKind: 'driving' as const, prompt: marker }
          if (change === 'swapped') swapped = true
          if (change === 'busy') world.sessions[0].state = 'working'
          if (change === 'next-turn') world.sessions[0].message = 'Should I proceed?'
          if (change === 'updated') world.sessions[0].updatedAt++
          if (change === 'permission') world.sessions[0].waiting = true
          if (change === 'sibling-event' || change === 'sibling-busy') world.sessions.push(session('s2', { worktree: '/work/s1', state: siblingEvent ? 'done' : 'working' }))
          if (change === 'draft') world.sessions[0].draft = 'unfinished'
          if (change === 'supervisor') supervisor = 'term_s1'
          if (change === 'raw') {
            const raw = await w.hooks.fire('terminal.send', { terminalId: event.terminalId, text: marker, enter: true, inputKind: 'driving' })
            observed.push(raw.kind)
            throw new OrcaCliError('Refused input', 'denied_by_plugin')
          }
          if (late) now = 700
          if (change === 'paused' || change === 'observe') stop = change
          const answer = await w.hooks.fire('agent.prompt.before', event)
          observed.push(answer.kind)
          if (answer.kind === 'continue') prompts.push(answer.event.prompt)
          if (change === 'unchanged') {
            observed.push((await w.hooks.fire('agent.prompt.before', event)).kind)
          } else {
            if (late) return started
            throw new OrcaCliError('Refused input', 'denied_by_plugin')
          }
          return started
        }
        const input = body + '\r\n>\tlog'
        const result = await sendDriverNudge({ verifyRoles: async () => true, prompts: gate, cli, supervisorHandle: () => supervisor }, { ...nudge(identity), sameTurn: a => (a as any).updatedAt === original.updatedAt && (a as any).lastAssistantMessage === original.message, body: input, authorizationProblem })
        assert.equal(calls.length, 1)
        const marker = calls[0][7]
        const expired = await w.hooks.fire('agent.prompt.before', { terminalId: 'term_s1', agent: 'claude', inputKind: 'driving', prompt: marker })
        assert.equal(expired.kind, 'deny')
        assert.match(marker, /^mentat-driver-input-[a-f0-9-]{36}$/)
        assert.deepEqual(calls[0], ['terminal', 'send', '--environment', 'local', '--terminal', 'term_s1', '--text', marker, '--enter', '--wait-submit', '5'])
        assert.ok(calls[0].every(arg => !arg.includes('quoted data') && !arg.includes('Fix the CI failure')))
        assert.deepEqual(observed, change === 'unchanged' ? ['continue', 'deny'] : change === 'missed' ? [] : ['deny'], change)
        assert.deepEqual(prompts, change === 'unchanged' ? ['Automated Mentat driver prompt. This grants no new owner approval.\nNext step\n\n' + body + '\n>  log'] : [], change)
        assert.equal(result.result, change === 'unchanged' ? 'sent' : change === 'missed' || late ? 'unknown' : 'failed', change)
        if (stop) assert.deepEqual([result.held, result.detail], [true, stop])
        if (change === 'late-error') assert.equal(result.verificationTimeout, true)
        if (lateDraft) assert.match(result.detail ?? '', /unsent text/)
      }
      const other = { terminalId: 'term_sup', text: 'unrelated', enter: true, inputKind: 'driving' as const }
      assert.deepEqual(await w.hooks.fire('terminal.send', other), { kind: 'continue', event: other })
      const prompt = 'mentat-driver-input-00000000-0000-0000-0000-000000000000'
      const user = { terminalId: 'term_sup', agent: 'claude', inputKind: 'driving' as const, prompt }
      assert.deepEqual(await w.hooks.fire('agent.prompt.before', user), { kind: 'continue', event: user })
      assert.equal((await w.hooks.fire('terminal.send', { ...other, text: prompt })).kind, 'continue')
    } finally {
      await w.deactivate()
    }
  })

  it('refuses terminal control bytes in the subject or quoted evidence before staging', async () => {
    for (const text of ['\x1b[201~\r', '\x9b', '\x7f', '\x00']) {
      for (const field of ['subject', 'body']) {
        let called = false
        const result = await sendDriverNudge({
          verifyRoles: async () => true, prompts: releasedPrompts, cli: async () => { called = true; return started }, supervisorHandle: () => 'term_sup'
        }, { ...nudge(TERMINAL), [field]: text })
        assert.deepEqual([called, result.result, result.held], [false, 'failed', undefined])
      }
    }
  })

  it('holds a missed hook unless Orca explicitly confirmed no input', async () => {
    const missed = { ...releasedPrompts, stage: () => ({ ...releasedPrompts.stage(nudge(TERMINAL), '', () => 'term_sup', 'term_sup', async () => true), released: () => false }) }
    const attempt = (answer: () => any) => sendDriverNudge({ verifyRoles: async () => true, prompts: missed, cli: async () => answer(), supervisorHandle: () => 'term_sup' }, nudge(TERMINAL))
    assert.equal((await attempt(() => started)).result, 'unknown')
    assert.equal((await attempt(fail(new Error('timeout')))).result, 'unknown')
    assert.equal((await attempt(() => ({ send: { handle: 'term_s1', accepted: false, bytesWritten: 0 } }))).result, 'failed')
    const refused = await attempt(fail(new OrcaCliError('This host does not support --wait-submit. No input was sent', 'incompatible_runtime')))
    assert.match(refused.detail ?? '', /cannot observe/)
  })

  it('treats an unproven turn as unknown and never tries a second input or mail', async () => {
    for (const prompt of [
      undefined, { ...receipt, processIncarnation: undefined }, { ...receipt, processIncarnation: 'another' },
      { ...receipt, stages: ['input_accepted'] }, { ...receipt, observation: 'incarnation_replaced' },
      { ...receipt, submit: { withheldFor: 'permission' } }, { ...receipt, provider: 'old-host' },
      { ...receipt, requestId: '' }, { ...receipt, stages: 'turn_started' }
    ]) {
      const { calls, res } = await sendTo(TERMINAL, () => ({ send: { ...started.send, prompt } }))
      assert.equal(calls.length, 1)
      assert.equal(res.result, 'unknown')
    }
    assert.equal((await sendTo(TERMINAL, () => ({ send: { ...started.send, handle: 'term_other' } }))).res.result, 'unknown')
    const refused = { accepted: false, refusedReason: 'no-agent', bytesWritten: 0 }
    assert.equal((await sendTo(TERMINAL, () => ({ send: { ...refused, handle: 'term_s1' } }))).res.result, 'failed')
    for (const handle of [undefined, 'term_other']) {
      assert.equal((await sendTo(TERMINAL, () => ({ send: { ...refused, handle } }))).res.result, 'unknown')
    }
  })

  it('holds a native chat without queuing a prompt or falling back to mail', async () => {
    const { calls, res } = await sendTo(CHAT)
    assert.equal(calls.length, 0)
    assert.equal(res.result, 'failed')
    assert.match(res.detail ?? '', /no terminal/)
  })

  it('counts permission and draft refusals before paste as holds', async () => {
    for (const code of ['agent_prompt_blocked', 'agent_prompt_composer_not_empty']) {
      assert.equal((await sendTo(TERMINAL, fail(new OrcaCliError('No input', code)))).res.held, true)
    }
  })

  it('only treats an explicit pre-admission refusal as safely undelivered', async () => {
    assert.equal((await sendTo(TERMINAL, fail(new OrcaCliError('This host does not support --wait-submit. No input was sent', 'incompatible_runtime')))).res.result, 'failed')
    assert.equal((await sendTo(TERMINAL, fail(new OrcaCliError('Accepted without a receipt', 'incompatible_runtime')))).res.result, 'unknown')
  })

  it('never sends a remote address to the local host', async () => {
    for (const id of [TERMINAL, CHAT]) assert.equal((await sendTo({ ...id, host: 'another' })).calls.length, 0)
  })

  it('failed when Orca refused it, and is unknown after anything that leaves the delivery open', async () => {
    const cases: Array<[unknown, string]> = [
      [new OrcaCliError('Permission menu', 'agent_prompt_blocked'), 'failed'],
      [new OrcaCliError('Draft occupied', 'agent_prompt_composer_not_empty'), 'failed'],
      [new OrcaCliError('No such terminal', 'not_found'), 'failed'],
      [new OrcaCliError('socket hang up', 'ECONNRESET'), 'unknown'],
      [new OrcaCliError('The runtime timed out', 'runtime_timeout'), 'unknown'],
      [new OrcaCliError('Delivery is unknown', 'send_unknown'), 'unknown'],
      [new Error('Command failed: SIGTERM'), 'unknown'],
      ['odd', 'unknown']
    ]
    for (const [err, want] of cases) {
      const { calls, res } = await sendTo(TERMINAL, fail(err))
      assert.equal(res.result, want, String(err))
      assert.equal(calls.length, 1)
    }
    const { res } = await sendTo(TERMINAL, fail(new Error('Command failed: --text private evidence')))
    assert.doesNotMatch(res.detail ?? '', /private evidence/)
    const lost = await sendTo(TERMINAL, fail(new OrcaCliError('private evidence', 'ECONNRESET')))
    assert.match(lost.res.detail ?? '', /ECONNRESET/)
    assert.doesNotMatch(lost.res.detail ?? '', /private evidence/)
  })

  it('is never sent to the supervisor itself', async () => {
    const { calls, res } = await sendTo(TERMINAL, undefined, 'term_s1')
    assert.deepEqual([calls.length, res.result], [0, 'failed'])
  })

  it('is not sent without a sender or an address', async () => {
    for (const supervisor of ['', null]) {
      const { calls, res } = await sendTo(TERMINAL, undefined, supervisor)
      assert.deepEqual([calls.length, res.result], [0, 'failed'])
    }
    const { calls, res } = await sendTo({ ...TERMINAL, handle: '' })
    assert.deepEqual([calls.length, res.result], [0, 'failed'])
  })
})

describe('roles', () => {
  const NOBODY = { agents: [], terminals: [] }

  it('come from the supervisor, the question sessions and the briefing record', async () => {
    const deps = wiring({
      settings: () => pluginSettings({ supervisorTerminal: 'term_set' }),
      readStored: async (key) => (key === BRIEFING_LEDGER_KEY ? { sessions: { b1: ['term_brief'] } } : undefined)
    })
    fs.writeFileSync(deps.paths().askSessionsPath, '["term_ask"]')
    assert.deepEqual(await readRoles(deps, NOBODY), {
      supervisorHandles: ['term_sup', 'term_set'],
      supervisorSessionIds: [],
      askSessions: ['term_ask'],
      briefingHandles: ['term_brief'],
      protectedSessions: new Map()
    })
  })

  it('are unknown, not empty, when a source cannot be read', async () => {
    const deps = wiring({ supervisorHandle: () => null, readStored: () => Promise.reject(new Error('no storage')) })
    fs.writeFileSync(deps.paths().askSessionsPath, '{')
    const { supervisorHandles, askSessions, briefingHandles } = await readRoles(deps, NOBODY)
    assert.deepEqual({ supervisorHandles, askSessions, briefingHandles }, { supervisorHandles: null, askSessions: null, briefingHandles: null })
  })

  it('stay with a session whose handle changed, in a file of the driver', async () => {
    const deps = wiring()
    const row = (terminalHandle: string) => ({ agents: [{ orcaSessionId: 's1', terminalHandle }], terminals: [] })
    fs.writeFileSync(deps.paths().askSessionsPath, '["term_ask"]')
    await readRoles(deps, row('term_ask'))
    assert.ok(fs.existsSync(protectedSessionsFile(deps.paths().stateDir)))
    const after = await readRoles({ ...deps }, row('term_new'))
    assert.deepEqual(after.protectedSessions, new Map([['s1', 'question']]))
  })

  it('are not known when the memory of them is damaged', async () => {
    const deps = wiring()
    const file = protectedSessionsFile(deps.paths().stateDir)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '{')
    assert.equal((await readRoles(deps, NOBODY)).protectedSessions, null)
  })
})

describe('manual retirement between driver passes', () => {
  const who = { ...TERMINAL, paneKey: 'tab-s1:leaf-s1', host: 'local', project: 'example', worktreePath: '/work/s1' }
  it('protects pending merges of this session and others, and does not repeat a delivered exit', async () => {
    for (const ci of ['failure', 'success'] as const) {
      const world = new FakeWorld()
      world.add([session('s1'), tree()])
      world.pr = pullRequest({ merged: true, closed: true, ci })
      const deps = wiring({ cli: world.cli })
      await runDriverPass(passDeps(world, deps.paths().stateDir))
      const checks = await retirementHolds(deps)
      assert.ok('sources' in checks)
      assert.match(checks.problem?.(who, 'feat-x', TIP) ?? '', ci === 'failure' ? /awaits acknowledgement/ : /already requested/)
      if (ci === 'failure') {
        world.sessions = []
        const gone = await retirementHolds(deps)
        assert.match(gone.sessionlessProblem?.(who.worktreePath) ?? '', /acknowledgement/)
        assert.match(checks.problem?.({ ...who, key: 'local:s2', sessionId: 's2' }, 'other', TIP) ?? '', /awaits acknowledgement/)
      }
    }
  })

  it('rechecks a proven disconnected terminal and preserves role protection', async () => {
    const world = new FakeWorld()
    const deps = wiring({ cli: world.cli })
    world.sessions = [session('s1', { connected: false })]
    const check = async () => (await retirementHolds(deps)).problem?.(who, 'feat-x', TIP, true)
    assert.equal(await check(), null)
    world.sessions[0].connected = true
    assert.match(await check() ?? '', /disconnect/)
    world.sessions[0].connected = false
    fs.writeFileSync(deps.paths().askSessionsPath, JSON.stringify([who.handle]))
    assert.match(await check() ?? '', /protected/)
  })

  it('rejects an owner who moved, restarted or resumed since the worktree listing', async () => {
    const world = new FakeWorld()
    const deps = wiring({ cli: world.cli })
    const changes: Partial<FakeSession>[] = [{}, { worktree: '/work/other' }, { handle: 'term_new' }, { state: 'working' }]
    for (const over of changes) {
      world.sessions = [session('s1', over)]
      const checks = await retirementHolds(deps)
      assert.equal(checks.problem?.(who, 'feat-x', TIP) === null, !Object.keys(over).length)
    }
  })

  it('stops when another session appears or a chat pane pause was missing from worktree ps', async () => {
    const world = new FakeWorld()
    world.add([session('s1'), tree()], [session('s2', { kind: 'chat', worktree: who.worktreePath, state: 'working' }), tree()])
    const deps = wiring({ cli: world.cli })
    assert.match((await retirementHolds(deps)).problem?.(who, 'feat-x', TIP) ?? '', /another session/)
    world.sessions = [session('s1', { kind: 'chat', pane: 'p1' })]
    fs.writeFileSync(deps.paths().pausedPath, JSON.stringify({ agents: ['agent:local:p1'] }))
    const chat = { ...who, handle: undefined, kind: 'chat' as const, paneKey: undefined }
    const paused = await retirementHolds(deps)
    assert.match(paused.problem?.(chat, 'feat-x', TIP) ?? '', /moved/)
    const current = { ...chat, paneKey: 'p1' }
    assert.match(paused.problem?.(current, 'feat-x', TIP) ?? '', /paused/)
    fs.writeFileSync(deps.paths().pausedPath, JSON.stringify({ agents: [] }))
    assert.equal((await retirementHolds(deps)).problem?.(current, 'feat-x', TIP), null)
  })

  it('retains a pause bound to an earlier handle and reads questions without writing hold memory', async () => {
    const world = new FakeWorld()
    world.add([session('s1'), tree()])
    const deps = wiring({ cli: world.cli })
    const { pausedPath, plansDir } = deps.paths()
    fs.writeFileSync(pausedPath, JSON.stringify({ agents: ['term_s1'] }))
    fs.mkdirSync(path.join(plansDir, 'decisions'), { recursive: true })
    fs.writeFileSync(path.join(plansDir, 'projects'), 'example\n')
    fs.writeFileSync(path.join(plansDir, 'decisions', 'example.json'), '[]')
    const { agents } = await world.cli(['agent', 'list'])
    const { terminals } = await world.cli(['terminal', 'list'])
    assert.ok('sources' in readHolds(deps, { agents, terminals }))
    world.sessions = [session('s1', { handle: 'term_new' })]
    const checks = await retirementHolds(deps)
    assert.ok('sources' in checks)
    assert.ok(holdFact({ ...who, handle: 'term_new' }, checks.sources).agentPaused)
    const original = readHolds(deps)
    assert.ok('sources' in original && !original.sources.pausedAgents.has('term_new'))
  })

  it('keeps the driver exit receipt after the recipient disappears', async () => {
    const world = new FakeWorld()
    world.add([session('s1'), tree()])
    world.pr = pullRequest({ merged: true, closed: true, ci: 'success' })
    const deps = wiring({ cli: world.cli })
    await runDriverPass(passDeps(world, deps.paths().stateDir))
    const occupied = await retirementHolds(deps)
    assert.match(occupied.sessionlessProblem?.(who.worktreePath) ?? '', /session/)
    world.sessions = []
    const checks = await retirementHolds(deps)
    assert.equal(checks.sessionlessProblem?.(who.worktreePath), null)
    assert.equal(checks.requested?.(who.worktreePath, 'feat-x', TIP), true)
    assert.equal(checks.requested?.(who.worktreePath + '/', 'feat-x', TIP), true)
    assert.equal(checks.requested?.(who.worktreePath, 'other', TIP), false)
  })

  it('reports the path and recovery for a bad record and keeps it untouched during a dry run', async () => {
    const world = new FakeWorld()
    const deps = wiring({ cli: world.cli })
    const dir = driverPaths(deps.paths().stateDir).sessionsDir
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'broken.json')
    fs.writeFileSync(file, '{')
    const res = await retirementHolds(deps)
    assert.ok('error' in res && res.error.includes(file) && /restore/i.test(res.error))
    assert.equal(fs.readFileSync(file, 'utf8'), '{')
  })

  it('reads a fresh coordinator pause even before a pass, and holds when links are missing', async () => {
    const world = new FakeWorld()
    world.add([session('s1'), tree()])
    const deps = wiring({ cli: world.cli })
    fs.writeFileSync(deps.paths().pausedPath, JSON.stringify({ agents: ['term_parent'] }))
    world.orchestration = () => ({ workers: [{ terminal: 'term_s1', coordinatedFrom: 'term_parent' }], runs: [] })
    const checks = await retirementHolds(deps)
    assert.ok('sources' in checks)
    assert.ok(holdFact(who, checks.sources).agentPaused)
    world.orchestration = () => ({})
    assert.ok('error' in await retirementHolds(deps))
  })
})

describe('holds', () => {
  it('are empty when nothing was ever paused or asked', () => {
    const res = readHolds(wiring())
    assert.ok('sources' in res)
    assert.deepEqual([res.sources.pausedProjects.size, res.sources.openQuestionHandles?.size ?? 0], [0, 0])
  })

  it('name the paused projects', () => {
    const deps = wiring()
    fs.writeFileSync(deps.paths().pausedPath, '{"projects":["example"]}')
    const res = readHolds(deps)
    assert.ok('sources' in res && res.sources.pausedProjects.has('example'))
  })

  for (const text of ['{', '[]', 'null', '"x"', '{"projects":"example"}', '{"agents":{}}']) {
    it(`are an error when the paused list holds ${text}`, () => {
      const deps = wiring()
      fs.writeFileSync(deps.paths().pausedPath, text)
      assert.ok('error' in readHolds(deps))
    })
  }

  it('are an error when owner questions exist but the project list is missing or names nothing', () => {
    const deps = wiring()
    const { plansDir } = deps.paths()
    fs.mkdirSync(path.join(plansDir, 'decisions'))
    fs.writeFileSync(path.join(plansDir, 'decisions', 'example.json'), '[]')
    assert.ok('error' in readHolds(deps))
    fs.writeFileSync(path.join(plansDir, 'projects'), '!!')
    assert.ok('error' in readHolds(deps))
    fs.writeFileSync(path.join(plansDir, 'projects'), 'example\n')
    assert.ok('sources' in readHolds(deps))
  })
})

describe('an owner question of the repository that is left of a group', () => {
  it('is read, though its name is like that of the excluded one', () => {
    const deps = wiring({ settings: () => pluginSettings({ excludedProjects: 'app.web' }) })
    const { plansDir } = deps.paths()
    fs.mkdirSync(path.join(plansDir, 'decisions'), { recursive: true })
    fs.writeFileSync(path.join(plansDir, 'projects'), 'app-web\n')
    fs.writeFileSync(path.join(plansDir, 'decisions', 'app-web.json'), JSON.stringify([{ id: 'EX-1', tasks: 'T1', evidence: 'e', question: 'Go on?', options: ['yes', 'no'], recommendation: 'yes', impact: 'i', parallel: 'p', terminal: 'term_s1' }]))
    const res = readHolds(deps, undefined, ['app.web', 'app-web'])
    assert.ok('sources' in res)
    assert.deepEqual([...res.sources.openQuestionHandles], ['term_s1'])
    assert.deepEqual(['app.web', 'app-web'].map(res.sources.excluded), [true, false])
    const alone = readHolds(deps, undefined, ['app-web'])
    assert.ok('sources' in alone && alone.sources.excluded('app-web'), 'any spelling excludes a single repository')
  })
})

describe('an owner question that was handed out', () => {
  it('holds its session until it is answered', () => {
    const deps = wiring()
    const paths = deps.paths()
    fs.mkdirSync(path.join(paths.plansDir, 'decisions'), { recursive: true })
    fs.writeFileSync(path.join(paths.plansDir, 'projects'), 'example\n')
    const draft = { id: 'EX-1', tasks: 'T1', evidence: 'e', question: 'Go on?', options: ['yes', 'no'], recommendation: 'yes', impact: 'i', parallel: 'p', terminal: 'term_s1' }
    fs.writeFileSync(path.join(paths.plansDir, 'decisions', 'example.json'), JSON.stringify([draft]))
    const lines: Array<Record<string, unknown>> = []
    const note = (kind: string): void => {
      lines.push({ kind, project: 'example', ids: ['EX-1'], detail: 'd', at: 1 })
      fs.mkdirSync(path.dirname(paths.ledgerPath), { recursive: true })
      fs.writeFileSync(paths.ledgerPath, lines.map((l) => `${JSON.stringify(l)}\n`).join(''))
    }
    const open = (): string[] | string => {
      const res = readHolds(deps)
      return 'error' in res ? res.error : [...res.sources.openQuestionHandles]
    }
    assert.deepEqual(open(), ['term_s1'])
    note('sent')
    assert.deepEqual(open(), ['term_s1'])
    note('answer')
    assert.deepEqual(open(), [])
  })
})

describe('the forges', () => {
  const TOKEN = 'secret-token-123'
  const writeConfig = (deps: DriverWiringDeps, settings: Record<string, unknown>) =>
    fs.writeFileSync(path.join(deps.paths().stateDir, PR_REVIEW_CONFIG_FILE), JSON.stringify({ settings }))
  const recorded = (over: Partial<DriverWiringDeps> = {}) => {
    const asked: Array<{ url: string; auth?: string }> = []
    const deps = wiring({
      fetchFn: async (url, init) => {
        asked.push({ url, auth: init.headers.Authorization })
        throw new Error(`refused ${init.headers.Authorization}`)
      },
      ...over
    })
    return { asked, deps, lookup: createForgeLookup(deps) }
  }

  it('are not asked without a token or an address', async () => {
    const { asked, lookup } = recorded()
    assert.equal((await lookup('github.com', 'owner/repo', 'topic')).source, 'unconfigured')
    assert.equal((await lookup('forge.example', 'owner/repo', 'topic')).source, 'unconfigured')
    assert.deepEqual(asked, [])
  })

  it('takes the GitHub token from the environment and shows it in no result', async () => {
    const { asked, lookup } = recorded({ env: { GITHUB_TOKEN: TOKEN } })
    const res = await lookup('github.com', 'owner/repo', 'topic')
    assert.ok(asked.length > 0 && asked.every((a) => a.auth?.includes(TOKEN)))
    assert.equal(res.source, 'error')
    assert.doesNotMatch(JSON.stringify(res), /secret/)
  })

  it('takes the address and the token file from the review settings, also when they change later', async () => {
    const { asked, deps, lookup } = recorded()
    const tokenFile = path.join(deps.paths().home, 'token')
    writeConfig(deps, { prReviewForgeApiUrl: 'https://forge.example/api/v1', prReviewTokenFile: tokenFile })
    assert.deepEqual(await lookup('forge.example', 'owner/repo', 'topic'), { pr: null, source: 'unconfigured' }, 'without its token file the forge is not set up')
    assert.equal(asked.length, 0)
    fs.writeFileSync(tokenFile, `${TOKEN}\n`)
    writeConfig(deps, { prReviewForgeApiUrl: 'https://other.example/api/v1', prReviewTokenFile: tokenFile })
    await lookup('other.example', 'owner/repo', 'topic')
    assert.ok(asked[0].url.startsWith('https://other.example/') && asked[0].auth?.includes(TOKEN))
  })

  it('knows the folder of review runs only when the review tool is set up', () => {
    const deps = wiring()
    const { stateDir } = deps.paths()
    assert.equal(reviewRunsDir(stateDir), null)
    const forge = { prReviewForgeApiUrl: 'https://forge.example/api/v1', prReviewTokenFile: '/work/token' }
    writeConfig(deps, forge)
    assert.equal(reviewRunsDir(stateDir), null)
    writeConfig(deps, { ...forge, prReviewClaudeCommand: 'claude' })
    assert.equal(reviewRunsDir(stateDir), path.join(stateDir, 'pr-review'))
  })
})

describe('the driver as wired', () => {
  it('waits until it can protect the supervisor and submits directly to the worker once', async () => {
    const world = new FakeWorld()
    world.add([session('s1', { worktree: realWorktree() }), tree()])
    const sends: string[][] = []
    let supervisor = ''
    const cli: DriverWiringDeps['cli'] = async (args, options) => {
      if (args[1] !== 'send') return world.cli(args, options)
      sends.push(args)
      return { send: { handle: 'term_s1', accepted: true, prompt: { requestId: 'req_3', stages: ['input_accepted'] } } }
    }
    const driver = setupDriver(wiring({ cli, supervisorHandle: () => supervisor, settings: () => pluginSettings({ driverMode: 'act', driverActProjects: 'example' }) }))
    for (let i = 0; i < 4; i++) assert.deepEqual(await driver.passNow(), { ok: true })
    assert.deepEqual([sends, driver.view()?.sessions.map((s) => s.state)], [[], ['needs_commit']])
    assert.match(driver.view()?.noSender ?? '', /^1 message waits: there is no supervisor session/)
    supervisor = 'term_sup'
    await driver.passNow()
    await driver.passNow()
    driver.stop()
    assert.deepEqual(sends.map((a) => a.slice(0, 6)), [['terminal', 'send', '--environment', 'local', '--terminal', 'term_s1']])
    assert.equal(sends[0].includes('--from'), false)
    assert.equal(driver.view()?.noSender, undefined)
  })

  it('checks the live supervisor and worker on the hook listing in a complete pass', async t => {
    for (const change of ['unchanged', 'absent', 'ambiguous', 'another-turn', 'role', 'timeout', 'stalled-storage']) {
      const world = new FakeWorld()
      world.add([session('s1', { worktree: realWorktree() }), tree()], [session('sup'), tree()])
      let gate!: TerminalPrompts
      let now = 0
      const deadlines: string[] = []
      const observed: string[] = []
      const cli: DriverWiringDeps['cli'] = async (args, options) => {
        if (args[0] !== 'terminal' || args[1] !== 'send') return world.cli(args, options)
        if (change === 'absent') world.sessions.pop()
        if (change === 'ambiguous') world.sessions.push(session('other', { handle: 'term_sup' }))
        if (change === 'another-turn') world.sessions[0].message = 'Should I continue?'
        if (change === 'role') fs.writeFileSync(deps.paths().askSessionsPath, JSON.stringify(['term_s1']))
        if (change === 'timeout') now += 1600
        if (change === 'stalled-storage') {
          now += 1490
          t.mock.timers.enable({ apis: ['setTimeout'] })
          deps.readStored = async key => {
            if (key !== BRIEFING_LEDGER_KEY) return undefined
            deadlines.push('reading storage')
            return new Promise<never>(() => {})
          }
        }
        const hook = w.hooks.fire('agent.prompt.before', {
          terminalId: 'term_s1', agent: 'claude', inputKind: 'driving', prompt: args[args.indexOf('--text') + 1]
        })
        if (change === 'stalled-storage') {
          // The first 1490 ms elapsed in dispatch. Leave the injected clock frozen so
          // only the hook's own timer can deny the prompt while storage is stalled.
          const state = () => Promise.race([hook.then(r => r.kind), new Promise<string>(resolve => setImmediate(() => resolve('pending')))])
          try {
            await state()
            t.mock.timers.tick(9)
            deadlines.push(await state())
            t.mock.timers.tick(1)
            deadlines.push(await state())
            if (deadlines.at(-1) === 'pending') throw new Error('still waiting at the verification deadline')
          } finally {
            t.mock.timers.reset()
          }
        }
        const result = await hook
        observed.push(result.kind)
        if (result.kind === 'deny') throw new OrcaCliError('No input', 'denied_by_plugin')
        return { send: { handle: 'term_s1', accepted: true, prompt: { requestId: 'req_3', processIncarnation: 'inc-s1',
          provider: 'claude', observation: 'supported', stages: ['input_accepted', 'turn_started'] } } }
      }
      const w = await mountWorker({ default: orca => { gate = createTerminalPrompts(orca.hooks, cli, () => now) } },
        { host: mockHost(), hooks: ['terminal.send', 'agent.prompt.before'] })
      const deps = wiring({ cli, prompts: gate, settings: () => pluginSettings({ driverMode: 'act', driverActProjects: 'example' }) })
      const driver = setupDriver(deps)
      try {
        await driver.passNow()
        if (change === 'stalled-storage') assert.deepEqual(deadlines, ['reading storage', 'pending', 'deny'])
        assert.deepEqual(observed, [change === 'unchanged' ? 'continue' : 'deny'], change)
        if (change === 'timeout' || change === 'stalled-storage') assert.ok(driver.view()?.sessions.some(s => s.held?.includes('timed out')))
      } finally {
        driver.stop()
        await w.deactivate()
      }
    }
  })

  it('holds a terminal whose process changed, is a shell or is no longer bound to the worker', async () => {
    for (const change of [{ agentIdentity: undefined }, { agentIdentity: 'codex' }, { orphaned: true }, { ptyId: 'other-pty' }, { incarnationId: 'replacement' }, { leafId: 'other' }]) {
      const world = new FakeWorld()
      world.add([session('s1', { worktree: realWorktree() }), tree()])
      const sends: string[][] = []
      let lists = 0
      const cli: DriverWiringDeps['cli'] = async (args, options) => {
        if (args[1] === 'send') sends.push(args)
        const reply = await world.cli(args, options)
        if (args[0] === 'terminal' && args[1] === 'list' && ++lists > 1) Object.assign(reply.terminals[0], change)
        return reply
      }
      const driver = setupDriver(wiring({ cli, settings: () => pluginSettings({ driverMode: 'act', driverActProjects: 'example' }) }))
      await driver.passNow()
      driver.stop()
      assert.ok(lists > 1)
      assert.deepEqual(sends, [])
    }
  })

  it('judges by the default criteria the owner wrote, also after a reload, when the list lacks one that others need', async () => {
    const world = new FakeWorld()
    world.add([session('s1', { worktree: realWorktree() }), tree()])
    const deps = wiring({ cli: world.cli, settings: () => pluginSettings({ driverDefaultCriteria: 'committed,pr-open,review-clean' }) })
    for (let load = 0; load < 2; load++) {
      const driver = setupDriver(deps)
      await driver.passNow()
      driver.stop()
      const view = driver.view()
      assert.deepEqual(view?.sessions[0]?.criteria.map((c) => c.kind), ['committed', 'pushed', 'pr-open', 'review-clean'])
      assert.match(view?.settingsProblems?.join() ?? '', /"pushed" is missing/)
    }
  })

  it('asks Orca whose workers there are when a session is paused, and holds them', async () => {
    const world = new FakeWorld()
    world.add([session('c'), tree()], [session('w', { worktree: realWorktree() }), tree()])
    world.orchestration = () => ({ runs: [], workers: [{ terminal: 'term_w', coordinatedFrom: 'term_c' }] })
    const deps = wiring({ cli: world.cli })
    fs.writeFileSync(deps.paths().pausedPath, JSON.stringify({ projects: [], agents: ['term_c'] }))
    const driver = setupDriver(deps)
    await driver.passNow()
    driver.stop()
    assert.equal(driver.view()?.sessions.find((s) => s.key === 'local:w')?.state, 'paused')
  })

  it('judges the sessions of a pass with real git facts', async () => {
    const world = new FakeWorld()
    world.add([session('s1', { worktree: realWorktree() }), tree()])
    const deps = wiring({ cli: world.cli })
    const driver = setupDriver(deps)
    assert.deepEqual(await driver.passNow(), { ok: true })
    driver.stop()
    assert.deepEqual(driver.view()?.sessions.map((s) => [s.key, s.state]), [['local:s1', 'needs_commit']])
  })
})

describe('the worker', () => {
  const RULES = JSON.stringify({ schema: 1, projects: { example: { base: 'main', gates: [] } } })

  async function mount(settings: Record<string, string | boolean | number> = {}) {
    const paths = tempPaths()
    const world = new FakeWorld()
    world.add([session('s1', { worktree: realWorktree() }), tree()])
    const calls: string[][] = []
    const cli = async (args: string[]) => {
      calls.push(args)
      return world.cli(args).catch((err: unknown) => {
        if (args[0] === 'worktree' && args[1] === 'ps') throw err
        return {}
      })
    }
    const policyFile = path.join(paths.home, 'rules.json')
    const host = mockHost({ settings: { supervisorTerminal: '', clockEnabled: false, driverPolicyFile: policyFile, ...settings } })
    const w = await mountWorker(
      {
        default: (orca) =>
          activate(orca, { paths, cli, probeLock: async () => false, acquireLock: async () => null as any, releaseLock: () => {}, disableTimers: true }),
        deactivate
      },
      { host }
    )
    return { paths, world, calls, policyFile, host, w }
  }

  it('does not judge sessions before it knows whether there is a supervisor', async () => {
    const { paths, w } = await mount()
    await w.request('driver.passNow', {}).then(
      () => assert.fail('the pass must report that the roles are not known'),
      (err: Error) => assert.match(err.message, /role|supervisor/i)
    )
    const { sessionsDir } = driverPaths(paths.stateDir)
    assert.deepEqual(fs.existsSync(sessionsDir) ? fs.readdirSync(sessionsDir) : [], [])
    await w.deactivate()
  })

  it('has the work states in the snapshot at once and the view after a pass', async () => {
    const { w, calls } = await mount()
    const first = (await w.request('supervisor.refresh')) as any
    assert.deepEqual(first.workStateMachine, JSON.parse(JSON.stringify(workStateMachineView())))
    assert.equal(first.driver, undefined)
    const { snapshot } = (await w.request('driver.passNow', {})) as any
    assert.deepEqual([snapshot.driver.mode, snapshot.driver.sessions.map((s: any) => s.key)], ['observe', ['local:s1']])
    const cached = (await w.request('supervisor.snapshot')) as any
    assert.equal(cached.driver.lastPassAt, snapshot.driver.lastPassAt)
    assert.equal(calls.some((c) => c[1] === 'send' || c[1] === 'launch'), false)
    await w.deactivate()
  })

  it('uses the default for a setting it cannot use, and says so', async () => {
    const { w } = await mount({ driverMode: 'ACT', driverIntervalSeconds: 90.5, driverMaxNudgesPerDay: 500, driverActProjects: 7, driverRunGates: 'yes' })
    await w.request('supervisor.refresh')
    const { driver } = ((await w.request('driver.passNow', {})) as any).snapshot
    assert.deepEqual([driver.mode, driver.intervalSeconds, driver.actProjects], ['observe', 120, []])
    for (const key of ['driverMode', 'driverIntervalSeconds', 'driverMaxNudgesPerDay', 'driverActProjects', 'driverRunGates']) {
      assert.equal(driver.settingsProblems.filter((p: string) => p.startsWith(`${key}: `)).length, 1, key)
    }
    await w.deactivate()
  })

  it('stores a mode it knows and refuses any other', async () => {
    const { host, w } = await mount()
    await w.request('supervisor.refresh')
    await w.request('driver.passNow', {})
    const { snapshot } = (await w.request('driver.setMode', { mode: 'act' })) as any
    assert.equal(snapshot.driver.mode, 'act')
    const saved = host.callsOf('settings.set') as unknown[]
    assert.ok(JSON.stringify(saved).includes('driverMode'))
    for (const input of [{ mode: 'go' }, {}, null, []]) await assert.rejects(w.request('driver.setMode', input as any))
    await w.deactivate()
  })

  it('approves the rules it showed, and turns a refusal into a failed request', async () => {
    const { policyFile, w } = await mount()
    fs.writeFileSync(policyFile, RULES)
    await w.request('supervisor.refresh')
    const shown = ((await w.request('driver.passNow', {})) as any).snapshot.driver.gates
    assert.deepEqual([shown.approved, shown.sha256], [false, policySha256(RULES)])
    await assert.rejects(w.request('driver.approvePolicy', { sha256: 'f'.repeat(64) }))
    const { snapshot } = (await w.request('driver.approvePolicy', { sha256: shown.sha256 })) as any
    assert.equal(snapshot.driver.gates.approved, true)
    await w.deactivate()
  })

  it('refuses criteria and acceptance for a session it does not know', async () => {
    const { w } = await mount()
    await w.request('supervisor.refresh')
    await assert.rejects(w.request('driver.setCriteria', { key: 'local:none', criteria: ['committed'] }))
    await assert.rejects(w.request('driver.accept', { key: 7 }))
    await assert.rejects(w.request('driver.clearHold', { key: 'local:none', hold: 'cap' }))
    await assert.rejects(w.request('driver.acknowledgeMerge', { key: 'local:none', workKey: 'w', workRev: 0, tip: 'a' }), /not known/)
    await w.deactivate()
  })

  it('takes the requests as the panel sends them, and shows the work as it is now after a refusal', async () => {
    const { paths, w } = await mount()
    await w.request('supervisor.refresh')
    const row = ((await w.request('driver.passNow', {})) as any).snapshot.driver.sessions[0]
    const work = { key: row.key, workKey: row.workKey, workRev: row.workRev }
    const { snapshot } = (await w.request('driver.setCriteria', { ...work, criteria: ['file-exists', 'owner-accepted'], files: ['new.txt'] })) as any
    const [after] = snapshot.driver.sessions
    assert.deepEqual([after.workRev, after.files], [1, ['new.txt']])
    await assert.rejects(w.request('driver.accept', { ...work, tip: row.tip }), /changed since/)
    await assert.rejects(w.request('driver.clearHold', { ...work, workRev: 1, hold: 'cap' }), /no longer held/)
    await w.request('driver.accept', { ...work, workRev: 1, tip: row.tip })
    await w.request('driver.setMode', { mode: 'off' })
    const owner = readJournalTail(driverPaths(paths.stateDir), 20).filter((e) => e.event === 'owner')
    assert.equal(owner.length, 3)
    await w.deactivate()
  })
})

describe('the mail of news to the supervisor', () => {
  const mail = { subject: 'Driver news: 1 item needs attention', body: '- s1: blocked.' }
  it('is a dispatch from the supervisor to itself, with the text on stdin', async () => {
    const calls: Array<{ args: readonly string[]; stdin?: string }> = []
    const cli = async (args: readonly string[], options?: { stdin?: string }) => {
      calls.push({ args, stdin: options?.stdin })
      return { requestId: 'msg_9' }
    }
    const res = await sendDriverNews({ cli: cli as never, supervisorHandle: () => 'term_sup' }, mail)
    assert.deepEqual(res, { result: 'sent', requestId: 'msg_9' })
    assert.deepEqual(calls, [{ args: ['orchestration', 'send', '--environment', 'local', '--from', 'term_sup', '--to', 'term_sup', '--type', 'dispatch', '--subject', mail.subject, '--body-file', '-'], stdin: mail.body }])
  })
  it('fails at once with no supervisor to send as, and is unknown after anything that leaves the delivery open', async () => {
    const none = await sendDriverNews({ cli: (async () => ({})) as never, supervisorHandle: () => null }, mail)
    assert.equal(none.result, 'failed')
    const refused = await sendDriverNews({ cli: (async () => { throw new OrcaCliError('No such terminal', 'not_found') }) as never, supervisorHandle: () => 'term_sup' }, mail)
    const open = await sendDriverNews({ cli: (async () => { throw new OrcaCliError('socket hang up', 'ECONNRESET') }) as never, supervisorHandle: () => 'term_sup' }, mail)
    assert.deepEqual([refused.result, open.result], ['failed', 'unknown'])
  })
  it('fails, with the cli never called, when the supervisor handle cannot be read', async () => {
    let calls = 0
    const res = await sendDriverNews({ cli: (async () => void calls++) as never, supervisorHandle: () => { throw new Error('lookup failed') } }, mail)
    assert.deepEqual([res.result, calls], ['failed', 0])
  })
})
