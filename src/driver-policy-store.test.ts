import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { APPROVED_POLICY_FILE, MAX_POLICY_BYTES, approvePolicy, policyState, readApprovedPolicy, readRulesFile } from './driver-policy-store'
import { driverPaths, writeJsonAtomic, type DriverPaths } from './driver-store'
import { policySha256 } from './quality-gates'
import { canApproveRules } from '../panel/driver-tab.js'
import { defaultWorkCriteria } from './work-item'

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

describe('an approved copy whose criteria leave out one that others need', () => {
  const SHORT = JSON.stringify({ schema: 1, projects: { example: { base: 'main', gates: [], criteria: ['committed', 'pr-merged'] } } })
  const FIXED = JSON.stringify({ schema: 1, projects: { example: { base: 'main', gates: [], criteria: ['committed', 'pushed', 'pr-merged'] } } })
  const approvedBefore = (file: string | null) => {
    const s = setup(file)
    writeJsonAtomic(s.copy, { sha256: policySha256(SHORT), text: SHORT, approvedAt: NOW })
    return s
  }

  for (const [name, file, canApprove] of [
    ['the file is still the same', SHORT, false],
    ['the file is corrected and waits for approval', FIXED, true],
    ['the file is gone', null, false]
  ] as const) {
    it(`stays in use, and its problem is shown, when ${name}`, () => {
      const state = policyState(approvedBefore(file))
      assert.deepEqual([state.error, state.approvedSha256], [undefined, policySha256(SHORT)])
      assert.match((state.view.activeProblems ?? []).join(), /"example".*"pushed" is missing/)
      assert.equal(canApproveRules(state.view), canApprove)
    })
  }

  it('is judged as if the missing criterion was in the list', () => {
    const { config } = policyState(approvedBefore(SHORT))
    const found = defaultWorkCriteria(config.projects.example, [])
    assert.deepEqual('criteria' in found && found.criteria.map((c) => c.kind), ['committed', 'pushed', 'pr-merged'])
  })

  it('says nothing any more once a corrected file is approved', () => {
    const s = approvedBefore(FIXED)
    assert.ok(approve(s, policySha256(FIXED)).ok)
    assert.equal('activeProblems' in policyState(s).view, false)
  })

  it('still cannot be used when something else is wrong with it too', () => {
    const s = setup()
    const text = SHORT.replace('"gates":[]', '"gates":[],"files":["a.md"]')
    writeJsonAtomic(s.copy, { sha256: policySha256(text), text, approvedAt: NOW })
    assert.match(policyState(s).error ?? '', /file-exists/)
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

  it('takes a byte order mark for no part of the rules, and binds to the bytes with it', () => {
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(RULES)])
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const s = setup(null)
    fs.writeFileSync(s.policyFile, bytes)
    assert.deepEqual([policyState(s).view.problems, policyState(s).view.sha256], [[], sha256])
    assert.equal(approve(s, policySha256(RULES)).ok, false, 'not the hash of the text without it')
    assert.equal(approve(s, sha256).ok, true)
    assert.deepEqual([policyState(s).approvedSha256, policyState(s).changed, policyState(s).config.projects.example.gates[0].id], [sha256, false, 'lint'])
    fs.writeFileSync(s.policyFile, `\ufeff\ufeff${RULES}`)
    assert.match(policyState(s).view.problems.join(), /not valid JSON/)
  })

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

describe('a rules file that is no regular file, or too large', () => {
  const onPosix = { skip: process.platform === 'win32' && 'there are no such files' }
  const makePipe = (file: string): void => void execFileSync('mkfifo', [file])
  const OVER = ' '.repeat(MAX_POLICY_BYTES + 1)

  it('is not read from a pipe that has rules in it', onPosix, async () => {
    const s = setup()
    approve(s, policySha256(RULES))
    fs.rmSync(s.policyFile)
    makePipe(s.policyFile)
    const writer = spawn('sh', ['-c', 'printf %s "$1" > "$2"', 'sh', RULES, s.policyFile], { stdio: 'ignore' })
    try {
      assert.match(policyState(s).view.problems.join(), /not a regular file/)
    } finally {
      writer.kill('SIGKILL')
    }
  })

  const kinds: Array<[name: string, make: (file: string) => void, problem: RegExp]> = [
    ['a pipe nobody writes to', makePipe, /not a regular file/],
    ['a folder', (file) => fs.mkdirSync(file), /not a regular file/],
    ['a device', (file) => fs.symlinkSync('/dev/zero', file), /not a regular file/],
    ['a file over the limit', (file) => fs.writeFileSync(file, OVER), /larger than 256 KiB/]
  ]
  for (const [name, make, problem] of kinds) {
    for (const linked of [false, true]) {
      it(`is a problem at once for ${linked ? 'a link to ' : ''}${name}, and no gate may start`, onPosix, () => {
        const s = setup()
        approve(s, policySha256(RULES))
        fs.rmSync(s.policyFile)
        const target = linked ? path.join(path.dirname(s.policyFile), 'target') : s.policyFile
        make(target)
        if (linked) fs.symlinkSync(target, s.policyFile)
        const state = policyState(s)
        assert.match(state.view.problems.join(), problem)
        assert.match(state.refused ?? '', problem)
        assert.deepEqual([state.view.found, state.view.approved, state.changed], [true, false, true])
        assert.equal(state.config.projects.example.gates[0].id, 'lint', 'the work is still judged by the approved copy')
        const res = approve(s, policySha256(RULES))
        assert.match(res.ok ? '' : res.error, problem)
      })
    }
  }

  it('is judged by the file that was opened, whatever stood there before', onPosix, () => {
    const s = setup(null)
    const regular = fs.statSync(path.dirname(s.policyFile) + '/..')
    makePipe(s.policyFile)
    assert.throws(() => readRulesFile(s.policyFile, () => Object.assign(regular, { isFile: () => true, size: 1 })), /not a regular file/)
  })

  it('is read through a link to a regular file, and a missing or edited file stops no gate', () => {
    const s = setup()
    approve(s, policySha256(RULES))
    if (process.platform !== 'win32') {
      const real = `${s.policyFile}.real`
      fs.renameSync(s.policyFile, real)
      fs.symlinkSync(real, s.policyFile)
      assert.deepEqual([policyState(s).view.approved, policyState(s).refused], [true, undefined])
    }
    fs.writeFileSync(s.policyFile, OTHER)
    assert.equal(policyState(s).refused, undefined)
    fs.rmSync(s.policyFile)
    assert.equal(policyState(s).refused, undefined)
  })
})
