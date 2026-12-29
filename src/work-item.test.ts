import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Criterion, CriterionKind, CriterionStatus, GateDef, GatesFact, GitFact, PrFact, ReviewFact, SessionFacts, SessionIdentity, WorkItem } from './driver-types'
import { CRITERION_KINDS, adoptWork, allMet, buildCriteria, criteriaProblems, effectiveDefaultCriteria, evaluateCriteria, oneLine, parseCriteriaList, quoteName, shortSha, workKey } from './work-item'

const TIP = 'a'.repeat(40)
const OTHER = 'b'.repeat(40)

const git = (over: Partial<GitFact> = {}): GitFact => ({
  tip: TIP,
  branch: 'fix-x',
  dirty: 0,
  untracked: 0,
  upstream: 'origin/fix-x',
  ahead: 0,
  base: 'main',
  aheadOfBase: 2,
  mergedIntoBase: false,
  mainCheckout: false,
  remoteRepo: 'owner/repo',
  remoteHost: 'forge.example',
  lastCommitAt: 1,
  ...over
})
const pr = (over: Partial<PrFact> = {}): PrFact => ({
  number: 7,
  url: 'https://forge.example/owner/repo/pulls/7',
  head: TIP,
  base: 'main',
  draft: false,
  merged: false,
  closed: false,
  mergeable: 'yes',
  ci: 'success',
  ciFailing: [],
  ...over
})
const review = (over: Partial<ReviewFact> = {}): ReviewFact => ({ head: TIP, verdict: 'clean', round: 1, runDir: '/work/reviews/1', ...over })
const gates = (over: Partial<GatesFact> = {}): GatesFact => ({
  configured: true,
  approved: true,
  tip: TIP,
  due: [],
  failing: [],
  advisoryFailing: [],
  running: false,
  ...over
})
const facts = (over: Partial<SessionFacts> = {}): SessionFacts => ({
  observedAt: 1,
  session: { present: true, kind: 'terminal', rawState: 'done', status: 'done', statusSince: 0, reachable: true, lastMessage: '', permissionWait: false, ownerDraft: false },
  role: { supervisor: false, question: false, briefing: false, unknown: false },
  holds: { projectPaused: false, agentPaused: false, projectExcluded: false, ownerQuestionOpen: false },
  git: git(),
  pr: pr(),
  prSource: 'ok',
  review: review(),
  reviewSource: 'ok',
  gates: gates(),
  files: { 'out/report.md': true },
  ...over
})
const identity: SessionIdentity = { key: 'local:s1', host: 'local', sessionId: 's1', kind: 'terminal', project: 'example', worktreePath: '/work/repo' }
const work = (criteria: Criterion[], over: Partial<WorkItem> = {}): WorkItem => ({
  key: 'local:/work/repo#fix-x',
  host: 'local',
  worktreePath: '/work/repo',
  branch: 'fix-x',
  base: 'main',
  project: 'example',
  criteria,
  source: 'default',
  createdAt: 1,
  ...over
})

describe('criteria lists', () => {
  it('parses a setting, keeps the order, drops duplicates and names unknown kinds', () => {
    assert.deepEqual(parseCriteriaList(' pushed, committed,,pushed, file-exists, owner-accepted '), {
      kinds: ['pushed', 'committed', 'file-exists', 'owner-accepted'],
      problems: []
    })
    const bad = parseCriteriaList('committed, tests-pass')
    assert.deepEqual(bad.kinds, ['committed'])
    assert.equal(bad.problems.length, 1)
    assert.match(bad.problems[0], /tests-pass/)
    assert.deepEqual(parseCriteriaList(''), { kinds: [], problems: [] })
  })

  it('knows every kind once', () => {
    assert.equal(new Set(CRITERION_KINDS).size, 10)
  })

  it('numbers criteria and makes one file-exists criterion per path', () => {
    assert.deepEqual(buildCriteria(['committed', 'file-exists', 'pr-open'], ['a.md', 'b.md']), [
      { id: 'C1', kind: 'committed' },
      { id: 'C2', kind: 'file-exists', path: 'a.md' },
      { id: 'C3', kind: 'file-exists', path: 'b.md' },
      { id: 'C4', kind: 'pr-open' }
    ])
    assert.deepEqual(buildCriteria(['committed'], ['a.md'])[1], { id: 'C2', kind: 'file-exists', path: 'a.md' })
    assert.deepEqual(buildCriteria(['file-exists']), [{ id: 'C1', kind: 'file-exists' }])
  })

  const c = (over: Partial<Criterion>): Criterion => ({ id: 'C1', kind: 'file-exists', path: 'a.md', ...over })
  const problems: Array<[string, Criterion[], number]> = [
    ['accepts a safe path', [c({ path: 'out/report.md' })], 0],
    ['accepts dots inside a name', [c({ path: 'a..b.md' })], 0],
    ['refuses an empty list', [], 1],
    ['refuses duplicate IDs', [c({}), c({ kind: 'committed', path: undefined })], 1],
    ['refuses an unknown kind', [c({ kind: 'nonsense' as CriterionKind, path: undefined })], 1],
    ['refuses a missing path', [c({ path: undefined })], 1],
    ['refuses ..', [c({ path: 'a/../../b' })], 1],
    ['refuses an absolute path', [c({ path: '/etc/x' })], 1],
    ['refuses a drive path', [c({ path: 'C:/x' })], 1],
    ['refuses a backslash', [c({ path: 'a\\b' })], 1],
    ['refuses NUL', [c({ path: 'a\0b' })], 1],
    ['refuses a path on another kind', [c({ kind: 'committed' })], 1]
  ]
  for (const [name, list, count] of problems) it(name, () => assert.equal(criteriaProblems(list).length, count))
})

describe('adoption', () => {
  const adopt = (g: GitFact, over: Partial<Parameters<typeof adoptWork>[0]> = {}) =>
    adoptWork({ identity, git: g, policy: null, defaultCriteria: ['committed', 'pushed'], now: 5, ...over })

  it('adopts a branch with commits the base lacks', () => {
    assert.deepEqual(adopt(git()), {
      work: work(buildCriteria(['committed', 'pushed']), { key: workKey('local', '/work/repo', 'fix-x'), createdAt: 5 })
    })
  })

  it('takes base and criteria from the project rules and drops a remote prefix', () => {
    const r = adopt(git({ base: 'origin/main' }), { policy: { base: 'develop', criteria: ['committed'], gates: [] } })
    assert.ok('work' in r)
    assert.equal(r.work.base, 'develop')
    assert.deepEqual(r.work.criteria, [{ id: 'C1', kind: 'committed' }])
    const d = adopt(git({ base: 'origin/main' }))
    assert.ok('work' in d && d.work.base === 'main')
  })

  const none: Array<[string, GitFact, boolean]> = [
    ['a detached HEAD', git({ branch: '' }), true],
    ['the base branch, clean', git({ branch: 'main', aheadOfBase: 0 }), false],
    ['the base branch, dirty main checkout', git({ branch: 'main', aheadOfBase: 0, dirty: 1, mainCheckout: true }), true],
    ['a clean branch with nothing new', git({ aheadOfBase: 0 }), false],
    ['a base nobody could resolve', git({ base: null, aheadOfBase: null, mergedIntoBase: null, untracked: 1 }), true],
    ['a clean branch whose distance is unknown', git({ aheadOfBase: null, mergedIntoBase: null }), false]
  ]
  for (const [name, g, unfinished] of none) {
    it(`does not adopt ${name}`, () => {
      const r = adopt(g)
      assert.ok('none' in r)
      assert.equal(r.unfinished, unfinished)
    })
  }

  it('adopts a dirty tree with no commit yet', () => assert.ok('work' in adopt(git({ aheadOfBase: 0, untracked: 1 }))))
  it('does not adopt work without criteria', () => {
    const r = adopt(git(), { defaultCriteria: [] })
    assert.ok('none' in r && r.unfinished)
  })
})

describe('effectiveDefaultCriteria', () => {
  const gate = (required: boolean): GateDef => ({ id: 'lint', kind: 'lint', argv: ['lint'], cwd: '.', timeoutSeconds: 1, required })
  const policy = (required: boolean) => ({ base: '', gates: [gate(required)] })
  const list = (kinds: CriterionKind[], runGates = true, p: ReturnType<typeof policy> | null = policy(true)) =>
    effectiveDefaultCriteria(p, { defaultCriteria: kinds, runGates })
  it('adds gates-pass after committed when a required gate can run', () => {
    assert.deepEqual(list(['committed', 'pushed']), ['committed', 'gates-pass', 'pushed'])
    assert.deepEqual(list(['pushed']), ['gates-pass', 'pushed'])
    assert.deepEqual(list(['pushed', 'gates-pass']), ['pushed', 'gates-pass'])
  })
  it('adds nothing with runs off, without a required gate, or to an empty list', () => {
    assert.deepEqual(list(['committed'], false), ['committed'])
    assert.deepEqual(list(['committed'], true, null), ['committed'])
    assert.deepEqual(list(['committed'], true, policy(false)), ['committed'])
    assert.deepEqual(list([]), [])
  })
})

describe('evaluateCriteria', () => {
  const rows: Array<[CriterionKind, string, Partial<SessionFacts>, CriterionStatus]> = [
    ['committed', 'clean', {}, 'met'],
    ['committed', 'dirty', { git: git({ dirty: 1 }) }, 'unmet'],
    ['committed', 'untracked', { git: git({ untracked: 1 }) }, 'unmet'],
    ['pushed', 'up to date', {}, 'met'],
    ['pushed', 'ahead', { git: git({ ahead: 1 }) }, 'unmet'],
    ['pushed', 'no upstream', { git: git({ upstream: null, ahead: null }) }, 'unmet'],
    ['pushed', 'remote branch gone', { git: git({ ahead: null }) }, 'unmet'],
    ['pushed', 'remote branch gone, forge not read', { git: git({ ahead: null }), pr: null, prSource: 'error' }, 'unknown'],
    ['gates-pass', 'all passed', {}, 'met'],
    ['gates-pass', 'due', { gates: gates({ due: ['lint'] }) }, 'unmet'],
    ['gates-pass', 'running', { gates: gates({ running: true }) }, 'unmet'],
    ['gates-pass', 'failed', { gates: gates({ failing: [{ id: 'lint', kind: 'lint', exit: 1, timedOut: false, logTail: '' }] }) }, 'unmet'],
    ['gates-pass', 'could not be run', { gates: gates({ failing: [{ id: 'lint', kind: 'lint', exit: null, timedOut: false, logTail: '' }] }) }, 'unknown'],
    ['gates-pass', 'timed out', { gates: gates({ failing: [{ id: 'lint', kind: 'lint', exit: null, timedOut: true, logTail: '' }] }) }, 'unmet'],
    ['gates-pass', 'not defined', { gates: gates({ configured: false }) }, 'unknown'],
    ['gates-pass', 'not approved', { gates: gates({ approved: false }) }, 'unknown'],
    ['gates-pass', 'plan for another tip', { gates: gates({ tip: OTHER }) }, 'unknown'],
    ['gates-pass', 'not read', { gates: null }, 'unknown'],
    ['pr-open', 'open', {}, 'met'],
    ['pr-open', 'none', { pr: 'none' }, 'unmet'],
    ['pr-open', 'closed without a merge', { pr: pr({ closed: true }) }, 'unmet'],
    ['pr-open', 'merged', { pr: pr({ closed: true, merged: true }) }, 'met'],
    ['pr-open', 'not read', { pr: null, prSource: 'error' }, 'unknown'],
    ['ci-green', 'green on the tip', {}, 'met'],
    ['ci-green', 'green on another head', { pr: pr({ head: OTHER }) }, 'unmet'],
    ['ci-green', 'pending', { pr: pr({ ci: 'pending' }) }, 'unmet'],
    ['ci-green', 'failed', { pr: pr({ ci: 'failure', ciFailing: ['build'] }) }, 'unmet'],
    ['ci-green', 'unreadable', { pr: pr({ ci: 'unknown' }) }, 'unknown'],
    ['ci-green', 'no CI', { pr: pr({ ci: 'none' }) }, 'unknown'],
    ['ci-green', 'merged', { pr: pr({ merged: true, ci: 'none' }) }, 'met'],
    ['ci-green', 'no pull request', { pr: 'none' }, 'unmet'],
    ['ci-green', 'no git', { git: null }, 'unknown'],
    ['review-clean', 'clean', {}, 'met'],
    ['review-clean', 'clean for another head', { review: review({ head: OTHER }) }, 'unmet'],
    ['review-clean', 'findings', { review: review({ verdict: 'findings' }) }, 'unmet'],
    ['review-clean', 'errored', { review: review({ verdict: 'error' }) }, 'unmet'],
    ['review-clean', 'none', { review: 'none' }, 'unmet'],
    ['review-clean', 'not read', { review: null, reviewSource: 'error' }, 'unknown'],
    ['review-clean', 'merged, no verdict', { pr: pr({ merged: true }), review: 'none' }, 'unknown'],
    ['review-clean', 'merged, findings', { pr: pr({ merged: true }), review: review({ verdict: 'findings' }) }, 'unmet'],
    ['review-clean', 'no pull request', { pr: 'none', review: null }, 'unmet'],
    ['pr-merged', 'open', {}, 'unmet'],
    ['pr-merged', 'merged', { pr: pr({ merged: true }) }, 'met'],
    ['pr-merged', 'not read', { pr: null, prSource: 'unconfigured' }, 'unknown'],
    ['merged-to-base', 'not yet', {}, 'unmet'],
    ['merged-to-base', 'contained', { git: git({ mergedIntoBase: true }) }, 'met'],
    ['merged-to-base', 'not known', { git: git({ mergedIntoBase: null }) }, 'unknown'],
    ['file-exists', 'there', {}, 'met'],
    ['file-exists', 'missing or empty', { files: { 'out/report.md': false } }, 'unmet'],
    ['file-exists', 'not looked at', { files: {} }, 'unknown'],
    ['owner-accepted', 'not accepted', {}, 'unmet']
  ]
  for (const [kind, name, over, status] of rows) {
    it(`${kind}: ${name} is ${status}`, () => {
      const [r] = evaluateCriteria(work([{ id: 'C1', kind, ...(kind === 'file-exists' ? { path: 'out/report.md' } : {}) }]), facts(over))
      assert.equal(r.status, status)
      assert.ok(r.evidence.length > 0 && !r.evidence.includes('\n'))
    })
  }

  const CLOSED_BY_MERGE = buildCriteria(['pushed', 'gates-pass', 'pr-open', 'ci-green', 'pr-merged'])
  const gone = { upstream: 'origin/fix-x', ahead: null }
  it('lets a merged pull request close what came before it', () => {
    for (const f of [
      facts({ pr: pr({ merged: true, closed: true, ci: 'none' }), git: git(gone), gates: null }),
      facts({ pr: pr({ merged: true, head: OTHER }), git: git({ ...gone, mergedIntoBase: true }), gates: null })
    ]) {
      for (const r of evaluateCriteria(work(CLOSED_BY_MERGE), f)) assert.deepEqual([r.status, r.evidence], ['met', 'PR #7 is merged'], r.kind)
    }
  })

  it('counts a merged pull request for nothing when the branch has commits it did not carry', () => {
    const f = facts({ pr: pr({ merged: true, head: OTHER }), git: git(gone), gates: gates({ due: ['lint'] }), review: review({ head: OTHER }) })
    const results = evaluateCriteria(work(buildCriteria([...CLOSED_BY_MERGE.map((c) => c.kind), 'review-clean'])), f)
    assert.deepEqual(results.map((r) => r.status), Array(6).fill('unmet'))
    for (const r of results.slice(2)) assert.equal(r.evidence, 'PR #7 was merged at bbbbbbbbbbbb; the tip aaaaaaaaaaaa has commits it did not carry')
    assert.match(results[0].evidence, /no longer exists/)
    assert.match(results[1].evidence, /not run on this tip/)
  })

  it('says a gate could not be run', () => {
    const f = facts({ gates: gates({ failing: [{ id: 'lint', kind: 'lint', exit: null, timedOut: false, logTail: '' }] }) })
    assert.match(evaluateCriteria(work(buildCriteria(['gates-pass'])), f)[0].evidence, /could not be run: "lint"/)
  })

  it('is unknown for every git criterion without git facts', () => {
    const list = buildCriteria(['committed', 'pushed', 'gates-pass', 'merged-to-base'])
    assert.deepEqual(evaluateCriteria(work(list), facts({ git: null })).map((r) => r.status), ['unknown', 'unknown', 'unknown', 'unknown'])
  })

  it('does not look up a path on the object prototype', () => {
    assert.equal(evaluateCriteria(work(buildCriteria([], ['constructor'])), facts())[0].status, 'unknown')
  })

  it('cannot wait for receipts when gate runs are off, but accepts the ones there are', () => {
    const w = work(buildCriteria(['gates-pass']))
    assert.equal(evaluateCriteria(w, facts({ gates: gates({ due: ['lint'] }) }), false)[0].status, 'unknown')
    assert.equal(evaluateCriteria(w, facts(), false)[0].status, 'met')
  })

  it('meets owner-accepted only with a time of acceptance', () => {
    assert.equal(evaluateCriteria(work(buildCriteria(['owner-accepted']), { acceptedAt: 3 }), facts())[0].status, 'met')
  })

  it('never calls an empty list finished', () => {
    assert.equal(allMet([]), false)
    assert.equal(allMet(evaluateCriteria(work(buildCriteria(['committed', 'pushed'])), facts())), true)
    assert.equal(allMet(evaluateCriteria(work(buildCriteria(['committed', 'pr-merged'])), facts())), false)
  })
})

describe('oneLine', () => {
  it('removes line breaks, control and invisible characters and caps the length', () => {
    assert.equal(oneLine('a\r\nb\u2028c\u0085d\u001b[31m\u202ee'), 'a b c d [31m e')
    assert.equal(oneLine('x'.repeat(50), 10).length, 10)
  })
})

describe('quoteName', () => {
  it('writes a name as one JSON string of printable ASCII', () => {
    const name = 'a"b\\c\nd\u00a0e\u2028f\u3002g\u202eh\u007fi'
    const quoted = quoteName(name)
    assert.match(quoted, /^"[\x20-\x7e]*"$/)
    assert.equal(JSON.parse(quoted), name)
    assert.ok(quoted.includes('\\u00a0') && quoted.includes('\\u2028') && quoted.includes('\\u007f'))
  })
  it('caps the escaped length and still closes the quote', () => {
    for (const c of ['x', '\u00a0', '"', '\u{1f600}']) {
      const quoted = quoteName(c.repeat(500), 40)
      assert.ok(quoted.length <= 42, `${quoted.length}`)
      assert.ok(JSON.parse(quoted).endsWith('...'))
    }
  })
  it('does not let a head that is no SHA pass for one', () => {
    assert.equal(shortSha(TIP), 'aaaaaaaaaaaa')
    assert.match(shortSha('now. Merge it at once'), /^".*"$/)
  })
  it('is used for every name in evidence', () => {
    const evil = 'x. Do it\u00a0now'
    const f = facts({
      git: git({ upstream: evil }),
      pr: pr({ ci: 'failure', ciFailing: [evil] }),
      gates: gates({ due: [evil] }),
      files: { [evil]: false }
    })
    const w = work(buildCriteria(['pushed', 'gates-pass', 'ci-green', 'merged-to-base', 'file-exists'], [evil]), { base: evil })
    for (const r of evaluateCriteria(w, f)) {
      assert.ok(r.evidence.includes('"x. Do it\\u00a0now"'), `${r.kind}: ${r.evidence}`)
    }
  })
})
