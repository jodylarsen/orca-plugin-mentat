/**
 * The result file of a review run (`--result-file`), what a run reports for it (round and
 * detail), and `--auto-delta`, with which the tool picks the kind of review of a pull request.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import nodeFs, * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import * as prReview from './pr-review'
import type { FetchFn, ProcessOutcome } from './pr-review'
import { DELTA_CAP_FOLDER, prCapKey } from './pr-review-delta-cap'
import { applyReviewProcess, defaultReviewProcess } from './pr-review-process'
import { clearResultFile, markState, HEAD_SUFFIX, DONE_SUFFIX, HEARTBEAT_MS, HEARTBEAT_SUFFIX, finishResult, readEnd, readReviewedHead, writeReviewedHead, cannotRunResult, RESULT_ANSWER_MAX_CHARS, answersOf, lastHeartbeat, readResultFile, resultFileArg, resultOf, startHeartbeat, validateResult, writeResultFile, type RunResultFile } from './pr-review-result'
import { EXIT, parseRunArgs, runPrReview, type RunDeps } from './pr-review-run'

const tempDirs: string[] = []
function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-result-test-'))
  tempDirs.push(d)
  return d
}
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const SHA = (c: string) => c.repeat(40)
const NOTHING = { head: null, base: null, baseRef: null, fromHead: null, scope: null, answers: [] }
const RANGE = { head: SHA('a'), base: SHA('b'), baseRef: 'origin/main', fromHead: null, scope: 'whole' as const, mode: 'work' as const }
const ANSWER = { reviewer: 'claude', verdict: 'clean' as const, text: 'No findings.', withheld: null }
const clean: RunResultFile = { exitCode: 0, verdict: 'clean', outDir: '/runs/x', round: 2, next: 'A new commit needs a new review.', detail: null, ...RANGE, answers: [ANSWER] }

describe('result file: what a run leaves', () => {
  it('carries when the run finished, and refuses a time that is none', () => {
    assert.deepEqual(validateResult({ ...clean, finishedAt: 5 }), { ok: true, result: { ...clean, finishedAt: 5 } })
    for (const finishedAt of [null, '5', 0, 1.5]) assert.equal(validateResult({ ...clean, finishedAt }).ok, false, String(finishedAt))
  })

  it('carries the repository a pull request was read from, and refuses one that is no text', () => {
    const repository = 'github.com/acme/app'
    assert.deepEqual(validateResult({ ...clean, repository }), { ok: true, result: { ...clean, repository } })
    for (const bad of [null, '', 5]) assert.equal(validateResult({ ...clean, repository: bad }).ok, false, String(bad))
  })

  it('carries whether committed work or a pull request was reviewed, and refuses anything else', () => {
    for (const mode of ['work', 'pr'] as const) assert.deepEqual(validateResult({ ...clean, mode }), { ok: true, result: { ...clean, mode } })
    for (const bad of [null, '', 'branch', 5]) assert.equal(validateResult({ ...clean, mode: bad }).ok, false, String(bad))
  })

  it('takes the verdict from the exit code, and a detail only for a run that gave no review', () => {
    assert.deepEqual(resultOf({ exitCode: 0, verdict: 'clean', outDir: '/runs/x', round: 2, next: 'A new commit needs a new review.', detail: 'ignored', reviewed: RANGE, answers: [ANSWER] }), clean)
    assert.deepEqual(resultOf({ exitCode: 1, verdict: 'findings', outDir: '/o', round: 1, next: 'Fix.' }), { exitCode: 1, verdict: 'findings', outDir: '/o', round: 1, next: 'Fix.', detail: null, ...NOTHING })
    assert.deepEqual(resultOf({ exitCode: 3, verdict: 'error', outDir: '/o', round: 1, next: 'Again.', detail: 'claude: timed out' }), { exitCode: 3, verdict: 'error', outDir: '/o', round: 1, next: 'Again.', detail: 'claude: timed out', ...NOTHING })
    assert.deepEqual(resultOf({ exitCode: 2, verdict: 'ci-failed', outDir: '/o', detail: 'CI failed' }), { exitCode: 2, verdict: 'ci-failed', outDir: '/o', round: null, next: null, detail: 'CI failed', ...NOTHING })
    assert.deepEqual(resultOf({ exitCode: 4, detail: 'no such folder' }), { exitCode: 4, verdict: 'cannot-run', outDir: null, round: null, next: null, detail: 'no such folder', ...NOTHING })
    assert.deepEqual(cannotRunResult('x'), { exitCode: 4, verdict: 'cannot-run', outDir: null, round: null, next: null, detail: 'x', ...NOTHING })
  })

  it('says what was reviewed: the head, the base it is measured from, and for a delta the earlier head', () => {
    const delta = resultOf({ exitCode: 1, verdict: 'findings', reviewed: { ...RANGE, baseRef: null, fromHead: SHA('c'), scope: 'delta' } })
    assert.deepEqual([delta.head, delta.base, delta.baseRef, delta.fromHead, delta.scope], [SHA('a'), SHA('b'), null, SHA('c'), 'delta'])
    assert.equal(validateResult(JSON.parse(JSON.stringify(delta))).ok, true)
    assert.equal(validateResult(JSON.parse(JSON.stringify(clean))).ok, true)
  })

  it('carries the answers of the run, and withholds one that holds what looks like a secret or the forge token', () => {
    const token = 'forge-token-0123456789abcdef-no-known-shape'
    const key = 'AKIA' + 'ABCDEFGHIJKLMNOP'
    const answers = answersOf(
      [
        { name: 'codex', verdict: 'findings', text: `[High] a.ts: the token ${token} is logged.` },
        { name: 'claude', verdict: 'clean', text: `No findings.\nThe key ${key} looks fine.` },
        { name: 'google', verdict: 'error', text: '' },
        { name: 'other', verdict: 'findings', text: '[Low] a.ts: a name.' }
      ],
      [token]
    )
    assert.deepEqual(answers.map((a) => [a.reviewer, a.verdict, a.text]), [['codex', 'findings', ''], ['claude', 'clean', ''], ['google', 'error', ''], ['other', 'findings', '[Low] a.ts: a name.']])
    assert.equal(answers[0].withheld, 'it contains the forge token')
    assert.match(answers[1].withheld ?? '', /^it contains a .*-shaped string$/)
    assert.deepEqual([answers[2].withheld, answers[3].withheld], [null, null], 'an empty answer and a plain one are not withheld')
    assert.equal(JSON.stringify(answers).includes(token) || JSON.stringify(answers).includes(key), false)
    assert.equal(answersOf([{ name: 'codex', verdict: 'findings', text: `the token ${token}` }])[0].withheld, null, 'a token nobody told it about has no shape to find')
    const long = answersOf([{ name: 'claude', verdict: 'findings', text: 'F'.repeat(RESULT_ANSWER_MAX_CHARS + 5) }])[0].text
    assert.ok(long.startsWith('F'.repeat(RESULT_ANSWER_MAX_CHARS) + '\n[cut here: 5 more characters'))
    const result = resultOf({ exitCode: 1, verdict: 'findings', reviewed: RANGE, answers })
    assert.equal(result.verdict, 'findings', 'withholding changes no verdict')
    assert.deepEqual(validateResult(JSON.parse(JSON.stringify(result))), { ok: true, result })
  })

  it('never calls a run clean that reviewed nothing', () => {
    assert.equal(resultOf({ exitCode: 0, verdict: 'ci-only' }).verdict, 'cannot-run')
    assert.equal(resultOf({ exitCode: 99 }).verdict, 'cannot-run')
    assert.equal(resultOf({ exitCode: 4, verdict: 'clean' }).verdict, 'cannot-run', 'the exit code decides, not the label')
    assert.equal(resultOf({ exitCode: 3 }).detail, 'the run gave no reason')
    assert.equal(resultOf({ exitCode: 4, detail: 'x'.repeat(9000) }).detail?.length, 4000)
  })

  it('is written whole, readable by the owner only, and read back the same', () => {
    const file = path.join(tempDir(), 'deep', 'result.json')
    writeResultFile(file, clean)
    assert.deepEqual(readResultFile(file), { ok: true, result: clean })
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['result.json'], 'no temp file is left')
    writeResultFile(file, cannotRunResult('later'))
    assert.equal((readResultFile(file) as { result: RunResultFile }).result.detail, 'later')
  })

  it('tells a file that is not there yet from one that cannot be used', () => {
    const dir = tempDir()
    assert.deepEqual(readResultFile(path.join(dir, 'none.json')), { ok: false, missing: true, error: 'cannot read the result file (ENOENT)' })
    fs.writeFileSync(path.join(dir, 'half.json'), '{ "exitCode": 0, "verd')
    assert.deepEqual(readResultFile(path.join(dir, 'half.json')), { ok: false, missing: false, error: 'the result file is not valid JSON' })
    fs.writeFileSync(path.join(dir, 'bad.json'), JSON.stringify({ ...clean, verdict: 'passed' }))
    assert.match((readResultFile(path.join(dir, 'bad.json')) as { error: string }).error, /^the result file is invalid: verdict must be one of/)
  })

  const invalid: [string, unknown, RegExp][] = [
    ['not an object', [clean], /must be a JSON object/],
    ['exitCode', { ...clean, exitCode: 5 }, /exitCode must be/],
    ['exitCode as text', { ...clean, exitCode: '0' }, /exitCode must be/],
    ['verdict', { ...clean, verdict: 'ok' }, /verdict must be one of/],
    ['a clean verdict with the exit code of findings', { ...clean, exitCode: 1 }, /does not go with exit code 1/],
    ['a clean verdict with exit code 4', { ...clean, exitCode: 4 }, /does not go with exit code 4/],
    ['outDir', { ...clean, outDir: 7 }, /outDir must be/],
    ['outDir empty', { ...clean, outDir: '' }, /outDir must be/],
    ['round', { ...clean, round: 0 }, /round must be/],
    ['round missing', { ...clean, round: undefined }, /round must be/],
    ['next', { ...clean, next: 3 }, /next must be/],
    ['detail', { ...clean, detail: { why: 'x' } }, /detail must be/],
    ['head', { ...clean, head: 'HEAD' }, /head must be a commit id or null/],
    ['head missing', { ...clean, head: undefined }, /head must be a commit id or null/],
    ['base', { ...clean, base: '../x' }, /base must be a commit id or null/],
    ['fromHead', { ...clean, fromHead: 7 }, /fromHead must be a commit id or null/],
    ['baseRef', { ...clean, baseRef: '' }, /baseRef must be text or null/],
    ['scope', { ...clean, scope: 'all' }, /scope must be whole, delta or null/],
    ['head without a scope', { ...clean, scope: null }, /given together or not at all/],
    ['scope without a base', { ...clean, base: null }, /given together or not at all/],
    ['delta without the earlier head', { ...clean, scope: 'delta' }, /fromHead is given for a delta review/],
    ['earlier head on a whole review', { ...clean, fromHead: SHA('c') }, /fromHead is given for a delta review/],
    ['baseRef without a range', { ...clean, ...NOTHING, baseRef: 'origin/main' }, /baseRef needs a reviewed range/],
    ['answers missing', { ...clean, answers: undefined }, /answers must be a list/],
    ['answer', { ...clean, answers: ['No findings.'] }, /an answer must be an object/],
    ['reviewer of an answer', { ...clean, answers: [{ ...ANSWER, reviewer: '../x' }] }, /must be a reviewer name/],
    ['verdict of an answer', { ...clean, answers: [{ ...ANSWER, verdict: 'ok' }] }, /verdict of an answer must be/],
    ['text of an answer', { ...clean, answers: [{ ...ANSWER, text: null }] }, /text of an answer must be text/],
    ['withheld of an answer', { ...clean, answers: [{ ...ANSWER, withheld: true }] }, /withheld must be a reason or null/]
  ]
  for (const [name, raw, message] of invalid) {
    it(`refuses an invalid ${name}`, () => {
      const r = validateResult(raw)
      assert.equal(r.ok, false)
      assert.match((r as { error: string }).error, message)
    })
  }

  it('finds --result-file in any argument list, also one that does not parse', () => {
    assert.equal(resultFileArg(['--work', '--bogus', '--result-file', '/r.json', 'x']), '/r.json')
    assert.equal(resultFileArg(['--work']), undefined)
    assert.equal(resultFileArg(['--result-file']), undefined)
    assert.equal(resultFileArg(['--result-file', '--work']), undefined)
  })

  it('says it is alive beside the result file, with the time it said so', (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    const file = path.join(tempDir(), 'result.json')
    assert.equal(lastHeartbeat(file), null)
    const stop = startHeartbeat(file, () => 1_700_000_000_000)
    stop()
    assert.equal(lastHeartbeat(file), 1_700_000_000_000)
    assert.match(fs.readFileSync(file + HEARTBEAT_SUFFIX, 'utf8'), new RegExp(`^${process.pid} 1700000000000\n$`))
    let now = 1_700_000_004_000
    const stopAgain = startHeartbeat(file, () => now++)
    t.mock.timers.tick(HEARTBEAT_MS)
    assert.equal(lastHeartbeat(file), 1_700_000_004_001)
    stopAgain()
    t.mock.timers.tick(HEARTBEAT_MS)
    assert.equal(lastHeartbeat(file), 1_700_000_004_001, 'a sign of life says nothing about the end')
    fs.writeFileSync(file + HEARTBEAT_SUFFIX, 'garbage')
    assert.equal(lastHeartbeat(file), null)
  })

  it('marks its end beside the result, with the time the result has, and before it', (t) => {
    const file = path.join(tempDir(), 'result.json')
    assert.equal(readEnd(file), null)
    const rename = nodeFs.renameSync
    const written: string[] = []
    t.mock.method(nodeFs, 'renameSync', ((from: string, to: string) => {
      written.push(path.basename(to))
      rename(from, to)
    }) as typeof rename)
    finishResult(file, clean, 1_700_000_000_000, assert.fail)
    assert.deepEqual(written, ['result.json.done', 'result.json'], 'each by a rename, so that neither is ever there in part')
    assert.equal(readEnd(file), 1_700_000_000_000)
    assert.deepEqual(readResultFile(file), { ok: true, result: { ...clean, finishedAt: 1_700_000_000_000 } })
  })
})

describe('result file: the shell entry', () => {
  const cli = path.join(import.meta.dirname, 'pr-review-cli.ts')
  const runCli = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 60_000 })

  it('leaves a result when the arguments do not parse', () => {
    const file = path.join(tempDir(), 'result.json')
    const r = runCli(['--work', '--repo-dir', '/nowhere', '--base', '--output=/tmp/x', '--result-file', file])
    assert.equal(r.status, EXIT.cannotRun, r.stderr)
    const read = readResultFile(file)
    assert.equal(read.ok, true)
    const { finishedAt = 0, ...rest } = (read as { result: RunResultFile }).result
    assert.ok(Math.abs(Date.now() - finishedAt) < 60_000, 'it says when it finished')
    assert.deepEqual({ ...rest, detail: '' }, { exitCode: 4, verdict: 'cannot-run', outDir: null, round: null, next: null, detail: '', ...NOTHING })
    assert.match((read as { result: RunResultFile }).result.detail ?? '', /--base "--output=\/tmp\/x": the base must be a branch, tag or commit id/)
    assert.equal(readEnd(file), finishedAt, 'the mark of its end says when that was, for a result that is lost later')
  })

  it('leaves a result when the settings cannot be read, and none when no result file is asked for', () => {
    const dir = tempDir()
    const file = path.join(dir, 'result.json')
    const r = runCli(['--work', '--repo-dir', dir, '--config', path.join(dir, 'missing.json'), '--result-file', file])
    assert.equal(r.status, EXIT.cannotRun)
    assert.match((readResultFile(file) as { result: RunResultFile }).result.detail ?? '', /cannot read .*missing\.json/)
    const plain = runCli(['--work', '--repo-dir', dir, '--config', path.join(dir, 'missing.json')])
    assert.equal(plain.status, EXIT.cannotRun)
    assert.deepEqual(fs.readdirSync(dir), ['result.json', 'result.json.alive', 'result.json.done'])
  })

  it('removes the result of an earlier run before it starts, so that a run that is killed leaves none', { skip: process.platform === 'win32' ? 'needs a named pipe' : false, timeout: 60_000 }, async () => {
    const dir = tempDir()
    const file = path.join(dir, 'result.json')
    writeResultFile(file, resultOf({ exitCode: 0, verdict: 'clean', outDir: '/earlier', round: 1 }))
    fs.writeFileSync(file + HEARTBEAT_SUFFIX, `1 1\n`)
    fs.writeFileSync(file + DONE_SUFFIX, `1 1\n`)
    writeReviewedHead(file, 'a'.repeat(40))
    // Settings that are never read to the end: the run hangs before it reviews anything.
    const config = path.join(dir, 'pr-review.json')
    execFileSync('mkfifo', [config])
    const child = spawn(process.execPath, [cli, '--work', '--repo-dir', dir, '--config', config, '--result-file', file], { stdio: 'ignore' })
    try {
      const alive = () => lastHeartbeat(file) ?? 0
      for (let i = 0; i < 300 && alive() < 1_000_000; i++) await new Promise((r) => setTimeout(r, 100))
      assert.ok(alive() > 1_000_000, 'the run said that it is alive')
      assert.equal(readResultFile(file).ok, false, 'the earlier result is gone while the run goes on')
      assert.deepEqual(readReviewedHead(file), { ok: false, missing: true }, 'and so is the commit it was for')
      assert.equal(fs.existsSync(file + DONE_SUFFIX), false, 'and the mark of its end')
    } finally {
      child.kill('SIGKILL')
      await new Promise((r) => child.once('exit', r))
    }
    const after = readResultFile(file)
    assert.deepEqual([after.ok, (after as { missing: boolean }).missing], [false, true], 'a killed run leaves no result, least of all the earlier one')
  })

  it('exits 4, and reviews nothing, when the result of an earlier run cannot be removed', () => {
    const dir = tempDir()
    const file = path.join(dir, 'result.json')
    fs.mkdirSync(file)
    fs.writeFileSync(path.join(file, 'kept'), '')
    const r = runCli(['--work', '--repo-dir', dir, '--config', path.join(dir, 'missing.json'), '--result-file', file])
    assert.equal(r.status, EXIT.cannotRun)
    assert.match(r.stderr, /cannot remove the earlier --result-file/)
    assert.equal(/missing\.json/.test(r.stderr), false, 'the run did not start')
    assert.deepEqual(fs.readdirSync(file), ['kept'])
  })

  it("refuses before removing anything when a file at the completion mark's name is not a mark: the earlier result, its head and heartbeat and the configuration file all stay", () => {
    const dir = tempDir()
    const file = path.join(dir, 'review')
    fs.writeFileSync(file, 'earlier result')
    fs.writeFileSync(file + HEAD_SUFFIX, 'abcdef1\n')
    fs.writeFileSync(file + HEARTBEAT_SUFFIX, '1 1000\n')
    fs.writeFileSync(file + DONE_SUFFIX, '{"reviewers":["keep me"]}\n')
    assert.throws(() => clearResultFile(file), /not a completion mark of a review, so nothing was removed/)
    assert.deepEqual(
      [file, file + HEAD_SUFFIX, file + HEARTBEAT_SUFFIX, file + DONE_SUFFIX].map((f) => fs.readFileSync(f, 'utf8')),
      ['earlier result', 'abcdef1\n', '1 1000\n', '{"reviewers":["keep me"]}\n']
    )
    // and through the command line: the configuration is not deleted, the run does not start
    const r = runCli(['--work', '--repo-dir', dir, '--config', file + DONE_SUFFIX, '--result-file', file])
    assert.equal(r.status, EXIT.cannotRun)
    assert.match(r.stderr, /not a completion mark of a review/)
    assert.equal(fs.readFileSync(file + DONE_SUFFIX, 'utf8'), '{"reviewers":["keep me"]}\n')
  })

  it('removes the mark of an earlier review, but never one that is a link, even to a file shaped like a mark', () => {
    const dir = tempDir()
    const file = path.join(dir, 'review')
    fs.writeFileSync(file + DONE_SUFFIX, `${process.pid} 12345\n`)
    clearResultFile(file)
    assert.equal(fs.existsSync(file + DONE_SUFFIX), false, 'a mark of an earlier review is removed')
    const target = path.join(dir, 'target')
    fs.writeFileSync(target, `${process.pid} 12345\n`)
    const other = path.join(dir, 'other')
    fs.symlinkSync(target, other + DONE_SUFFIX)
    assert.throws(() => clearResultFile(other), /not a completion mark of a review/)
    assert.equal(fs.lstatSync(other + DONE_SUFFIX).isSymbolicLink(), true, 'the link is still there')
    assert.equal(fs.readFileSync(target, 'utf8'), `${process.pid} 12345\n`)
  })

  it('when the mark turns out not to be ours at the second look, nothing else has been removed yet: the earlier result, head and heartbeat stay', () => {
    const dir = tempDir()
    const file = path.join(dir, 'review')
    fs.writeFileSync(file, 'earlier result')
    fs.writeFileSync(file + HEAD_SUFFIX, 'abcdef1\n')
    fs.writeFileSync(file + HEARTBEAT_SUFFIX, '1 1000\n')
    fs.writeFileSync(file + DONE_SUFFIX, `${process.pid} 12345\n`)
    const real = nodeFs.lstatSync
    let looks = 0
    ;(nodeFs as any).lstatSync = (f: string, ...rest: unknown[]) => {
      if (String(f) === file + DONE_SUFFIX && ++looks === 2) throw Object.assign(new Error('injected'), { code: 'EIO' })
      return (real as any)(f, ...rest)
    }
    try {
      assert.throws(() => clearResultFile(file), /cannot check .*review\.done \(EIO\), so nothing was removed/)
    } finally {
      ;(nodeFs as any).lstatSync = real
    }
    assert.deepEqual(
      [file, file + HEAD_SUFFIX, file + HEARTBEAT_SUFFIX, file + DONE_SUFFIX].map((f) => fs.readFileSync(f, 'utf8')),
      ['earlier result', 'abcdef1\n', '1 1000\n', `${process.pid} 12345\n`]
    )
    clearResultFile(file)
    assert.deepEqual([file, file + HEAD_SUFFIX, file + HEARTBEAT_SUFFIX, file + DONE_SUFFIX].map((f) => fs.existsSync(f)), [false, false, false, false])
  })

  it('does not throw from markState when closing the file fails after a good read', () => {
    const dir = tempDir()
    const f = path.join(dir, 'x.done')
    fs.writeFileSync(f, `${process.pid} 12345\n`)
    const real = nodeFs.closeSync
    ;(nodeFs as any).closeSync = (fd: number) => {
      real(fd)
      throw Object.assign(new Error('injected'), { code: 'EIO' })
    }
    try {
      assert.equal(markState(f).kind, 'ours')
    } finally {
      ;(nodeFs as any).closeSync = real
    }
  })

  it('judges the whole of a mark: a valid-looking first line followed by more data is foreign, and a short read is read on', () => {
    const dir = tempDir()
    const f = path.join(dir, 'x.done')
    fs.writeFileSync(f, `${process.pid} 12345\n{"more":"configuration"}\n`)
    assert.equal(markState(f).kind, 'foreign')
    fs.writeFileSync(f, `${process.pid} 12345\n`)
    assert.equal(markState(f).kind, 'ours')
    // a read that returns one byte at a time still sees the whole file
    const real = nodeFs.readSync
    const spy = (fd: number, buf: NodeJS.ArrayBufferView, off: number, len: number, pos: number | null) => real(fd, buf as Buffer, off, Math.min(1, len), pos)
    ;(nodeFs as any).readSync = spy
    try {
      assert.equal(markState(f).kind, 'ours')
      fs.writeFileSync(f, `${process.pid} 12345\nextra`)
      assert.equal(markState(f).kind, 'foreign', 'a short first read does not hide what follows')
    } finally {
      ;(nodeFs as any).readSync = real
    }
    assert.equal(markState(path.join(dir, 'nothing.done')).kind, 'absent')
    assert.equal(markState(dir).kind, 'foreign', 'a folder is not a mark')
  })

  it('says it could not look, and not that a foreign file is there, when the mark cannot be looked at', () => {
    const dir = tempDir()
    const sub = path.join(dir, 'sub')
    fs.mkdirSync(sub)
    fs.chmodSync(sub, 0o000)
    try {
      if (process.getuid?.() === 0) return
      assert.throws(() => clearResultFile(path.join(sub, 'review')), /cannot check .*review\.done \((EACCES|EPERM)\), so nothing was removed/)
    } finally {
      fs.chmodSync(sub, 0o700)
    }
  })

  it('refuses when the completion mark cannot be looked at, instead of taking that for absence', () => {
    const dir = tempDir()
    const sub = path.join(dir, 'sub')
    fs.mkdirSync(sub)
    fs.writeFileSync(path.join(sub, 'review.done'), 'not a mark')
    fs.chmodSync(sub, 0o000)
    try {
      if (process.getuid?.() === 0) return // root can look anyway
      assert.throws(() => clearResultFile(path.join(sub, 'review')), /cannot check|not a completion mark|still there/)
    } finally {
      fs.chmodSync(sub, 0o700)
    }
  })

  it('exits 4 when the result cannot be written', () => {
    const dir = tempDir()
    fs.writeFileSync(path.join(dir, 'file'), '')
    const r = runCli(['--work', '--result-file', path.join(dir, 'file', 'result.json')])
    assert.equal(r.status, EXIT.cannotRun)
    assert.match(r.stderr, /cannot write --result-file/)
  })
})

// ---------------------------------------------------------------------------
// The pull-request flow: round, detail and --auto-delta
// ---------------------------------------------------------------------------

const TOKEN = 'forge-token-abcdef123456'
const BASE = 'b'.repeat(40)

function prSetup(opts: { cap?: number; deltaCap?: number; ci?: string; reply?: () => ProcessOutcome | Promise<ProcessOutcome>; pull?: () => string; stateDir?: string; onFetch?: (path: string) => void } = {}) {
  const printed: string[] = []
  const prompts: string[] = []
  const stateDir = opts.stateDir ?? tempDir()
  const parsed = prReview.parsePrReviewSettings({ prReviewForgeApiUrl: 'https://forge.example/api/v1', prReviewTokenFile: '/unused', prReviewClaudeCommand: 'claude', prReviewCiWaitMinutes: 1 })
  const config = applyReviewProcess(parsed.config, { ...defaultReviewProcess(), fastRounds: 0, wholeRoundCap: opts.cap ?? 3, ...(opts.deltaCap ? { deltaReviewCap: opts.deltaCap } : {}) })
  const state = { head: '' }
  let t = 1_700_000_000_000
  const fetch: FetchFn = async (url) => {
    const p = new URL(url).pathname.replace('/api/v1/', '')
    opts.onFetch?.(p)
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) })
    if (p === 'repos/o/r/pulls/7') return json({ state: opts.pull?.() ?? 'open', title: 'Title', body: 'Body', base: { sha: BASE, ref: 'main' }, head: { sha: state.head } })
    if (p === 'repos/o/r/pulls/7.diff') return json(`diff --git a/whole.ts b/whole.ts\n--- a/whole.ts\n+++ b/whole.ts\n@@ -1 +1 @@\n-old\n+whole diff of ${state.head}\n`)
    if (p === `repos/o/r/commits/${state.head}/status`) return json({ state: opts.ci ?? 'success', statuses: [{ context: 'ci/test', status: opts.ci ?? 'success', description: `job log with ${TOKEN}` }] })
    if (p === 'repos/o/r/actions/runs') return json({ workflow_runs: [] })
    return { ok: false, status: 404, json: async () => ({}), text: async () => '' }
  }
  const deps: RunDeps = {
    config,
    readToken: () => TOKEN,
    fetch,
    now: () => (t += 1000),
    sleep: async () => {},
    print: (l) => printed.push(l),
    stateDir,
    acquireSlot: async () => () => {},
    runReviewer: async (inv) => {
      prompts.push(inv.stdin)
      return await (opts.reply ?? (() => ({ code: 0, stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '[High] a.ts: wrong. Reproducer: x. Fix: y.' }), stderr: '', timedOut: false })))()
    }
  }
  return { deps, printed, prompts, state, stateDir, out: () => printed.join('\n') }
}

function repoWithHeads(): { dir: string; commit: (text: string) => string } {
  const dir = tempDir()
  const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' }
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=f', '-c', 'user.email=f@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, env, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  return {
    dir,
    commit: (text) => {
      fs.writeFileSync(path.join(dir, 'a.ts'), text)
      git('add', '--all')
      git('commit', '-q', '-m', text.trim())
      return git('rev-parse', 'HEAD')
    }
  }
}

describe('pull request flow: what a run reports for the result file', () => {
  it('reports the round of the verdict, and no detail for a review', async () => {
    const s = prSetup()
    s.state.head = '1'.repeat(40)
    const r = await runPrReview({ repo: 'o/r', number: 7, ciOnly: false }, s.deps)
    assert.equal(r.exitCode, EXIT.findings, s.out())
    assert.equal(r.round, 1)
    assert.equal(r.detail, undefined)
    assert.deepEqual(resultOf(r), {
      exitCode: 1,
      verdict: 'findings',
      outDir: r.outDir,
      round: 1,
      next: r.next,
      detail: null,
      head: '1'.repeat(40),
      base: BASE,
      baseRef: 'main',
      fromHead: null,
      scope: 'whole',
      mode: 'pr',
      repository: 'forge.example:443/o/r',
      answers: [{ reviewer: 'claude', verdict: 'findings', text: '[High] a.ts: wrong. Reproducer: x. Fix: y.', withheld: null }]
    })
  })

  it('reports a failed CI with what failed, and never the token', async () => {
    const s = prSetup({ ci: 'failure' })
    s.state.head = '1'.repeat(40)
    const r = await runPrReview({ repo: 'o/r', number: 7, ciOnly: false }, s.deps)
    assert.equal(r.exitCode, EXIT.ci, s.out())
    const result = resultOf(r)
    assert.equal(result.verdict, 'ci-failed')
    assert.match(result.detail ?? '', /^CI on head 1{40} ended as "failure", so nothing was reviewed\. /)
    assert.ok((result.detail ?? '').includes('ci/test'))
    assert.equal(JSON.stringify(result).includes(TOKEN), false)
    assert.ok(s.out().includes('ci/test'), 'the report is printed')
    assert.equal(s.out().includes(TOKEN), false, 'what is printed is kept in the log of a run started over MCP')
  })

  it('keeps the token out of the answer file and of what is printed, and classifies the answer as it was given', async () => {
    const s = prSetup({ reply: () => ({ code: 0, stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: `No findings.\nI saw ${TOKEN} in my environment.` }), stderr: '', timedOut: false }) })
    s.state.head = '1'.repeat(40)
    const r = await runPrReview({ repo: 'o/r', number: 7, ciOnly: false }, s.deps)
    assert.equal(r.exitCode, EXIT.clean, s.out())
    assert.equal(fs.readFileSync(path.join(r.outDir!, 'claude.md'), 'utf8'), 'No findings.\nI saw [redacted] in my environment.')
    assert.ok(s.out().includes('I saw [redacted] in my environment.'))
    assert.equal(s.out().includes(TOKEN), false)
    assert.deepEqual(r.answers, [{ reviewer: 'claude', verdict: 'clean', text: '', withheld: 'it contains the forge token' }])
  })

  it('reports why a run could not start, and who failed when a reviewer gave no review', async () => {
    const s = prSetup()
    s.state.head = 'not a sha'
    const stopped = await runPrReview({ repo: 'o/r', number: 7, ciOnly: false }, s.deps)
    assert.deepEqual(resultOf(stopped), { exitCode: 4, verdict: 'cannot-run', outDir: null, round: null, next: null, detail: 'forge returned no base/head SHA', ...NOTHING })

    const e = prSetup({ reply: () => ({ code: 1, stdout: '', stderr: `died with ${TOKEN}`, timedOut: false }) })
    e.state.head = '1'.repeat(40)
    const errored = await runPrReview({ repo: 'o/r', number: 7, ciOnly: false }, e.deps)
    const result = resultOf(errored)
    assert.equal(result.verdict, 'error')
    assert.match(result.detail ?? '', /^claude: /)
    assert.equal(JSON.stringify(result).includes(TOKEN), false)
  })
})

describe('pull request flow: --auto-delta', () => {
  it('reviews the whole pull request up to the cap, then by itself only the changes since the head reviewed last', async () => {
    const repo = repoWithHeads()
    const s = prSetup({ cap: 1 })
    s.state.head = repo.commit('one\n')
    const first = await runPrReview({ repo: 'o/r', number: 7, ciOnly: false, autoDelta: true, repoDir: repo.dir }, s.deps)
    assert.equal(first.exitCode, EXIT.findings, s.out())
    assert.ok(s.prompts[0].includes(`whole diff of ${s.state.head}`))
    assert.match(first.next ?? '', /^This was the last whole round \(1 of 1\)\..*Then commit and push, and start the review again: the tool then reviews only the changes since head /)
    const h1 = s.state.head

    s.state.head = repo.commit('two\n')
    const second = await runPrReview({ repo: 'o/r', number: 7, ciOnly: false, autoDelta: true, repoDir: repo.dir }, s.deps)
    assert.equal(second.exitCode, EXIT.findings, s.out())
    assert.ok(s.printed.includes(`delta review: only the changes since ${h1}, the head reviewed last (whole-PR rounds stop at round 1).`), s.out())
    assert.ok(s.prompts[1].includes(`This is a delta review: only the changes from ${h1}, which was reviewed already, to head ${s.state.head}`))
    assert.ok(s.prompts[1].includes('o/r PR #7'))
    assert.match(second.next ?? '', /^Only Critical and High findings in the changed lines block\. Fix each of those, commit and push, and start the review again/)
    assert.ok(path.basename(second.outDir!).endsWith(`-delta-${h1.slice(0, 12)}`))
    assert.equal(/--delta-from/.test(s.out()), false)
  })

  it('reviews the whole pull request past the cap when the folder cannot give a delta, and says so', async () => {
    const repo = repoWithHeads()
    const s = prSetup({ cap: 1 })
    s.state.head = repo.commit('one\n')
    await runPrReview({ repo: 'o/r', number: 7, ciOnly: false, autoDelta: true, repoDir: repo.dir }, s.deps)
    s.state.head = 'c'.repeat(40) // a head the folder does not hold
    const r = await runPrReview({ repo: 'o/r', number: 7, ciOnly: false, autoDelta: true, repoDir: repo.dir }, s.deps)
    assert.equal(r.exitCode, EXIT.findings, s.out())
    assert.ok(s.printed.some((l) => /^note: whole rounds stop at round 1, and this would be round 2, but the head reviewed last .* is not an ancestor.*reviewing the whole diff \(or .* does not hold both commits\)\.$/.test(l)), s.out())
    assert.ok(s.prompts[1].includes(`whole diff of ${'c'.repeat(40)}`))
    assert.match(r.next ?? '', /^This whole review was past the round cap \(round 2, cap 1\)/)
  })

  it('hands the decision to the owner at the last delta review, and refuses the next head before the CI wait and the reviewers', async () => {
    const repo = repoWithHeads()
    const s = prSetup({ cap: 1, deltaCap: 1 })
    const auto = (more: { deltaAfterCap?: boolean } = {}) => runPrReview({ repo: 'o/r', number: 7, ciOnly: false, autoDelta: true, repoDir: repo.dir, ...more }, s.deps)
    s.state.head = repo.commit('one\n')
    await auto()
    const h2 = (s.state.head = repo.commit('two\n'))
    const last = await auto()
    assert.equal(last.exitCode, EXIT.findings, s.out())
    assert.match(last.next ?? '', /^This was the last delta review \(1 of 1\)\. .*do not fix it and review again by yourself: put the decision to the owner.*or hold the pull request.*review_work: "delta_after_cap": true/)

    const h3 = (s.state.head = repo.commit('three\n'))
    const calls: string[] = []
    const watched: RunDeps = { ...s.deps, fetch: (url, init) => (calls.push(url), s.deps.fetch(url, init)) }
    const refused = await runPrReview({ repo: 'o/r', number: 7, ciOnly: false, autoDelta: true, repoDir: repo.dir }, watched)
    assert.equal(refused.exitCode, EXIT.cannotRun, s.out())
    assert.ok((refused.detail ?? '').startsWith(`delta reviews stop at 1 on one pull request, and 1 head already counts against that. Head ${h3.slice(0, 12)} is not reviewed`), refused.detail)
    assert.match(refused.detail ?? '', /Do not fix and review again by yourself/)
    assert.equal(s.prompts.length, 2, 'no reviewer was asked')
    assert.equal(calls.some((c) => c.includes('/status')), false, 'CI was not waited for')
    // The flow with flags is refused alike, and so is a whole review, with or without --whole-after-cap. Each names both ways to start the one the owner allows.
    for (const more of [{ deltaFrom: h2, repoDir: repo.dir }, {}, { wholeAfterCap: true }]) {
      const typed = await runPrReview({ repo: 'o/r', number: 7, ciOnly: false, ...more }, s.deps)
      assert.equal(typed.exitCode, EXIT.cannotRun, JSON.stringify(more))
      assert.match(typed.detail ?? '', /^delta reviews stop at 1 .*--delta-after-cap \(review_work: "delta_after_cap": true\)/, JSON.stringify(more))
    }
    assert.equal(s.prompts.length, 2)

    const allowed = await auto({ deltaAfterCap: true })
    assert.equal(allowed.exitCode, EXIT.findings, s.out())
    assert.ok(path.basename(allowed.outDir!).endsWith(`${h3.slice(0, 12)}-delta-${h2.slice(0, 12)}`))
    assert.match(allowed.next ?? '', /^This delta review was past the cap \(delta review 2, cap 1\)\. /)
    // That head now counts, so it can be reviewed again without the owner, for example with evidence against a finding.
    assert.equal((await auto()).exitCode, EXIT.findings, s.out())
    s.state.head = repo.commit('four\n')
    assert.equal((await auto()).exitCode, EXIT.cannotRun, 'the next head needs the owner again')
    assert.equal((await runPrReview({ repo: 'o/r', number: 7, ciOnly: false, deltaFrom: h3, repoDir: repo.dir, deltaAfterCap: true }, s.deps)).exitCode, EXIT.findings, s.out())
  })

  it('names, at the cap of the flow with flags, a command the tool takes', async () => {
    const repo = repoWithHeads()
    const s = prSetup({ cap: 1, deltaCap: 1 })
    const h1 = (s.state.head = repo.commit('one\n'))
    await runPrReview({ repo: 'o/r', number: 7, ciOnly: false }, s.deps)
    const h2 = (s.state.head = repo.commit('two\n'))
    const last = await runPrReview({ repo: 'o/r', number: 7, ciOnly: false, deltaFrom: h1, repoDir: repo.dir }, s.deps)
    assert.match(last.next ?? '', /^This was the last delta review \(1 of 1\)\. /)
    const named = /review with (--delta-from [0-9a-f]{12} --repo-dir DIR --delta-after-cap) \(review_work/.exec(last.next ?? '')
    assert.ok(named, last.next)
    assert.ok(named[1].includes(h2.slice(0, 12)))
    const parsed = parseRunArgs(['o/r', '7', ...named[1].replace('DIR', repo.dir).split(' ')])
    assert.deepEqual([parsed.deltaFrom, parsed.repoDir, parsed.deltaAfterCap], [h2.slice(0, 12), repo.dir, true])
  })

  it('keeps a delta review counted when the same head is reviewed again and a reviewer gives no review', async () => {
    const repo = repoWithHeads()
    const findings: ProcessOutcome = { code: 0, stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '[High] a.ts: wrong. Reproducer: x. Fix: y.' }), stderr: '', timedOut: false }
    let reply = findings
    const s = prSetup({ cap: 1, deltaCap: 1, reply: () => reply })
    const auto = () => runPrReview({ repo: 'o/r', number: 7, ciOnly: false, autoDelta: true, repoDir: repo.dir }, s.deps)
    s.state.head = repo.commit('one\n')
    await auto()
    s.state.head = repo.commit('two\n')
    const first = await auto()
    assert.match(first.next ?? '', /^This was the last delta review \(1 of 1\)/)
    reply = { code: 1, stdout: '', stderr: 'boom', timedOut: true }
    const failed = await auto()
    assert.equal(failed.exitCode, EXIT.reviewerError, s.out())
    assert.equal(failed.outDir, first.outDir)
    assert.equal(JSON.parse(fs.readFileSync(path.join(first.outDir!, 'verdict.json'), 'utf8')).verdict, 'error', 'the earlier verdict of that head is gone')
    reply = findings
    s.state.head = repo.commit('three\n')
    const refused = await auto()
    assert.equal(refused.exitCode, EXIT.cannotRun, s.out())
    assert.match(refused.detail ?? '', /^delta reviews stop at 1 on one pull request, and 1 head already counts against that\./)
  })

  it('counts a review written to a folder of the caller, and a refusal leaves the verdict in that folder', async () => {
    const repo = repoWithHeads()
    let pull = 'open'
    const s = prSetup({ cap: 1, deltaCap: 1, pull: () => pull })
    const out = path.join(tempDir(), 'out')
    const h1 = (s.state.head = repo.commit('one\n'))
    await runPrReview({ repo: 'o/r', number: 7, ciOnly: false }, s.deps)
    const h2 = (s.state.head = repo.commit('two\n'))
    const delta = await runPrReview({ repo: 'o/r', number: 7, ciOnly: false, deltaFrom: h1, repoDir: repo.dir, outDir: out }, s.deps)
    assert.equal(delta.exitCode, EXIT.findings, s.out())
    assert.equal(fs.readdirSync(path.join(s.stateDir, 'pr-review')).some((f) => f.includes(h2.slice(0, 12))), false, 'the run folders hold nothing of it')
    s.state.head = repo.commit('three\n')
    const refused = await runPrReview({ repo: 'o/r', number: 7, ciOnly: false, deltaFrom: h2, repoDir: repo.dir, outDir: out }, s.deps)
    assert.equal(refused.exitCode, EXIT.cannotRun, s.out())
    assert.match(refused.detail ?? '', /^delta reviews stop at 1 /)
    assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'verdict.json'), 'utf8')).head, h2, 'the refused run reviewed nothing, so the result that was there stands')
    assert.deepEqual(fs.readdirSync(out).filter((f) => f.includes('held')), [])
    // A whole review refused for the round cap leaves it too; any other failure removes it, so that it is not taken for the result of the failed run.
    pull = 'closed'
    assert.equal((await runPrReview({ repo: 'o/r', number: 7, ciOnly: false, deltaFrom: h2, repoDir: repo.dir, outDir: out }, s.deps)).exitCode, EXIT.cannotRun)
    assert.equal(fs.existsSync(path.join(out, 'verdict.json')), false)
  })

  it('refuses a whole review of a rewritten history once the delta reviews are used up, and after the owner allowed it says that the decision is the owner\'s again', async () => {
    const repo = repoWithHeads()
    const s = prSetup({ cap: 1, deltaCap: 1 })
    const auto = (more: { deltaAfterCap?: boolean } = {}) => runPrReview({ repo: 'o/r', number: 7, ciOnly: false, autoDelta: true, repoDir: repo.dir, ...more }, s.deps)
    s.state.head = repo.commit('one\n')
    await auto()
    s.state.head = repo.commit('two\n')
    await auto()
    s.state.head = 'c'.repeat(40) // a force-push: a head the folder does not hold, so the tool picks a whole review
    const refused = await auto()
    assert.equal(refused.exitCode, EXIT.cannotRun, s.out())
    assert.match(refused.detail ?? '', /^delta reviews stop at 1 on one pull request, and 1 head already counts against that\. Head c{12} is not reviewed/)
    assert.equal(s.prompts.length, 2)
    const allowed = await auto({ deltaAfterCap: true })
    assert.equal(allowed.exitCode, EXIT.findings, s.out())
    assert.ok(s.prompts[2].includes(`whole diff of ${'c'.repeat(40)}`))
    assert.match(allowed.next ?? '', /^The delta reviews of this pull request are used up \(2, cap 1\)\. Only Critical and High findings block\. If there is one, do not fix it and review again by yourself: put the decision to the owner/)
    assert.equal(/the tool then reviews only the changes/.test(allowed.next ?? ''), false)
    s.state.head = 'd'.repeat(40)
    assert.equal((await auto()).exitCode, EXIT.cannotRun)
  })

  it('says after a clean last delta review that the new head is unreviewed, and speaks of no finding', async () => {
    const repo = repoWithHeads()
    const clean: ProcessOutcome = { code: 0, stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'No findings.' }), stderr: '', timedOut: false }
    const s = prSetup({ cap: 1, deltaCap: 1, reply: () => clean })
    const auto = () => runPrReview({ repo: 'o/r', number: 7, ciOnly: false, autoDelta: true, repoDir: repo.dir }, s.deps)
    s.state.head = repo.commit('one\n')
    await auto()
    s.state.head = repo.commit('two\n')
    assert.equal((await auto()).exitCode, EXIT.clean, s.out())
    const h3 = (s.state.head = repo.commit('three\n'))
    const refused = await auto()
    assert.equal(refused.exitCode, EXIT.cannotRun, s.out())
    assert.ok((refused.detail ?? '').includes(`Head ${h3.slice(0, 12)} is not reviewed`), refused.detail)
    assert.equal(/finding|merge/.test(refused.detail ?? ''), false, refused.detail)
  })

  const FINDINGS: ProcessOutcome = { code: 0, stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '[High] a.ts: wrong. Reproducer: x. Fix: y.' }), stderr: '', timedOut: false }
  const TIMEOUT: ProcessOutcome = { code: 1, stdout: '', stderr: 'boom', timedOut: true }
  const keyFolder = (stateDir: string) => path.join(stateDir, 'pr-review', DELTA_CAP_FOLDER, prCapKey('o/r', 7))

  it('counts a whole review past the whole rounds, so that a history rewritten after every review reaches the cap too', async () => {
    const repo = repoWithHeads()
    const s = prSetup({ cap: 1, deltaCap: 1 })
    const auto = () => runPrReview({ repo: 'o/r', number: 7, ciOnly: false, autoDelta: true, repoDir: repo.dir }, s.deps)
    s.state.head = repo.commit('one\n')
    await auto()
    // Every fix is force-pushed from here on: the folder never holds both heads, so the tool only ever picks whole reviews.
    s.state.head = 'c'.repeat(40)
    const second = await auto()
    assert.equal(second.exitCode, EXIT.findings, s.out())
    assert.ok(s.prompts[1].includes(`whole diff of ${'c'.repeat(40)}`))
    assert.match(second.next ?? '', /^The delta reviews of this pull request are used up \(1 of 1\)\. .*put the decision to the owner/)
    s.state.head = 'd'.repeat(40)
    const refused = await auto()
    assert.equal(refused.exitCode, EXIT.cannotRun, s.out())
    assert.match(refused.detail ?? '', /^delta reviews stop at 1 on one pull request, and 1 head already counts against that\. Head d{12} is not reviewed/)
    assert.equal(s.prompts.length, 2)
  })

  it('takes a review from before the record was kept into the record before its verdict can be replaced', async () => {
    const repo = repoWithHeads()
    let reply = FINDINGS
    const s = prSetup({ cap: 1, deltaCap: 1, reply: () => reply })
    const auto = () => runPrReview({ repo: 'o/r', number: 7, ciOnly: false, autoDelta: true, repoDir: repo.dir }, s.deps)
    s.state.head = repo.commit('one\n')
    await auto()
    s.state.head = repo.commit('two\n')
    const delta = await auto()
    // As it was before this record existed: the reviews are only in the run folders.
    fs.rmSync(path.join(s.stateDir, 'pr-review', DELTA_CAP_FOLDER), { recursive: true })
    reply = TIMEOUT
    assert.equal((await auto()).exitCode, EXIT.reviewerError, s.out())
    assert.equal(JSON.parse(fs.readFileSync(path.join(delta.outDir!, 'verdict.json'), 'utf8')).verdict, 'error')
    reply = FINDINGS
    s.state.head = repo.commit('three\n')
    const refused = await auto()
    assert.equal(refused.exitCode, EXIT.cannotRun, s.out())
    assert.match(refused.detail ?? '', /^delta reviews stop at 1 on one pull request, and 1 head already counts against that\./)
  })

  it('stops before the reviewers, and before a verdict is removed, when the record cannot be read or written', async () => {
    const repo = repoWithHeads()
    const s = prSetup({ cap: 1, deltaCap: 1 })
    const out = path.join(tempDir(), 'out')
    s.state.head = repo.commit('one\n')
    const first = await runPrReview({ repo: 'o/r', number: 7, ciOnly: false }, s.deps)
    const before = fs.readFileSync(path.join(first.outDir!, 'verdict.json'), 'utf8')
    fs.rmSync(path.join(s.stateDir, 'pr-review', DELTA_CAP_FOLDER), { recursive: true, force: true })
    fs.mkdirSync(path.dirname(keyFolder(s.stateDir)), { recursive: true })
    fs.writeFileSync(keyFolder(s.stateDir), 'a file where the folder belongs')
    for (const more of [{}, { outDir: out }, { autoDelta: true, repoDir: repo.dir }]) {
      const r = await runPrReview({ repo: 'o/r', number: 7, ciOnly: false, ...more }, s.deps)
      assert.equal(r.exitCode, EXIT.cannotRun, JSON.stringify(more))
      assert.match(r.detail ?? '', /cannot (read|write) the record of (delta )?reviews/, JSON.stringify(more))
      assert.equal(resultOf(r).verdict, 'cannot-run')
    }
    assert.equal(s.prompts.length, 1, 'no reviewer was asked')
    assert.equal(fs.readFileSync(path.join(first.outDir!, 'verdict.json'), 'utf8'), before, 'the verdict of the head is still there')
  })

  it('ends as an error, with no verdict, when the review was given and cannot be put on record', async () => {
    const repo = repoWithHeads()
    const out = path.join(tempDir(), 'out')
    let broken = false
    const s = prSetup({
      cap: 1,
      deltaCap: 1,
      reply: () => {
        // While the reviewer works, the record folder is lost.
        if (!broken) {
          fs.rmSync(keyFolder(s.stateDir), { recursive: true })
          fs.writeFileSync(keyFolder(s.stateDir), 'x')
          broken = true
        }
        return FINDINGS
      }
    })
    s.state.head = repo.commit('one\n')
    const r = await runPrReview({ repo: 'o/r', number: 7, ciOnly: false, outDir: out }, s.deps)
    assert.equal(r.exitCode, EXIT.reviewerError, s.out())
    assert.equal(r.verdict, 'error')
    assert.match(r.detail ?? '', /the reviewers answered, but the review could not be put on record for the cap on delta reviews.*so it does not count/)
    assert.match(r.next ?? '', /neither clean nor a round/)
    assert.equal(fs.existsSync(path.join(out, 'verdict.json')), false, 'nothing can be taken for a verdict of this run')
    assert.equal(s.printed.some((l) => l.startsWith('\nVERDICT')), false)
    assert.ok(s.printed.includes(`NEXT: ${r.next}`))
  })

  it('lets only one of two overlapping runs take the last delta review', async () => {
    const repo = repoWithHeads()
    const h1 = repo.commit('one\n')
    const h2 = repo.commit('two\n')
    const h3 = repo.commit('three\n')
    let inner: Awaited<ReturnType<typeof runPrReview>> | undefined
    const b = prSetup({ cap: 1, deltaCap: 1, stateDir: tempDir() })
    const a = prSetup({
      cap: 1,
      deltaCap: 1,
      stateDir: b.stateDir,
      reply: async () => {
        // While the review of the second head runs, the pull request moves on and another run starts on the third.
        inner ??= await runPrReview({ repo: 'o/r', number: 7, ciOnly: false, autoDelta: true, repoDir: repo.dir }, b.deps)
        return FINDINGS
      }
    })
    a.state.head = h1
    await runPrReview({ repo: 'o/r', number: 7, ciOnly: false }, a.deps)
    inner = undefined
    a.state.head = h2
    b.state.head = h3
    const outer = await runPrReview({ repo: 'o/r', number: 7, ciOnly: false, autoDelta: true, repoDir: repo.dir }, a.deps)
    assert.equal(outer.exitCode, EXIT.findings, a.out())
    assert.equal(inner!.exitCode, EXIT.cannotRun, b.out())
    assert.match(inner!.detail ?? '', /^delta reviews stop at 1 on one pull request, and a review that is still running holds the last of them\. Head [0-9a-f]{12} is not reviewed\. Wait for that review to end/)
    assert.equal(b.prompts.length, 0)
    // The first run has ended with a review: now the cap is reached, and the decision is the owner's.
    const later = await runPrReview({ repo: 'o/r', number: 7, ciOnly: false, autoDelta: true, repoDir: repo.dir }, b.deps)
    assert.match(later.detail ?? '', /and 1 head already counts against that\..*put the decision to the owner/)
  })

  it('counts reviews from before the record was kept whatever case the repository name was given in', async () => {
    const repo = repoWithHeads()
    const h1 = repo.commit('one\n')
    const h2 = repo.commit('two\n')
    const s = prSetup({ cap: 1, deltaCap: 1 })
    const whole: prReview.WholeVerdictFile = {
      schema: prReview.VERDICT_SCHEMA, kind: 'whole', repo: 'O/R', number: 7, head: h1, base: BASE, diffHash: 'd'.repeat(64), round: 1, ci: 'success' as const,
      verdict: 'findings' as const, errorKind: null, providers: [{ name: 'claude', verdict: 'findings' as const, errorKind: null }], startedAt: '2023-01-01T00:00:00.000Z', finishedAt: '2023-01-01T00:00:00.000Z'
    }
    prReview.writeVerdictFile(path.join(s.stateDir, 'pr-review', `O__R-7-${h1.slice(0, 12)}`), whole)
    prReview.writeVerdictFile(path.join(s.stateDir, 'pr-review', `O__R-7-${h2.slice(0, 12)}-delta-${h1.slice(0, 12)}`), {
      ...whole, kind: 'delta', head: h2, fromHead: h1, deltaHash: 'e'.repeat(64), finishedAt: '2023-01-02T00:00:00.000Z',
      files: [{ path: 'a.ts', oldPath: null, status: 'M', binary: false, hunks: [] }], fullTextFiles: ['a.ts'], coverage: { ok: true, problems: [] }
    })
    s.state.head = repo.commit('three\n')
    const refused = await runPrReview({ repo: 'o/r', number: 7, ciOnly: false, autoDelta: true, repoDir: repo.dir }, s.deps)
    assert.equal(refused.exitCode, EXIT.cannotRun, s.out())
    assert.match(refused.detail ?? '', /^delta reviews stop at 1 on one pull request, and 1 head already counts against that\./)
  })

  it('moves the verdict of an --out folder aside as soon as the run starts, so that a run that is killed leaves none to be taken for its own', async () => {
    const repo = repoWithHeads()
    const out = path.join(tempDir(), 'out')
    const seen: string[][] = []
    const s = prSetup({ cap: 3, onFetch: () => seen.push(fs.existsSync(out) ? fs.readdirSync(out).filter((f) => f.startsWith('verdict')).sort() : []) })
    s.state.head = repo.commit('one\n')
    await runPrReview({ repo: 'o/r', number: 7, ciOnly: false, outDir: out }, s.deps)
    seen.length = 0
    s.state.head = repo.commit('two\n')
    const second = await runPrReview({ repo: 'o/r', number: 7, ciOnly: false, outDir: out }, s.deps)
    assert.equal(second.exitCode, EXIT.findings, s.out())
    assert.deepEqual(seen[0], ['verdict.json.held'], 'at the first forge call the old verdict is out of the way')
    assert.deepEqual(fs.readdirSync(out).filter((f) => f.startsWith('verdict')), ['verdict.json'])
    assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'verdict.json'), 'utf8')).head, s.state.head)
  })

  it('without it, a whole review past the cap is still refused, with the flags to pass', async () => {
    const s = prSetup({ cap: 1 })
    s.state.head = '1'.repeat(40)
    await runPrReview({ repo: 'o/r', number: 7, ciOnly: false }, s.deps)
    s.state.head = '2'.repeat(40)
    const r = await runPrReview({ repo: 'o/r', number: 7, ciOnly: false }, s.deps)
    assert.equal(r.exitCode, EXIT.cannotRun)
    assert.match(r.detail ?? '', /add --delta-from 1{40} --repo-dir DIR/)
  })
})
