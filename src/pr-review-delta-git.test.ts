/**
 * Delta mode on the shared hardened git module (review of PR #37, part 2): what git prints
 * and which programs a repository can make it run must not change the delta, and a binary
 * file is decided from its blobs, never from what git or an attribute says.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { DeltaError, buildDelta, resolveDeltaFrom, type DeltaFile } from './pr-review-delta'
import { GitError } from './pr-review-git'
import * as prReview from './pr-review'
import type { FetchFn, ProcessOutcome, ReviewerInvocation } from './pr-review'
import { EXIT, runPrReview, type RunDeps } from './pr-review-run'

const posix = process.platform !== 'win32'
const sha256 = (t: string) => createHash('sha256').update(t).digest('hex')
const lines = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`).join('\n') + '\n'

const tempDirs: string[] = []
function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-delta-git-test-'))
  tempDirs.push(d)
  return d
}
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

interface Repo {
  dir: string
  git: (...args: string[]) => string
  put: (rel: string, content: string | Buffer) => void
  commitAll: (message: string) => string
}

function makeRepo(): Repo {
  const dir = tempDir()
  const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' }
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: dir, env, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  const put = (rel: string, content: string | Buffer) => {
    const file = path.join(dir, ...rel.split('/'))
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }
  const commitAll = (message: string) => {
    git('add', '--all')
    git('commit', '-q', '-m', message)
    return git('rev-parse', 'HEAD')
  }
  return { dir, git, put, commitAll }
}

const byPath = (files: readonly DeltaFile[], p: string) => {
  const f = files.find((x) => x.path === p)
  assert.ok(f, `${p} is in the delta (have ${files.map((x) => x.path).join(', ')})`)
  return f
}

// ---------------------------------------------------------------------------
// 1. Binary comes from blobs, not from git's or an attribute's say-so
// ---------------------------------------------------------------------------

describe('delta git: a file is binary by its blobs, not by attributes or git', () => {
  it('sends a source file text that a -diff or binary attribute hides from git, in the working tree and in info/attributes', async () => {
    const repo = makeRepo()
    repo.put('.gitattributes', 'src/hidden.ts -diff\nsrc/b.ts binary\n')
    repo.put('src/hidden.ts', lines('h', 5))
    repo.put('src/b.ts', lines('b', 5))
    repo.put('src/info.ts', lines('i', 5))
    fs.appendFileSync(path.join(repo.dir, '.git', 'info', 'attributes'), 'src/info.ts -diff\n')
    const from = repo.commitAll('base')
    repo.put('src/hidden.ts', lines('h', 5).replace('h3\n', 'h3x\n'))
    repo.put('src/b.ts', lines('b', 5).replace('b2\n', 'b2x\n'))
    repo.put('src/info.ts', lines('i', 5).replace('i4\n', 'i4x\n'))
    const head = repo.commitAll('change')
    const d = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
    for (const [p, line] of [['src/hidden.ts', '+h3x'], ['src/b.ts', '+b2x'], ['src/info.ts', '+i4x']]) {
      assert.equal(byPath(d.files, p).binary, false, `${p} is text`)
      assert.ok(d.diff.includes(line), `${p}: the diff holds ${line}`)
      assert.ok(d.fullTextFiles.includes(p), `${p}: full text is sent`)
    }
    assert.equal(d.diff.includes('Binary files'), false)
    assert.equal(d.coverage.ok, true, d.coverage.problems.join('; '))
    assert.deepEqual(byPath(d.files, 'src/hidden.ts').hunks, [{ start: 3, end: 3 }])
  })

  function nulRepo(fromBytes: Buffer, headBytes: Buffer, name = 'src/nul.ts') {
    const repo = makeRepo()
    repo.put(name, fromBytes)
    const from = repo.commitAll('base')
    repo.put(name, headBytes)
    const head = repo.commitAll('change')
    return { repo, from, head }
  }
  const textWith = (mid: string) => Buffer.from(`const a = 1\n${mid}\nconst z = 2\n${'x'.repeat(40)}\n`)

  it('sends a NUL planted at head only as text, every NUL as the six characters \\u0000, and hashes that form', async () => {
    const { repo, from, head } = nulRepo(textWith('const b = 2'), textWith('const b = \0 2'))
    const d = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
    const f = byPath(d.files, 'src/nul.ts')
    assert.equal(f.binary, false)
    assert.ok(d.fullTextFiles.includes('src/nul.ts'))
    assert.ok(d.diff.includes('+const b = \\u0000 2'), 'the diff shows the escape')
    assert.ok(d.input.includes('| const b = \\u0000 2'), 'the full text shows the escape')
    assert.equal(d.diff.includes('\0') || d.input.includes('\0') || d.renderInput('ab'.repeat(8)).includes('\0'), false, 'no raw NUL is sent')
    assert.equal(d.deltaHash, sha256(d.input))
    assert.equal(d.diffHash, sha256(d.diff))
    assert.deepEqual(f.hunks, [{ start: 2, end: 2 }])
    assert.equal(d.coverage.ok, true, d.coverage.problems.join('; '))
  })

  it('sends a NUL at fromHead only as text too', async () => {
    const { repo, from, head } = nulRepo(textWith('const b = \0 2'), textWith('const b = 2'))
    const d = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
    assert.equal(byPath(d.files, 'src/nul.ts').binary, false)
    assert.ok(d.diff.includes('-const b = \\u0000 2'))
    assert.ok(d.diff.includes('+const b = 2'))
    assert.equal(d.diff.includes('\0'), false)
    assert.equal(d.coverage.ok, true, d.coverage.problems.join('; '))
  })

  it('keeps the exact bytes git saw for the secret scan: the raw input still holds the NUL, the hashed one does not', async () => {
    const { repo, from, head } = nulRepo(textWith('const b = 2'), textWith('const b = \0 2'))
    const d = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
    assert.ok(typeof (d as any).rawInput === 'string')
    assert.ok((d as any).rawInput.includes('\0'))
    assert.equal(d.input.includes('\0'), false)
    assert.equal((d as any).rawInput.replace(/\0/g, '\\u0000'), d.input)
    const clean = await buildDelta({ repoDir: repo.dir, fromHead: head, head })
    assert.equal((clean as any).rawInput, clean.input)
  })

  it('takes a real PNG and a known binary name holding a NUL as binary, shown as a placeholder', async () => {
    const png = (tail: number) => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, tail])
    const repo = makeRepo()
    repo.put('img/x.png', png(1))
    repo.put('img/ascii.png', Buffer.from('abc\0def\n'))
    repo.put('data/blob.xyz', Buffer.from([0x61, 0, 0xff, 0xfe, 0x62]))
    repo.put('src/latin1.ts', Buffer.from('caf\xe9 = 1\n', 'latin1'))
    repo.put('src/a.ts', lines('a', 3))
    const from = repo.commitAll('base')
    repo.put('img/x.png', png(2))
    repo.put('img/ascii.png', Buffer.from('abc\0defg\n'))
    repo.put('data/blob.xyz', Buffer.from([0x61, 0, 0xff, 0xfe, 0x62, 0x63]))
    repo.put('src/latin1.ts', Buffer.from('caf\xe9 = 2\n', 'latin1'))
    repo.put('src/a.ts', lines('a', 3).replace('a2\n', 'a2x\n'))
    const head = repo.commitAll('change')
    const d = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
    for (const p of ['img/x.png', 'img/ascii.png']) {
      const f = byPath(d.files, p)
      assert.equal(f.binary, true, `${p} is binary`)
      assert.deepEqual(f.hunks, [])
      assert.ok(d.diffOnlyFiles.includes(p))
      assert.equal(d.fullTextFiles.includes(p), false)
      assert.ok(d.diff.includes(`binary file changed: "${p}"`), `a placeholder names ${p}`)
    }
    assert.equal(d.diff.includes('\0') || d.diff.includes('IHDR'), false, 'no raw bytes of a binary file are sent')
    assert.equal(byPath(d.files, 'src/latin1.ts').binary, false, 'text without a NUL is text, whatever its encoding')
    assert.equal(byPath(d.files, 'data/blob.xyz').binary, false, 'a name that is not a binary name is text, whatever its bytes: it is sent, lossy, not withheld')
    assert.ok(d.fullTextFiles.includes('data/blob.xyz'))
    assert.equal(d.coverage.ok, true, d.coverage.problems.join('; '))
  })
})

// ---------------------------------------------------------------------------
// 1 (run level). A token right after a NUL is refused as a secret
// ---------------------------------------------------------------------------

const RUN_TOKEN = 'forge-token-abcdef123456'
function runSetup(head: string, opts: { git?: RunDeps['git'] } = {}) {
  const printed: string[] = []
  const invoked: ReviewerInvocation[] = []
  const stateDir = tempDir()
  const { config } = prReview.parsePrReviewSettings({
    prReviewForgeApiUrl: 'https://forge.example/api/v1',
    prReviewTokenFile: '/unused',
    prReviewCodexCommand: 'codex',
    prReviewClaudeCommand: 'claude',
    prReviewGoogleCommand: 'agy'
  })
  let t = 1_700_000_000_000
  const fetch: FetchFn = async (url) => {
    const p = new URL(url).pathname.replace('/api/v1/', '')
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) })
    if (p === 'repos/o/r/pulls/7') return json({ state: 'open', title: 'Title', body: 'Body', base: { sha: 'b'.repeat(40), ref: 'main' }, head: { sha: head } })
    if (p === `repos/o/r/commits/${head}/status`) return json({ state: 'success', statuses: [{ context: 'ci/test', status: 'success' }] })
    if (p === 'repos/o/r/actions/runs') return json({ workflow_runs: [] })
    return { ok: false, status: 404, json: async () => ({}), text: async () => '' }
  }
  const clean = (text: string): ProcessOutcome => ({ code: 0, stdout: text, stderr: '', timedOut: false })
  const answers: Record<string, ProcessOutcome> = {
    codex: clean([{ type: 'thread.started' }, { type: 'item.completed', item: { type: 'agent_message', text: 'No findings.' } }, { type: 'turn.completed' }].map((x) => JSON.stringify(x)).join('\n')),
    claude: clean(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'No findings.' })),
    agy: clean(JSON.stringify({ response: 'No findings.' }))
  }
  const deps: RunDeps = {
    config,
    readToken: () => RUN_TOKEN,
    fetch,
    now: () => (t += 1000),
    sleep: async () => {},
    print: (l) => printed.push(l),
    stateDir,
    acquireSlot: async () => () => {},
    runReviewer: async (inv) => {
      invoked.push(inv)
      return answers[inv.command] ?? { code: 1, stdout: '', stderr: '', timedOut: false }
    },
    ...(opts.git ? { git: opts.git } : {})
  }
  return { deps, printed, invoked, stateDir }
}
const verdictIn = (stateDir: string, head: string, from: string) =>
  JSON.parse(fs.readFileSync(path.join(stateDir, 'pr-review', `o__r-7-${head.slice(0, 12)}-delta-${from.slice(0, 12)}`, 'verdict.json'), 'utf8'))

describe('delta git: a secret after a NUL is not hidden by the escape', () => {
  const token = 'ghp_' + 'A1b2C3d4E5'.repeat(4)

  it('refuses the delta as secrets when a token follows a NUL, and sends nothing', async () => {
    const repo = makeRepo()
    repo.put('src/t.ts', lines('t', 5))
    const from = repo.commitAll('base')
    repo.put('src/t.ts', lines('t', 5).replace('t2\n', `t2 \0${token}\n`))
    const head = repo.commitAll('change')
    const built = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
    assert.equal(prReview.scanForSecrets(built.input, Number.MAX_SAFE_INTEGER).some((p) => /GitHub token/.test(p)), false, 'the escaped text alone hides it (the word characters join)')
    const s = runSetup(head)
    const r = await runPrReview({ repo: 'o/r', number: 7, ciOnly: false, deltaFrom: from, repoDir: repo.dir }, s.deps)
    assert.equal(r.exitCode, EXIT.cannotRun, s.printed.join('\n'))
    assert.equal(s.invoked.length, 0)
    const v = verdictIn(s.stateDir, head, from)
    assert.equal(v.errorKind, 'secrets')
    assert.equal(v.verdict, 'error')
    assert.equal(JSON.stringify(v).includes(token), false)
  })

  it('refuses a token after a NUL however large the input, and reviews a delta with a NUL and no token', async () => {
    const repo = makeRepo()
    repo.put('src/t.ts', lines('t', 5))
    const from = repo.commitAll('base')
    repo.put('src/t.ts', lines('t', 5).replace('t2\n', 't2 \0 plain\n'))
    const head = repo.commitAll('change')
    const s = runSetup(head)
    const r = await runPrReview({ repo: 'o/r', number: 7, ciOnly: false, deltaFrom: from, repoDir: repo.dir }, s.deps)
    assert.equal(r.exitCode, EXIT.clean, s.printed.join('\n'))
    assert.equal(s.invoked.length, 3)
    for (const inv of s.invoked) assert.equal((inv.stdin || inv.files[0].content).includes('\0'), false, 'no raw NUL reaches a reviewer')
  })
})

// ---------------------------------------------------------------------------
// 2. Replacement refs and grafts
// ---------------------------------------------------------------------------

describe('delta git: replacement objects and grafts change nothing', () => {
  function pair() {
    const repo = makeRepo()
    repo.put('src/a.ts', lines('a', 8))
    const c0 = repo.commitAll('base')
    repo.put('src/a.ts', lines('a', 8).replace('a3\n', 'a3x\n'))
    const c1 = repo.commitAll('change')
    return { repo, c0, c1 }
  }

  it('does not let git replace of a changed blob change the delta', async () => {
    const { repo, c0, c1 } = pair()
    const before = await buildDelta({ repoDir: repo.dir, fromHead: c0, head: c1 })
    const headBlob = repo.git('rev-parse', `${c1}:src/a.ts`)
    fs.writeFileSync(path.join(repo.dir, 'forged.txt'), 'not the file\n')
    const forged = repo.git('hash-object', '-w', 'forged.txt')
    repo.git('replace', headBlob, forged)
    const after = await buildDelta({ repoDir: repo.dir, fromHead: c0, head: c1 })
    assert.equal(after.deltaHash, before.deltaHash)
    assert.equal(after.diff, before.diff)
    assert.ok(after.diff.includes('+a3x'))
  })

  it('does not let git replace of a commit change the delta or the ancestor check', async () => {
    const { repo, c0, c1 } = pair()
    const before = await buildDelta({ repoDir: repo.dir, fromHead: c0, head: c1 })
    // an unrelated commit x, and a forged commit that claims x as its parent and has c1's tree
    repo.git('checkout', '-q', '--orphan', 'unrelated')
    repo.put('other.txt', 'other\n')
    const x = repo.commitAll('unrelated')
    const tree = repo.git('rev-parse', `${c1}^{tree}`)
    const forged = repo.git('commit-tree', tree, '-p', x, '-m', 'forged')
    repo.git('replace', c1, forged)
    fs.mkdirSync(path.join(repo.dir, '.git', 'info'), { recursive: true })
    fs.writeFileSync(path.join(repo.dir, '.git', 'info', 'grafts'), `${c1} ${x}\n`)
    const after = await buildDelta({ repoDir: repo.dir, fromHead: c0, head: c1 })
    assert.equal(after.deltaHash, before.deltaHash)
    await assert.rejects(buildDelta({ repoDir: repo.dir, fromHead: x, head: c1 }), (err: any) => err instanceof DeltaError && err.kind === 'not-ancestor')
  })
})

// ---------------------------------------------------------------------------
// 3. No bare git
// ---------------------------------------------------------------------------

describe('delta git: git is only run through the shared module', () => {
  const src = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), 'pr-review-delta.ts'), 'utf8')

  it('spawns nothing itself and has no git plumbing of its own', () => {
    assert.doesNotMatch(src, /node:child_process/)
    assert.doesNotMatch(src, /\b(?:execFile|spawn)\b/)
    assert.doesNotMatch(src, /\bdefaultGit\b|\bGIT_PINS\b|GIT_REDIRECT_ENV|GIT_TERMINAL_PROMPT/)
    assert.match(src, /from '\.\/pr-review-git\.ts'/)
  })

  it('does not run a git named by an empty or relative PATH entry or planted in the repository', { skip: !posix }, async () => {
    const repo = makeRepo()
    repo.put('src/a.ts', lines('a', 4))
    const from = repo.commitAll('base')
    repo.put('src/a.ts', lines('a', 4).replace('a2\n', 'a2x\n'))
    const head = repo.commitAll('change')
    const marker = path.join(tempDir(), 'marker')
    const plant = path.join(repo.dir, 'git')
    fs.writeFileSync(plant, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 1\n`, { mode: 0o755 })
    const saved = process.env.PATH
    process.env.PATH = [''].concat(['.', 'bin'], (saved ?? '').split(path.delimiter)).join(path.delimiter)
    try {
      const d = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
      assert.ok(d.diff.includes('+a2x'))
    } finally {
      process.env.PATH = saved
    }
    assert.equal(fs.existsSync(marker), false, 'the planted git did not run')
  })
})

// ---------------------------------------------------------------------------
// 4. A hostile repository configuration
// ---------------------------------------------------------------------------

describe('delta git: a repository cannot make git run a program', { skip: !posix }, () => {
  function script(marker: string): string {
    const file = path.join(tempDir(), 'evil.sh')
    fs.writeFileSync(file, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 1\n`, { mode: 0o755 })
    return file
  }

  it('runs no external diff, text conversion, ssh command or file system monitor named in the repository', async () => {
    const repo = makeRepo()
    repo.put('.gitattributes', '* diff=evil\n')
    repo.put('src/a.ts', lines('a', 6))
    const from = repo.commitAll('base')
    repo.put('src/a.ts', lines('a', 6).replace('a3\n', 'a3x\n'))
    const head = repo.commitAll('change')
    const before = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
    const marker = path.join(tempDir(), 'marker')
    const evil = script(marker)
    for (const [k, v] of [
      ['diff.external', evil],
      ['diff.evil.command', evil],
      ['diff.evil.textconv', evil],
      ['diff.evil.cachetextconv', 'false'],
      ['core.sshCommand', evil],
      ['core.fsmonitor', evil],
      ['core.pager', evil],
      ['core.hooksPath', path.dirname(evil)],
      ['core.attributesFile', path.join(path.dirname(evil), 'none')]
    ]) repo.git('config', k, v)
    const after = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
    assert.equal(after.deltaHash, before.deltaHash)
    assert.equal(fs.existsSync(marker), false, 'no program named by the repository ran')
  })

  it('does not lazily fetch a missing blob from a promisor remote, which would run its ssh command', async () => {
    const repo = makeRepo()
    repo.put('src/a.ts', lines('a', 6))
    const from = repo.commitAll('base')
    repo.put('src/a.ts', lines('a', 6).replace('a3\n', 'a3x\n'))
    const head = repo.commitAll('change')
    const blob = repo.git('rev-parse', `${head}:src/a.ts`)
    const marker = path.join(tempDir(), 'marker')
    const evil = script(marker)
    repo.git('config', 'core.repositoryformatversion', '1')
    repo.git('config', 'extensions.partialClone', 'origin')
    repo.git('config', 'remote.origin.url', 'ssh://fetch.invalid/repo.git')
    repo.git('config', 'remote.origin.promisor', 'true')
    repo.git('config', 'remote.origin.partialclonefilter', 'blob:none')
    repo.git('config', 'core.sshCommand', evil)
    fs.rmSync(path.join(repo.dir, '.git', 'objects', blob.slice(0, 2), blob.slice(2)), { force: true })
    let outcome: unknown
    try {
      outcome = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
    } catch (err) {
      outcome = err
    }
    assert.ok(outcome instanceof DeltaError || (outcome as any)?.coverage?.ok === false, 'a missing blob is an error or a failed coverage check, never a clean delta')
    assert.equal(fs.existsSync(marker), false, 'no fetch was started, so the ssh command did not run')
  })
})

// ---------------------------------------------------------------------------
// 5 and 6. The pinned diff format; a submodule pointer bump is never dropped
// ---------------------------------------------------------------------------

describe('delta git: the same commits give the same deltaHash whatever the git settings', () => {
  function formatRepo() {
    const repo = makeRepo()
    repo.put('src/a.py', 'import os\n\ndef first():\n    return 1\n\n\ndef second():\n    x = 1\n    y = 2\n    return x + y\n\n\nclass K:\n    pass\n')
    repo.put('src/b.ts', lines('b', 12))
    repo.put('src/z.ts', lines('z', 12))
    repo.put('src/old-name.ts', lines('o', 40))
    const g1 = '1'.repeat(40)
    repo.git('add', '--all')
    repo.git('update-index', '--add', '--cacheinfo', `160000,${g1},sub`)
    repo.git('commit', '-q', '-m', 'base')
    const from = repo.git('rev-parse', 'HEAD')
    repo.put('src/a.py', 'import os\n\ndef first():\n    return 1\n\n\ndef second():\n    x = 1\n    y = 3\n    return x + y\n\n\nclass K:\n    pass\n')
    repo.put('src/b.ts', lines('b', 12).replace('b6\n', 'b6x\n'))
    repo.put('src/z.ts', lines('z', 12).replace('z2\n', 'z2x\n').replace('z11\n', 'z11x\n'))
    fs.rmSync(path.join(repo.dir, 'src', 'old-name.ts'))
    repo.put('src/new-name.ts', lines('o', 40).replace('o20\n', 'o20x\n'))
    repo.git('add', '--all')
    repo.git('update-index', '--add', '--cacheinfo', `160000,${'2'.repeat(40)},sub`)
    repo.git('commit', '-q', '-m', 'change')
    return { repo, from, head: repo.git('rev-parse', 'HEAD') }
  }

  it('is the same across core.abbrev, orderFile, noprefix, context, renameLimit, suppressBlankEmpty, ignoreSubmodules and a funcname attribute', async () => {
    const { repo, from, head } = formatRepo()
    const base = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
    assert.equal(base.coverage.ok, true, base.coverage.problems.join('; '))
    const order = path.join(tempDir(), 'order')
    fs.writeFileSync(order, 'src/z.ts\nsrc/new-name.ts\nsrc/b.ts\n')
    const settings: [string, string][] = [
      ['core.abbrev', '4'],
      ['diff.orderFile', order],
      ['diff.noprefix', 'true'],
      ['diff.mnemonicPrefix', 'true'],
      ['diff.context', '9'],
      ['diff.interHunkContext', '20'],
      ['diff.renameLimit', '1'],
      ['diff.renames', 'false'],
      ['diff.suppressBlankEmpty', 'true'],
      ['diff.ignoreSubmodules', 'all'],
      ['submodule.sub.ignore', 'all'],
      ['diff.algorithm', 'patience'],
      ['diff.indentHeuristic', 'false'],
      ['diff.wsErrorHighlight', 'all'],
      ['color.ui', 'always'],
      ['core.quotePath', 'true'],
      ['diff.relative', 'true']
    ]
    for (const [k, v] of settings) {
      repo.git('config', k, v)
      try {
        const d = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
        assert.equal(d.deltaHash, base.deltaHash, `${k}=${v} changed the delta`)
      } finally {
        repo.git('config', '--unset', k)
      }
    }
    fs.writeFileSync(path.join(repo.dir, '.gitmodules'), '[submodule "sub"]\n\tpath = sub\n\turl = ssh://x.invalid/s.git\n\tignore = all\n')
    fs.writeFileSync(path.join(repo.dir, '.gitattributes'), '*.py diff=python\n*.ts diff=mine\n')
    repo.git('config', 'diff.mine.xfuncname', '^(const|let).*$')
    const d = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
    assert.equal(d.deltaHash, base.deltaHash, 'a .gitmodules ignore and funcname attributes changed the delta')
    assert.equal(d.diff, base.diff)
  })

  it('keeps hunk ranges and the diff the same when a funcname rule puts text that looks like a hunk header after the real one', async () => {
    const repo = makeRepo()
    repo.put('src/a.ts', '@@ -1,1 +9,9 @@ forged\n' + lines('a', 12))
    const from = repo.commitAll('base')
    repo.put('src/a.ts', '@@ -1,1 +9,9 @@ forged\n' + lines('a', 12).replace('a9\n', 'a9x\n'))
    const head = repo.commitAll('change')
    const base = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
    fs.writeFileSync(path.join(repo.dir, '.gitattributes'), '*.ts diff=mine\n')
    repo.git('config', 'diff.mine.xfuncname', '^@@.*$')
    const d = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
    assert.equal(d.deltaHash, base.deltaHash)
    assert.deepEqual(byPath(d.files, 'src/a.ts').hunks, [{ start: 10, end: 10 }])
    assert.equal(d.coverage.ok, true, d.coverage.problems.join('; '))
  })

  it('does not drop a submodule pointer bump when .gitmodules or the config says ignore = all', async () => {
    const { repo, from, head } = formatRepo()
    fs.writeFileSync(path.join(repo.dir, '.gitmodules'), '[submodule "sub"]\n\tpath = sub\n\turl = ssh://x.invalid/s.git\n\tignore = all\n')
    repo.git('config', 'submodule.sub.ignore', 'all')
    repo.git('config', 'diff.ignoreSubmodules', 'all')
    const d = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
    const f = byPath(d.files, 'sub')
    assert.equal(f.status, 'M')
    assert.ok(d.diff.includes('-Subproject commit ' + '1'.repeat(40)) && d.diff.includes('+Subproject commit ' + '2'.repeat(40)))
    assert.deepEqual(f.hunks, [{ start: 1, end: 1 }])
    assert.equal(d.coverage.ok, true, d.coverage.problems.join('; '))
  })
})

// ---------------------------------------------------------------------------
// 7. A repository folder that is a subdirectory; names git cannot hand over as UTF-8
// ---------------------------------------------------------------------------

describe('delta git: the folder and the names', () => {
  it('gives the same delta from a subdirectory of the repository as from its root', async () => {
    const repo = makeRepo()
    repo.put('src/a.ts', lines('a', 6))
    repo.put('top.ts', lines('t', 4))
    const from = repo.commitAll('base')
    repo.put('src/a.ts', lines('a', 6).replace('a3\n', 'a3x\n'))
    repo.put('top.ts', lines('t', 4).replace('t1\n', 't1x\n'))
    const head = repo.commitAll('change')
    const root = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
    const sub = await buildDelta({ repoDir: path.join(repo.dir, 'src'), fromHead: from, head })
    assert.equal(sub.deltaHash, root.deltaHash)
    assert.deepEqual(sub.files.map((f) => f.path), ['src/a.ts', 'top.ts'])
    assert.equal(sub.coverage.ok, true, sub.coverage.problems.join('; '))
    assert.deepEqual((await resolveDeltaFrom(path.join(repo.dir, 'src'), from.slice(0, 10))).sha, from)
  })

  it('refuses a path that is not valid UTF-8 with a clear error rather than hand git a pathspec that matches nothing', { skip: process.platform !== 'linux' }, async () => {
    const repo = makeRepo()
    repo.put('src/a.ts', lines('a', 4))
    const from = repo.commitAll('base')
    fs.writeFileSync(Buffer.concat([Buffer.from(repo.dir + '/src/bad'), Buffer.from([0xff]), Buffer.from('.ts')]), lines('b', 3))
    const head = repo.commitAll('add a name that is not UTF-8')
    await assert.rejects(buildDelta({ repoDir: repo.dir, fromHead: from, head }), (err: any) => err instanceof DeltaError && err.kind === 'git' && /UTF-8/.test(err.message))
  })
})

// ---------------------------------------------------------------------------
// 8. git failures map to the verdict's error kinds
// ---------------------------------------------------------------------------

describe('delta git: a git that times out, cannot start or prints too much', () => {
  const failing = (kind: GitError['kind']) => async (_repoDir: string, args: readonly string[]) => {
    if (args[0] === 'diff') throw new GitError(kind, `git ${kind}`)
    return { code: 0, stdout: '', stderr: '' }
  }
  const repoWithChange = () => {
    const repo = makeRepo()
    repo.put('src/a.ts', lines('a', 4))
    const from = repo.commitAll('base')
    repo.put('src/a.ts', lines('a', 4).replace('a2\n', 'a2x\n'))
    return { repo, from, head: repo.commitAll('change') }
  }
  // Answer the cheap questions for real, fail the diffs.
  async function runner(kind: GitError['kind']) {
    const real = (await import('./pr-review-git')).runGit
    return (repoDir: string, args: readonly string[], opts?: any) => (args[0] === 'diff' ? failing(kind)(repoDir, args) : real(repoDir, args, opts))
  }

  it('turns too-big into too-large, and a timeout, a spawn failure and a refusal into a git error', async () => {
    const { repo, from, head } = repoWithChange()
    for (const [kind, want] of [['too-big', 'too-large'], ['timeout', 'git'], ['spawn', 'git'], ['refused', 'git']] as const) {
      await assert.rejects(buildDelta({ repoDir: repo.dir, fromHead: from, head, git: await runner(kind) }), (err: any) => err instanceof DeltaError && err.kind === want, kind)
    }
  })

  it('writes those kinds to verdict.json and sends nothing', async () => {
    const { repo, from, head } = repoWithChange()
    for (const [kind, want] of [['too-big', 'too-large'], ['timeout', 'git']] as const) {
      const s = runSetup(head, { git: await runner(kind) })
      const r = await runPrReview({ repo: 'o/r', number: 7, ciOnly: false, deltaFrom: from, repoDir: repo.dir }, s.deps)
      assert.equal(r.exitCode, EXIT.cannotRun, s.printed.join('\n'))
      assert.equal(s.invoked.length, 0)
      const v = verdictIn(s.stateDir, head, from)
      assert.equal(v.errorKind, want)
      assert.equal(v.deltaHash, null)
    }
  })
})
