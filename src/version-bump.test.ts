/** The automatic version bump: the arithmetic, the four manifests moving together, and the workflow's guards. */
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { applyBump, BumpError, nextVersion, planBump, VERSION_FILES } from './version-bump.ts'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')

function fixture(versions: readonly string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'bump-'))
  VERSION_FILES.forEach((path, i) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), `{\n  "name": "x",\n  "version": "${versions[i]}",\n  "other": "0.0.1"\n}\n`)
  })
  return root
}
const versionsIn = (root: string): string[] => VERSION_FILES.map((path) => JSON.parse(readFileSync(join(root, path), 'utf8')).version)

describe('nextVersion', () => {
  it('raises the chosen part and resets the lower ones', () => {
    assert.equal(nextVersion('0.1.7', 'minor'), '0.2.0')
    assert.equal(nextVersion('0.9.3', 'minor'), '0.10.0')
    assert.equal(nextVersion('0.1.7', 'patch'), '0.1.8')
    assert.equal(nextVersion('1.4.2', 'major'), '2.0.0')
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
      assert.deepEqual(readdirSync(join(root, 'agent-plugin/mentat')).filter((name) => name.endsWith('.bump-tmp')), [])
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

describe('the real manifests and the workflow', () => {
  const workflow = readFileSync(join(REPO, '.github/workflows/version-bump.yml'), 'utf8')

  it('lists every manifest that carries the version, and they agree today', () => {
    const versions = VERSION_FILES.map((path) => JSON.parse(readFileSync(join(REPO, path), 'utf8')).version)
    assert.equal(new Set(versions).size, 1)
    assert.doesNotThrow(() => planBump(VERSION_FILES.map((path) => ({ path, text: readFileSync(join(REPO, path), 'utf8') })), 'minor'))
  })
  it('does not start on its own bump commit, and bumps one at a time', () => {
    assert.match(workflow, /startsWith\(github\.event\.head_commit\.message, 'chore: bump version'\)/)
    assert.match(workflow, /git commit -q -am "chore: bump version to \$version"/)
    assert.match(workflow, /cancel-in-progress: false/)
  })
  it('keeps the part in one line, defaulting to minor', () => {
    assert.match(workflow, /^ {2}BUMP_PART: minor$/m)
  })
  it('never forces a push or bypasses protection: main only moves by a fast-forward after CI passed on the commit', () => {
    assert.doesNotMatch(workflow, /--force|-f\b|--no-verify/)
    assert.match(workflow, /gh run watch "\$run_id" --exit-status/)
    assert.ok(workflow.indexOf('gh run watch') < workflow.indexOf('git push origin HEAD:main'))
    assert.match(workflow, /merge-base --is-ancestor origin\/main HEAD/)
  })
  it('lets CI run on the bump commit by dispatch', () => {
    assert.match(readFileSync(join(REPO, '.github/workflows/ci.yml'), 'utf8'), /^ {2}workflow_dispatch:$/m)
  })
})
