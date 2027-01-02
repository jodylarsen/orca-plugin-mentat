import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import nodeFs, * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it, type TestContext } from 'node:test'
import type { GhOutcome } from './github-cli'
import { createPrTools } from './pr-mcp'
import { fastFolder, fastWorkKey } from './pr-review-fast'
import { runGit } from './pr-review-git'
import { runsRoot } from './pr-review-mcp'
import { VERDICT_FILE, VERDICT_SCHEMA, writeVerdictFile } from './pr-review'
import { WORK_RUNS_FOLDER, workRunDirName } from './pr-review-process'
import { HEARTBEAT_MS, cannotRunResult, finishResult, lastHeartbeat, readResultFile, resultOf, startHeartbeat, writeResultFile, writeReviewedHead, type ResultVerdict, type ReviewMode } from './pr-review-result'
import { createTaskTools } from './task-mcp'

const dirs: string[] = []
const tmp = (): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-pr-')))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const ok = (value: unknown): GhOutcome => ({ started: true, code: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr: '' })
const failed = (stderr: string, code: number | null = 1): GhOutcome => ({ started: true, code, stdout: '', stderr })
const EXIT: Record<string, number> = { clean: 0, findings: 1, error: 3 }
const URL = 'https://github.com/Acme/app/pull/7'

const sections = (more: Record<string, unknown> = {}) => ({
  summary: 'One change.\n\n```text\na -> b\n```',
  criteria: [{ criterion: 'npm test passes', output: '\u001b[32mpass 12\u001b[0m' }],
  decisions: [],
  mergeDanger: { door: 'two-way', blastRadius: 'small' },
  ...more
})

/** A work tree on `feat/x`, two commits ahead of `origin/main`, with a fake GitHub that has the branch pushed. */
function setup(options: { origin?: string; foreign?: string; intercept?: (args: readonly string[]) => GhOutcome | null } = {}) {
  const root = tmp()
  const stateDir = tmp()
  const git = (...args: string[]): string => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' }).trim()
  const commit = (file: string, text: string): string => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), text)
    git('add', '--all')
    git('commit', '-q', '-m', file)
    return git('rev-parse', 'HEAD')
  }
  git('init', '-q', '-b', 'main')
  git('remote', 'add', 'origin', options.origin ?? 'git@github.com:Acme/app.git')
  const base = commit('a.ts', '1\n')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  git('checkout', '-q', '-b', 'feat/x')
  commit('src/b.ts', '2\n')
  const head = commit('a.ts', '3\n')

  const github: { pushed: string | null; base: string; prefixed: boolean; open: Record<string, unknown>[]; bodies: string[] } = { pushed: head, base, prefixed: false, open: [], bodies: [] }
  const calls: string[][] = []
  const clock = { now: 5_000 }
  const make = (args: readonly string[]): GhOutcome => {
    github.bodies.push(fs.readFileSync((args.find((a) => a.startsWith('--body-file=')) as string).slice(12), 'utf8'))
    github.open.push({ number: 7, url: URL, headRefName: 'feat/x', baseRefName: 'main', headRefOid: github.pushed, isCrossRepository: false })
    return ok(`${URL}\n`)
  }
  const gh = async (args: readonly string[]): Promise<GhOutcome> => {
    calls.push([...args])
    const answer = options.intercept?.(args)
    if (answer) return answer
    if (args[1] === 'list') return ok(github.open)
    if (args[1] === 'create') return make(args)
    if (args[3] === 'repos/Acme/app/pulls/7') {
      const pr = github.open.find((p) => p.number === 7)
      return pr ? ok({ number: 7, state: 'open', html_url: URL, head: { ref: pr.headRefName, sha: pr.headRefOid, repo: { full_name: 'Acme/app' } }, base: { ref: pr.baseRefName } }) : failed('gh: Not Found (HTTP 404)')
    }
    const ref = (name: string, sha: string) => ({ ref: `refs/heads/${name}`, object: { sha, type: 'commit' } })
    if (args[3] === 'repos/Acme/app/git/ref/heads/feat/x') {
      if (github.prefixed) return ok([ref('feat/x-2', head), ref('feat/xy', head)])
      return github.pushed ? ok(ref('feat/x', github.pushed)) : failed('gh: Not Found (HTTP 404)')
    }
    if (args[3] === 'repos/Acme/app/git/ref/heads/main') return ok(ref('main', github.base))
    const compared = /^repos\/Acme\/app\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})\?per_page=1$/.exec(args[3])
    if (compared && args[5] === '.merge_base_commit.sha') return ok(`${git('merge-base', compared[1], compared[2])}\n`)
    return failed(`unexpected ${args.join(' ')}`)
  }
  const scope = async () => ({ host: 'local', project: 'acme/app', worktreePath: root, branch: 'feat/x' })
  const tools = createPrTools({ stateDir, scope, now: () => clock.now, git: runGit, gh, forge: { settings: () => ({ apiUrl: '', tokenFile: '', prOpen: { forgeUser: '', maxOpenPrs: 0, problems: [] } }) }, knownSecrets: () => ['forge-secret-1'], outwardProblem: async () => options.foreign ?? null })
  const tasks = createTaskTools({ stateDir, scope, now: () => 5_000, agent: () => 'claude' })
  let runs = 0
  /** Leaves the verdict file of a review of this branch, as the review tool does, and returns its folder. */
  const verdictOf = (of: { head: string; fromHead?: string; base?: string; verdict?: 'clean' | 'findings'; at: number }): string => {
    const dir = path.join(stateDir, 'pr-review', WORK_RUNS_FOLDER, workRunDirName('Acme/app', 'feat/x', of.head, of.fromHead ?? null))
    const at = new Date(of.at * 60_000).toISOString()
    const verdict = of.verdict ?? 'clean'
    writeVerdictFile(dir, { schema: VERDICT_SCHEMA, kind: 'work', repo: 'Acme/app', branch: 'feat/x', head: of.head, base: of.base ?? base, baseRef: 'origin/main', fromHead: of.fromHead ?? null, diffHash: 'd'.repeat(64), round: 1, verdict, errorKind: null, providers: [{ name: 'codex', verdict, errorKind: null }], startedAt: at, finishedAt: at })
    return dir
  }
  /** Leaves what a finished review leaves. */
  const reviewed = (verdict: ResultVerdict, { repository = 'github.com/acme/app', mode = 'work', ...rest }: { mode?: ReviewMode;  head?: string; base?: string; startedAt?: number; finishedAt?: number | null; fromHead?: string; outDir?: string; repository?: string | null; detail?: string } = {}): string => {
    const of = { ...rest, repository }
    runs += 1
    const runId = String(runs).padStart(32, '0')
    const dir = path.join(runsRoot(stateDir), runId)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ runId, repoDir: root, pid: 1, startedAt: of.startedAt ?? runs, mode, repository: of.repository }))
    writeReviewedHead(path.join(dir, 'result.json'), of.head ?? head)
    const finishedAt = of.finishedAt === undefined ? (of.startedAt ?? runs) : of.finishedAt
    writeResultFile(path.join(dir, 'result.json'), { ...(finishedAt === null ? {} : { finishedAt }), ...resultOf({ exitCode: EXIT[verdict], round: 1, outDir: of.outDir, ...(of.detail ? { detail: of.detail } : {}), reviewed: { head: of.head ?? head, base: of.base ?? base, baseRef: 'origin/main', fromHead: of.fromHead ?? null, scope: of.fromHead ? 'delta' : 'whole', mode } }) })
    return runId
  }
  const build = (more: Record<string, unknown> = {}): Promise<any> => tools.call('pr_body', sections(more))
  const open = (more: Record<string, unknown> = {}): Promise<any> => tools.call('pr_open', { title: 'Add b', ...more })
  const creates = (): string[][] => calls.filter((c) => c[1] === 'create')
  return { root, stateDir, git, commit, base, head, github, calls, clock, verdictOf, make, tasks, reviewed, build, open, creates }
}

describe('pr_body', () => {
  it('reads the changed files, the tasks and the commits itself, and says the review is owed', async () => {
    const s = setup()
    await s.tasks.call('task_plan', { steps: [{ subject: 'Write b', status: 'done' }] })
    const made = await s.build()
    assert.equal(made.head, s.head)
    assert.equal(made.base, 'main')
    assert.equal(made.review, 'owed: no finished review of this commit is on record')
    assert.match(made.body, /```text\nM a\.ts\nsrc\/\n {2}A b\.ts\n```/)
    assert.match(made.body, / {4}pass 12\n/, 'terminal codes are out')
    assert.match(made.body, / {2}- `Write b`: completed\n/)
    assert.match(made.body, /\*\*Review:\*\* review owed: no finished review/)
    assert.equal(fs.readFileSync(made.body_file, 'utf8'), made.body)
    assert.equal(s.calls.length, 0, 'it reaches no forge')
  })

  it('names the clean verdict for exactly this commit', async () => {
    const s = setup()
    const runId = s.reviewed('clean')
    const made = await s.build()
    assert.equal(made.review, 'clean')
    assert.match(made.body, new RegExp(`verdict clean for commit ${s.head}, measured from ${s.base} \\(whole review, round 1, run ${runId}\\)`))
    s.commit('c.ts', '4\n')
    assert.match((await s.build()).review, /^owed: no finished review/, 'a new commit is unreviewed')
  })

  it('says which reviewer a review waits for and when it is back, not only that a review is owed', async () => {
    const s = setup()
    s.reviewed('error', { detail: 'google exited 3; waiting for reviewer google, expected back 2027-01-02T08:43:28.000Z (its usage limit is used up)' })
    const made = await s.build()
    assert.match(made.review, /^owed: waiting for reviewer google, expected back 2027-01-02T08:43:28\.000Z \(run 0+1 has ended; the other reviewers' answers do not make a clean review, so start a new review once it is back\)$/)
    await assert.rejects(s.open(), /waiting for reviewer google, expected back 2027-01-02T08:43:28\.000Z/)
  })

  it('takes the newest review of the commit, whatever came before', async () => {
    const s = setup()
    s.reviewed('clean', { startedAt: 10 })
    s.reviewed('findings', { startedAt: 20 })
    assert.match((await s.build()).review, /^owed: the newest review of this commit \(run 0+2\) ended with findings/)
    s.reviewed('error', { startedAt: 30 })
    assert.match((await s.build()).review, /ended with error/)
    s.reviewed('clean', { startedAt: 40 })
    assert.equal((await s.build()).review, 'clean')
  })

  it('judges reviews that overlap by when they finished: only a clean one that finished after every other counts', async () => {
    const cases: Array<[string, Array<[ResultVerdict, number, number | null]>, RegExp]> = [
      ['findings that started first and finished last', [['findings', 10, 40], ['clean', 20, 30]], /^owed: the newest review of this commit \(run 0+1\) ended with findings/],
      ['an error that started first and finished last', [['error', 10, 40], ['clean', 20, 30]], /^owed: .* ended with error/],
      ['both at the same time', [['clean', 20, 30], ['findings', 10, 30]], /^owed: .* ended with findings/],
      ['one of several finished later', [['findings', 1, 10], ['clean', 2, 20], ['error', 3, 30], ['clean', 4, 25]], /^owed: .*\(run 0+3\) ended with error/],
      ['findings that do not say when', [['findings', 1, null], ['clean', 20, 30]], /^owed: .* ended with findings/],
      ['a clean one that does not say when', [['findings', 1, 2], ['clean', 20, null]], /^owed: .* ended with findings/],
      ['a clean one that started first and finished last', [['clean', 10, 50], ['findings', 20, 40]], /^clean$/],
      ['clean ones only, of an older version', [['clean', 1, null]], /^clean$/]
    ]
    for (const [name, runs, what] of cases) {
      const s = setup()
      for (const [verdict, startedAt, finishedAt] of runs) s.reviewed(verdict, { startedAt, finishedAt })
      assert.match((await s.build()).review, what, name)
    }
  })

  it('does not count a clean review measured from another base, or one whose result cannot be read', async () => {
    const s = setup()
    const between = s.git('rev-parse', 'HEAD~1')
    const runId = s.reviewed('clean', { base: between })
    assert.match((await s.build()).review, /^owed: .* measured from another base/)
    fs.writeFileSync(path.join(runsRoot(s.stateDir), runId, 'result.json'), '{"verdict":"clean"}')
    assert.match((await s.build()).review, /^owed: a review of this commit \(run 0+1\) has a result that cannot be read/)
  })

  /** Cuts the result of a run off in the middle, at the time `at`. */
  const truncate = (s: ReturnType<typeof setup>, runId: string, at: number): void => {
    const file = path.join(runsRoot(s.stateDir), runId, 'result.json')
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').slice(0, 40))
    fs.utimesSync(file, new Date(at), new Date(at))
  }

  it('lets no older clean review stand for a newer one of the same commit whose result cannot be read', async () => {
    const s = setup()
    s.reviewed('clean', { startedAt: 10_000 })
    truncate(s, s.reviewed('findings', { startedAt: 20_000 }), 20_000)
    assert.match((await s.build()).review, /^owed: a review of this commit \(run 0+2\) has a result that cannot be read, so what it found is not known/)
    await assert.rejects(s.open(), /is owed \(a review of this commit \(run 0+2\) has a result that cannot be read/)
    assert.equal(s.calls.length, 0)
    s.reviewed('clean', { startedAt: 30_000 })
    assert.equal((await s.build()).review, 'clean', 'a clean one that finished later counts')
  })

  it('counts a run that broke after its reviewers had started against an older clean one', async () => {
    const s = setup()
    s.reviewed('clean', { startedAt: 10_000 })
    const file = path.join(runsRoot(s.stateDir), s.reviewed('findings', { startedAt: 20_000 }), 'result.json')
    writeResultFile(file, { ...cannotRunResult('ENOSPC'), finishedAt: 20_000 })
    assert.match((await s.build()).review, /^owed: the newest review of this commit \(run 0+2\) ended with cannot-run/)
    fs.rmSync(`${file}.head`)
    assert.equal((await s.build()).review, 'clean', 'one that reached no reviewer is no review')
  })

  it('takes an unreadable result of another commit for no review of this one, and one of no known commit for a review of any', async () => {
    const s = setup()
    s.reviewed('clean', { startedAt: 10_000 })
    const other = s.reviewed('findings', { head: s.base, startedAt: 20_000 })
    truncate(s, other, 20_000)
    assert.equal((await s.build()).review, 'clean')
    fs.rmSync(path.join(runsRoot(s.stateDir), other, 'result.json.head'))
    s.reviewed('clean', { startedAt: 30_000 })
    assert.match((await s.build()).review, /^owed: the result of review run 0+2 cannot be read, and its folder does not say which commit it reviewed/)
    fs.rmSync(path.join(runsRoot(s.stateDir), other), { recursive: true })
    assert.equal((await s.build()).review, 'clean')
  })

  it('counts a review that reached the reviewers and left no result as one whose outcome is not known, until a clean one finishes after it', async () => {
    const s = setup()
    s.reviewed('clean', { startedAt: 10_000 })
    const dir = path.join(runsRoot(s.stateDir), s.reviewed('findings', { startedAt: 20_000 }))
    fs.rmSync(path.join(dir, 'result.json'))
    fs.writeFileSync(path.join(dir, 'result.json.alive'), '1 20000\n')
    s.clock.now = 21_000
    assert.match((await s.build()).review, /^owed: a review of this commit \(run 0+2\) has left no result: it is still running, or it was stopped/)
    s.reviewed('clean', { startedAt: 30_000 })
    assert.match((await s.build()).review, /has left no result/, 'it may still be running')
    fs.writeFileSync(path.join(dir, 'result.json.done'), '1 20000\n')
    assert.equal((await s.build()).review, 'clean', 'it says itself that it ended, and when')
    fs.writeFileSync(path.join(dir, 'result.json.done'), '1 30000\n')
    assert.match((await s.build()).review, /^owed: a review of this commit \(run 0+2\) has left no result: it ended/, 'the clean one must have finished later')
    // One that ended before it had a commit reviewed nothing.
    fs.rmSync(path.join(dir, 'result.json.head'))
    assert.equal((await s.build()).review, 'clean')
  })

  it('takes nothing but the mark a run leaves at its end for the time it ended: without one it blocks every clean one', async () => {
    const s = setup()
    const dir = path.join(runsRoot(s.stateDir), s.reviewed('findings', { startedAt: 10_000 }))
    fs.rmSync(path.join(dir, 'result.json'))
    s.reviewed('clean', { startedAt: 20_000 })
    s.clock.now = 60 * 60_000
    const noEnd = /^owed: a review of this commit \(run 0+1\) has left no result, and nothing says when it ended.* removes it/
    assert.match((await s.build()).review, noEnd)
    for (const alive of ['garbage', '1 10000\n', '1 14000\n']) {
      fs.writeFileSync(path.join(dir, 'result.json.alive'), alive)
      assert.match((await s.build()).review, noEnd, `a sign of life is no end: ${alive}`)
    }
    for (const done of ['', 'garbage', '1 1', '1 19999', '1 -5\n', '1 1.5\n']) {
      fs.writeFileSync(path.join(dir, 'result.json.done'), done)
      assert.match((await s.build()).review, noEnd, `a mark that is cut off or damaged is none: ${JSON.stringify(done)}`)
    }
    fs.writeFileSync(path.join(dir, 'result.json.done'), '1 20000\n')
    assert.match((await s.build()).review, /^owed: a review of this commit \(run 0+1\) has left no result: it ended/)
    fs.writeFileSync(path.join(dir, 'result.json.done'), '1 19999\n')
    assert.equal((await s.build()).review, 'clean')
  })

  /** A review that starts at 10:00:00 and gives its signs of life with the real code; `at` moves the clock, `failWrites` makes every later write of it fail. */
  const running = (t: TestContext) => {
    const s = setup()
    const start = Date.parse('2026-01-05T10:00:00Z')
    const file = path.join(runsRoot(s.stateDir), s.reviewed('findings', { startedAt: start }), 'result.json')
    const result = readResultFile(file)
    assert.ok(result.ok)
    fs.rmSync(file)
    t.mock.timers.enable({ apis: ['setInterval'] })
    s.clock.now = start
    const stop = startHeartbeat(file, () => s.clock.now)
    const at = (minutes: number): number => {
      while (s.clock.now < start + minutes * 60_000) {
        s.clock.now += HEARTBEAT_MS
        t.mock.timers.tick(HEARTBEAT_MS)
      }
      return s.clock.now
    }
    const failWrites = (fails: (name: string) => boolean): void => {
      const write = nodeFs.writeFileSync
      t.mock.method(nodeFs, 'writeFileSync', ((name: string, ...rest: [string]) => {
        if (String(name).startsWith(file) && fails(String(name))) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
        return write(name, ...rest)
      }) as typeof write)
    }
    return { s, file, start, stop, at, failWrites, result: result.result }
  }

  it('lets no clean review count over one whose signs of life stopped before it ended and whose result is lost', async (t) => {
    const { s, file, start, stop, at, failWrites, result } = running(t)
    failWrites(() => true)
    const clean = at(1)
    s.reviewed('clean', { startedAt: start, finishedAt: clean })
    const ended = at(2)
    stop()
    assert.equal(lastHeartbeat(file), start, 'the last sign that was written is that of 10:00:00')
    s.clock.now = start + 11 * 60_000
    assert.match((await s.build()).review, /^owed: a review of this commit \(run 0+1\) has left no result, and nothing says when it ended/)
    const warnings: string[] = []
    assert.throws(() => finishResult(file, result, ended, (text) => warnings.push(text)), /ENOSPC/)
    assert.match(warnings.join('\n'), /ENOSPC/, 'a mark that cannot be written is said')
    s.reviewed('clean', { startedAt: start, finishedAt: start + 10 * 60_000 })
    assert.match((await s.build()).review, /nothing says when it ended/, 'no later clean one can be told to be later')
    await assert.rejects(s.open(), /nothing says when it ended/)
    assert.equal(s.calls.length, 0)
  })

  it('dates a review whose result could not be written by the mark it left at its end', async (t) => {
    const { s, file, start, stop, at, failWrites, result } = running(t)
    failWrites((name) => !name.startsWith(`${file}.done`))
    s.reviewed('clean', { startedAt: start, finishedAt: at(1) })
    const ended = at(2)
    stop()
    assert.throws(() => finishResult(file, result, ended, assert.fail), /ENOSPC/)
    s.clock.now = start + 11 * 60_000
    assert.match((await s.build()).review, /^owed: a review of this commit \(run 0+1\) has left no result: it ended/)
    s.reviewed('clean', { startedAt: start, finishedAt: ended + 1 })
    assert.equal((await s.build()).review, 'clean', 'one that finished after a proven end counts')
  })

  it('needs no mark of the end when the result is there', async (t) => {
    const { s, file, start, stop, at, failWrites, result } = running(t)
    failWrites((name) => name.startsWith(`${file}.done`))
    const ended = at(2)
    stop()
    const warnings: string[] = []
    finishResult(file, result, ended, (text) => warnings.push(text))
    assert.equal(warnings.length, 1)
    s.reviewed('clean', { startedAt: start, finishedAt: ended })
    assert.match((await s.build()).review, /ended with findings/)
    s.reviewed('clean', { startedAt: start, finishedAt: ended + 1 })
    assert.equal((await s.build()).review, 'clean')
  })

  it('looks for a missing result once more after the sign of life, because the review can end between the two', async (t) => {
    const s = setup()
    const file = path.join(runsRoot(s.stateDir), s.reviewed('findings', { startedAt: 10_000, finishedAt: 40_000 }), 'result.json')
    fs.writeFileSync(`${file}.alive`, '1 20000\n')
    s.reviewed('clean', { startedAt: 30_000 })
    s.clock.now = 60 * 60_000
    const result = fs.readFileSync(file, 'utf8')
    fs.rmSync(file)
    const read = nodeFs.readFileSync
    t.mock.method(nodeFs, 'readFileSync', ((name: string, ...rest: [BufferEncoding]) => {
      const text = read(name, ...rest)
      if (name === `${file}.alive`) nodeFs.writeFileSync(file, result)
      return text
    }) as typeof read)
    assert.match((await s.build()).review, /^owed: the newest review of this commit \(run 0+1\) ended with findings/)
  })

  it('counts a review measured from the tip of the base branch, as one of a pull request is', async () => {
    const s = setup()
    s.git('checkout', '-q', 'main')
    const tip = s.commit('other.ts', '9\n')
    s.git('update-ref', 'refs/remotes/origin/main', tip)
    s.git('checkout', '-q', 'feat/x')
    s.reviewed('clean', { base: tip })
    assert.equal((await s.build()).review, 'clean')
  })

  /** Whole reviews of `whole` commits after `head`, and one commit more that only a delta review has seen. */
  function deltaAfter(whole: number, base?: string) {
    const s = setup()
    const heads = Array.from({ length: whole }, (_, i) => s.commit(`w${i}.ts`, `${i}\n`))
    heads.forEach((head, i) => s.verdictOf({ head, at: i + 1, base, verdict: 'findings' }))
    const from = heads.at(-1) as string
    const head = s.commit('last.ts', 'x\n')
    const outDir = s.verdictOf({ head, fromHead: from, at: 10, base })
    s.reviewed('clean', { head, base, fromHead: from, outDir })
    s.github.pushed = head
    return { ...s, heads, last: head, outDir }
  }

  it('counts a clean delta review only after as many whole reviews as the review process asks for', async () => {
    const enough = deltaAfter(3)
    assert.equal((await enough.build()).review, 'clean')
    assert.equal((await enough.open()).number, 7)
    const few = deltaAfter(2)
    assert.match((await few.build()).review, /^owed: .* is clean, but it covers only the changes since [0-9a-f]{12}, and the whole reviews it needs/)
    await assert.rejects(few.open(), /is owed .*whole reviews it needs/)
    assert.equal(few.creates().length, 0)
  })

  it('counts no delta review that starts elsewhere, has lost its record, or follows whole reviews of other work or another base', async () => {
    const lost = deltaAfter(3)
    fs.rmSync(path.join(lost.outDir, VERDICT_FILE))
    assert.match((await lost.build()).review, /^owed: .*whole reviews it needs/)

    const gap = deltaAfter(3)
    const outDir = gap.verdictOf({ head: gap.last, fromHead: gap.heads[0], at: 11 })
    gap.reviewed('clean', { head: gap.last, fromHead: gap.heads[0], outDir })
    assert.match((await gap.build()).review, /^owed: .*whole reviews it needs/, 'it does not start at the last whole review')

    const moved = deltaAfter(3)
    moved.verdictOf({ head: moved.heads[1], at: 2, base: moved.head })
    assert.match((await moved.build()).review, /^owed: .*whole reviews it needs/, 'one whole review was measured from another merge base')

    const chain = deltaAfter(3)
    const next = chain.commit('next.ts', 'y\n')
    chain.reviewed('clean', { head: next, fromHead: chain.last, outDir: chain.verdictOf({ head: next, fromHead: chain.last, at: 12 }) })
    assert.equal((await chain.build()).review, 'clean', 'a delta review that starts at a delta review')
  })

  it('lets no clean delta review outweigh findings on the same commit, only a whole one', async () => {
    const s = deltaAfter(3)
    s.reviewed('findings', { head: s.last, fromHead: s.heads[2], outDir: s.outDir })
    s.reviewed('clean', { head: s.last, fromHead: s.heads[2], outDir: s.outDir })
    assert.match((await s.build()).review, /^owed: .* ended with findings; a clean review of only the later changes/)
    s.reviewed('clean', { head: s.last })
    assert.equal((await s.build()).review, 'clean')
  })

  it('refuses a missing section, a claim about the review, a secret and an unknown base, and stores nothing', async () => {
    const s = setup()
    await assert.rejects(s.build({ criteria: undefined }), /No body was built:\n- criteria must be a list/)
    await assert.rejects(s.build({ review: 'clean' }), /takes no field "review"/)
    await assert.rejects(s.build({ criteria: [{ criterion: 'x', output: 'token forge-secret-1' }] }), (err: Error) => /forge token/.test(err.message) && !err.message.includes('forge-secret-1'))
    await assert.rejects(s.build({ base: 'release' }), /knows no branch release of origin/)
    for (const base of ['--output=x', 'a..b', 3, '']) await assert.rejects(s.build({ base }), /base must be the name of a branch/)
    assert.equal(fs.existsSync(path.join(s.stateDir, 'pr-bodies')), false)
  })

  it('refuses the base branch itself, a detached head and work without a change', async () => {
    const s = setup()
    s.git('checkout', '-q', 'main')
    await assert.rejects(s.build(), /is main, the base itself/)
    s.git('checkout', '-q', '-b', 'empty')
    await assert.rejects(s.build(), /changes nothing that main lacks/)
    s.git('checkout', '-q', '--detach')
    await assert.rejects(s.build(), /no branch is checked out/)
  })
})

describe('pr_open', () => {
  it('files queued Medium findings only on the verified PR and links them once across retries', async () => {
    const s = setup({ intercept: args => {
      if (args[0] === 'issue' && args[1] === 'create') return ok('https://github.com/Acme/app/issues/25\n')
      if (args[3] === 'repos/Acme/app/issues/7/comments') return ok({ id: 66 })
      return null
    } })
    const dir = fastFolder(path.join(s.stateDir, 'pr-review'), fastWorkKey('github.com/acme/app', 'feat/x'))
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'screen.json'), JSON.stringify({ head: s.head, blocked: false, rounds: 2, medium: ['a.ts edge case'] }))
    s.reviewed('clean')
    await s.build()
    assert.equal(s.calls.length, 0)
    assert.deepEqual((await s.open()).medium_issues, [25])
    assert.deepEqual((await s.open()).medium_issues, [25])
    assert.equal(s.calls.filter(c => c[0] === 'issue').length, 1)
    assert.equal(s.calls.filter(c => c.at(-1)?.includes('#25')).length, 1)
  })

  it('opens the pull request with the body that was built, and never pushes or merges', async () => {
    const s = setup()
    s.reviewed('clean')
    const { body } = await s.build()
    assert.deepEqual(await s.open({ draft: true }), { url: URL, number: 7, base: 'main', head: s.head, already_open: false })
    assert.deepEqual(s.github.bodies, [body])
    const [call] = s.creates()
    assert.deepEqual([...call.slice(0, 7), call[8]], ['pr', 'create', '-R', 'github.com/Acme/app', '--head=feat/x', '--base=main', '--title=Add b', '--draft'])
    assert.equal(s.calls.some((c) => c.includes('merge') || c.includes('push') || c.includes('POST')), false)
  })

  it('refuses without a clean review of this commit, before it asks GitHub anything', async () => {
    const s = setup()
    await s.build()
    await assert.rejects(s.open(), /the review of [0-9a-f]{40} is owed \(no finished review/)
    s.reviewed('findings')
    await s.build()
    await assert.rejects(s.open(), /ended with findings/)
    assert.equal(s.calls.length, 0)
  })

  it('refuses without a body for this commit, and with one that says the review is owed', async () => {
    const s = setup()
    await s.build()
    s.reviewed('clean')
    await assert.rejects(s.open(), /does not name the newest review.*Call pr_body again/)
    await s.build()
    const next = s.commit('c.ts', '4\n')
    s.reviewed('clean', { head: next })
    s.github.pushed = next
    await assert.rejects(s.open(), /pr_body has built no body for/)
    assert.equal(s.calls.length, 0)
    await s.build()
    assert.equal((await s.open()).head, next)
  })

  it('refuses a body kept for more than 30 days, whether or not another was built since', async () => {
    const s = setup()
    s.reviewed('clean')
    await s.build()
    s.clock.now += 30 * 24 * 60 * 60_000
    s.clock.now += 1
    await assert.rejects(s.open(), /has built no body for [0-9a-f]{40} in the last 30 days/)
    await s.build()
    assert.equal((await s.open()).number, 7)
  })

  it('refuses when the base has moved on GitHub so that the pull request would show other changes', async () => {
    const s = setup()
    s.reviewed('clean')
    await s.build()
    // The first commit of the branch was merged, which this work tree has not fetched.
    s.github.base = s.git('rev-parse', 'HEAD~1')
    await assert.rejects(s.open(), new RegExp(`main has moved on GitHub, .* changes since ${s.github.base}\\. The review and the body cover those since ${s.base}`))
    assert.equal(s.creates().length, 0)
  })

  it('returns no open pull request whose changes are not the reviewed ones any more, because its base has moved', async () => {
    const s = setup()
    s.reviewed('clean')
    await s.build()
    await s.open()
    s.github.base = s.git('rev-parse', 'HEAD~1')
    await assert.rejects(s.open(), (err: Error) => /^pull request #7 .* is open already and was not changed\. Leave its body as it is: main has moved on GitHub/.test(err.message))
    s.github.base = s.base
    assert.equal((await s.open()).already_open, true)
    const blind: { on: boolean } = { on: false }
    const t = setup({ intercept: (args) => (blind.on && String(args[3]).includes('/compare/') ? failed('gh: Bad Gateway (HTTP 502)') : null) })
    t.reviewed('clean')
    await t.build()
    await t.open()
    blind.on = true
    await assert.rejects(t.open(), /#7 .* could not compare main with/)
  })

  it('confirms no pull request whose reviewed range changed while it was opened, and names it', async () => {
    const s: ReturnType<typeof setup> = setup({
      intercept: (args) => {
        if (args[1] === 'create') s.github.base = s.git('rev-parse', 'HEAD~1')
        return null
      }
    })
    s.reviewed('clean')
    await s.build()
    await assert.rejects(s.open(), new RegExp(`pull request #7 \\(${URL}\\) was opened.*Do not report it as done.*main has moved on GitHub.*The reviewed range changed.*the owner closes`))
    assert.equal(s.creates().length, 1)
  })

  it('reads the pull request it opened back by its number, and reports no success for one it cannot confirm', async () => {
    const run = async (over: { moved?: boolean; pull?: GhOutcome; list?: GhOutcome }): Promise<any> => {
      const s: ReturnType<typeof setup> = setup({
        intercept: (args) => {
          if (args[1] === 'create' && over.moved) {
            // The branch moved after the check that it is pushed.
            s.github.pushed = s.base
            return s.make(args)
          }
          if (s.creates().length === 0) return null
          return (args[1] === 'list' ? over.list : String(args[3]).includes('/pulls/') ? over.pull : undefined) ?? null
        }
      })
      s.reviewed('clean')
      await s.build()
      return s.open()
    }
    const down = failed('gh: Bad Gateway (HTTP 502)')
    for (const list of [down, ok([])]) {
      await assert.rejects(run({ moved: true, list }), /#7 .* has it at commit/)
      assert.equal((await run({ list })).number, 7)
      for (const pull of [down, ok({}), ok({ number: 7, state: 'closed' })]) await assert.rejects(run({ pull, list }), /#7 \(https:.*\) was opened, but it could not be read back, .*Do not report it as done/)
    }
    assert.equal((await run({ pull: down })).number, 7, 'the list has it')
  })

  it('opens it when the base has only gained commits beside the work', async () => {
    const s = setup()
    s.reviewed('clean')
    await s.build()
    s.git('checkout', '-q', 'main')
    s.github.base = s.commit('other.ts', '9\n')
    s.git('checkout', '-q', 'feat/x')
    assert.equal((await s.open()).number, 7)
  })

  it('refuses when GitHub cannot say what the pull request would show', async () => {
    for (const answer of [failed('gh: Not Found (HTTP 404)'), ok('null\n'), ok('')]) {
      const s = setup({ intercept: (args) => (String(args[3]).includes('/compare/') ? answer : null) })
      s.reviewed('clean')
      await s.build()
      await assert.rejects(s.open(), /could not compare main with/)
      assert.equal(s.creates().length, 0)
    }
  })

  const setOrigin = (s: ReturnType<typeof setup>, url: string): string => s.git('remote', 'set-url', 'origin', url)

  it('publishes a body only to the repository it was built for, also when origin names a fork with the same commits now', async () => {
    const s = setup({ origin: 'git@github.com:Acme/private.git' })
    s.reviewed('clean', { repository: 'github.com/acme/private' })
    await s.build()
    for (const url of ['git@github.com:Acme/public.git', 'https://github.com/Other/private.git']) {
      setOrigin(s, url)
      // The fork has a review of its own, so only the body is about the other repository.
      s.reviewed('clean', { repository: url.includes('Other') ? 'github.com/other/private' : 'github.com/acme/public' })
      await assert.rejects(s.open(), /no pull request was opened: the body was built for github\.com\/acme\/private, and origin is github\.com\/(acme\/public|other\/private) now/)
    }
    assert.equal(s.calls.length, 0, 'nothing is sent, and nothing is asked')
  })

  it('takes another spelling of the same origin for the same repository', async () => {
    const s = setup()
    s.reviewed('clean')
    await s.build()
    setOrigin(s, 'ssh://git@ssh.github.com:443/acme/App.git')
    await assert.rejects(s.open(), (err: Error) => !/was built for/.test(err.message), 'the fake GitHub knows only one spelling')
    assert.ok(s.calls.length > 0, 'it got as far as asking GitHub')
    setOrigin(s, 'https://github.com/Acme/app')
    assert.equal((await s.open()).number, 7)
  })

  it('refuses a body that does not say for which repository it was built', async () => {
    const s = setup()
    s.reviewed('clean')
    const { body_file: file } = await s.build()
    const json = (file as string).replace(/\.md$/, '.json')
    const { repository, ...rest } = JSON.parse(fs.readFileSync(json, 'utf8'))
    assert.equal(repository, 'github.com/acme/app')
    fs.writeFileSync(json, JSON.stringify(rest))
    await assert.rejects(s.open(), /pr_body has built no body/)
  })

  it('counts a clean review only for the repository it was made for, and findings for every one', async () => {
    const s = setup()
    s.reviewed('clean', { repository: 'github.com/acme/other' })
    assert.match((await s.build()).review, /^owed: the clean review of this commit \(run 0+1\) was made for github\.com\/acme\/other, and origin is github\.com\/acme\/app/)
    await assert.rejects(s.open(), /was made for github\.com\/acme\/other/)
    const old = setup()
    old.reviewed('clean', { repository: null })
    assert.match((await old.build()).review, /^owed: .* does not say which repository it was made for/)
    s.reviewed('clean')
    assert.equal((await s.build()).review, 'clean')
    s.reviewed('findings', { repository: 'github.com/acme/other' })
    assert.match((await s.build()).review, /ended with findings/)
    assert.equal(s.calls.length, 0)
  })

  it('counts a clean review of a pull request for the forge it was read from, whatever origin was', async () => {
    const s = setup()
    const file = path.join(runsRoot(s.stateDir), s.reviewed('clean', { mode: 'pr' }), 'result.json')
    const result = JSON.parse(fs.readFileSync(file, 'utf8'))
    writeResultFile(file, { ...result, repository: 'forge.example/acme/app' })
    assert.match((await s.build()).review, /^owed: the clean review of this commit \(run 0+1\) was made for forge\.example\/acme\/app, and origin is github\.com\/acme\/app/)
    await assert.rejects(s.open(), /was made for forge\.example\/acme\/app/)
    writeResultFile(file, { ...result, repository: 'github.com/acme/app' })
    assert.equal((await s.build()).review, 'clean')
  })

  it('never takes the repository of origin for the one a pull request was read from', async () => {
    const s = setup()
    // run.json names origin's repository, as an older run of a pull request does, and the result names none.
    s.reviewed('clean', { mode: 'pr' })
    assert.match((await s.build()).review, /^owed: the clean review of this commit \(run 0+1\) does not say which repository it was made for/)
    await assert.rejects(s.open(), /does not say which repository it was made for/)
    assert.equal(s.calls.length, 0)
    s.reviewed('clean')
    assert.equal((await s.build()).review, 'clean', 'a review of committed work is made for the repository of origin')
  })

  it('counts no clean review whose run does not say whether it reviewed committed work or a pull request', async () => {
    const cases: Array<[string, 'run.json' | 'result.json', unknown]> = [
      ['the run record does not say', 'run.json', undefined],
      ['the result does not say', 'result.json', undefined],
      ['the two contradict each other', 'run.json', 'pr'],
      ['the run record says something else', 'run.json', 'branch']
    ]
    for (const [name, which, mode] of cases) {
      // Without a repository on either side nothing may match by both being unknown.
      for (const origin of [undefined, '/srv/app.git']) {
        const s = setup({ origin })
        const file = path.join(runsRoot(s.stateDir), s.reviewed('clean', origin ? { repository: null } : {}), which)
        assert.equal((await s.build()).review, 'clean', name)
        fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), mode }))
        assert.match((await s.build()).review, /^owed: the clean review of this commit \(run 0+1\) does not say which repository it was made for/, name)
        // What it found counts all the same.
        const found = path.join(runsRoot(s.stateDir), s.reviewed('findings'), which)
        fs.writeFileSync(found, JSON.stringify({ ...JSON.parse(fs.readFileSync(found, 'utf8')), mode }))
        assert.match((await s.build()).review, /ended with findings/, name)
      }
    }
  })

  it('refuses a body that was changed on disk or was built for another base', async () => {
    const s = setup()
    s.reviewed('clean')
    const { body_file: file } = await s.build()
    const json = (file as string).replace(/\.md$/, '.json')
    const stored = fs.readFileSync(json, 'utf8')
    fs.writeFileSync(json, stored.replace('two-way', 'one-way'))
    await assert.rejects(s.open(), /pr_body has built no body/)
    fs.writeFileSync(json, stored)
    s.git('update-ref', 'refs/remotes/origin/release', s.base)
    await assert.rejects(s.open({ base: 'release' }), /built for feat\/x into main, and this would be feat\/x into release/)
    assert.equal(s.creates().length, 0)
  })

  it('opens nothing from a session whose terminal belongs to another repository, and still builds a body', async () => {
    const s = setup({ foreign: 'this session works in acme/app, and its Orca terminal belongs to a worktree of acme/other' })
    s.reviewed('clean')
    assert.equal((await s.build()).review, 'clean')
    await assert.rejects(s.open(), /pr_open sends nothing: this session works in acme\/app/)
    assert.equal(s.calls.length, 0)
  })

  it('refuses a forge other than github.com while none is set', async () => {
    const s = setup({ origin: 'https://forge.example/Acme/app.git' })
    s.reviewed('clean', { repository: 'forge.example:443/acme/app' })
    await s.build()
    await assert.rejects(s.open(), /origin is on forge\.example, and that setting is empty or not valid\. Nothing was sent: the owner sets it/)
    assert.equal(s.calls.length, 0)
  })

  it('refuses a branch that is not pushed, or is at another commit on GitHub', async () => {
    const s = setup()
    s.reviewed('clean')
    await s.build()
    s.github.pushed = null
    await assert.rejects(s.open(), /has no branch feat\/x\. Push it first/)
    s.github.pushed = s.base
    await assert.rejects(s.open(), /is at another commit than your HEAD/)
    s.github.prefixed = true
    await assert.rejects(s.open(), /has no branch feat\/x\. Push it first/, 'only branches whose names start like it')
    assert.equal(s.creates().length, 0)
  })

  it('takes no open pull request at another commit for success, before or after the call to open one', async () => {
    const s = setup()
    s.reviewed('clean')
    await s.build()
    s.github.open.push({ number: 5, url: 'https://github.com/Acme/app/pull/5', headRefName: 'feat/x', baseRefName: 'main', headRefOid: s.base, isCrossRepository: false })
    await assert.rejects(s.open(), (err: Error) => /#5 .* has it at commit/.test(err.message) && err.message.includes(s.base) && /Leave its body as it is/.test(err.message))
    assert.equal(s.creates().length, 0)

    const raced: ReturnType<typeof setup> = setup({
      intercept: (args) => {
        if (args[1] !== 'create') return null
        raced.github.pushed = raced.base
        raced.make(args)
        return failed('gh ran over 30000 ms', null)
      }
    })
    raced.reviewed('clean')
    await raced.build()
    await assert.rejects(raced.open(), /#7 .* has it at commit/)
  })

  it('returns the pull request that is open already, and takes one of a fork for another', async () => {
    const s = setup()
    s.reviewed('clean')
    await s.build()
    s.github.open.push({ number: 3, url: 'https://github.com/Acme/app/pull/3', headRefName: 'feat/x', baseRefName: 'main', headRefOid: s.head, isCrossRepository: true })
    assert.equal((await s.open()).number, 7)
    const again = await s.open()
    assert.deepEqual([again.number, again.already_open], [7, true])
    assert.equal(s.creates().length, 1)
  })

  it('finds the pull request of a call that ended without an answer', async () => {
    const late: { make?: (args: readonly string[]) => GhOutcome } = {}
    const s = setup({
      intercept: (args) => {
        if (args[1] !== 'create') return null
        late.make?.(args)
        return failed('gh ran over 30000 ms', null)
      }
    })
    s.reviewed('clean')
    await s.build()
    await assert.rejects(s.open(), /was not found after the call to open it: gh ran over/)
    late.make = s.make
    assert.deepEqual([(await s.open()).number, (await s.open()).already_open], [7, true])
  })

  it('opens nothing when the open ones cannot be listed', async () => {
    const s = setup({ intercept: (args) => (args[1] === 'list' ? failed('', 4) : null) })
    s.reviewed('clean')
    await s.build()
    await assert.rejects(s.open(), /could not be listed: gh is not signed in/)
    assert.equal(s.creates().length, 0)
  })

  it('refuses a bad title, a body or another argument in the call, and a secret in the title', async () => {
    const s = setup()
    s.reviewed('clean')
    await s.build()
    await assert.rejects(s.open({ title: '' }), /title is required/)
    await assert.rejects(s.open({ title: 'a\nb' }), /title must be one line/)
    await assert.rejects(s.open({ body: 'x' }), /no argument "body".*comes from pr_body/)
    await assert.rejects(s.open({ draft: 'yes' }), /draft must be/)
    await assert.rejects(s.open({ title: 'forge-secret-1' }), /forge token/)
    assert.equal(s.creates().length, 0)
  })
})
