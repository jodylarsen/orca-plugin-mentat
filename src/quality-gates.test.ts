import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import { DIFF_GUARDS_VERSION } from './diff-guards'
import { recordProblem } from './driver-store'
import type { GateDef, GateReceipt, GatesFact, ProjectPolicy, SessionIdentity } from './driver-types'
import {
  BROKEN_GATE_RETRY_MS,
  DEFAULT_GATE_TIMEOUT_SECONDS,
  DIFF_GUARDS_COMMAND,
  MAX_GATES_PER_PROJECT,
  MAX_GATE_TIMEOUT_SECONDS,
  dueAdvisoryGates,
  gateCommandHash,
  gatesView,
  missingGateKinds,
  parsePolicy,
  planGates,
  policySha256,
  projectPolicy
} from './quality-gates'
import { initialRecord, withReceipts } from './session-driver'

const TIP = 'a'.repeat(40)
const OTHER_TIP = 'b'.repeat(40)
const BASE = 'c'.repeat(40)
const OTHER_BASE = 'd'.repeat(40)

const gate = (over: Partial<GateDef> = {}): GateDef => ({
  id: 'lint',
  kind: 'lint',
  argv: ['linter', '--strict'],
  cwd: '.',
  timeoutSeconds: 60,
  required: true,
  ...over
})
const policy = (...gates: GateDef[]): ProjectPolicy => ({ base: 'main', gates })
const receipt = (g: GateDef, over: Partial<GateReceipt> = {}): GateReceipt => ({
  gateId: g.id,
  kind: g.kind,
  tip: TIP,
  commandHash: gateCommandHash(g),
  exit: 0,
  timedOut: false,
  passed: true,
  durationMs: 5,
  logPath: '/logs/x.log',
  logTail: '',
  at: 100,
  ...over
})
const failed = (g: GateDef, over: Partial<GateReceipt> = {}): GateReceipt => receipt(g, { exit: 1, passed: false, logTail: 'boom', ...over })

/** A rules file with one project, `example`, holding one gate with `over` applied. */
const fileWithGate = (over: Record<string, unknown>): string =>
  JSON.stringify({ schema: 1, projects: { example: { gates: [{ id: 'lint', kind: 'lint', argv: ['linter'], ...over }] } } })
const fileWithProject = (project: unknown, slug = 'example'): string => JSON.stringify({ schema: 1, projects: { [slug]: project } })

describe('parsePolicy', () => {
  it('reads a valid file', () => {
    const example: ProjectPolicy = {
      base: 'main',
      criteria: ['committed', 'gates-pass'],
      gates: [gate({ cwd: 'crates/core' }), gate({ id: 'guards', kind: 'guard', argv: [DIFF_GUARDS_COMMAND], required: false })]
    }
    assert.deepEqual(parsePolicy(fileWithProject(example)), { config: { projects: { example } }, problems: [] })
  })

  it('fills in the defaults', () => {
    assert.deepEqual(parsePolicy(fileWithGate({})).config.projects.example, {
      base: '',
      gates: [{ id: 'lint', kind: 'lint', argv: ['linter'], cwd: '.', timeoutSeconds: DEFAULT_GATE_TIMEOUT_SECONDS, required: true }]
    })
  })

  it('accepts the longest timeout', () => {
    assert.deepEqual(parsePolicy(fileWithGate({ timeoutSeconds: MAX_GATE_TIMEOUT_SECONDS })).problems, [])
  })

  const gateProblems: Array<[string, Record<string, unknown>, RegExp]> = [
    ['an unknown key', { shell: true }, /unknown key "shell"/],
    ['a bad ID', { id: 'a b' }, /id/],
    ['an ID over 40 characters', { id: 'x'.repeat(41) }, /id/],
    ['a missing ID', { id: undefined }, /id/],
    ['an unknown kind', { kind: 'magic' }, /kind/],
    ['an argv that is a string', { argv: 'linter --all' }, /argv/],
    ['an empty argv', { argv: [] }, /argv/],
    ['an empty command', { argv: [''] }, /argv/],
    ['an argv entry that is not a string', { argv: ['linter', 3] }, /argv/],
    ['an argv entry with NUL', { argv: ['linter', 'a\0b'] }, /argv/],
    ['an absolute cwd', { cwd: '/tmp' }, /cwd/],
    ['a drive cwd', { cwd: 'C:/tmp' }, /cwd/],
    ['a cwd that climbs', { cwd: 'a/../../b' }, /cwd/],
    ['a cwd with a backslash', { cwd: 'a\\b' }, /cwd/],
    ['a cwd that is not a string', { cwd: 1 }, /cwd/],
    ['a timeout of 0', { timeoutSeconds: 0 }, /timeoutSeconds/],
    ['a timeout over the maximum', { timeoutSeconds: MAX_GATE_TIMEOUT_SECONDS + 1 }, /timeoutSeconds/],
    ['a timeout that is a string', { timeoutSeconds: '60' }, /timeoutSeconds/],
    ['a required flag that is not a boolean', { required: 'no' }, /required/],
    ['the built-in guard with another kind', { argv: [DIFF_GUARDS_COMMAND] }, /guard/],
    ['the built-in guard with arguments', { kind: 'guard', argv: [DIFF_GUARDS_COMMAND, '-x'] }, /argument/]
  ]
  for (const [name, over, message] of gateProblems) {
    it(`reports ${name} and yields an empty config`, () => {
      const { config, problems } = parsePolicy(fileWithGate(over))
      assert.deepEqual(config, { projects: {} })
      assert.equal(problems.length, 1, problems.join('; '))
      assert.match(problems[0], /example/)
      assert.match(problems[0], message)
      if (!('id' in over)) assert.match(problems[0], /"lint"/)
    })
  }

  const fileProblems: Array<[string, string, RegExp]> = [
    ['text that is not JSON', '{', /JSON/],
    ['an empty file', '', /JSON/],
    ['a file that is a list', '[]', /object/],
    ['a file that is null', 'null', /object/],
    ['another schema', '{"schema":2,"projects":{}}', /schema/],
    ['no schema', '{"projects":{}}', /schema/],
    ['no projects', '{"schema":1}', /projects/],
    ['an unknown top-level key', '{"schema":1,"projects":{},"extra":1}', /unknown key "extra"/],
    ['an upper-case slug', fileWithProject({ gates: [] }, 'Example'), /"Example"/],
    ['a slug over 80 characters', fileWithProject({ gates: [] }, 'x'.repeat(81)), /slug/],
    ['a project that is not an object', fileWithProject(3), /example/],
    ['an unknown project key', fileWithProject({ gates: [], gate: [] }), /unknown key "gate"/],
    ['a base that is not a string', fileWithProject({ base: 1 }), /base/],
    ['a base git would read as an option', fileWithProject({ base: '--all' }), /base/],
    ['an unknown criterion', fileWithProject({ criteria: ['committed', 'vibes'] }), /vibes/],
    ['a repo without an owner', fileWithProject({ repo: 'name' }), /repo/],
    ['a repo with three parts', fileWithProject({ repo: 'a/b/c' }), /repo/],
    ['a repo with a ".." segment', fileWithProject({ repo: '../name' }), /repo/],
    ['a repo that is a URL', fileWithProject({ repo: 'https://example.com/a/b' }), /repo/],
    ['a repo that is not a string', fileWithProject({ repo: 1 }), /repo/],
    ['a host that is a URL', fileWithProject({ host: 'https://example.com' }), /host/],
    ['a host with a user', fileWithProject({ host: 'user@example.com' }), /host/],
    ['a host with a path', fileWithProject({ host: 'example.com/x' }), /host/],
    ['a host with an empty label', fileWithProject({ host: 'example..com' }), /host/],
    ['a host with a bad port', fileWithProject({ host: 'example.com:99999' }), /host/],
    ['an empty host', fileWithProject({ host: '' }), /host/],
    ['criteria that are not a list', fileWithProject({ criteria: 'committed' }), /criteria/],
    ['an empty criteria list', fileWithProject({ criteria: [] }), /criteria/],
    ['gates that are not a list', fileWithProject({ gates: {} }), /gates/],
    ['a gate that is not an object', fileWithProject({ gates: ['lint'] }), /gate 1/],
    ['duplicate IDs', fileWithProject({ gates: [gate(), gate()] }), /"lint".*more than once/],
    ['IDs that differ only in case', fileWithProject({ gates: [gate(), gate({ id: 'LINT' })] }), /more than once/]
  ]
  for (const [name, text, message] of fileProblems) {
    it(`reports ${name} and yields an empty config`, () => {
      const { config, problems } = parsePolicy(text)
      assert.deepEqual(config, { projects: {} })
      assert.equal(problems.length, 1, problems.join('; '))
      assert.match(problems[0], message)
    })
  }

  describe('rules that can hold', () => {
    const optional = gate({ required: false })
    const manyGates = (count: number): GateDef[] => Array.from({ length: count }, (_, i) => gate({ id: `g${i}` }))
    const files = (...paths: unknown[]): Record<string, unknown> => ({ criteria: ['file-exists'], files: paths })
    const refused: Array<[string, Record<string, unknown>, RegExp]> = [
      ['required gates that no criterion waits for', { criteria: ['committed'], gates: [gate()] }, /gates-pass.*gatesWaived/],
      ['the same with a waiver that says false', { criteria: ['committed'], gates: [gate()], gatesWaived: false }, /gates-pass/],
      ['gates-pass without a gate', { criteria: ['gates-pass'] }, /no required gate/],
      ['gates-pass with advisory gates only', { criteria: ['gates-pass'], gates: [optional] }, /no required gate/],
      ['gates-pass without a required gate, waived', { criteria: ['gates-pass'], gates: [optional], gatesWaived: true }, /no required gate/],
      ['a waiver that is not a boolean', { gatesWaived: 'yes' }, /gatesWaived/],
      ['file-exists without files', { criteria: ['file-exists'] }, /file-exists.*files/],
      ['file-exists with an empty list', files(), /files/],
      ['files without file-exists', { criteria: ['committed'], files: ['out/report.md'] }, /file-exists/],
      ['a pull request without a push', { criteria: ['committed', 'pr-open', 'ci-green'] }, /"pushed" is missing.*pr-open, ci-green/],
      ['a merge without a commit', { criteria: ['merged-to-base'] }, /"committed" is missing/],
      ['files without criteria', { files: ['out/report.md'] }, /file-exists/],
      ['files that are not a list', { criteria: ['file-exists'], files: 'out/report.md' }, /files/],
      ['more than 20 files', files(...Array.from({ length: 21 }, (_, i) => `f${i}`)), /at most 20/],
      ['more than 20 gates', { gates: manyGates(21) }, /at most 20/]
    ]
    for (const [name, project, message] of refused) {
      it(`reports ${name}`, () => {
        const { config, problems } = parsePolicy(fileWithProject(project))
        assert.deepEqual(config, { projects: {} })
        assert.equal(problems.length, 1, problems.join('; '))
        assert.match(problems[0], message)
        assert.match(problems[0], /"example"/)
      })
    }

    const badPaths: unknown[] = ['', '/etc/x', '../x', 'a/../b', 'a/..', '..', '.', './a', 'a//b', 'a/', 'a\\b', 'C:/x', 'c:x', 'a\0b', 'a\u202eb', 'x'.repeat(201), 3, null]
    for (const bad of badPaths) {
      it(`reports the path ${JSON.stringify(bad).slice(0, 30)}`, () => {
        const { problems } = parsePolicy(fileWithProject(files('ok.md', bad)))
        assert.equal(problems.length, 1, problems.join('; '))
        assert.match(problems[0], /files/)
      })
    }

    const accepted: Array<[string, Record<string, unknown>]> = [
      ['required gates with gates-pass', { criteria: ['committed', 'gates-pass'], gates: [gate()] }],
      ['required gates left out on purpose', { criteria: ['committed'], gates: [gate()], gatesWaived: true }],
      ['advisory gates without gates-pass', { criteria: ['committed'], gates: [optional] }],
      ['required gates without criteria of its own', { gates: [gate()] }],
      ['files at the limits', files('x'.repeat(200), ...Array.from({ length: 19 }, (_, i) => `docs/f ${i}..md`))],
      ['20 gates', { gates: manyGates(20) }]
    ]
    for (const [name, project] of accepted) {
      it(`accepts ${name}`, () => {
        const { config, problems } = parsePolicy(fileWithProject(project))
        assert.deepEqual(problems, [])
        assert.deepEqual(config.projects.example, { base: '', gates: [], ...project })
      })
    }

    for (const base of ['HEAD', 'origin/HEAD', 'head', 'origin/Head', '@', 'origin/@']) {
      it(`refuses ${base} as a base, which names no branch, and says what to write`, () => {
        const { config, problems } = parsePolicy(fileWithProject({ base }))
        assert.deepEqual([config.projects, problems.length], [{}, 1])
        assert.match(problems[0], /example.*base must be the name of a branch, not HEAD; name the branch, or leave the base out for the default branch/)
      })
    }

    it('takes a branch whose name only has HEAD or @ in it', () => {
      for (const base of ['headline', 'release/head', 'v1@2']) assert.deepEqual(parsePolicy(fileWithProject({ base })).problems, [])
    })

    it('names a bad gate, not a missing one, when the only required gate has a problem', () => {
      const { problems } = parsePolicy(fileWithProject({ criteria: ['gates-pass'], gates: [gate({ id: 'a b' })] }))
      assert.equal(problems.length, 1, problems.join('; '))
      assert.match(problems[0], /id must/)
    })

    it('keeps the receipts of the largest project inside what a record may hold', () => {
      const gates = manyGates(MAX_GATES_PER_PROJECT)
      const COMMAND_VERSIONS = 5
      const receipts = [TIP, OTHER_TIP, BASE].flatMap((tip, t) =>
        Array.from({ length: COMMAND_VERSIONS }, (_, v) => gates.map((g) => receipt(g, { tip, commandHash: `h${v}`, at: t * 100 + v }))).flat()
      )
      const identity: SessionIdentity = { key: 'local:s1', host: 'local', sessionId: 's1', kind: 'terminal', project: 'example', worktreePath: '/work/repo' }
      const record = withReceipts(initialRecord(identity, 1), receipts)
      assert.equal(recordProblem(record), null)
      for (const g of gates) assert.ok(record.receipts.some((r) => r.gateId === g.id && r.tip === BASE), 'the newest tip keeps every gate')
    })
  })

  it('reads the repository pin, with the host in lower case', () => {
    const { config, problems } = parsePolicy(fileWithProject({ repo: 'Owner/repo.js', host: 'Git.Example.com:3000' }))
    assert.deepEqual(problems, [])
    assert.deepEqual(config.projects.example, { base: '', repo: 'Owner/repo.js', host: 'git.example.com:3000', gates: [] })
  })

  it('keeps projects named like built-in properties apart from those properties', () => {
    // Written as text: `__proto__` in an object literal would set the prototype instead.
    const { config, problems } = parsePolicy('{"schema":1,"projects":{"constructor":{"base":"one"},"__proto__":{"base":"two"}}}')
    assert.deepEqual(problems, [])
    assert.deepEqual(Object.keys(config.projects).sort(), ['__proto__', 'constructor'])
    assert.equal(Object.getPrototypeOf(config.projects), Object.prototype)
    assert.equal(projectPolicy(config, 'constructor')?.base, 'one')
    assert.equal(projectPolicy(config, '__proto__')?.base, 'two')
    assert.equal(Object.hasOwn(config.projects, 'toString'), false)
    for (const slug of ['toString', 'valueOf', 'example']) assert.equal(projectPolicy(config, slug), null, slug)
    const none = parsePolicy('{"schema":1,"projects":{}}').config
    for (const slug of ['constructor', '__proto__']) assert.equal(projectPolicy(none, slug), null, slug)
  })

  it('reports a gate key named __proto__ as unknown', () => {
    const { problems } = parsePolicy('{"schema":1,"projects":{"example":{"gates":[{"id":"a","kind":"lint","argv":["x"],"__proto__":{"required":false}}]}}}')
    assert.match(problems.join(), /unknown key "__proto__"/)
  })

  it('drops the valid projects too and names every problem', () => {
    const text = JSON.stringify({ schema: 1, projects: { good: { gates: [gate()] }, bad: { gates: [gate({ cwd: '..', timeoutSeconds: -1 })] } } })
    const { config, problems } = parsePolicy(text)
    assert.deepEqual(config, { projects: {} })
    assert.equal(problems.length, 2)
  })
})

describe('hashes', () => {
  it('hashes the exact text', () => {
    assert.equal(policySha256('{}'), createHash('sha256').update('{}').digest('hex'))
    assert.notEqual(policySha256('{}'), policySha256('{}\n'))
  })

  it('changes with the command and the folder, not with the timeout', () => {
    const base = gateCommandHash(gate())
    assert.notEqual(gateCommandHash(gate({ argv: ['linter --strict'] })), base)
    assert.notEqual(gateCommandHash(gate({ cwd: 'sub' })), base)
    assert.equal(gateCommandHash(gate({ timeoutSeconds: 61 })), base)
  })

  it('covers the merge base and the version of the guards for the diff guards only', () => {
    const guards = gate({ id: 'guards', kind: 'guard', argv: [DIFF_GUARDS_COMMAND] })
    const hash = gateCommandHash(guards, BASE)
    assert.equal(gateCommandHash(guards, BASE), hash)
    assert.notEqual(gateCommandHash(guards, OTHER_BASE), hash)
    assert.notEqual(gateCommandHash(guards), hash)
    assert.notEqual(gateCommandHash(guards, BASE, { guardsVersion: DIFF_GUARDS_VERSION + 1 }), hash)
    assert.equal(gateCommandHash(gate(), BASE), gateCommandHash(gate()))
  })
})

describe('the gates of the project in a result of the diff guards', () => {
  const guards = gate({ id: 'guards', kind: 'guard', argv: [DIFF_GUARDS_COMMAND] })
  const unit = gate({ id: 'unit', argv: ['npm', 'test'] })
  const hash = (...projectGates: GateDef[]): string => gateCommandHash(guards, BASE, { projectGates })

  it('are covered by their name, command and folder, whatever their order', () => {
    const now = hash(gate(), unit, guards)
    assert.equal(hash(guards, unit, gate()), now)
    assert.equal(hash(gate({ timeoutSeconds: 61, required: false }), unit), now)
    for (const other of [[gate()], [gate(), { ...unit, id: 'other' }], [gate(), { ...unit, argv: ['npm', 'run', 'x'] }], [gate(), { ...unit, cwd: 'web' }]]) assert.notEqual(hash(...other), now)
    assert.equal(gateCommandHash(unit, BASE, { projectGates: [gate()] }), gateCommandHash(unit), 'of no other gate')
  })

  for (const required of [true, false]) {
    it(`make ${required ? 'required' : 'advisory'} guards due again when they change`, () => {
      const own = { ...guards, required }
      const receipt: GateReceipt = { gateId: 'guards', kind: 'guard', tip: TIP, commandHash: gateCommandHash(own, BASE, { projectGates: [own, unit] }), mergeBase: BASE, exit: 0, timedOut: false, passed: true, durationMs: 1, logPath: '', logTail: '', at: 1 }
      const due = (...gates: GateDef[]): string[] =>
        required
          ? planGates({ policy: policy(...gates), approved: true, tip: TIP, mergeBase: BASE, receipts: [receipt], running: false }).due
          : dueAdvisoryGates(policy(...gates), TIP, [receipt], { mergeBase: BASE })
      assert.deepEqual(due(own, { ...unit, required: false }).filter((id) => id === 'guards'), [])
      assert.deepEqual(due(own, { ...unit, required: false, argv: ['npm', 'run', 'x'] }).filter((id) => id === 'guards'), ['guards'])
    })
  }
})

describe('missingGateKinds', () => {
  it('names all three for a project without gates', () => {
    assert.deepEqual(missingGateKinds(policy()), ['lint', 'test', 'static-analysis'])
  })
  for (const kind of ['typecheck', 'static-analysis'] as const) {
    it(`accepts ${kind} as the static check`, () => {
      assert.deepEqual(missingGateKinds(policy(gate(), gate({ id: 't', kind: 'test' }), gate({ id: 's', kind }))), [])
    })
  }
})

describe('planGates', () => {
  const lint = gate()
  const test = gate({ id: 'test', kind: 'test', argv: ['tester'] })
  const guards = gate({ id: 'guards', kind: 'guard', argv: [DIFF_GUARDS_COMMAND], required: false })
  const p = policy(lint, test, guards)
  const plan = (receipts: GateReceipt[], over: Partial<Parameters<typeof planGates>[0]> = {}): ReturnType<typeof planGates> =>
    planGates({ policy: p, approved: true, tip: TIP, mergeBase: BASE, receipts, running: false, ...over })
  const ofGuards = (over: Partial<GateReceipt> = {}): GateReceipt => failed(guards, { commandHash: gateCommandHash(guards, BASE, { projectGates: p.gates }), mergeBase: BASE, ...over })
  const empty = { configured: true, approved: true, tip: TIP, due: [], failing: [], advisoryFailing: [], running: false }

  it('is not configured without a policy or without a required gate', () => {
    assert.deepEqual(plan([], { policy: null }), { ...empty, configured: false })
    assert.equal(plan([], { policy: policy(guards) }).configured, false)
  })
  it('plans nothing while the rules are not approved', () => {
    assert.deepEqual(plan([failed(lint), ofGuards()], { approved: false }), { ...empty, approved: false })
  })
  it('lists required gates with no receipt as due', () => {
    assert.deepEqual(plan([receipt(lint)]), { ...empty, due: ['test'] })
  })
  it('has nothing left when every required gate passed', () => {
    assert.deepEqual(plan([receipt(lint), receipt(test)]), empty)
  })
  it('reports failing required and advisory gates', () => {
    const got = plan([failed(lint), receipt(test), ofGuards()])
    assert.deepEqual(got.failing, [{ id: 'lint', kind: 'lint', exit: 1, timedOut: false, logTail: 'boom' }])
    assert.deepEqual(got.advisoryFailing, ['guards'])
    assert.deepEqual(got.due, [])
  })
  it('ignores a receipt for another tip or an old command', () => {
    const old = gate({ argv: ['linter'] })
    assert.deepEqual(plan([receipt(lint, { tip: OTHER_TIP }), receipt(old), receipt(test)]).due, ['lint'])
  })
  it('uses the newest receipt, whatever the order', () => {
    const older = failed(lint, { at: 1 })
    const newer = receipt(lint, { at: 2 })
    assert.deepEqual(plan([newer, older, receipt(test)]).failing, [])
    assert.equal(plan([receipt(lint, { at: 1 }), failed(lint, { at: 2 }), receipt(test)]).failing.length, 1)
  })
  it('passes running through', () => {
    assert.equal(plan([], { running: true }).running, true)
  })
  it('lists advisory gates that have not run on the tip', () => {
    assert.deepEqual(dueAdvisoryGates(p, TIP, [receipt(lint)], { mergeBase: BASE }), ['guards'])
    assert.deepEqual(dueAdvisoryGates(p, TIP, [ofGuards()], { mergeBase: BASE }), [])
    assert.deepEqual(dueAdvisoryGates(p, OTHER_TIP, [ofGuards()], { mergeBase: BASE }), ['guards'])
    assert.deepEqual(dueAdvisoryGates(null, TIP, []), [])
  })

  describe('a diff-guard receipt is for one diff', () => {
    const guarded = policy({ ...guards, required: true })
    const passing = ofGuards({ exit: 0, passed: true, commandHash: gateCommandHash(guards, BASE, { projectGates: guarded.gates }) })
    const due = (receipts: GateReceipt[], mergeBase?: string | null): string[] => plan(receipts, { policy: guarded, mergeBase }).due
    it('counts for the merge base it was taken from', () => {
      assert.deepEqual(due([passing], BASE), [])
    })
    const unusable: Array<[string, GateReceipt, string | null | undefined]> = [
      ['another merge base', passing, OTHER_BASE],
      ['no merge base known', passing, undefined],
      ['a merge base that could not be read', passing, null],
      ['an empty merge base', passing, ''],
      ['a receipt that names no merge base', { ...passing, mergeBase: undefined }, BASE],
      ['a receipt that names another merge base than its hash', { ...passing, mergeBase: OTHER_BASE }, BASE],
      ['a receipt from a run without a merge base', ofGuards({ commandHash: gateCommandHash(guards), mergeBase: undefined }), undefined],
      ['another version of the guards', { ...passing, commandHash: gateCommandHash(guards, BASE, { guardsVersion: DIFF_GUARDS_VERSION + 1 }) }, BASE]
    ]
    for (const [name, r, mergeBase] of unusable) {
      it(`is due with ${name}`, () => {
        assert.deepEqual(due([r], mergeBase), ['guards'])
        assert.deepEqual(dueAdvisoryGates(p, TIP, [r], { mergeBase }), ['guards'])
      })
    }
    it('says that a run cannot settle the guards without a merge base', () => {
      const both = policy(lint, { ...guards, required: true })
      const got = plan([], { policy: both, mergeBase: null })
      assert.deepEqual([got.due, got.noMergeBase], [['lint', 'guards'], ['guards']])
      assert.equal(Object.hasOwn(plan([], { policy: both }), 'noMergeBase'), false)
    })
    it('is due for the advisory gates of a caller that passes no merge base', () => {
      assert.deepEqual(dueAdvisoryGates(p, TIP, [passing]), ['guards'])
    })
    it('does not tie the receipt of a command to the merge base', () => {
      assert.deepEqual(plan([receipt(lint), receipt(test)], { mergeBase: OTHER_BASE }).due, [])
    })
  })

  describe('a gate that could not be run', () => {
    const LATER = 10_000_000
    const broken = failed(lint, { exit: null, logTail: 'command not found: linter', at: LATER })
    const red = failed(test, { at: LATER })
    const at = (receipts: GateReceipt[], now?: number): Pick<GatesFact, 'due' | 'retryDue'> & { failing: string[] } => {
      const { due, retryDue, failing } = plan(receipts, { now })
      return { due, ...(retryDue ? { retryDue } : {}), failing: failing.map((f) => f.id) }
    }

    it('is failing until its wait is over, then due for a retry, apart from the gate that failed', () => {
      assert.deepEqual(at([broken, red], LATER), { due: [], failing: ['lint', 'test'] })
      assert.deepEqual(at([broken, red], LATER + BROKEN_GATE_RETRY_MS - 1), { due: [], failing: ['lint', 'test'] })
      assert.deepEqual(at([broken, red], LATER + BROKEN_GATE_RETRY_MS), { due: ['lint'], retryDue: ['lint'], failing: ['test'] })
    })
    it('waits again after a retry that could not be run either', () => {
      const now = LATER + BROKEN_GATE_RETRY_MS
      assert.deepEqual(at([broken, red, { ...broken, at: now }], now + 1), { due: [], failing: ['lint', 'test'] })
    })
    it('is settled by a retry that ran', () => {
      const now = LATER + BROKEN_GATE_RETRY_MS
      assert.deepEqual(at([broken, red, receipt(lint, { at: now })], now), { due: [], failing: ['test'] })
    })
    it('does not fall back on an older receipt once the wait is over', () => {
      assert.deepEqual(at([receipt(lint, { at: 1 }), broken, red], LATER + BROKEN_GATE_RETRY_MS).retryDue, ['lint'])
    })
    it('is told apart from a gate that never ran, which is only due', () => {
      const got = at([broken], LATER + BROKEN_GATE_RETRY_MS)
      assert.deepEqual(got, { due: ['lint', 'test'], retryDue: ['lint'], failing: [] })
    })
    it('never retries a gate that ran to an end or to its time limit', () => {
      const timedOut = failed(lint, { exit: null, timedOut: true, at: LATER })
      assert.deepEqual(at([timedOut, red], LATER * 10), { due: [], failing: ['lint', 'test'] })
    })
    it('is not retried without the time, as before', () => {
      assert.deepEqual(at([broken, red]), { due: [], failing: ['lint', 'test'] })
    })
    it('is retried on the same schedule when it is advisory', () => {
      const advisory = policy({ ...lint, required: false })
      assert.deepEqual(dueAdvisoryGates(advisory, TIP, [broken], { now: LATER + 1 }), [])
      assert.deepEqual(dueAdvisoryGates(advisory, TIP, [broken], { now: LATER + BROKEN_GATE_RETRY_MS }), ['lint'])
    })
  })

  const contradictions: Array<[string, Partial<GateReceipt>]> = [
    ['a non-zero exit', { exit: 1 }],
    ['no exit', { exit: null }],
    ['a timeout', { timedOut: true }],
    ['a non-zero exit and a timeout', { exit: 1, timedOut: true }]
  ]
  for (const [name, over] of contradictions) {
    it(`does not use a receipt that says passed with ${name}`, () => {
      const got = plan([receipt(lint, over), receipt(test)])
      assert.deepEqual([got.due, got.failing], [['lint'], []])
      // Nor does an older pass count when the newest answer cannot be trusted.
      assert.deepEqual(plan([receipt(lint, { at: 1 }), receipt(lint, { ...over, at: 2 }), receipt(test)]).due, ['lint'])
    })
  }
})

describe('gatesView', () => {
  const file = '/config/driver-projects.json'
  const text = fileWithGate({ argv: ['linter', 'a b', 'say "hi"', "it's", '', '--x'] })

  it('reports a missing file as not found, without a problem', () => {
    assert.deepEqual(gatesView({ file, text: null, approvedSha256: '' }), { file, found: false, sha256: '', approved: false, problems: [], projects: [] })
  })
  it('shows every gate with its command quoted for reading', () => {
    const view = gatesView({ file, text, approvedSha256: '' })
    assert.equal(view.approved, false)
    assert.equal(view.sha256, policySha256(text))
    assert.deepEqual(view.projects, [
      {
        project: 'example',
        base: '',
        gates: [{ id: 'lint', kind: 'lint', command: 'linter "a b" "say \\"hi\\"" "it\'s" "" --x', cwd: '.', timeoutSeconds: DEFAULT_GATE_TIMEOUT_SECONDS, required: true }],
        missingKinds: ['test', 'static-analysis']
      }
    ])
  })
  it('shows the repository pin of a project that has one', () => {
    const [view] = gatesView({ file, text: fileWithProject({ repo: 'owner/repo', host: 'git.example.com' }), approvedSha256: '' }).projects
    assert.deepEqual([view.repo, view.host], ['owner/repo', 'git.example.com'])
    const [withPort] = gatesView({ file, text: fileWithProject({ repo: 'owner/repo', host: 'git.example.com:3000' }), approvedSha256: '' }).projects
    assert.equal(withPort.host, 'git.example.com (its port 3000 is not compared)', 'the owner reads it before approving')
    const [plain] = gatesView({ file, text, approvedSha256: '' }).projects
    assert.deepEqual([Object.hasOwn(plain, 'repo'), Object.hasOwn(plain, 'host')], [false, false])
  })
  it('shows the files and the waiver of a project that has them', () => {
    const project = { criteria: ['committed', 'file-exists'], files: ['docs/report.md', 'r\u0435port.md'], gatesWaived: true, gates: [gate()] }
    const [view] = gatesView({ file, text: fileWithProject(project), approvedSha256: '' }).projects
    assert.deepEqual([view.files, view.gatesWaived], [['docs/report.md', '"r\\u0435port.md"'], true])
    const [plain] = gatesView({ file, text, approvedSha256: '' }).projects
    assert.deepEqual([Object.hasOwn(plain, 'files'), Object.hasOwn(plain, 'gatesWaived')], [false, false])
  })
  it('makes invisible characters in a command visible', () => {
    const view = gatesView({ file, text: fileWithGate({ argv: ['run', 'a\u202eb'] }), approvedSha256: '' })
    assert.equal(view.projects[0].gates[0].command, 'run "a\\u202eb"')
  })
  const hidden: Array<[string, string, string]> = [
    ['a Hangul filler', 'a\u3164', '"a\\u3164"'],
    ['a variation selector', 'a\ufe0f', '"a\\ufe0f"'],
    ['a Cyrillic look-alike', 'c\u0430rgo', '"c\\u0430rgo"'],
    ['an astral character', '\u{1f600}', '"\\ud83d\\ude00"'],
    ['DEL', 'a\x7f', '"a\\u007f"']
  ]
  for (const [name, arg, shown] of hidden) {
    it(`shows ${name} as an escape in a command`, () => {
      assert.equal(gatesView({ file, text: fileWithGate({ argv: [arg, 'x'] }), approvedSha256: '' }).projects[0].gates[0].command, `${shown} x`)
    })
  }
  it('shows look-alikes in the folder and the base as escapes too', () => {
    const view = gatesView({ file, text: fileWithProject({ base: 'm\u0430in', gates: [gate({ cwd: 'sub/\u3164' })] }), approvedSha256: '' })
    assert.equal(view.projects[0].base, '"m\\u0430in"')
    assert.equal(view.projects[0].gates[0].cwd, '"sub/\\u3164"')
  })
  it('is approved only for exactly the approved bytes', () => {
    const approvedSha256 = policySha256(text)
    assert.equal(gatesView({ file, text, approvedSha256 }).approved, true)
    assert.equal(gatesView({ file, text: `${text}\n`, approvedSha256 }).approved, false)
  })
  it('is never approved with a problem in the file', () => {
    const view = gatesView({ file, text: '{', approvedSha256: policySha256('{') })
    assert.equal(view.approved, false)
    assert.equal(view.found, true)
    assert.equal(view.problems.length, 1)
  })
})
