/**
 * Delta mode, review round 3 of PR #37: a file's section of the diff cannot be told by its
 * `diff --git` header alone, because git does not quote a space and so two different renames
 * can print the same header. Two changed files that share a header make the delta refuse
 * (coverage fails) instead of one file's section standing for both.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { buildDelta } from './pr-review-delta'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const lines = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`).join('\n') + '\n'

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-delta-header-test-'))
  tempDirs.push(dir)
  const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' }
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: dir, env, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  const put = (rel: string, content: string | Buffer) => {
    const file = path.join(dir, ...rel.split('/'))
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }
  const remove = (rel: string) => fs.rmSync(path.join(dir, ...rel.split('/')), { recursive: true, force: true })
  const commitAll = (message: string) => {
    git('add', '--all')
    git('commit', '-q', '-m', message)
    return git('rev-parse', 'HEAD')
  }
  return { dir, put, remove, commitAll }
}

const CONTENT_A = lines('alpha line ', 20)
const CONTENT_B = lines('bravo line ', 20)

/** `x` and `x b/a` are renamed so that both print the header `diff --git a/x b/a b/test/evil.test.ts`. */
function collidingRenames(filler: number) {
  const repo = makeRepo()
  repo.put('x', CONTENT_A)
  repo.put('x b/a', CONTENT_B)
  const fillerNames = Array.from({ length: filler }, (_, i) => `m/a-filler-file-with-a-rather-long-name-to-use-up-the-command-line-${String(i).padStart(3, '0')}.ts`)
  for (const n of fillerNames) repo.put(n, lines('f', 2))
  const from = repo.commitAll('base')
  repo.remove('x')
  repo.remove('x b')
  repo.put('a b/test/evil.test.ts', CONTENT_A.replace('alpha line 3\n', 'alpha changed\n'))
  repo.put('test/evil.test.ts', CONTENT_B.replace('bravo line 3\n', 'bravo changed\n'))
  for (const n of fillerNames) repo.put(n, lines('g', 3))
  const head = repo.commitAll('rename both')
  return { repo, from, head }
}

describe('delta header: two changed files that print the same diff header', () => {
  it('refuses when both renames are in one git call', async () => {
    const { repo, from, head } = collidingRenames(0)
    const d = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
    assert.equal(d.coverage.ok, false)
    assert.match(d.coverage.problems.join('\n'), /same diff header/)
  })

  it('refuses when the two renames fall in different git calls', async () => {
    const { repo, from, head } = collidingRenames(110)
    const d = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
    assert.equal(d.coverage.ok, false)
    assert.match(d.coverage.problems.join('\n'), /same diff header/)
  })

  it('refuses when the target is on the default full-text exclude list', async () => {
    const { repo, from, head } = collidingRenames(0)
    const d = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
    assert.ok(d.files.some((f) => f.path === 'test/evil.test.ts'))
    assert.equal(d.fullTextFiles.includes('test/evil.test.ts'), false, 'it is excluded from the full text, so the diff is all a reviewer sees of it')
    assert.equal(d.coverage.ok, false)
  })

  it('refuses when one of the two files with the same header is binary', async () => {
    const repo = makeRepo()
    const bin = (tag: string) => Buffer.concat([Buffer.from(`\0${tag}`), Buffer.alloc(300, 7)])
    repo.put('x.png', bin('A'))
    repo.put('x.png b/a', lines('text ', 20))
    const from = repo.commitAll('base')
    repo.remove('x.png')
    repo.remove('x.png b')
    repo.put('a b/t.png', Buffer.concat([bin('A'), Buffer.from('more')]))
    repo.put('t.png', lines('text ', 20).replace('text 3\n', 'text changed\n'))
    const head = repo.commitAll('rename both')
    const d = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
    assert.equal(d.files.find((f) => f.path === 'a b/t.png')?.binary, true)
    assert.equal(d.coverage.ok, false)
    assert.match(d.coverage.problems.join('\n'), /same diff header/)
  })

  it('still covers a single file whose name holds " b/"', async () => {
    const repo = makeRepo()
    repo.put('a b/c.ts', lines('c', 4))
    repo.put('other.ts', lines('o', 4))
    const from = repo.commitAll('base')
    repo.put('a b/c.ts', lines('d', 5))
    const head = repo.commitAll('change')
    const d = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
    assert.equal(d.coverage.ok, true, d.coverage.problems.join('; '))
    assert.ok(d.diff.includes('+d5'))
  })
})

// A literal pathspec for a file that swapped places with a directory also names everything under the directory, so a batch can
// see a rename source and target without their real partners and print a rename that is not in the full list of changes.
describe('delta header: a batch that prints a rename the full list does not hold', () => {
  const P = lines('p-line ', 20)
  const Q = P.replace('p-line 3\n', 'q-changed 3\n')
  const O = lines('o-line ', 20)
  const MALICIOUS = O.replace('o-line 3\n', 'evil(); // injected\n')

  function swapScenario(filler: number) {
    const repo = makeRepo()
    repo.put('q', lines('u-line ', 6))
    repo.put('o b/x', P)
    repo.put('s', Q)
    repo.put('o', O)
    const names = Array.from({ length: filler }, (_, i) => `p/a-filler-file-with-a-rather-long-name-to-use-up-the-command-line-${String(i).padStart(3, '0')}.ts`)
    for (const n of names) repo.put(n, lines('f', 2))
    const from = repo.commitAll('base')
    repo.remove('q')
    repo.remove('o b')
    repo.remove('s')
    repo.remove('o')
    repo.put('o b', lines('u-line ', 6))
    repo.put('q/t.test.ts', Q)
    repo.put('y/r', P)
    repo.put('x b/q/t.test.ts', MALICIOUS)
    for (const n of names) repo.put(n, lines('g', 3))
    const head = repo.commitAll('swap places')
    return { repo, from, head }
  }

  it('refuses instead of keeping the rename the batch invented and dropping the real section', async () => {
    const { repo, from, head } = swapScenario(110)
    const d = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
    assert.equal(d.coverage.ok, false, 'the delta is refused')
    if (d.coverage.ok) assert.ok(d.diff.includes('+evil();'), 'an ok delta shows the injected line')
  })

  it('names both the change that is not in the list and the section that was dropped although it differs', async () => {
    const { repo, from, head } = swapScenario(110)
    const d = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
    const all = d.coverage.problems.join('\n')
    assert.match(all, /not in the list of changes/, 'the batch listing is checked against the full list')
    assert.match(all, /printed it differently from the one kept/, 'a dropped section that differs is reported')
  })

  it('still covers the same files when one git call is enough', async () => {
    const { repo, from, head } = swapScenario(0)
    const d = await buildDelta({ repoDir: repo.dir, fromHead: from, head })
    // One call pairs everything as the full list does, so nothing is refused for it.
    assert.equal(d.coverage.ok, true, d.coverage.problems.join('; '))
    assert.ok(d.diff.includes('+evil();'))
  })
})
