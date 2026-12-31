/** The automatic version bump: the arithmetic, the four manifests moving together, and the workflow's guards. */
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { applyBump, BumpError, nextVersion, nodeBumpIo, planBump, VERSION_FILES, type BumpIo } from './version-bump.ts'
import { spawnSync } from 'node:child_process'
import { execFileSync } from 'node:child_process'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')

function fixture(versions: readonly string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'bump-'))
  VERSION_FILES.forEach((path, i) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), `{\n  "name": "x",\n  "version": "${versions[i]}",\n  "other": "0.0.1"\n}\n`)
  })
  return root
}
const leftovers = (root: string): string[] =>
  VERSION_FILES.flatMap((path) => readdirSync(dirname(join(root, path))).filter((name) => name.endsWith('.tmp')))
const versionsIn = (root: string): string[] => VERSION_FILES.map((path) => JSON.parse(readFileSync(join(root, path), 'utf8')).version)

describe('nextVersion', () => {
  it('raises the chosen part and resets the lower ones', () => {
    assert.equal(nextVersion('0.1.7', 'minor'), '0.2.0')
    assert.equal(nextVersion('0.9.3', 'minor'), '0.10.0')
    assert.equal(nextVersion('0.1.7', 'patch'), '0.1.8')
    assert.equal(nextVersion('1.4.2', 'major'), '2.0.0')
  })
  it('takes several steps at once, exactly, however large the number', () => {
    assert.equal(nextVersion('0.1.7', 'minor', 3), '0.4.0')
    assert.equal(nextVersion('0.1.7', 'patch', 3), '0.1.10')
    assert.equal(nextVersion('0.9007199254740992.0', 'minor'), '0.9007199254740993.0')
    for (const bad of [0, -1, 1.5, 1001, Number.NaN]) assert.throws(() => nextVersion('0.1.7', 'minor', bad), BumpError)
  })
  it('refuses a version that is not plain x.y.z', () => {
    for (const bad of ['', '1.2', '1.2.3-rc1', 'v1.2.3', '1.2.3.4']) assert.throws(() => nextVersion(bad, 'minor'), BumpError)
  })
})

describe('planBump', () => {
  it('changes only the version field of every file, keeping the rest byte for byte', () => {
    const text = '{\n  "version": "0.1.7",\n  "engines": { "orca": "0.1.7" }\n}\n'
    const plan = planBump([{ path: 'a', text }, { path: 'b', text }], 'minor')
    assert.equal(plan.from, '0.1.7')
    assert.equal(plan.to, '0.2.0')
    for (const file of plan.files) assert.equal(file.text, text.replace('"version": "0.1.7"', '"version": "0.2.0"'))
  })
  it('refuses when the files disagree, and when a file has no or two version fields', () => {
    assert.throws(() => planBump([{ path: 'a', text: '{\n"version": "0.1.7"\n}' }, { path: 'b', text: '{\n"version": "0.1.6"\n}' }], 'minor'), /disagree/)
    assert.throws(() => planBump([{ path: 'a', text: '{}' }], 'minor'), /exactly one/)
    assert.throws(() => planBump([{ path: 'a', text: '{\n"version": "1.0.0",\n"version": "1.0.0"\n}' }], 'minor'), /exactly one/)
  })
})

describe('applyBump', () => {
  it('moves all four manifests together', () => {
    const root = fixture(['0.1.7', '0.1.7', '0.1.7', '0.1.7'])
    try {
      assert.equal(applyBump(root, 'minor').to, '0.2.0')
      assert.deepEqual(versionsIn(root), ['0.2.0', '0.2.0', '0.2.0', '0.2.0'])
      assert.deepEqual(leftovers(root), [])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  it('takes the number of steps it is given', () => {
    const root = fixture(['0.1.7', '0.1.7', '0.1.7', '0.1.7'])
    try {
      assert.equal(applyBump(root, 'minor', VERSION_FILES, nodeBumpIo, 3).to, '0.4.0')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  it('changes nothing when the manifests disagree', () => {
    const root = fixture(['0.1.7', '0.1.7', '0.1.6', '0.1.7'])
    try {
      assert.throws(() => applyBump(root, 'minor'), BumpError)
      assert.deepEqual(versionsIn(root), ['0.1.7', '0.1.7', '0.1.6', '0.1.7'])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  it('changes nothing when a file cannot be written', { skip: process.getuid?.() === 0 || process.platform === 'win32' }, () => {
    const root = fixture(['0.1.7', '0.1.7', '0.1.7', '0.1.7'])
    const folder = join(root, 'agent-plugin/mentat/.codex-plugin')
    try {
      chmodSync(folder, 0o500)
      assert.throws(() => applyBump(root, 'minor'))
      assert.deepEqual(versionsIn(root), ['0.1.7', '0.1.7', '0.1.7', '0.1.7'])
    } finally {
      chmodSync(folder, 0o700)
      rmSync(root, { recursive: true, force: true })
    }
  })
})


describe('planBump and the top-level field', () => {
  it('refuses a compact file whose only version line is a nested one', () => {
    const text = '{"version":"0.1.7","metadata":{\n  "version":"0.1.7"\n}}'
    assert.throws(() => planBump([{ path: 'a', text }], 'minor'), /top-level/)
  })
  it('refuses text that is not JSON', () => {
    assert.throws(() => planBump([{ path: 'a', text: '{\n"version": "0.1.7",\n' }], 'minor'), /not valid JSON/)
  })
})

describe('applyBump under failures', () => {
  const four = ['0.1.7', '0.1.7', '0.1.7', '0.1.7']
  const failing = (over: Partial<BumpIo>): BumpIo => ({ ...nodeBumpIo, ...over })

  it('leaves a temporary-looking file that was already there untouched', () => {
    const root = fixture(four)
    const stray = join(root, 'orca-plugin.json.bump-tmp')
    try {
      writeFileSync(stray, 'precious')
      applyBump(root, 'minor')
      assert.equal(readFileSync(stray, 'utf8'), 'precious')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  it('puts every renamed file back when a later rename fails', () => {
    const root = fixture(four)
    let renames = 0
    try {
      assert.throws(() => applyBump(root, 'minor', VERSION_FILES, failing({ rename: (a, b) => { if (++renames === 3) throw new Error('disk gone'); nodeBumpIo.rename(a, b) } })), /disk gone/)
      assert.deepEqual(versionsIn(root), four)
      assert.deepEqual(leftovers(root), [])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  it('removes a temporary file that was created and then failed while being written', () => {
    const root = fixture(four)
    try {
      const io = failing({ overwrite: (path, text) => { if (path.endsWith('.tmp')) { writeFileSync(path, text.slice(0, 5)); throw new Error('disk full') } nodeBumpIo.overwrite(path, text) } })
      assert.throws(() => applyBump(root, 'minor', VERSION_FILES, io), /disk full/)
      assert.deepEqual(leftovers(root), [])
      assert.deepEqual(versionsIn(root), four)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  it('tries every undo step and reports both errors when restoring fails', () => {
    const root = fixture(four)
    let renames = 0
    let restores = 0
    try {
      const io = failing({
        rename: (a, b) => { if (++renames === 3) throw new Error('rename failed'); nodeBumpIo.rename(a, b) },
        overwrite: (path, text) => { if (!path.endsWith('.tmp') && ++restores === 1) throw new Error('restore failed'); nodeBumpIo.overwrite(path, text) }
      })
      assert.throws(() => applyBump(root, 'minor', VERSION_FILES, io), (error: Error) => /rename failed/.test(error.message) && /restore failed/.test(error.message))
      assert.equal(restores, 2, 'the second restore was still tried')
      assert.deepEqual(versionsIn(root), ['0.2.0', '0.1.7', '0.1.7', '0.1.7'], 'only the file whose restore failed stays bumped')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

describe('the command line', () => {
  const cli = join(REPO, 'src/version-bump-cli.ts')
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' })

  it('prints the new version and bumps the root it was given', () => {
    const root = fixture(['0.1.7', '0.1.7', '0.1.7', '0.1.7'])
    try {
      const result = run('--part', 'patch', '--root', root)
      assert.equal(result.status, 0)
      assert.equal(result.stdout.trim(), '0.1.8')
      assert.deepEqual(versionsIn(root), ['0.1.8', '0.1.8', '0.1.8', '0.1.8'])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  it('refuses a missing value or a wrong part, and a failed bump exits 1 with the manifests unchanged', () => {
    assert.equal(run('--part').status, 2)
    assert.equal(run('--steps', '0').status, 1)
    assert.equal(run('--root').status, 2)
    assert.equal(run('--part', 'nope').status, 2)
    const root = fixture(['0.1.7', '0.1.6', '0.1.7', '0.1.7'])
    try {
      assert.equal(run('--root', root).status, 1)
      assert.deepEqual(versionsIn(root), ['0.1.7', '0.1.6', '0.1.7', '0.1.7'])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

describe('the real manifests and the workflow', () => {
  const workflow = readFileSync(join(REPO, '.github/workflows/ci.yml'), 'utf8')

  it('lists every manifest that carries the version, and they agree today', () => {
    const versions = VERSION_FILES.map((path) => JSON.parse(readFileSync(join(REPO, path), 'utf8')).version)
    assert.equal(new Set(versions).size, 1)
    assert.doesNotThrow(() => planBump(VERSION_FILES.map((path) => ({ path, text: readFileSync(join(REPO, path), 'utf8') })), 'minor'))
  })
  it('runs only from main (a run by hand can pick any branch), and a run on a bumped main does nothing, which the flow tests prove', () => {
    assert.match(workflow, /^ {4}if: \$\{\{ vars\.VERSION_BUMP == 'on' && github\.event_name == 'push' && github\.ref == 'refs\/heads\/main' \}\}$/m)
    assert.match(workflow, /^ {4}needs: plugin$/m)
    assert.match(workflow, /git commit -q -am "chore: bump version to \$version" -m "Counted-through: \$base"/)
    assert.match(workflow, /cancel-in-progress: false/)
  })
  it('keeps runs by hand out of the group of the push runs, and never cancels a run on main', () => {
    assert.match(workflow, /group: ci-\$\{\{ github\.event_name \}\}-\$\{\{ github\.ref \}\}/)
    assert.match(workflow, /cancel-in-progress: \$\{\{ github\.ref != 'refs\/heads\/main' \}\}/)
  })
  it('keeps the part in one line, defaulting to minor', () => {
    assert.match(workflow, /^ {6}BUMP_PART: minor$/m)
  })
  it('never forces a push or bypasses protection: main only moves by a rebase-merged pull request after CI passed on its head', () => {
    assert.doesNotMatch(workflow, /--force|--no-verify|--admin|git push\b[^\n]*(\s-[a-zA-Z]*f[a-zA-Z]*\b|\s["']?\+|:main|refs\/heads\/main|\smain\b)/)
    assert.match(workflow, /gh run watch "\$run_id" --exit-status/)
    assert.ok(workflow.indexOf('gh run watch') < workflow.indexOf('gh pr merge'))
    assert.ok(workflow.indexOf('gh pr create') >= 0 && workflow.indexOf('gh workflow run ci.yml') >= 0)
    assert.ok(workflow.indexOf('gh pr create') < workflow.indexOf('gh workflow run ci.yml'), 'the check is dispatched after the pull request exists')
    assert.match(workflow, /git rev-parse origin\/main\)" = "\$base"/)
    assert.match(workflow, /gh pr merge "\$pr" --rebase --match-head-commit "\$sha"/)
    assert.doesNotMatch(workflow, /gh pr merge[^\n]*--admin/)
    assert.match(workflow, /^ {6}pull-requests: write$/m)
    assert.match(workflow, /candidate="version-bump\/run-\$\{GITHUB_RUN_ID\}/)
  })
  it('reads the remote tags in plain assignments, where a failed read stops the run, never inside a test', () => {
    assert.doesNotMatch(workflow, /\[ -[nz] "\$\(remote_tag_commit/)
  })
  it('tags the head of main only after checking it is the bump commit', () => {
    assert.match(workflow, /merged_subject="\$\(git log -1 --format=%s "\$merged"\)"/)
    assert.match(workflow, /"\$\{merged_subject%% \(#\*\}" != "chore: bump version to \$version"/)
    assert.ok(workflow.indexOf('merged_subject=') < workflow.indexOf('git tag -a "v$version" -m "Mentat $version" "$merged"'))
    assert.ok(workflow.indexOf('git tag -a "v$version" -m "Mentat $version" "$merged"') < workflow.indexOf('git push -q origin "refs/tags/v$version"'))
  })
  it('finds the last bump in a long history without dying of SIGPIPE under pipefail', { skip: process.platform === 'win32' }, () => {
    const line = workflow.split('\n').find((text) => text.trim().startsWith('candidates="$(git log'))
    assert.ok(line, 'the lookup line is in the workflow')
    const dir = mkdtempSync(join(tmpdir(), 'bump-log-'))
    try {
      const commit = (n: number, who: string, message: string): string =>
        `commit refs/heads/main\nmark :${n}\nauthor ${who} <${who}@x> ${1700000000 + n} +0000\ncommitter ${who} <${who}@x> ${1700000000 + n} +0000\ndata ${message.length}\n${message}\n${n > 1 ? `from :${n - 1}\n` : ''}\n`
      const lines = [commit(1, 'someone', 'a long enough subject line to fill the pipe buffer quickly, as a real merge subject does')]
      for (let n = 2; n <= 1500; n += 1) lines.push(commit(n, 'someone', `old merge ${n} with a subject line long enough to fill the pipe buffer quickly`))
      lines.push(commit(1501, 'github-actions[bot]', 'chore: bump version to 0.2.0'))
      lines.push(commit(1502, 'someone', 'newest merge'))
      execFileSync('git', ['init', '-q', '-b', 'main', dir])
      execFileSync('git', ['-C', dir, 'fast-import', '--quiet'], { input: lines.join('') })
      const head = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD~1'], { encoding: 'utf8' }).trim()
      const result = spawnSync('bash', ['-c', `set -euo pipefail\nbase=HEAD\n${line}\necho "$candidates"`], { cwd: dir, encoding: 'utf8' })
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout.trim(), head)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  it('lets CI run on the bump commit by dispatch', () => {
    assert.match(readFileSync(join(REPO, '.github/workflows/ci.yml'), 'utf8'), /^ {2}workflow_dispatch:$/m)
  })
})
