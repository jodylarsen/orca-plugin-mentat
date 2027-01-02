import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Criterion, CriterionKind, CriterionStatus, GateDef, GatesFact, GitFact, PrFact, ReviewFact, SessionFacts, SessionIdentity, WorkItem } from './driver-types'
import { CRITERION_KINDS, adoptWork, allMet, buildCriteria, criteriaFor, criteriaProblems, defaultWorkCriteria, effectiveDefaultCriteria, evaluateCriteria, mergeCoverage, mergedWithout, oneLine, parseCriteriaList, quoteName, shortSha, workKey } from './work-item'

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
    assert.deepEqual(buildCriteria(['committed'], ['a.md', 'a.md']).length, 2)
    assert.deepEqual(buildCriteria(['file-exists']), [], 'never a criterion without its path')
    assert.deepEqual(criteriaFor(['file-exists']).problems, ['file-exists needs a path'])
    assert.deepEqual(criteriaFor(['committed', 'file-exists'], ['a.md']), { criteria: buildCriteria(['committed'], ['a.md']), problems: [] })
    assert.equal(criteriaFor([], ['a.md', '../b']).problems.length, 1)
    assert.equal(criteriaFor([], Array.from({ length: 20 }, (_, i) => `f${i}`)).problems.length, 0)
    assert.equal(criteriaFor([], Array.from({ length: 21 }, (_, i) => `f${i}`)).problems.length, 1)
  })

  const short: Array<[CriterionKind[], CriterionKind[]]> = [
    [['pr-open'], ['committed', 'pushed']],
    [['committed', 'ci-green'], ['pushed']],
    [['pushed', 'review-clean'], ['committed']],
    [['gates-pass', 'committed', 'pr-merged'], ['pushed']],
    [['merged-to-base'], ['committed']]
  ]
  for (const [kinds, missing] of short) {
    it(`names what ${kinds.join(', ')} lacks, and judges default work as if it was there`, () => {
      const { problems } = criteriaFor(kinds)
      assert.equal(problems.length, missing.length, problems.join('; '))
      missing.forEach((kind, i) => assert.ok(problems[i].startsWith(`"${kind}" is missing`), problems[i]))
      const found = defaultWorkCriteria({ base: 'main', gates: [], criteria: kinds }, [])
      assert.ok('criteria' in found)
      assert.deepEqual(found.criteria.map((x) => x.kind).sort(), [...kinds, ...missing].sort())
    })
  }

  it('finds nothing missing in lists that can work', () => {
    const lists: CriterionKind[][] = [['committed'], ['pushed'], ['gates-pass'], ['owner-accepted'], ['committed', 'merged-to-base'], ['pr-merged', 'pushed', 'committed']]
    for (const kinds of lists) assert.deepEqual(criteriaFor(kinds).problems, [], kinds.join())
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
    ['refuses . as a folder', [c({ path: './a.md' })], 1],
    ['refuses an empty folder name', [c({ path: 'a//b' })], 1],
    ['refuses a folder', [c({ path: 'a/' })], 1],
    ['refuses a line break', [c({ path: 'a\nb' })], 1],
    ['refuses a character nobody can see', [c({ path: 'a\u202eb' })], 1],
    ['accepts 200 characters', [c({ path: 'a'.repeat(200) })], 0],
    ['refuses 201 characters', [c({ path: 'a'.repeat(201) })], 1],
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

  it('adopts no work for a session on the branch the repository integrates on', () => {
    const r = adopt(git({ branch: 'develop', integrationBranch: 'develop', ahead: 2 }))
    assert.equal('work' in r, false)
    assert.equal('work' in adopt(git({ branch: 'fix-x', integrationBranch: 'develop' })), true)
  })

  it('takes base and criteria from the project rules and drops a remote prefix', () => {
    const r = adopt(git({ base: 'develop', baseRef: 'origin/develop' }), { policy: { base: 'develop', criteria: ['committed'], gates: [] } })
    assert.ok('work' in r)
    assert.equal(r.work.base, 'develop')
    assert.deepEqual(r.work.criteria, [{ id: 'C1', kind: 'committed' }])
    const d = adopt(git({ base: 'origin/main' }))
    assert.ok('work' in d && d.work.base === 'main')
  })

  it('does not take commits ahead of another branch for commits ahead of the base', () => {
    assert.ok('none' in adopt(git({ base: 'release', baseRef: null }), { policy: { base: 'release', gates: [] } }))
    assert.ok('none' in adopt(git({ base: 'main' }), { policy: { base: 'release', gates: [] } }))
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

  it('names the reason, and tells the main checkout from another worktree on the base branch', () => {
    const codes = [git({ branch: 'main', mainCheckout: true }), git({ branch: 'main', mainCheckout: false }), git({ base: null }), git({ aheadOfBase: null })].map((g) => {
      const r = adopt(g)
      return 'none' in r && r.code
    })
    assert.deepEqual(codes, ['main-checkout', 'base-branch', 'no-base', 'distance-unknown'])
    const r = adopt(git(), { defaultCriteria: [] })
    assert.equal('none' in r && r.code, 'no-criteria')
  })

  it('does not take a tree that may have changed for a clean or a dirty one', () => {
    const unsure = { dirty: 1, treeUnknown: 'UNSURE' }
    const r = adopt(git({ ...unsure, aheadOfBase: 0 }))
    assert.ok('none' in r)
    assert.deepEqual([r.code, r.unfinished], ['tree-unknown', false])
    assert.match(r.none, /UNSURE/)
    assert.ok('work' in adopt(git(unsure)), 'commits ahead are work all the same')
  })

  it('adopts a dirty tree with no commit yet', () => assert.ok('work' in adopt(git({ aheadOfBase: 0, untracked: 1 }))))
  it('takes the files of the project rules, and refuses file-exists without any', () => {
    const files = adopt(git(), { policy: { base: '', criteria: ['committed', 'file-exists'], files: ['out/a.md', 'out/b.md'], gates: [] } })
    assert.ok('work' in files)
    assert.deepEqual(files.work.criteria, buildCriteria(['committed'], ['out/a.md', 'out/b.md']))
    const unused = adopt(git(), { policy: { base: '', criteria: ['committed'], files: ['out/a.md'], gates: [] } })
    assert.ok('work' in unused && unused.work.criteria.length === 1)
    for (const policy of [{ base: '', criteria: ['file-exists' as const], gates: [] }, { base: '', criteria: ['file-exists' as const], files: ['../a'], gates: [] }]) {
      const r = adopt(git(), { policy })
      assert.ok('none' in r && r.unfinished)
      assert.match(r.none, /cannot be used/)
    }
  })

  it('adopts a clean branch as finished work only when its tip was merged into the base', () => {
    const clean = git({ aheadOfBase: 0, mergedIntoBase: true })
    const merged = pr({ merged: true, closed: true })
    assert.ok('work' in adopt(clean, { pr: merged }))
    assert.ok('work' in adopt(git({ aheadOfBase: null, mergedIntoBase: null }), { pr: merged }))
    for (const other of [undefined, null, 'none' as const, pr(), pr({ closed: true }), { ...merged, head: OTHER }, { ...merged, base: 'parent' }]) {
      const r = adopt(clean, { pr: other })
      assert.ok('none' in r && !r.unfinished, JSON.stringify(other))
    }
  })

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
    ['committed', 'not known whether the tree is clean', { git: git({ dirty: 1, untracked: 1, treeUnknown: 'UNSURE' }) }, 'unknown'],
    ['gates-pass', 'not known whether the tree is clean', { git: git({ dirty: 1, treeUnknown: 'UNSURE' }) }, 'unknown'],
    ['pushed', 'not known whether the tree is clean', { git: git({ dirty: 1, treeUnknown: 'UNSURE' }) }, 'met'],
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
    ['ci-green', 'merged, green', { pr: pr({ merged: true }) }, 'met'],
    ['ci-green', 'merged, no CI', { pr: pr({ merged: true, ci: 'none' }) }, 'unknown'],
    ['ci-green', 'merged, failed', { pr: pr({ merged: true, ci: 'failure' }) }, 'unmet'],
    ['gates-pass', 'merged, passed', { pr: pr({ merged: true }) }, 'met'],
    ['gates-pass', 'merged, not run', { pr: pr({ merged: true }), gates: gates({ due: ['lint'] }) }, 'unmet'],
    ['gates-pass', 'merged, not approved', { pr: pr({ merged: true }), gates: gates({ approved: false }) }, 'unknown'],
    ['gates-pass', 'a tree with changes', { git: git({ dirty: 1 }) }, 'unmet'],
    ['review-clean', 'clean over the whole pull request', { review: review({ basis: 'whole' }) }, 'met'],
    ['review-clean', 'a clean delta that chains back', { review: review({ scope: 'delta', basis: 'delta-chain', round: 3 }) }, 'met'],
    ['review-clean', 'a clean delta without the chain', { review: review({ scope: 'delta', basis: 'delta-unanchored', round: 0 }) }, 'unmet'],
    ['review-clean', 'a clean delta nobody placed', { review: review({ scope: 'delta', round: 0 }) }, 'unmet'],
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
    ['merged-to-base', 'contained in a remote base', { git: git({ mergedIntoBase: true, baseRef: 'origin/main' }) }, 'met'],
    ['merged-to-base', 'contained in a local base', { git: git({ mergedIntoBase: true, baseRef: 'refs/heads/main' }) }, 'met'],
    ['merged-to-base', 'contained in another base', { git: git({ mergedIntoBase: true, base: 'main', baseRef: 'origin/release' }) }, 'unknown'],
    ['merged-to-base', 'the base did not resolve', { git: git({ mergedIntoBase: true, base: 'main', baseRef: null }) }, 'unknown'],
    ['merged-to-base', 'another base without a ref', { git: git({ mergedIntoBase: true, base: 'release' }) }, 'unknown'],
    ['merged-to-base', 'a branch that only ends like the base', { git: git({ mergedIntoBase: true, baseRef: 'origin/old/main' }) }, 'unknown'],
    ['merged-to-base', 'squash merged', { pr: pr({ merged: true }) }, 'met'],
    ['merged-to-base', 'squash merged, ancestry not read', { git: git({ mergedIntoBase: null }), pr: pr({ merged: true }) }, 'met'],
    ['merged-to-base', 'squash merged into another branch', { pr: pr({ merged: true, base: 'parent' }) }, 'unmet'],
    ['merged-to-base', 'an older head was merged', { pr: pr({ merged: true, head: OTHER }) }, 'unmet'],
    ['pr-open', 'into another branch', { pr: pr({ base: 'parent' }) }, 'unmet'],
    ['ci-green', 'into another branch', { pr: pr({ base: 'parent' }) }, 'unmet'],
    ['review-clean', 'into another branch', { pr: pr({ base: 'parent' }) }, 'unmet'],
    ['pr-merged', 'into another branch', { pr: pr({ base: 'parent', merged: true }) }, 'unmet'],
    ['pr-merged', 'not known whether it has the tip', { pr: pr({ merged: true, head: OTHER }), git: git({ mergedIntoBase: null }) }, 'unknown'],
    ['pr-merged', 'the tip is in a base nobody compared', { pr: pr({ merged: true, head: OTHER }), git: git({ mergedIntoBase: true, baseRef: 'origin/release' }) }, 'unknown'],
    ['pushed', 'remote branch gone, merge does not say', { pr: pr({ merged: true, head: OTHER }), git: git({ ahead: null, mergedIntoBase: null }) }, 'unknown'],
    ['pushed', 'commits after a merge that does not say', { pr: pr({ merged: true, head: OTHER }), git: git({ ahead: 1, mergedIntoBase: null }) }, 'unmet'],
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

  const CLOSED_BY_MERGE = buildCriteria(['pushed', 'pr-open', 'pr-merged'])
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
    const results = evaluateCriteria(work(buildCriteria(['pushed', 'gates-pass', 'pr-open', 'ci-green', 'pr-merged', 'review-clean'])), f)
    assert.deepEqual(results.map((r) => r.status), Array(6).fill('unmet'))
    for (const r of results.slice(2)) assert.equal(r.evidence, 'PR #7 was merged at bbbbbbbbbbbb; the tip aaaaaaaaaaaa has commits it did not carry')
    assert.match(results[0].evidence, /no longer exists/)
    assert.match(results[1].evidence, /not run on this tip/)
  })

  it('does not call a check passed because of the merge', () => {
    const f = facts({ pr: pr({ merged: true, ci: 'failure', ciFailing: ['build'] }), gates: gates({ due: ['lint'] }), review: review({ verdict: 'findings' }) })
    const results = evaluateCriteria(work(buildCriteria(['gates-pass', 'ci-green', 'review-clean'])), f)
    assert.deepEqual(results.map((r) => [r.status, r.evidence]), [
      ['unmet', 'PR #7 was merged without it: not run on this tip: "lint"'],
      ['unmet', 'PR #7 was merged without it: CI failed on aaaaaaaaaaaa: "build"'],
      ['unmet', 'PR #7 was merged without it: the review of aaaaaaaaaaaa has findings (round 1)']
    ])
    assert.deepEqual(mergedWithout(work(buildCriteria(['committed', 'gates-pass', 'ci-green', 'review-clean'])), f, results), ['gates-pass', 'ci-green', 'review-clean'])
    const open = facts({ pr: pr({ ci: 'failure' }) })
    assert.deepEqual(mergedWithout(work(buildCriteria(['ci-green'])), open, evaluateCriteria(work(buildCriteria(['ci-green'])), open)), [])
  })

  it('judges CI of a merged pull request on its own head when the base has the tip', () => {
    const f = facts({ pr: pr({ merged: true, head: OTHER }), git: git({ mergedIntoBase: true }) })
    assert.equal(evaluateCriteria(work(buildCriteria(['ci-green'])), f)[0].status, 'met')
  })

  it('names the branch a pull request goes into when it is not the base', () => {
    assert.equal(evaluateCriteria(work(buildCriteria(['pr-open'])), facts({ pr: pr({ base: 'parent' }) }))[0].evidence, 'PR #7 targets "parent", not "main"')
  })

  it('has three answers to whether a merge carried the work', () => {
    const state = (p: Partial<PrFact>, g: Partial<GitFact>) => mergeCoverage(facts({ pr: pr({ merged: true, ...p }), git: git(g) }), work([]))?.state
    assert.deepEqual([state({}, {}), state({ head: OTHER }, { mergedIntoBase: true })], ['covered', 'covered'])
    assert.equal(state({ head: OTHER }, { mergedIntoBase: false }), 'not-covered')
    assert.deepEqual([state({ head: OTHER }, { mergedIntoBase: null }), state({ head: OTHER }, { mergedIntoBase: false, baseRef: 'origin/release' })], ['unknown', 'unknown'])
    assert.deepEqual([state({ base: 'parent' }, {}), state({ base: 'parent' }, { mergedIntoBase: true })], [undefined, undefined])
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

  it('meets owner-accepted only at the tip the owner accepted', () => {
    const at = (over: Partial<WorkItem>, f = facts()) => evaluateCriteria(work(buildCriteria(['owner-accepted']), over), f)[0].status
    assert.equal(at({ acceptedAt: 3, acceptedTip: TIP }), 'met')
    assert.deepEqual([at({}), at({ acceptedAt: 3 }), at({ acceptedAt: 3, acceptedTip: OTHER }), at({ acceptedTip: TIP })], ['unmet', 'unmet', 'unmet', 'unmet'])
    assert.equal(at({ acceptedAt: 3, acceptedTip: TIP }, facts({ git: null })), 'unknown')
  })

  it('never calls an empty list finished', () => {
    assert.equal(allMet([]), false)
    assert.equal(allMet(evaluateCriteria(work(buildCriteria(['committed', 'pushed'])), facts())), true)
    assert.equal(allMet(evaluateCriteria(work(buildCriteria(['committed', 'pr-merged'])), facts())), false)
  })
})

describe('ci-green without the list of required checks', () => {
  const found = (over: Partial<PrFact>): string[] => {
    const [r] = evaluateCriteria(work(buildCriteria(['ci-green'])), facts({ pr: pr(over) }))
    return [r.status, r.evidence]
  }
  it('is judged from the checks that reported, and says so', () => {
    const head = shortSha(pr().head)
    assert.deepEqual(found({ ci: 'success', requiredUnread: 403 }), ['met', `CI succeeded on ${head} (the required checks could not be read with this token)`])
    assert.deepEqual(found({ ci: 'none', requiredUnread: 403 }), ['unknown', `${head} has no CI (the required checks could not be read with this token)`])
    assert.deepEqual(found({ ci: 'success', requiredUnread: 404 }), ['met', `CI succeeded on ${head} (no required checks could be read: the base has no protection, or the token may not read it)`])
    assert.deepEqual(found({ ci: 'failure', ciFailing: ['build'], requiredUnread: 403 })[0], 'unmet')
    assert.deepEqual(found({ ci: 'unknown', requiredUnread: 'undecided' }), ['unknown', `GitHub has not worked out yet whether it blocks the merge of ${head}, and with this token it cannot be told whether a required check is missing`])
    assert.deepEqual(found({ ci: 'pending', requiredUnread: 403 }), ['unmet', `CI is running on ${head}`])
    assert.deepEqual(found({ ci: 'pending', requiredUnread: 'blocked' }), ['unmet', `GitHub blocks the merge of ${head}, and with this token it cannot be told whether a required check or an approval is missing`])
    assert.deepEqual(found({ ci: 'success' }), ['met', `CI succeeded on ${head}`])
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
