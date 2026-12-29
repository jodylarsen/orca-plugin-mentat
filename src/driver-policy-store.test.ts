import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { APPROVED_POLICY_FILE, MAX_POLICY_BYTES, approvePolicy, policyState, readApprovedPolicy } from './driver-policy-store'
import { driverPaths, writeJsonAtomic, type DriverPaths } from './driver-store'
import { policySha256 } from './quality-gates'

const NOW = 1_800_000_000_000
const RULES = JSON.stringify({ schema: 1, projects: { example: { base: 'main', gates: [{ id: 'lint', kind: 'lint', argv: ['lint', '--all'] }] } } })
const OTHER = JSON.stringify({ schema: 1, projects: { example: { gates: [] } } })

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

function setup(text: string | null = RULES): { paths: DriverPaths; policyFile: string; copy: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-policy-'))
  dirs.push(dir)
  const policyFile = path.join(dir, 'driver-projects.json')
  if (text !== null) fs.writeFileSync(policyFile, text)
  const paths = driverPaths(dir)
  return { paths, policyFile, copy: path.join(paths.dir, APPROVED_POLICY_FILE) }
}

const approve = (s: { paths: DriverPaths; policyFile: string }, shownSha256: string) => approvePolicy({ ...s, shownSha256, now: NOW })

describe('an approved copy that breaks a check made since', () => {
  it('cannot be used, and the problem is named', () => {
    const s = setup()
    // Written as an older version would have: it lists files and no criterion for them.
    const text = JSON.stringify({ schema: 1, projects: { example: { base: 'main', gates: [], criteria: ['committed'], files: ['docs/a.md'] } } })
    writeJsonAtomic(s.copy, { sha256: policySha256(text), text, approvedAt: NOW })
    const state = policyState(s)
    assert.deepEqual([state.config, state.approvedSha256], [{ projects: {} }, ''])
    assert.match(state.error ?? '', /can no longer be used: .*file-exists/)
  })
})

describe('approvePolicy', () => {
  it('stores the bytes it checked, readable by the owner only', () => {
    const s = setup()
    const res = approve(s, policySha256(RULES))
    assert.deepEqual(res, { ok: true, approved: { sha256: policySha256(RULES), text: RULES, approvedAt: NOW } })
    assert.deepEqual(readApprovedPolicy(s.paths), { approved: { sha256: policySha256(RULES), text: RULES, approvedAt: NOW } })
    if (process.platform !== 'win32') assert.equal(fs.statSync(s.copy).mode & 0o777, 0o600)
  })

  it('reads the file once, so what is checked is what is stored', () => {
    const s = setup()
    const texts = [RULES, OTHER]
    const res = approvePolicy({ ...s, shownSha256: policySha256(RULES), now: NOW, readFile: () => texts.shift()! })
    assert.ok(res.ok && res.approved.text === RULES)
    assert.equal(texts.length, 1)
  })

  const refused: Array<[string, string | null, string, RegExp]> = [
    ['a file that changed since it was shown', OTHER, policySha256(RULES), /changed since it was shown/],
    ['a file with a problem', '{"schema":2}', policySha256('{"schema":2}'), /have problems.*schema/],
    ['a file that is too large', ' '.repeat(MAX_POLICY_BYTES + 1), policySha256(' '.repeat(MAX_POLICY_BYTES + 1)), /larger than 256 KiB/],
    ['a file that is not there', null, policySha256(RULES), /not approved.*ENOENT/]
  ]
  for (const [name, text, sha, why] of refused) {
    it(`refuses ${name} and stores nothing`, () => {
      const s = setup(text)
      const res = approve(s, sha)
      assert.ok(!res.ok)
      assert.match(res.error, why)
      assert.equal(fs.existsSync(s.copy), false)
    })
  }

  it('refuses bytes that are not UTF-8', () => {
    const s = setup(null)
    fs.writeFileSync(s.policyFile, Buffer.from([0x7b, 0xff, 0x7d]))
    assert.equal(approve(s, policySha256('{\ufffd}')).ok, false)
  })
})

describe('policyState', () => {
  it('has no rules before an approval, and shows the file', () => {
    const state = policyState(setup())
    assert.deepEqual([state.config, state.approvedSha256, state.changed, state.error], [{ projects: {} }, '', false, undefined])
    assert.deepEqual([state.view.found, state.view.approved, state.view.sha256], [true, false, policySha256(RULES)])
  })

  it('reads a missing file as no file', () => {
    const { view, changed } = policyState(setup(null))
    assert.deepEqual([view.found, view.problems, changed], [false, [], false])
  })

  for (const [name, change] of [
    ['edited', (file: string) => fs.writeFileSync(file, OTHER)],
    ['deleted', (file: string) => fs.rmSync(file)]
  ] as const) {
    it(`goes on with the approved copy when the file is ${name}`, () => {
      const s = setup()
      approve(s, policySha256(RULES))
      assert.deepEqual([policyState(s).changed, policyState(s).view.approved], [false, true])
      change(s.policyFile)
      const state = policyState(s)
      assert.deepEqual([state.changed, state.view.approved, state.approvedSha256], [true, false, policySha256(RULES)])
      assert.equal(state.config.projects.example.gates[0].id, 'lint')
    })
  }

  const damaged: Array<[string, string]> = [
    ['is not JSON', '{'],
    ['has another shape', '[]'],
    ['was edited', JSON.stringify({ sha256: policySha256(RULES), text: OTHER, approvedAt: NOW })],
    ['no longer parses as rules', JSON.stringify({ sha256: policySha256('{}'), text: '{}', approvedAt: NOW })]
  ]
  for (const [name, content] of damaged) {
    it(`is an error with no rules when the copy ${name}`, () => {
      const s = setup()
      fs.mkdirSync(s.paths.dir, { recursive: true })
      fs.writeFileSync(s.copy, content)
      const state = policyState(s)
      assert.ok(state.error)
      assert.deepEqual([state.config, state.approvedSha256, state.view.approved], [{ projects: {} }, '', false])
    })
  }
})
