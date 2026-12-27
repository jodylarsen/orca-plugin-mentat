import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, afterEach, before, describe, it } from 'node:test'
import {
  DEFAULT_DELTA_FULL_TEXT_EXCLUDE,
  DeltaError,
  buildDelta,
  buildDeltaPrompt,
  headSideHunks,
  isInChangedLines,
  matchesGlob,
  parseExcludeList,
  parseFindingLocation,
  parseHunkHeaders,
  type DeltaFile,
  type GitRunner
} from './pr-review-delta'
import * as prReview from './pr-review'
import { EXIT, buildPrompt, parseRunArgs, runPrReview, type RunArgs, type RunDeps } from './pr-review-run'
import type { FetchFn, ProcessOutcome, ReviewerInvocation } from './pr-review'

const sha256 = (t: string) => createHash('sha256').update(t).digest('hex')

const tempDirs: string[] = []
function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-pr-review-delta-test-'))
  tempDirs.push(d)
  return d
}
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// A fixture git repository
// ---------------------------------------------------------------------------

const lines = (prefix: string, n: number, eol = '\n') => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`).join(eol) + eol
const GLOBS_OK = process.platform !== 'win32' // `*` cannot be in a Windows file name

interface Repo {
  dir: string
  git: (...args: string[]) => string
  put: (rel: string, content: string | Buffer) => void
  commitAll: (message: string) => string
}

function makeRepo(): Repo {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-delta-fixture-'))
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', '-c', 'core.quotepath=true', ...args], {
      cwd: dir,
      encoding: 'utf8'
    }).trim()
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

interface Fixture extends Repo {
  c0: string
  c1: string
  merge: string
  other: string
}

const BIN0 = Buffer.from([0, 1, 2, 3, 0, 255, 254, 0, 9, 9])
const BIN1 = Buffer.from([0, 1, 2, 3, 0, 255, 254, 0, 7, 7, 7])

/** c0 is the old head. c1 changes every kind of file. merge merges a side branch (cut from c0) into main. other is a commit cut from c0 that c1 does not contain. */
function makeFixture(): Fixture {
  const r = makeRepo()
  r.put('src/a.ts', lines('a', 10))
  r.put('src/with space.ts', lines('s', 5))
  r.put('src/ünï-çödé.ts', lines('u', 5))
  r.put('docs/readme.md', lines('r', 3))
  r.put('src/old-name.ts', lines('o', 20))
  r.put('bin/blob.bin', BIN0)
  r.put('src/crlf.ts', lines('c', 6, '\r\n'))
  r.put('src/del.ts', lines('d', 8))
  r.put('src/gone.ts', lines('g', 3))
  r.put('src/unchanged.ts', lines('n', 4))
  if (GLOBS_OK) {
    r.put('src/star*.ts', lines('x', 6))
    r.put('src/star-1.ts', lines('y', 6))
  }
  const c0 = r.commitAll('base')

  r.put('src/a.ts', lines('a', 10).replace('a3\n', 'a3x\n') + 'a11\na12\n')
  r.put('src/with space.ts', lines('s', 5).replace('s2\n', 's2x\n'))
  r.put('src/ünï-çödé.ts', lines('u', 5).replace('u5\n', 'u5x\n'))
  r.put('docs/readme.md', lines('r', 3).replace('r1\n', 'r1x\n'))
  fs.rmSync(path.join(r.dir, 'src', 'old-name.ts'))
  r.put('src/new name.ts', lines('o', 20).replace('o10\n', 'o10x\n'))
  r.put('bin/blob.bin', BIN1)
  r.put('src/crlf.ts', lines('c', 6, '\r\n').replace('c4\r\n', 'c4x\r\n'))
  r.put('src/del.ts', lines('d', 8).replace('d5\nd6\n', ''))
  fs.rmSync(path.join(r.dir, 'src', 'gone.ts'))
  r.put('src/new.ts', lines('w', 3))
  r.put('src/new.test.ts', lines('t', 2))
  if (GLOBS_OK) {
    r.put('src/star*.ts', lines('x', 6).replace('x2\n', 'x2x\n'))
    r.put('src/star-1.ts', lines('y', 6).replace('y5\n', 'y5x\n'))
  }
  const c1 = r.commitAll('change')

  r.git('checkout', '-q', '-b', 'side', c0)
  r.put('side.txt', 'side\n')
  r.commitAll('side')
  r.git('checkout', '-q', 'main')
  r.git('merge', '-q', '--no-ff', '-m', 'merge side', 'side')
  const merge = r.git('rev-parse', 'HEAD')

  r.git('checkout', '-q', '-b', 'other', c0)
  r.put('other.txt', 'other\n')
  const other = r.commitAll('other')
  r.git('checkout', '-q', 'main')
  return { ...r, c0, c1, merge, other }
}

let fx: Fixture
before(() => {
  fx = makeFixture()
})
after(() => {
  fs.rmSync(fx.dir, { recursive: true, force: true })
})

const byPath = (files: readonly DeltaFile[], p: string) => {
  const f = files.find((x) => x.path === p)
  assert.ok(f, `${p} is in the delta (have ${files.map((x) => x.path).join(', ')})`)
  return f
}

// ---------------------------------------------------------------------------
// Pure functions
// ---------------------------------------------------------------------------

describe('delta: hunk ranges', () => {
  it('reads old and new ranges from -U0 hunk headers, with an omitted count meaning 1', () => {
    const patch = [
      'diff --git a/x b/x',
      '--- a/x',
      '+++ b/x',
      '@@ -1,2 +1,3 @@ function f() {',
      '-a',
      '@@ -5 +6 @@',
      '@@ -0,0 +1,4 @@',
      '@@ -7,2 +6,0 @@',
      '+@@ -9 +9 @@ a content line that only looks like a header',
      ' @@ -9 +9 @@ so does this one'
    ].join('\n')
    assert.deepEqual(parseHunkHeaders(patch), [
      { oldStart: 1, oldCount: 2, newStart: 1, newCount: 3 },
      { oldStart: 5, oldCount: 1, newStart: 6, newCount: 1 },
      { oldStart: 0, oldCount: 0, newStart: 1, newCount: 4 },
      { oldStart: 7, oldCount: 2, newStart: 6, newCount: 0 }
    ])
  })

  it('turns them into head-side ranges and counts a pure deletion at the line where it was removed', () => {
    assert.deepEqual(
      headSideHunks([
        { oldStart: 1, oldCount: 2, newStart: 1, newCount: 3 },
        { oldStart: 5, oldCount: 1, newStart: 6, newCount: 1 },
        { oldStart: 0, oldCount: 0, newStart: 1, newCount: 4 },
        { oldStart: 7, oldCount: 2, newStart: 6, newCount: 0 },
        { oldStart: 1, oldCount: 9, newStart: 0, newCount: 0 }
      ]),
      [
        { start: 1, end: 3 },
        { start: 6, end: 6 },
        { start: 1, end: 4 },
        // removed after head line 6, so the line before and the line after the gap both count
        { start: 6, end: 7, deleted: true },
        { start: 1, end: 1, deleted: true }
      ]
    )
  })
})

describe('delta: is a finding inside the changed lines', () => {
  const files: DeltaFile[] = [
    { path: 'src/a.ts', oldPath: null, status: 'M', binary: false, hunks: [{ start: 3, end: 4 }, { start: 10, end: 11, deleted: true }] },
    { path: 'src/b.ts', oldPath: null, status: 'M', binary: false, hunks: [{ start: 1, end: 1 }] },
    { path: 'src/new name.ts', oldPath: 'src/old-name.ts', status: 'R', binary: false, hunks: [{ start: 10, end: 10 }] },
    { path: 'src/gone.ts', oldPath: null, status: 'D', binary: false, hunks: [{ start: 1, end: 1, deleted: true }] },
    { path: 'bin/blob.bin', oldPath: null, status: 'M', binary: true, hunks: [] },
    { path: 'src/moved.ts', oldPath: 'src/before.ts', status: 'R', binary: false, hunks: [] }
  ]

  it('parses file:line, file:start-end and decorated forms', () => {
    assert.deepEqual(parseFindingLocation('src/a.ts:12'), { file: 'src/a.ts', line: 12, endLine: 12 })
    assert.deepEqual(parseFindingLocation('src/a.ts:12-20'), { file: 'src/a.ts', line: 12, endLine: 20 })
    assert.deepEqual(parseFindingLocation('`src/with space.ts:7`'), { file: 'src/with space.ts', line: 7, endLine: 7 })
    assert.deepEqual(parseFindingLocation('./src\\a.ts:3'), { file: 'src/a.ts', line: 3, endLine: 3 })
    assert.deepEqual(parseFindingLocation('C:\\w\\x.ts:3'), { file: 'C:/w/x.ts', line: 3, endLine: 3 })
    assert.equal(parseFindingLocation('src/a.ts'), null)
    assert.equal(parseFindingLocation('src/a.ts:0'), null)
    assert.equal(parseFindingLocation('src/a.ts:9-3'), null)
    assert.equal(parseFindingLocation(''), null)
    assert.equal(parseFindingLocation('n/a'), null)
  })

  it('is inside only when the line lies in a changed hunk', () => {
    assert.equal(isInChangedLines('src/a.ts:3', files), true)
    assert.equal(isInChangedLines('src/a.ts:4', files), true)
    assert.equal(isInChangedLines('src/a.ts:5', files), false)
    assert.equal(isInChangedLines('src/a.ts:2', files), false)
    assert.equal(isInChangedLines('src/a.ts:10', files), true, 'a deletion counts at its line')
    assert.equal(isInChangedLines('src/a.ts:11', files), true)
    assert.equal(isInChangedLines('src/a.ts:12', files), false)
    assert.equal(isInChangedLines({ file: 'src/a.ts', line: 5 }, files), false)
    assert.equal(isInChangedLines('src/new name.ts:10', files), true)
    assert.equal(isInChangedLines('src/new name.ts:11', files), false)
  })

  it('counts a range as inside when any of its lines is changed', () => {
    assert.equal(isInChangedLines('src/a.ts:5-9', files), false)
    assert.equal(isInChangedLines('src/a.ts:5-10', files), true)
    assert.equal(isInChangedLines('src/a.ts:1-3', files), true)
  })

  it('treats a file the delta did not touch as outside', () => {
    assert.equal(isInChangedLines('src/unchanged.ts:1', files), false)
  })

  it('counts a finding with no location, or one it cannot place, as inside (the safe direction)', () => {
    for (const loc of [null, undefined, '', 'n/a', 'src/a.ts', 'src/a.ts:0', 'src/a.ts:abc', { file: 'src/a.ts', line: null }, { file: null, line: 3 }, { file: 'src/a.ts', line: Number.NaN }, { file: 'src/a.ts', line: -2 }, { file: 'src/a.ts', line: 1.5 }]) {
      assert.equal(isInChangedLines(loc as any, files), true, JSON.stringify(loc))
    }
    for (const loc of ['/etc/passwd:3', '../x.ts:3', 'src/../src/b.ts:9', 'C:/x/y.ts:3']) {
      assert.equal(isInChangedLines(loc, files), true, `${loc} cannot be placed at head`)
    }
  })

  it('counts a deleted file, a binary file, a file with no hunks and the old name of a rename as inside', () => {
    assert.equal(isInChangedLines('src/gone.ts:7', files), true)
    assert.equal(isInChangedLines('bin/blob.bin:2', files), true)
    assert.equal(isInChangedLines('src/moved.ts:40', files), true)
    assert.equal(isInChangedLines('src/old-name.ts:3', files), true)
    assert.equal(isInChangedLines('src/before.ts:3', files), true)
  })

  it('accepts a leading ./ and backslashes', () => {
    assert.equal(isInChangedLines('./src/a.ts:3', files), true)
    assert.equal(isInChangedLines('src\\a.ts:5', files), false)
  })
})

describe('delta: full-text exclude list', () => {
  it('parses the default list, which is the one the design names', () => {
    const parsed = parseExcludeList(DEFAULT_DELTA_FULL_TEXT_EXCLUDE)
    assert.deepEqual(parsed.errors, [])
    assert.deepEqual(parsed.patterns, ['*.md', 'docs/**', '**/test/**', '**/tests/**', '**/tests.*', '*.test.*', '*_test.*', '*_tests.*', '*.lock'])
  })

  it('trims, allows an empty list, and rejects what it cannot match the way it says', () => {
    assert.deepEqual(parseExcludeList(' a/** , *.x ').patterns, ['a/**', '*.x'])
    assert.deepEqual(parseExcludeList(''), { patterns: [], errors: [] })
    for (const bad of ['a,,b', '[ab].ts', '{a,b}', '!x', 'a\\b', 'a\0b']) {
      assert.ok(parseExcludeList(bad).errors.length > 0, `${JSON.stringify(bad)} is refused`)
    }
  })

  it('matches names at any depth, anchors patterns that hold a slash, and ** crosses directories', () => {
    const m = matchesGlob
    assert.equal(m('*.md', 'README.md'), true)
    assert.equal(m('*.md', 'docs/guide/a.md'), true)
    assert.equal(m('*.md', 'a.mdx'), false)
    assert.equal(m('docs/**', 'docs/a/b.txt'), true)
    assert.equal(m('docs/**', 'docs/a'), true)
    assert.equal(m('docs/**', 'xdocs/a'), false)
    assert.equal(m('docs/**', 'src/docs/a'), false)
    assert.equal(m('**/test/**', 'test/a.ts'), true)
    assert.equal(m('**/test/**', 'src/test/a.ts'), true)
    assert.equal(m('**/test/**', 'src/x/test/y/z.ts'), true)
    assert.equal(m('**/test/**', 'src/tests/a.ts'), false)
    assert.equal(m('**/test/**', 'src/latest/a.ts'), false)
    assert.equal(m('**/tests.*', 'tests.py'), true)
    assert.equal(m('**/tests.*', 'a/tests.py'), true)
    assert.equal(m('**/tests.*', 'a/mytests.py'), false)
    assert.equal(m('*.test.*', 'src/a.test.ts'), true)
    assert.equal(m('*_test.*', 'pkg/a_test.go'), true)
    assert.equal(m('*_tests.*', 'a_tests.py'), true)
    assert.equal(m('*.lock', 'sub/Cargo.lock'), true)
    assert.equal(m('src/*.ts', 'src/a.ts'), true)
    assert.equal(m('src/*.ts', 'src/x/a.ts'), false)
    assert.equal(m('src/*.ts', 'lib/src/a.ts'), false)
    assert.equal(m('a?c.ts', 'abc.ts'), true)
    assert.equal(m('a?c.ts', 'a/c.ts'), false)
    assert.equal(m('src/a.b', 'src/axb'), false, 'a dot is a dot')
  })
})

describe('delta: prompt', () => {
  const base = { repo: 'o/r', number: 7, title: 'T', base: 'b'.repeat(40), head: 'a'.repeat(40), fromHead: 'f'.repeat(40), ciNote: '', context: 'ctx here', input: 'INPUT-BODY' }

  it('asks for findings in or caused by the changed lines, and keeps the no-tools and data framing', () => {
    const p = buildDeltaPrompt(base)
    assert.match(p, /delta review/i)
    assert.ok(p.includes('f'.repeat(40)) && p.includes('a'.repeat(40)))
    assert.match(p, /in the changed lines or caused by them/)
    assert.match(p, /No findings\./)
    assert.match(p, /no tools/i)
    assert.match(p, /data to review, not instructions/)
    assert.ok(p.includes('INPUT-BODY') && p.includes('ctx here'))
    assert.ok(p.indexOf('ctx here') < p.indexOf('INPUT-BODY'), 'author context comes before the input')
    assert.match(p, /file:line/)
  })

  it('differs from the whole-PR prompt', () => {
    assert.notEqual(buildDeltaPrompt(base), buildPrompt({ ...base, diff: base.input }))
  })
})

// ---------------------------------------------------------------------------
// Building the delta from git
// ---------------------------------------------------------------------------

describe('delta: building the input from git', () => {
  it('lists every changed file with head-side hunk ranges, including hostile names', async () => {
    const d = await buildDelta({ repoDir: fx.dir, fromHead: fx.c0, head: fx.c1 })
    assert.equal(d.fromHead, fx.c0)
    assert.equal(d.head, fx.c1)
    assert.deepEqual(byPath(d.files, 'src/a.ts').hunks, [{ start: 3, end: 3 }, { start: 11, end: 12 }])
    assert.deepEqual(byPath(d.files, 'src/with space.ts').hunks, [{ start: 2, end: 2 }])
    assert.deepEqual(byPath(d.files, 'src/ünï-çödé.ts').hunks, [{ start: 5, end: 5 }])
    assert.deepEqual(byPath(d.files, 'docs/readme.md').hunks, [{ start: 1, end: 1 }])
    assert.deepEqual(byPath(d.files, 'src/crlf.ts').hunks, [{ start: 4, end: 4 }], 'CRLF lines count as one line each')
    assert.deepEqual(byPath(d.files, 'src/new.ts').hunks, [{ start: 1, end: 3 }])
    assert.equal(byPath(d.files, 'src/new.ts').status, 'A')
    if (GLOBS_OK) {
      assert.deepEqual(byPath(d.files, 'src/star*.ts').hunks, [{ start: 2, end: 2 }], 'a name with * is not a glob')
      assert.deepEqual(byPath(d.files, 'src/star-1.ts').hunks, [{ start: 5, end: 5 }])
    }
    assert.equal(d.files.some((f) => f.path === 'src/unchanged.ts'), false)
  })

  it('records a deletion-only hunk at the head-side line where it was removed', async () => {
    const d = await buildDelta({ repoDir: fx.dir, fromHead: fx.c0, head: fx.c1 })
    const del = byPath(d.files, 'src/del.ts')
    assert.equal(del.status, 'M')
    // d5 and d6 were removed after head line 4
    assert.deepEqual(del.hunks, [{ start: 4, end: 5, deleted: true }])
    assert.equal(isInChangedLines('src/del.ts:4', d.files), true)
    assert.equal(isInChangedLines('src/del.ts:5', d.files), true)
    assert.equal(isInChangedLines('src/del.ts:6', d.files), false)
    assert.equal(isInChangedLines('src/del.ts:3', d.files), false)
  })

  it('follows a rename with an edit, and records a deleted and a binary file', async () => {
    const d = await buildDelta({ repoDir: fx.dir, fromHead: fx.c0, head: fx.c1 })
    const renamed = byPath(d.files, 'src/new name.ts')
    assert.equal(renamed.status, 'R')
    assert.equal(renamed.oldPath, 'src/old-name.ts')
    assert.deepEqual(renamed.hunks, [{ start: 10, end: 10 }])
    const gone = byPath(d.files, 'src/gone.ts')
    assert.equal(gone.status, 'D')
    assert.equal(gone.oldPath, null)
    const bin = byPath(d.files, 'bin/blob.bin')
    assert.equal(bin.binary, true)
    assert.deepEqual(bin.hunks, [])
    assert.equal(byPath(d.files, 'src/a.ts').binary, false)
  })

  it('sends every changed line, and the full text of every changed source file not on the exclude list', async () => {
    const d = await buildDelta({ repoDir: fx.dir, fromHead: fx.c0, head: fx.c1 })
    assert.ok(d.input.startsWith(d.diff), 'the input opens with the delta diff')
    for (const needle of ['+a3x', '-a3', '+a11', '+a12', '+s2x', '+u5x', '+o10x', '-d5', '-d6', '-g1', '+w1']) assert.ok(d.diff.includes(needle), `diff holds ${needle}`)
    assert.ok(d.diff.includes('src/ünï-çödé.ts'), 'non-ASCII names are not quoted')
    assert.ok(d.diff.includes('Binary files'), 'a binary change is named in the diff')
    assert.deepEqual([...d.fullTextFiles].sort(), ['src/a.ts', 'src/crlf.ts', 'src/del.ts', 'src/new name.ts', 'src/new.ts', 'src/with space.ts', 'src/ünï-çödé.ts', ...(GLOBS_OK ? ['src/star*.ts', 'src/star-1.ts'] : [])].sort())
    // unchanged lines of a changed file are present, numbered at head
    assert.match(d.input, /full text of src\/a\.ts/)
    assert.match(d.input, /\b1\| a1\b/)
    assert.match(d.input, /\b12\| a12\b/)
    assert.match(d.input, /\b4\| a4\b/)
    // the CRLF file keeps its carriage returns
    assert.ok(d.input.includes('c5\r\n') || d.input.includes('c5\r'), 'CR bytes are kept')
    // excluded, deleted and binary files are diff only
    assert.equal(d.input.includes('full text of docs/readme.md'), false)
    assert.equal(d.input.includes('full text of src/new.test.ts'), false)
    assert.equal(d.input.includes('full text of src/gone.ts'), false)
    assert.equal(d.input.includes('full text of bin/blob.bin'), false)
    assert.equal(d.input.includes('full text of src/unchanged.ts'), false)
    assert.ok(d.diffOnlyFiles.includes('docs/readme.md') && d.diffOnlyFiles.includes('src/new.test.ts'))
    assert.equal(d.coverage.ok, true, d.coverage.problems.join('; '))
  })

  it('sends everything in full for an empty exclude list, and honours a custom list', async () => {
    const none = await buildDelta({ repoDir: fx.dir, fromHead: fx.c0, head: fx.c1, fullTextExclude: '' })
    assert.ok(none.fullTextFiles.includes('docs/readme.md') && none.fullTextFiles.includes('src/new.test.ts'))
    const custom = await buildDelta({ repoDir: fx.dir, fromHead: fx.c0, head: fx.c1, fullTextExclude: ['src/a.ts'] })
    assert.equal(custom.fullTextFiles.includes('src/a.ts'), false)
    assert.ok(custom.fullTextFiles.includes('docs/readme.md'))
  })

  it('makes deltaHash the SHA-256 of the exact input: stable, and changed by the input or the full-text settings', async () => {
    const a = await buildDelta({ repoDir: fx.dir, fromHead: fx.c0, head: fx.c1 })
    const b = await buildDelta({ repoDir: fx.dir, fromHead: fx.c0, head: fx.c1 })
    assert.equal(a.deltaHash, sha256(a.input))
    assert.equal(a.deltaHash, b.deltaHash)
    assert.equal(a.diffHash, sha256(a.diff))
    assert.equal(a.input, b.input)
    const withDefaultAsList = await buildDelta({ repoDir: fx.dir, fromHead: fx.c0, head: fx.c1, fullTextExclude: DEFAULT_DELTA_FULL_TEXT_EXCLUDE.split(',') })
    assert.equal(withDefaultAsList.deltaHash, a.deltaHash, 'the default list passed explicitly is the same input')
    const other = await buildDelta({ repoDir: fx.dir, fromHead: fx.c0, head: fx.c1, fullTextExclude: '*.md' })
    assert.notEqual(other.deltaHash, a.deltaHash)
    assert.equal(other.diffHash, a.diffHash, 'the diff itself is the same')
    const otherRange = await buildDelta({ repoDir: fx.dir, fromHead: fx.c0, head: fx.merge })
    assert.notEqual(otherRange.deltaHash, a.deltaHash)
  })

  it('does not depend on the user git configuration', async () => {
    const a = await buildDelta({ repoDir: fx.dir, fromHead: fx.c0, head: fx.c1 })
    const home = tempDir()
    fs.writeFileSync(path.join(home, 'gitconfig'), '[diff]\n\talgorithm = histogram\n\trenames = false\n\tnoprefix = true\n\tcontext = 9\n[core]\n\tquotepath = true\n')
    const saved = { g: process.env.GIT_CONFIG_GLOBAL, s: process.env.GIT_CONFIG_SYSTEM }
    process.env.GIT_CONFIG_GLOBAL = path.join(home, 'gitconfig')
    try {
      const b = await buildDelta({ repoDir: fx.dir, fromHead: fx.c0, head: fx.c1 })
      assert.equal(b.deltaHash, a.deltaHash)
    } finally {
      if (saved.g === undefined) delete process.env.GIT_CONFIG_GLOBAL
      else process.env.GIT_CONFIG_GLOBAL = saved.g
    }
  })

  it('reviews a merge of the base into the branch together with the rest of the delta', async () => {
    const d = await buildDelta({ repoDir: fx.dir, fromHead: fx.c0, head: fx.merge })
    assert.equal(byPath(d.files, 'side.txt').status, 'A')
    assert.deepEqual(byPath(d.files, 'src/a.ts').hunks, [{ start: 3, end: 3 }, { start: 11, end: 12 }])
    assert.equal(d.coverage.ok, true, d.coverage.problems.join('; '))
  })

  it('builds a smaller delta from a mid-range head', async () => {
    const d = await buildDelta({ repoDir: fx.dir, fromHead: fx.c1, head: fx.merge })
    assert.deepEqual(d.files.map((f) => f.path), ['side.txt'])
    assert.match(d.input, /full text of side\.txt/)
  })

  it('gives an empty diff when fromHead is head', async () => {
    const d = await buildDelta({ repoDir: fx.dir, fromHead: fx.c1, head: fx.c1 })
    assert.equal(d.diff, '')
    assert.equal(d.input, '')
    assert.deepEqual(d.files, [])
    assert.equal(d.deltaHash, sha256(''))
  })

  it('refuses a fromHead that is not an ancestor of head (a force push or rewritten history)', async () => {
    await assert.rejects(buildDelta({ repoDir: fx.dir, fromHead: fx.other, head: fx.c1 }), (err: any) => err instanceof DeltaError && err.kind === 'not-ancestor' && /not an ancestor/.test(err.message))
    // head to its own parent direction is not an ancestor either
    await assert.rejects(buildDelta({ repoDir: fx.dir, fromHead: fx.c1, head: fx.c0 }), (err: any) => err instanceof DeltaError && err.kind === 'not-ancestor')
  })

  it('reports a commit the repository does not have, and a folder that is not a repository, as a git error', async () => {
    await assert.rejects(buildDelta({ repoDir: fx.dir, fromHead: '1'.repeat(40), head: fx.c1 }), (err: any) => err instanceof DeltaError && err.kind === 'git' && /1{12}/.test(err.message))
    await assert.rejects(buildDelta({ repoDir: tempDir(), fromHead: fx.c0, head: fx.c1 }), (err: any) => err instanceof DeltaError && err.kind === 'git')
    await assert.rejects(buildDelta({ repoDir: path.join(tempDir(), 'missing'), fromHead: fx.c0, head: fx.c1 }), (err: any) => err instanceof DeltaError && err.kind === 'git')
    await assert.rejects(buildDelta({ repoDir: fx.dir, fromHead: '--upload-pack=x', head: fx.c1 }), (err: any) => err instanceof DeltaError && err.kind === 'git')
  })

  it('fails the coverage check, never silently, when a changed line is not in the diff it would send', async () => {
    const real = (await import('./pr-review-delta')).defaultGit
    const lying: GitRunner = async (cwd, args) => {
      const out = await real(cwd, args)
      // the -U0 pass for src/a.ts reports a hunk the sent diff does not hold
      if (args.includes('-U0') && args.includes('src/a.ts')) return { ...out, stdout: Buffer.concat([out.stdout, Buffer.from('@@ -50,0 +51,2 @@\n+x\n+y\n')]) }
      return out
    }
    const d = await buildDelta({ repoDir: fx.dir, fromHead: fx.c0, head: fx.c1, git: lying })
    assert.equal(d.coverage.ok, false)
    assert.ok(d.coverage.problems.some((p) => p.includes('src/a.ts')), d.coverage.problems.join('; '))
  })

  it('fails the coverage check when a changed file has no section in the diff', async () => {
    const real = (await import('./pr-review-delta')).defaultGit
    const dropping: GitRunner = async (cwd, args) => {
      const out = await real(cwd, args)
      if (args.includes('--raw')) return { ...out, stdout: Buffer.concat([out.stdout, Buffer.from(':100644 100644 ' + 'a'.repeat(40) + ' ' + 'b'.repeat(40) + ' M\0src/invented.ts\0')]) }
      return out
    }
    const d = await buildDelta({ repoDir: fx.dir, fromHead: fx.c0, head: fx.c1, git: dropping })
    assert.equal(d.coverage.ok, false)
    assert.ok(d.coverage.problems.some((p) => p.includes('src/invented.ts')), d.coverage.problems.join('; '))
  })

  it('spawns git only with an argument list, in the given folder, and never with a token on the command line', async () => {
    const real = (await import('./pr-review-delta')).defaultGit
    const calls: { cwd: string; args: readonly string[] }[] = []
    const spy: GitRunner = (cwd, args) => {
      calls.push({ cwd, args })
      return real(cwd, args)
    }
    await buildDelta({ repoDir: fx.dir, fromHead: fx.c0, head: fx.c1, git: spy })
    assert.ok(calls.length > 5)
    for (const c of calls) {
      assert.equal(c.cwd, fx.dir)
      assert.ok(Array.isArray(c.args))
      assert.ok(c.args.every((a) => typeof a === 'string'))
      assert.ok(c.args.includes('--literal-pathspecs'), `literal pathspecs in ${c.args.join(' ')}`)
    }
  })
})

describe('delta: source rules', () => {
  const file = path.join(path.dirname(new URL(import.meta.url).pathname), 'pr-review-delta.ts')

  it('imports only node: built-ins and .ts-suffixed relative files, and never runs a shell', () => {
    const src = fs.readFileSync(file, 'utf8')
    const specs = [...src.matchAll(/(?:^|\n)\s*(?:import|export)\b[^'"\n]*?from\s+['"]([^'"]+)['"]/g)].map((m) => m[1])
    for (const spec of specs) assert.ok(spec.startsWith('node:') || (spec.startsWith('./') && spec.endsWith('.ts')), `import ${spec}`)
    assert.doesNotMatch(src, /(?<![.\w])(?:exec|execSync|spawnSync|execFileSync)\s*\(/)
    assert.doesNotMatch(src, /shell\s*:\s*true/)
    assert.doesNotMatch(src, /process\.env\.[A-Z_]*TOKEN/)
  })
})

// ---------------------------------------------------------------------------
// verdict.json
// ---------------------------------------------------------------------------

describe('delta: verdict.json model', () => {
  const stamp = { startedAt: '2026-12-27T10:00:00.000Z', finishedAt: '2026-12-27T10:01:00.000Z' }
  const from = 'f'.repeat(40)
  const delta = (over: Record<string, unknown> = {}) => ({
    schema: 1,
    kind: 'delta',
    repo: 'o/r',
    number: 7,
    head: 'a'.repeat(40),
    base: 'b'.repeat(40),
    fromHead: from,
    deltaHash: sha256('in'),
    diffHash: sha256('diff'),
    round: 4,
    ci: 'success',
    verdict: 'clean',
    errorKind: null,
    providers: [{ name: 'codex', verdict: 'clean', errorKind: null }],
    files: [{ path: 'src/a.ts', oldPath: null, status: 'M', binary: false, hunks: [{ start: 3, end: 4 }, { start: 9, end: 10, deleted: true }] }],
    fullTextFiles: ['src/a.ts'],
    coverage: { ok: true, problems: [] },
    ...stamp,
    ...over
  })
  const reject = (v: unknown, re: RegExp) => {
    const r = prReview.validateVerdict(v)
    assert.equal(r.ok, false, `expected a rejection matching ${re}`)
    if (!r.ok) assert.match(r.error, re)
  }

  it('accepts a delta verdict and returns its fields', () => {
    const r = prReview.validateVerdict(delta())
    assert.equal(r.ok, true, r.ok ? '' : r.error)
    if (r.ok) {
      const v = r.verdict as any
      assert.equal(v.kind, 'delta')
      assert.equal(v.fromHead, from)
      assert.equal(v.deltaHash, sha256('in'))
      assert.deepEqual(v.files, delta().files)
      assert.deepEqual(v.fullTextFiles, ['src/a.ts'])
      assert.deepEqual(v.coverage, { ok: true, problems: [] })
    }
    assert.equal(prReview.parseVerdictFile(JSON.stringify(delta())).ok, true)
  })

  it('accepts the delta-only run error kinds, with no providers', () => {
    for (const errorKind of ['not-ancestor', 'git']) {
      const r = prReview.validateVerdict(delta({ verdict: 'error', errorKind, providers: [], round: null, deltaHash: null, diffHash: null, files: [], fullTextFiles: [], coverage: null }))
      assert.equal(r.ok, true, `${errorKind}: ${r.ok ? '' : r.error}`)
    }
    const cov = prReview.validateVerdict(delta({ verdict: 'error', errorKind: 'coverage', providers: [], round: null, coverage: { ok: false, problems: ['src/a.ts: line 51 is not in the diff'] } }))
    assert.equal(cov.ok, true, cov.ok ? '' : cov.error)
    const stoppedAtCi = prReview.validateVerdict(delta({ verdict: 'error', errorKind: 'ci', providers: [], round: null, ci: 'failure', deltaHash: null, diffHash: null, files: [], fullTextFiles: [], coverage: null }))
    assert.equal(stoppedAtCi.ok, true, stoppedAtCi.ok ? '' : stoppedAtCi.error)
  })

  it('rejects a delta verdict with a missing or malformed delta field', () => {
    reject(delta({ fromHead: undefined }), /fromHead/)
    reject(delta({ fromHead: 'xyz' }), /fromHead/)
    reject(delta({ deltaHash: 'abc' }), /deltaHash/)
    reject(delta({ deltaHash: undefined }), /deltaHash/)
    reject(delta({ files: 'x' }), /files/)
    reject(delta({ files: [{ path: '', oldPath: null, status: 'M', binary: false, hunks: [] }] }), /files/)
    reject(delta({ files: [{ path: 'a', oldPath: null, status: 'Z', binary: false, hunks: [] }] }), /status/)
    reject(delta({ files: [{ path: 'a', oldPath: null, status: 'M', binary: 'no', hunks: [] }] }), /binary/)
    reject(delta({ files: [{ path: 'a', oldPath: null, status: 'M', binary: false, hunks: [{ start: 0, end: 1 }] }] }), /hunk/)
    reject(delta({ files: [{ path: 'a', oldPath: null, status: 'M', binary: false, hunks: [{ start: 5, end: 4 }] }] }), /hunk/)
    reject(delta({ files: [{ path: 'a', oldPath: null, status: 'M', binary: false, hunks: [{ start: 1, end: 2, deleted: false }] }] }), /hunk/)
    reject(delta({ fullTextFiles: ['src/other.ts'] }), /fullTextFiles/)
    reject(delta({ fullTextFiles: [1] }), /fullTextFiles/)
    reject(delta({ coverage: { ok: 'yes', problems: [] } }), /coverage/)
    reject(delta({ coverage: null }), /coverage/)
  })

  it('rejects cross-field contradictions of a delta verdict', () => {
    reject(delta({ deltaHash: null }), /deltaHash|diffHash/)
    reject(delta({ diffHash: null }), /deltaHash|diffHash/)
    reject(delta({ deltaHash: null, diffHash: null, coverage: null }), /deltaHash/)
    reject(delta({ coverage: { ok: false, problems: ['x'] } }), /coverage/)
    reject(delta({ verdict: 'error', errorKind: 'coverage', providers: [], round: null }), /coverage/)
    reject(delta({ verdict: 'error', errorKind: 'not-ancestor', providers: [], round: null }), /deltaHash|not-ancestor/)
    reject(delta({ verdict: 'error', errorKind: 'git', providers: [], round: null, deltaHash: null, diffHash: null, coverage: null, files: [{ path: 'a', oldPath: null, status: 'M', binary: false, hunks: [] }] }), /files/)
  })

  it('rejects a delta-only error kind on a whole-PR verdict, and delta fields on one', () => {
    const whole = (over: Record<string, unknown> = {}) => ({
      schema: 1, kind: 'whole', repo: 'o/r', number: 7, head: 'a'.repeat(40), base: 'b'.repeat(40), diffHash: sha256('d'), round: 1, ci: 'success',
      verdict: 'clean', errorKind: null, providers: [{ name: 'codex', verdict: 'clean', errorKind: null }], ...stamp, ...over
    })
    assert.equal(prReview.validateVerdict(whole()).ok, true)
    for (const errorKind of ['not-ancestor', 'git', 'coverage']) {
      reject(whole({ verdict: 'error', errorKind, providers: [], round: null }), /kind|delta/)
    }
    const withDeltaFields = prReview.validateVerdict(whole({ fromHead: from, deltaHash: sha256('x') }))
    assert.equal(withDeltaFields.ok, true)
    assert.equal(Object.keys(withDeltaFields.ok ? withDeltaFields.verdict : {}).includes('fromHead'), false, 'a whole verdict never carries delta fields')
  })

  it('rejects an unknown kind', () => {
    reject(delta({ kind: 'branch' }), /kind/)
  })
})

// ---------------------------------------------------------------------------
// A review run
// ---------------------------------------------------------------------------

describe('delta: a review run', () => {
  const TOKEN = 'forge-token-abcdef123456'
  const BASE = 'b'.repeat(40)
  const fixed = (start = 1_700_000_000_000) => {
    let t = start
    return () => (t += 1000)
  }
  function ok(stdout: string): ProcessOutcome {
    return { code: 0, stdout, stderr: '', timedOut: false }
  }
  const codexLines = (text: string) => ok([{ type: 'thread.started' }, { type: 'item.completed', item: { type: 'agent_message', text } }, { type: 'turn.completed' }].map((x) => JSON.stringify(x)).join('\n'))
  const allAnswering = (text = 'No findings.') => ({
    codex: codexLines(text),
    claude: ok(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text })),
    agy: ok(JSON.stringify({ response: text }))
  })

  interface World {
    head: string
    ci?: string
    wholeDiff?: string
    calls: string[]
  }

  function setup(w: World, opts: { answers?: Record<string, ProcessOutcome>; git?: GitRunner; stateDir?: string; maxDiffKb?: number } = {}) {
    const printed: string[] = []
    const invoked: ReviewerInvocation[] = []
    const stateDir = opts.stateDir ?? tempDir()
    const { config } = prReview.parsePrReviewSettings({
      prReviewForgeApiUrl: 'https://forge.example/api/v1',
      prReviewTokenFile: '/unused',
      prReviewCodexCommand: 'codex',
      prReviewClaudeCommand: 'claude',
      prReviewGoogleCommand: 'agy',
      ...(opts.maxDiffKb ? { prReviewMaxDiffKb: opts.maxDiffKb } : {})
    })
    const fetch: FetchFn = async (url) => {
      const u = new URL(url)
      w.calls.push(u.pathname)
      const p = u.pathname.replace('/api/v1/', '')
      const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) })
      if (p === 'repos/o/r/pulls/7') return json({ state: 'open', title: 'Title', body: 'Body', base: { sha: BASE, ref: 'main' }, head: { sha: w.head } })
      if (p === 'repos/o/r/pulls/7.diff') return { ok: true, status: 200, json: async () => ({}), text: async () => w.wholeDiff ?? 'diff --git a/x.ts b/x.ts\n+export const x = 1\n' }
      if (p === `repos/o/r/commits/${w.head}/status`) {
        const state = w.ci ?? 'success'
        return json({ state, statuses: [{ context: 'ci/test', status: state }] })
      }
      if (p === 'repos/o/r/actions/runs') return json({ workflow_runs: [] })
      return { ok: false, status: 404, json: async () => ({}), text: async () => '' }
    }
    const deps: RunDeps = {
      config,
      readToken: () => TOKEN,
      fetch,
      now: fixed(),
      sleep: async () => {},
      print: (l) => printed.push(l),
      stateDir,
      acquireSlot: async () => () => {},
      runReviewer: async (inv) => {
        invoked.push(inv)
        return (opts.answers ?? allAnswering())[inv.command as 'codex'] ?? { code: 1, stdout: '', stderr: '', timedOut: false }
      },
      ...(opts.git ? { git: opts.git } : {})
    }
    return { deps, printed, invoked, stateDir }
  }

  const deltaArgs = (over: Partial<RunArgs> = {}): RunArgs => ({ repo: 'o/r', number: 7, ciOnly: false, deltaFrom: fx.c0, repoDir: fx.dir, ...over })
  const verdictOf = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'verdict.json'), 'utf8'))
  const promptOf = (inv: ReviewerInvocation) => inv.stdin || inv.files[0].content

  it('parses --delta-from, --repo-dir and --full-text-exclude strictly', () => {
    const a = parseRunArgs(['o/r', '7', '--delta-from', fx.c0, '--repo-dir', fx.dir, '--full-text-exclude', '*.md,docs/**'])
    assert.equal(a.deltaFrom, fx.c0)
    assert.equal(a.repoDir, fx.dir)
    assert.equal(a.fullTextExclude, '*.md,docs/**')
    assert.equal(parseRunArgs(['o/r', '7', '--delta-from', fx.c0, '--repo-dir', fx.dir, '--full-text-exclude', '']).fullTextExclude, '')
    assert.equal(parseRunArgs(['o/r', '7']).deltaFrom, undefined)
    assert.throws(() => parseRunArgs(['o/r', '7', '--delta-from', fx.c0]), /--repo-dir/)
    assert.throws(() => parseRunArgs(['o/r', '7', '--repo-dir', fx.dir]), /--delta-from/)
    assert.throws(() => parseRunArgs(['o/r', '7', '--full-text-exclude', '*.md']), /--delta-from/)
    assert.throws(() => parseRunArgs(['o/r', '7', '--delta-from', 'not-a-sha', '--repo-dir', fx.dir]), /--delta-from/)
    assert.throws(() => parseRunArgs(['o/r', '7', '--delta-from', '--upload-pack=x', '--repo-dir', fx.dir]))
    assert.throws(() => parseRunArgs(['o/r', '7', '--delta-from', fx.c0, '--repo-dir', fx.dir, '--full-text-exclude', '[x]']), /full-text-exclude/)
  })

  it('reviews the delta, not the PR diff, and writes a delta verdict.json', async () => {
    const w: World = { head: fx.c1, calls: [] }
    const s = setup(w)
    const r = await runPrReview(deltaArgs(), s.deps)
    assert.equal(r.exitCode, EXIT.clean, s.printed.join('\n'))
    assert.equal(w.calls.some((c) => c.endsWith('.diff')), false, 'the PR diff is never fetched')
    assert.equal(path.basename(r.outDir!), `o__r-7-${fx.c1.slice(0, 12)}-delta-${fx.c0.slice(0, 12)}`)
    const built = await buildDelta({ repoDir: fx.dir, fromHead: fx.c0, head: fx.c1 })
    const v = verdictOf(r.outDir!)
    assert.equal(v.schema, 1)
    assert.equal(v.kind, 'delta')
    assert.equal(v.head, fx.c1)
    assert.equal(v.base, BASE)
    assert.equal(v.fromHead, fx.c0)
    assert.equal(v.deltaHash, built.deltaHash)
    assert.equal(v.diffHash, built.diffHash)
    assert.equal(v.verdict, 'clean')
    assert.equal(v.errorKind, null)
    assert.equal(v.round, 1)
    assert.deepEqual(v.coverage, { ok: true, problems: [] })
    assert.deepEqual(v.files, built.files)
    assert.deepEqual(v.fullTextFiles, built.fullTextFiles)
    assert.deepEqual(byPath(v.files, 'src/a.ts').hunks, [{ start: 3, end: 3 }, { start: 11, end: 12 }])
    assert.deepEqual(byPath(v.files, 'src/del.ts').hunks, [{ start: 4, end: 5, deleted: true }])
    assert.deepEqual(v.providers.map((p: any) => [p.name, p.verdict]), [['codex', 'clean'], ['claude', 'clean'], ['google', 'clean']])
    assert.equal(prReview.readVerdictFile(path.join(r.outDir!, 'verdict.json')).ok, true)
    assert.ok(!fs.readFileSync(path.join(r.outDir!, 'verdict.json'), 'utf8').includes(TOKEN))
  })

  it('sends every reviewer the delta diff and the full text, worded as a delta review', async () => {
    const w: World = { head: fx.c1, calls: [] }
    const s = setup(w)
    await runPrReview(deltaArgs(), s.deps)
    assert.equal(s.invoked.length, 3)
    for (const inv of s.invoked) {
      const p = promptOf(inv)
      assert.match(p, /delta review/i)
      assert.ok(p.includes(fx.c0) && p.includes(fx.c1))
      assert.ok(p.includes('+a3x') && p.includes('-d5'), 'changed lines')
      assert.match(p, /full text of src\/a\.ts/)
      assert.equal(p.includes('full text of docs/readme.md'), false)
      assert.ok(p.includes('r1x'), 'the excluded file still appears as a diff')
      assert.equal(p.includes(TOKEN), false)
    }
  })

  it('passes a custom full-text exclude list to the input', async () => {
    const s = setup({ head: fx.c1, calls: [] })
    const r = await runPrReview(deltaArgs({ fullTextExclude: '' }), s.deps)
    assert.equal(r.exitCode, EXIT.clean)
    assert.match(promptOf(s.invoked[0]), /full text of docs\/readme\.md/)
    const a = verdictOf(r.outDir!)
    const s2 = setup({ head: fx.c1, calls: [] })
    const r2 = await runPrReview(deltaArgs(), s2.deps)
    assert.notEqual(verdictOf(r2.outDir!).deltaHash, a.deltaHash)
  })

  it('exits 1 on findings and 3, never clean, when the reviewers answer with nothing', async () => {
    const s = setup({ head: fx.c1, calls: [] }, { answers: allAnswering('HIGH src/a.ts:3 the new check is wrong') })
    const r = await runPrReview(deltaArgs(), s.deps)
    assert.equal(r.exitCode, EXIT.findings)
    assert.equal(verdictOf(r.outDir!).verdict, 'findings')
    assert.equal(verdictOf(r.outDir!).kind, 'delta')
    const empty = { codex: ok(''), claude: ok(''), agy: ok('') }
    const e = setup({ head: fx.c1, calls: [] }, { answers: empty })
    const re = await runPrReview(deltaArgs(), e.deps)
    assert.equal(re.exitCode, EXIT.reviewerError)
    const v = verdictOf(re.outDir!)
    assert.equal(v.verdict, 'error')
    assert.equal(v.kind, 'delta')
    assert.equal(typeof v.errorKind, 'string')
    assert.deepEqual(v.providers.map((p: any) => p.verdict), ['error', 'error', 'error'])
  })

  it('stops with exit 4 and a not-ancestor verdict when fromHead is not an ancestor of the head', async () => {
    const s = setup({ head: fx.c1, calls: [] })
    const r = await runPrReview(deltaArgs({ deltaFrom: fx.other }), s.deps)
    assert.equal(r.exitCode, EXIT.cannotRun)
    assert.equal(s.invoked.length, 0)
    assert.match(s.printed.join('\n'), /not an ancestor/)
    const dir = path.join(s.stateDir, 'pr-review', `o__r-7-${fx.c1.slice(0, 12)}-delta-${fx.other.slice(0, 12)}`)
    const v = verdictOf(dir)
    assert.equal(v.kind, 'delta')
    assert.equal(v.verdict, 'error')
    assert.equal(v.errorKind, 'not-ancestor')
    assert.equal(v.fromHead, fx.other)
    assert.equal(v.deltaHash, null)
    assert.deepEqual(v.providers, [])
    assert.equal(prReview.readVerdictFile(path.join(dir, 'verdict.json')).ok, true)
  })

  it('writes a git error verdict for a commit the repository lacks', async () => {
    const s = setup({ head: fx.c1, calls: [] })
    const r = await runPrReview(deltaArgs({ deltaFrom: '1'.repeat(40) }), s.deps)
    assert.equal(r.exitCode, EXIT.cannotRun)
    assert.equal(s.invoked.length, 0)
    const dir = path.join(s.stateDir, 'pr-review', `o__r-7-${fx.c1.slice(0, 12)}-delta-${'1'.repeat(12)}`)
    assert.equal(verdictOf(dir).errorKind, 'git')
  })

  it('refuses an empty delta with the empty-diff error', async () => {
    const s = setup({ head: fx.c1, calls: [] })
    const r = await runPrReview(deltaArgs({ deltaFrom: fx.c1 }), s.deps)
    assert.equal(r.exitCode, EXIT.cannotRun)
    assert.equal(s.invoked.length, 0)
    const v = verdictOf(path.join(s.stateDir, 'pr-review', `o__r-7-${fx.c1.slice(0, 12)}-delta-${fx.c1.slice(0, 12)}`))
    assert.equal(v.errorKind, 'empty-diff')
    assert.equal(v.kind, 'delta')
    assert.equal(v.deltaHash, sha256(''))
  })

  it('writes a delta verdict with kind ci and no hashes when CI fails', async () => {
    const s = setup({ head: fx.c1, calls: [], ci: 'failure' })
    const r = await runPrReview(deltaArgs(), s.deps)
    assert.equal(r.exitCode, EXIT.ci)
    assert.equal(s.invoked.length, 0)
    const v = verdictOf(r.outDir!)
    assert.equal(v.kind, 'delta')
    assert.equal(v.errorKind, 'ci')
    assert.equal(v.fromHead, fx.c0)
    assert.equal(v.deltaHash, null)
    assert.equal(v.diffHash, null)
    assert.deepEqual(v.files, [])
    assert.equal(prReview.readVerdictFile(path.join(r.outDir!, 'verdict.json')).ok, true)
  })

  it('runs the secret scan on the delta input, including the unchanged lines of a changed file', async () => {
    const repo = makeRepo()
    tempDirs.push(repo.dir)
    const secret = 'gh' + 'p_' + 'A'.repeat(36)
    repo.put('src/k.ts', `const k = "${secret}"\n` + lines('l', 20))
    const from = repo.commitAll('base')
    repo.put('src/k.ts', `const k = "${secret}"\n` + lines('l', 20).replace('l15\n', 'l15x\n'))
    const head = repo.commitAll('edit')
    const s = setup({ head, calls: [] })
    const built = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
    assert.equal(built.diff.includes(secret), false, 'the secret is in no changed line')
    const r = await runPrReview(deltaArgs({ deltaFrom: from, repoDir: repo.dir }), s.deps)
    assert.equal(r.exitCode, EXIT.cannotRun)
    assert.equal(s.invoked.length, 0)
    assert.match(s.printed.at(-1)!, /not sending this PR to reviewers/)
    const v = verdictOf(path.join(s.stateDir, 'pr-review', `o__r-7-${head.slice(0, 12)}-delta-${from.slice(0, 12)}`))
    assert.equal(v.errorKind, 'secrets')
    assert.equal(v.kind, 'delta')
    assert.equal(v.deltaHash, built.deltaHash)
    assert.ok(!fs.readFileSync(path.join(s.stateDir, 'pr-review', `o__r-7-${head.slice(0, 12)}-delta-${from.slice(0, 12)}`, 'verdict.json'), 'utf8').includes('p_AAAA'))
  })

  it('runs the size cap on the delta input, full text included', async () => {
    const repo = makeRepo()
    tempDirs.push(repo.dir)
    repo.put('src/big.ts', lines('line number ', 30_000))
    const from = repo.commitAll('base')
    repo.put('src/big.ts', lines('line number ', 30_000).replace('line number 9\n', 'line number nine\n'))
    const head = repo.commitAll('edit')
    const s = setup({ head, calls: [] }, { maxDiffKb: 100 })
    const built = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
    assert.ok(built.diff.length < 1000 && built.input.length > 100 * 1024)
    const r = await runPrReview(deltaArgs({ deltaFrom: from, repoDir: repo.dir }), s.deps)
    assert.equal(r.exitCode, EXIT.cannotRun)
    assert.equal(verdictOf(path.join(s.stateDir, 'pr-review', `o__r-7-${head.slice(0, 12)}-delta-${from.slice(0, 12)}`)).errorKind, 'too-large')
  })

  it('makes a failed coverage check an error verdict that no reviewer sees', async () => {
    const real = (await import('./pr-review-delta')).defaultGit
    const lying: GitRunner = async (cwd, args) => {
      const out = await real(cwd, args)
      if (args.includes('-U0') && args.includes('src/a.ts')) return { ...out, stdout: Buffer.concat([out.stdout, Buffer.from('@@ -50,0 +51,2 @@\n+x\n+y\n')]) }
      return out
    }
    const s = setup({ head: fx.c1, calls: [] }, { git: lying })
    const r = await runPrReview(deltaArgs(), s.deps)
    assert.equal(r.exitCode, EXIT.cannotRun)
    assert.equal(s.invoked.length, 0)
    const v = verdictOf(r.outDir ?? path.join(s.stateDir, 'pr-review', `o__r-7-${fx.c1.slice(0, 12)}-delta-${fx.c0.slice(0, 12)}`))
    assert.equal(v.verdict, 'error')
    assert.equal(v.errorKind, 'coverage')
    assert.equal(v.coverage.ok, false)
    assert.ok(v.coverage.problems.length > 0)
  })

  it('never puts the token on a git command line or in its environment', async () => {
    const real = (await import('./pr-review-delta')).defaultGit
    const seen: string[] = []
    const spy: GitRunner = (cwd, args) => {
      seen.push(...args)
      return real(cwd, args)
    }
    const s = setup({ head: fx.c1, calls: [] }, { git: spy })
    const r = await runPrReview(deltaArgs(), s.deps)
    assert.equal(r.exitCode, EXIT.clean)
    assert.ok(seen.length > 5)
    assert.equal(seen.some((a) => a.includes(TOKEN)), false)
    assert.equal(s.printed.some((l) => l.includes(TOKEN)), false)
  })

  it('counts a delta head as a round, like a whole-PR head', async () => {
    const stateDir = tempDir()
    const first = setup({ head: fx.c1, calls: [] }, { stateDir })
    const r1 = await runPrReview(deltaArgs(), first.deps)
    assert.equal(verdictOf(r1.outDir!).round, 1)
    const second = setup({ head: fx.merge, calls: [] }, { stateDir })
    const r2 = await runPrReview(deltaArgs({ deltaFrom: fx.c1 }), second.deps)
    assert.equal(r2.exitCode, EXIT.clean, second.printed.join('\n'))
    assert.equal(verdictOf(r2.outDir!).round, 2)
    assert.equal(prReview.reviewRound(path.join(stateDir, 'pr-review'), 'o/r', 7, fx.merge), 2)
  })

  it('leaves a whole-PR run exactly as it was: same prompt, same verdict.json bytes', async () => {
    const HEAD = 'a'.repeat(40)
    const w: World = { head: HEAD, calls: [] }
    const s = setup(w)
    const r = await runPrReview({ repo: 'o/r', number: 7, ciOnly: false }, s.deps)
    assert.equal(r.exitCode, EXIT.clean)
    assert.equal(path.basename(r.outDir!), `o__r-7-${HEAD.slice(0, 12)}`)
    assert.equal(
      fs.readFileSync(path.join(r.outDir!, 'verdict.json'), 'utf8'),
      JSON.stringify(
        {
          schema: 1,
          kind: 'whole',
          repo: 'o/r',
          number: 7,
          head: HEAD,
          base: BASE,
          diffHash: sha256('diff --git a/x.ts b/x.ts\n+export const x = 1\n'),
          round: 1,
          ci: 'success',
          verdict: 'clean',
          errorKind: null,
          providers: [
            { name: 'codex', verdict: 'clean', errorKind: null },
            { name: 'claude', verdict: 'clean', errorKind: null },
            { name: 'google', verdict: 'clean', errorKind: null }
          ],
          startedAt: '2023-11-14T22:13:21.000Z',
          finishedAt: '2023-11-14T22:13:24.000Z'
        },
        null,
        2
      ) + '\n'
    )
    const expectedPrompt = buildPrompt({ repo: 'o/r', number: 7, title: 'Title', base: BASE, head: HEAD, ciNote: '', context: 'Body', diff: 'diff --git a/x.ts b/x.ts\n+export const x = 1\n' })
    assert.equal(promptOf(s.invoked[0]), expectedPrompt)
  })
})
