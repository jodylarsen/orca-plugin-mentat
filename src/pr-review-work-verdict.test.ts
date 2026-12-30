/**
 * The verdict of a work review (kind `work`): what a valid one holds, that every field is
 * checked, how its rounds are counted, and that it never changes what is known of a pull request.
 */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { reviewFactFor } from './driver-forge'
import { VERDICT_FILE, VERDICT_SCHEMA, reviewRound, validateVerdict, workBaseProblem, writeVerdictFile, type WholeVerdictFile, type WorkVerdictFile } from './pr-review'
import {
  WORK_RUNS_FOLDER,
  chooseReviewScope,
  defaultReviewProcess,
  lastReviewedHead,
  nextStep,
  wholeRound,
  workHistory,
  workRunDirName,
  workRuns
} from './pr-review-process'

const dirs: string[] = []
function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-work-verdict-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const sha = (c: string) => c.repeat(40)
const HEAD = sha('a')
const BASE = sha('b')
const HASH = 'c'.repeat(64)
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString()

function work(over: Partial<WorkVerdictFile> = {}): WorkVerdictFile {
  return {
    schema: VERDICT_SCHEMA,
    kind: 'work',
    repo: 'owner/repo',
    branch: 'feat/x',
    head: HEAD,
    base: BASE,
    baseRef: 'origin/main',
    fromHead: null,
    diffHash: HASH,
    round: 1,
    verdict: 'clean',
    errorKind: null,
    providers: [{ name: 'claude', verdict: 'clean', errorKind: null }],
    startedAt: at(0),
    finishedAt: at(1),
    ...over
  }
}

const stopped = (errorKind: string, over: Record<string, unknown> = {}) => ({ ...work(), verdict: 'error', errorKind, providers: [], round: null, ...over })

describe('work verdict: validation', () => {
  it('accepts a whole review, a delta review, a detached head and a local repository key', () => {
    assert.deepEqual(validateVerdict(work()), { ok: true, verdict: work() })
    assert.equal(validateVerdict(work({ fromHead: sha('d') })).ok, true)
    assert.equal(validateVerdict(work({ branch: 'HEAD' })).ok, true)
    assert.equal(validateVerdict(work({ repo: 'local/my-folder' })).ok, true)
    assert.equal(validateVerdict(work({ verdict: 'findings', providers: [{ name: 'claude', verdict: 'findings', errorKind: null }] })).ok, true)
    assert.equal(validateVerdict(work({ verdict: 'error', errorKind: 'timeout', providers: [{ name: 'claude', verdict: 'error', errorKind: 'timeout' }] })).ok, true)
  })

  it('accepts a run that stopped before the reviewers, with a diff hash only where a diff was built', () => {
    for (const kind of ['secrets', 'too-large', 'empty-diff', 'coverage']) assert.equal(validateVerdict(stopped(kind)).ok, true, kind)
    for (const kind of ['git', 'too-large']) assert.equal(validateVerdict(stopped(kind, { diffHash: null })).ok, true, kind)
    for (const kind of ['secrets', 'empty-diff', 'coverage']) assert.match(String((validateVerdict(stopped(kind, { diffHash: null })) as { error: string }).error), /diffHash may be null only/, kind)
  })

  const invalid: [string, Record<string, unknown>, RegExp][] = [
    ['schema', { schema: 2 }, /schema must be 1/],
    ['kind', { kind: 'job' }, /kind must be/],
    ['repo of one part', { repo: 'repo' }, /repo must be/],
    ['repo with a path', { repo: '../x' }, /repo must be/],
    ['repo not a string', { repo: 7 }, /repo must be/],
    ['branch not a string', { branch: null }, /branch must be/],
    ['branch with a space', { branch: 'a b' }, /branch must be/],
    ['branch that is an option', { branch: '-x' }, /branch must be/],
    ['head', { head: 'HEAD' }, /head must be a commit SHA/],
    ['base', { base: 'main' }, /base must be a commit SHA/],
    ['baseRef missing', { baseRef: undefined }, /baseRef must be/],
    ['baseRef that is an option', { baseRef: '--output=/tmp/x' }, /baseRef must be/],
    ['fromHead', { fromHead: 'earlier' }, /fromHead must be/],
    ['fromHead missing', { fromHead: undefined }, /fromHead must be/],
    ['diffHash', { diffHash: 'abc' }, /diffHash must be/],
    ['diffHash null on a clean run', { diffHash: null }, /diffHash may be null only/],
    ['round zero', { round: 0 }, /round must be/],
    ['round null although a reviewer ran', { round: null }, /round must be/],
    ['verdict', { verdict: 'passed' }, /verdict must be/],
    ['errorKind on a clean run', { errorKind: 'timeout' }, /errorKind must be null/],
    ['providers', { providers: 'claude' }, /providers must be an array/],
    ['providers that disagree', { providers: [{ name: 'claude', verdict: 'findings', errorKind: null }] }, /providers say findings/],
    ['provider without a name', { providers: [{ verdict: 'clean', errorKind: null }] }, /providers entries need a name/],
    ['startedAt', { startedAt: 'yesterday' }, /startedAt must be/],
    ['finishedAt', { finishedAt: 5 }, /finishedAt must be/],
    ['finishedAt before startedAt', { startedAt: at(5), finishedAt: at(1) }, /finishedAt must not be before/],
    ['a pull request number', { number: 7 }, /number does not belong to a work verdict/],
    ['a CI outcome', { ci: 'success' }, /ci does not belong to a work verdict/],
    ['an unknown field', { tip: HEAD }, /tip does not belong to a work verdict/]
  ]
  for (const [name, over, message] of invalid) {
    it(`refuses an invalid ${name}`, () => {
      const r = validateVerdict({ ...work(), ...over })
      assert.equal(r.ok, false)
      assert.match((r as { error: string }).error, message)
    })
  }

  it('refuses error kinds that belong to other kinds of review, and a round on a run that stopped early', () => {
    for (const kind of ['ci', 'tdd-evidence', 'not-ancestor']) assert.equal(validateVerdict(stopped(kind)).ok, false, kind)
    assert.equal(validateVerdict(stopped('secrets', { round: 1 })).ok, false)
    assert.throws(() => writeVerdictFile(tempDir(), { ...work(), head: 'x' }), /refusing to write an invalid verdict/)
  })
})

describe('work review: the base the caller names', () => {
  it('takes what a branch, tag or commit id is spelled with', () => {
    for (const ok of ['main', 'origin/main', 'refs/heads/feat/x', 'v1.2.3', 'a'.repeat(40), 'release-2', 'feat_x']) assert.equal(workBaseProblem(ok), null, ok)
  })

  it('refuses whatever git could read as an option or as more than a ref', () => {
    for (const bad of ['', '--output=/tmp/x', '-c', '-', 'main\nmain', 'main\0', 'a b', 'HEAD~1', 'main^', 'main@{1}', '@', 'HEAD:file', 'a..b', 'a...b', 'main/', 'main.lock', 'a//b', '.git', '/abs', 'ma\u200bin', 'a'.repeat(256)]) {
      assert.notEqual(workBaseProblem(bad), null, JSON.stringify(bad))
    }
    assert.notEqual(workBaseProblem(7 as unknown as string), null)
  })
})

describe('work review: rounds', () => {
  const REPO = 'owner/repo'
  const BRANCH = 'feat/x'
  function put(runsDir: string, v: WorkVerdictFile): void {
    writeVerdictFile(path.join(runsDir, WORK_RUNS_FOLDER, workRunDirName(v.repo, v.branch, v.head, v.fromHead)), v)
  }

  it('names a run folder by repository, branch, head and kind, and tells apart names that reduce to the same text', () => {
    assert.match(workRunDirName(REPO, BRANCH, HEAD, null), /^owner_repo--feat_x-[0-9a-f]{12}-a{12}$/)
    assert.match(workRunDirName(REPO, BRANCH, HEAD, sha('d')), /-a{12}-delta-d{12}$/)
    assert.notEqual(workRunDirName(REPO, 'feat/x', HEAD, null), workRunDirName(REPO, 'feat_x', HEAD, null))
    assert.notEqual(workRunDirName('a/b_c', 'x', HEAD, null), workRunDirName('a_b/c', 'x', HEAD, null))
    assert.equal(workRunDirName('local/..', '../..', HEAD, null).includes('/'), false)
  })

  /** A straight line of commits: each is an ancestor of those after it. A commit not in the line is related to none. */
  const line = (...commits: string[]) => async (earlier: string, later: string) => commits.includes(earlier) && commits.includes(later) && commits.indexOf(earlier) < commits.indexOf(later)
  const history = (runs: string, head: string, base: string, order: (a: string, b: string) => Promise<boolean>) => workHistory(workRuns(runs, REPO, BRANCH), head, base, order)
  const found = (head: string, minute: number): Partial<WorkVerdictFile> => ({ head, startedAt: at(minute), finishedAt: at(minute + 1), verdict: 'findings', providers: [{ name: 'claude', verdict: 'findings', errorKind: null }] })

  it('counts whole rounds like a pull request: distinct reviewed heads, no delta, no error, no other branch', async () => {
    const runs = tempDir()
    const order = line(BASE, sha('1'), sha('2'), sha('3'), sha('4'), sha('5'), HEAD)
    assert.deepEqual(await history(runs, HEAD, BASE, order), { wholeRound: 1, deltaRound: 1, round: 1, lastHead: null, ignored: 0 })
    put(runs, work({ head: sha('1'), finishedAt: at(1) }))
    put(runs, work(found(sha('2'), 2)))
    assert.equal((await history(runs, HEAD, BASE, order)).wholeRound, 3)
    put(runs, work({ head: sha('3'), fromHead: sha('2'), startedAt: at(4), finishedAt: at(5) }))
    put(runs, work({ head: sha('4'), startedAt: at(6), finishedAt: at(7), verdict: 'error', errorKind: 'timeout', providers: [{ name: 'claude', verdict: 'error', errorKind: 'timeout' }] }))
    put(runs, { ...work({ head: sha('5'), startedAt: at(8), finishedAt: at(9) }), ...{ verdict: 'error', errorKind: 'secrets', providers: [], round: null } } as WorkVerdictFile)
    put(runs, work({ branch: 'other', head: sha('6'), startedAt: at(10), finishedAt: at(11) }))
    put(runs, work({ repo: 'owner/other', head: sha('7'), startedAt: at(10), finishedAt: at(11) }))
    const now = await history(runs, HEAD, BASE, order)
    assert.equal(now.wholeRound, 3, 'a delta, an errored run, a run that stopped early, another branch and another repository are no whole round')
    assert.equal((await history(runs, sha('2'), BASE, order)).wholeRound, 2, 'a head already reviewed is the same round again')
    assert.equal(now.lastHead, sha('3'), 'the delta finished last')
    assert.equal((await history(runs, sha('3'), BASE, order)).lastHead, sha('2'))
    assert.equal(now.round, 5, 'every head that reached the reviewers, and this one')
    assert.equal((await history(runs, sha('4'), BASE, order)).round, 4)
    assert.equal(now.ignored, 0)
  })

  it('counts no run whose head does not lead to this head: a reused branch name, a rewritten history', async () => {
    const runs = tempDir()
    put(runs, work({ head: sha('1'), finishedAt: at(1) }))
    put(runs, work(found(sha('2'), 2)))
    put(runs, work({ head: sha('3'), fromHead: sha('2'), startedAt: at(4), finishedAt: at(5) }))
    // The same names, but the commits now on the branch have nothing to do with those reviewed.
    assert.deepEqual(await history(runs, HEAD, BASE, line(BASE, sha('8'), HEAD)), { wholeRound: 1, deltaRound: 1, round: 1, lastHead: null, ignored: 3 })
    // Only the first reviewed head is still below this one.
    assert.deepEqual(await history(runs, HEAD, BASE, line(BASE, sha('1'), HEAD)), { wholeRound: 2, deltaRound: 1, round: 2, lastHead: sha('1'), ignored: 2 })
    // A question git cannot answer is a no.
    assert.deepEqual(await history(runs, HEAD, BASE, async () => { throw new Error('git broke') }), { wholeRound: 1, deltaRound: 1, round: 1, lastHead: null, ignored: 3 })
  })

  it('counts no run whose range started above the base of this one', async () => {
    const runs = tempDir()
    const M = sha('b')
    // The work is stacked: commits e and f belong to another branch below it. Runs 1 and 2 were measured against f, and each against the commit before it.
    const order = line(sha('0'), M, sha('e'), sha('f'), sha('1'), sha('2'), sha('3'), HEAD)
    put(runs, work({ head: sha('1'), base: sha('f'), finishedAt: at(1) }))
    put(runs, work({ ...found(sha('2'), 2), base: sha('1') }))
    put(runs, work({ ...found(sha('3'), 4), base: sha('2') }))
    assert.deepEqual(await history(runs, HEAD, M, order), { wholeRound: 1, deltaRound: 1, round: 1, lastHead: null, ignored: 3 }, 'nobody was shown e and f, so nothing counts against the base M')
    assert.deepEqual(await history(runs, HEAD, sha('f'), order), { wholeRound: 2, deltaRound: 1, round: 2, lastHead: sha('1'), ignored: 2 }, 'against f, only the run whose range started at f')
    // A range that started further back does not count either: the base moved since, and what a merge of it did to the branch is in no reviewed diff.
    put(runs, work({ ...found(sha('2'), 6), base: sha('0') }))
    assert.deepEqual(await history(runs, HEAD, M, order), { wholeRound: 1, deltaRound: 1, round: 1, lastHead: null, ignored: 3 })
    assert.deepEqual([(await history(runs, HEAD, sha('0'), order)).wholeRound, (await history(runs, HEAD, sha('0'), order)).lastHead], [2, sha('2')], 'only against the very base it recorded')
  })

  it('counts a delta run only when what it started from counts, back to a whole review', async () => {
    const runs = tempDir()
    const M = sha('b')
    const order = line(M, sha('f'), sha('1'), sha('2'), sha('3'), HEAD)
    // Whole review of 1 against f (too narrow for M), then deltas 1..2 and 2..3 that recorded the base M.
    put(runs, work({ head: sha('1'), base: sha('f'), finishedAt: at(1) }))
    put(runs, work({ head: sha('2'), fromHead: sha('1'), startedAt: at(2), finishedAt: at(3) }))
    put(runs, work({ head: sha('3'), fromHead: sha('2'), startedAt: at(4), finishedAt: at(5) }))
    const narrow = await history(runs, HEAD, M, order)
    assert.deepEqual([narrow.wholeRound, narrow.lastHead], [1, null], 'the chain ends at a review that did not cover the range')
    // With a whole review of 1 against M, the same deltas count.
    put(runs, work({ head: sha('1'), base: M, startedAt: at(6), finishedAt: at(7) }))
    const covered = await history(runs, HEAD, M, order)
    assert.deepEqual([covered.wholeRound, covered.lastHead], [2, sha('1')], 'the whole review finished last')
    put(runs, work({ head: sha('3'), fromHead: sha('2'), startedAt: at(8), finishedAt: at(9) }))
    assert.equal((await history(runs, HEAD, M, order)).lastHead, sha('3'))
    // A delta that started from a head nobody reviewed, or from itself, counts for nothing.
    const loose = tempDir()
    put(loose, work({ head: sha('2'), fromHead: sha('1'), finishedAt: at(1) }))
    put(loose, work({ head: sha('3'), fromHead: sha('3'), startedAt: at(2), finishedAt: at(3) }))
    assert.deepEqual([(await history(loose, HEAD, M, order)).wholeRound, (await history(loose, HEAD, M, order)).lastHead], [1, null])
  })

  it('counts delta reviews like whole rounds: distinct heads whose delta review counts, and this one', async () => {
    const runs = tempDir()
    const order = line(BASE, sha('1'), sha('2'), sha('3'), sha('4'), sha('5'), HEAD)
    put(runs, work({ head: sha('1'), finishedAt: at(1) }))
    assert.equal((await history(runs, HEAD, BASE, order)).deltaRound, 1, 'a whole review is no delta review')
    put(runs, work({ ...found(sha('2'), 2), fromHead: sha('1') }))
    put(runs, work({ head: sha('3'), fromHead: sha('2'), startedAt: at(4), finishedAt: at(5) }))
    assert.equal((await history(runs, HEAD, BASE, order)).deltaRound, 3)
    assert.equal((await history(runs, sha('3'), BASE, order)).deltaRound, 2, 'a head already reviewed is the same delta review again')
    // An errored delta is none, and neither is a delta that started from it.
    put(runs, work({ head: sha('4'), fromHead: sha('3'), startedAt: at(6), finishedAt: at(7), verdict: 'error', errorKind: 'timeout', providers: [{ name: 'claude', verdict: 'error', errorKind: 'timeout' }] }))
    put(runs, work({ head: sha('5'), fromHead: sha('4'), startedAt: at(8), finishedAt: at(9) }))
    assert.equal((await history(runs, HEAD, BASE, order)).deltaRound, 3)
    // After the base moved, the count starts again with the whole rounds.
    assert.deepEqual(await history(runs, HEAD, sha('9'), order), { wholeRound: 1, deltaRound: 1, round: 1, lastHead: null, ignored: 5 })
  })

  it('reads a run by what its verdict says, not by the folder it lies in', async () => {
    const runs = tempDir()
    writeVerdictFile(path.join(runs, WORK_RUNS_FOLDER, workRunDirName(REPO, BRANCH, sha('1'), null)), work({ branch: 'other', head: sha('1') }))
    assert.deepEqual(workRuns(runs, REPO, BRANCH), [])
  })

  it('picks the whole diff up to the cap, then the changes since the head reviewed last', async () => {
    const p = { ...defaultReviewProcess(), wholeRoundCap: 2 }
    const never = async (): Promise<boolean> => assert.fail('ancestry is asked only past the cap')
    assert.deepEqual(await chooseReviewScope(p, 1, null, never), { kind: 'whole', note: null })
    assert.deepEqual(await chooseReviewScope(p, 2, sha('1'), never), { kind: 'whole', note: null })
    assert.deepEqual(await chooseReviewScope(undefined, 9, sha('1'), never), { kind: 'whole', note: null })
    const asked: string[] = []
    assert.deepEqual(await chooseReviewScope(p, 3, sha('1'), async (h) => (asked.push(h), true)), { kind: 'delta', fromHead: sha('1') })
    assert.deepEqual(asked, [sha('1')])
    const rewritten = await chooseReviewScope(p, 3, sha('1'), async () => false)
    assert.equal(rewritten.kind, 'whole')
    assert.match((rewritten as { note: string }).note, /round 2.*round 3.*111111111111.*not an ancestor.*history was rewritten.*whole diff/)
    const nothing = await chooseReviewScope(p, 3, null, never)
    assert.match((nothing as { note: string }).note, /no reviewed head.*whole diff/)
  })
})

describe('work review: the next step', () => {
  const p = defaultReviewProcess()
  const flows = ['work', 'pr-auto'] as const

  it('never tells the session to pass --delta-from, in any state', () => {
    for (const flow of flows) {
      for (const kind of ['whole', 'delta'] as const) {
        for (const verdict of ['clean', 'findings', 'error'] as const) {
          for (const round of [1, 3, 4]) {
            const next = nextStep(p, { kind, verdict, round, head: HEAD, flow })
            assert.equal(/--delta-from|--repo-dir|--whole-after-cap/.test(next), false, next)
            assert.ok(next.length > 20)
          }
        }
      }
    }
  })

  it('says what to fix, what to file and that the tool picks the next review', () => {
    assert.equal(
      nextStep(p, { kind: 'whole', verdict: 'findings', round: 1, head: HEAD, flow: 'work' }),
      'Fix every Critical, High, Medium or Low finding (this was round 1 of 3). Then commit, and start the review again on the new head.'
    )
    assert.equal(
      nextStep(p, { kind: 'whole', verdict: 'findings', round: 3, head: HEAD, flow: 'work' }),
      'This was the last whole round (3 of 3). Fix every Critical or High finding. File each Medium or Low finding as a follow-up issue; it then counts as resolved. ' +
        'Then commit, and start the review again: the tool then reviews only the changes since head aaaaaaaaaaaa, by itself.'
    )
    assert.match(nextStep(p, { kind: 'whole', verdict: 'findings', round: 4, head: HEAD, flow: 'work' }), /^This whole review was past the round cap \(round 4, cap 3\), because no delta could be built; the rules of the last round apply\./)
    assert.equal(
      nextStep(p, { kind: 'delta', verdict: 'findings', round: 4, head: HEAD, flow: 'work' }),
      'Only Critical and High findings in the changed lines block. Fix each of those, commit, and start the review again: the tool then reviews only the changes since head aaaaaaaaaaaa, by itself. ' +
        'File every other finding, also a Critical or High one on unchanged code, as a follow-up issue; it then counts as resolved.'
    )
    assert.equal(nextStep(p, { kind: 'whole', verdict: 'clean', round: 1, head: HEAD, flow: 'work' }), 'The review is clean for head aaaaaaaaaaaa only. A new commit needs a new review.')
    assert.match(nextStep(p, { kind: 'delta', verdict: 'clean', round: 4, head: HEAD, flow: 'work' }), /merge rests on a delta review/)
    assert.match(nextStep(p, { kind: 'whole', verdict: 'error', round: 1, head: HEAD, flow: 'work' }), /neither clean nor a round/)
  })

  it('for a pull request the tool picks for, says to push and to link follow-ups from the pull request', () => {
    const next = nextStep(p, { kind: 'whole', verdict: 'findings', round: 3, head: HEAD, flow: 'pr-auto' })
    assert.match(next, /follow-up issue linked from the pull request/)
    assert.match(next, /Then commit and push, and start the review again: the tool then reviews only the changes since head aaaaaaaaaaaa, by itself\.$/)
  })

  it('leaves the wording for a pull request as it was', () => {
    const base = { kind: 'whole', verdict: 'findings', round: 3, head: HEAD } as const
    assert.equal(nextStep(p, { ...base, flow: 'pr' }), nextStep(p, base))
    assert.match(nextStep(p, base), /Then push and review only the changes with --delta-from aaaaaaaaaaaa --repo-dir DIR\.$/)
    assert.match(nextStep(p, { ...base, round: 1 }), /Then push and review the new head\.$/)
  })
})

describe('a work verdict beside the verdicts of a pull request', () => {
  const REPO = 'owner/repo'
  const NUMBER = 7
  const pr = (head: string, minute: number): WholeVerdictFile => ({
    schema: VERDICT_SCHEMA,
    kind: 'whole',
    repo: REPO,
    number: NUMBER,
    head,
    base: BASE,
    diffHash: HASH,
    round: 1,
    ci: 'success',
    verdict: 'clean',
    errorKind: null,
    providers: [{ name: 'claude', verdict: 'clean', errorKind: null }],
    startedAt: at(minute),
    finishedAt: at(minute + 1)
  })

  it('changes no round, no last reviewed head and no review fact of the pull request', () => {
    const runs = tempDir()
    writeVerdictFile(path.join(runs, `owner__repo-${NUMBER}-${sha('1').slice(0, 12)}`), pr(sha('1'), 0))
    writeVerdictFile(path.join(runs, `owner__repo-${NUMBER}-${HEAD.slice(0, 12)}`), pr(HEAD, 2))
    const now = Date.parse(at(60))
    const answers = () => ({
      reviewRound: [reviewRound(runs, REPO, NUMBER, HEAD), reviewRound(runs, REPO, NUMBER, sha('9'))],
      wholeRound: [wholeRound(runs, REPO, NUMBER, HEAD), wholeRound(runs, REPO, NUMBER, sha('9'))],
      lastReviewedHead: [lastReviewedHead(runs, REPO, NUMBER, HEAD), lastReviewedHead(runs, REPO, NUMBER, sha('9'))],
      fact: [reviewFactFor(runs, REPO, NUMBER, HEAD, now), reviewFactFor(runs, REPO, NUMBER, sha('9'), now), reviewFactFor(runs, REPO, NUMBER, sha('8'), now)]
    })
    const before = answers()
    assert.deepEqual(before.reviewRound, [2, 3])
    assert.equal((before.fact[0].review as { verdict: string }).verdict, 'clean')
    assert.equal(before.fact[1].review, 'none')

    // Where the tool writes it: the same repository, later, with findings, on the same head and on new ones.
    const findings: Partial<WorkVerdictFile> = { verdict: 'findings', providers: [{ name: 'claude', verdict: 'findings', errorKind: null }] }
    for (const [head, minute] of [[HEAD, 10], [sha('9'), 12], [sha('8'), 14]] as const) {
      const v = work({ repo: REPO, branch: 'feat/x', head, startedAt: at(minute), finishedAt: at(minute + 1), ...findings })
      writeVerdictFile(path.join(runs, WORK_RUNS_FOLDER, workRunDirName(v.repo, v.branch, v.head, null)), v)
    }
    assert.deepEqual(answers(), before, 'work verdicts in their own folder')

    // And where it never writes it: in folders named like the pull request's own runs.
    writeVerdictFile(path.join(runs, `owner__repo-${NUMBER}-${sha('9').slice(0, 12)}`), work({ repo: REPO, head: sha('9'), startedAt: at(20), finishedAt: at(21), ...findings }))
    writeVerdictFile(path.join(runs, `owner__repo-${NUMBER}-${sha('7').slice(0, 12)}-delta-${HEAD.slice(0, 12)}`), work({ repo: REPO, head: sha('7'), fromHead: HEAD, startedAt: at(22), finishedAt: at(23) }))
    assert.deepEqual(answers(), before, 'work verdicts in folders named like a pull request run')
    assert.ok(fs.existsSync(path.join(runs, WORK_RUNS_FOLDER)))
    assert.ok(fs.existsSync(path.join(runs, `owner__repo-${NUMBER}-${sha('9').slice(0, 12)}`, VERDICT_FILE)))
  })

  it('and a pull request verdict is no round of the branch', () => {
    const runs = tempDir()
    writeVerdictFile(path.join(runs, WORK_RUNS_FOLDER, workRunDirName(REPO, 'feat/x', sha('1'), null)), pr(sha('1'), 0))
    assert.deepEqual(workRuns(runs, REPO, 'feat/x'), [])
  })
})
