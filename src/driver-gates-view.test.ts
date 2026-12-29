import assert from 'node:assert/strict'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import type { MachineLookup } from './driver-gate-runner'
import { detailedGatesView } from './driver-gates-view'
import type { PolicyState } from './driver-policy-store'
import type { DriverPolicyConfig, GateDef, GateReceipt } from './driver-types'
import { gateCommandHash, gatesView, parsePolicy, policySha256 } from './quality-gates'
import { initialRecord } from './session-driver'

const T0 = 1_800_000_000_000
const TIP = 'a'.repeat(40)
const rulesOf = (argv: string[]): string =>
  JSON.stringify({ schema: 1, projects: { example: { base: 'main', gates: [{ id: 'lint', kind: 'lint', argv }, { id: 'types', kind: 'typecheck', argv: ['absent-tool'] }, { id: 'own', kind: 'test', argv: ['./own.sh'] }] } } })
const LINT: GateDef = { id: 'lint', kind: 'lint', argv: ['lint'], cwd: '.', timeoutSeconds: 900, required: true }

const machine: MachineLookup = {
  platform: 'linux',
  pathEnv: '/bin',
  pathExt: undefined,
  isFile: (file) => file === '/bin/lint',
  pathApi: path.posix,
  realPath: (p) => p
}

function state(file: string, approved: string): PolicyState {
  const config = (text: string): DriverPolicyConfig => parsePolicy(text).config
  const approvedSha256 = policySha256(approved)
  return { config: config(approved), fileConfig: config(file), approvedSha256, view: gatesView({ file: '/rules.json', text: file, approvedSha256 }), changed: file !== approved }
}

const receipt = (over: Partial<GateReceipt> = {}): GateReceipt => ({
  gateId: 'lint', kind: 'lint', tip: TIP, commandHash: gateCommandHash(LINT), exit: 0, timedOut: false, passed: true, durationMs: 1200, logPath: '', logTail: '', at: T0, ...over
})

const record = (id: string, receipts: GateReceipt[], lastTip = TIP) => ({
  ...initialRecord({ key: `local:${id}`, host: 'local', sessionId: id, kind: 'terminal', project: 'example', worktreePath: `/work/${id}` }, T0),
  lastTip,
  receipts
})

describe('the gates as the panel shows them', () => {
  const RULES = rulesOf(['lint'])

  it('says for each gate whether it can run here, and nothing when that cannot be told', () => {
    const gates = detailedGatesView(state(RULES, RULES), [], machine).projects[0].gates
    assert.equal(gates[0].available, '')
    assert.match(gates[1].available ?? '', /absent-tool|not found/)
    assert.equal('available' in gates[2], false)
  })

  it('shows the approved rules beside a file that differs, and only then', () => {
    assert.equal(detailedGatesView(state(RULES, RULES), [], machine).active, undefined)
    const view = detailedGatesView(state(rulesOf(['lint', '--all']), RULES), [record('a', [receipt()])], machine)
    assert.deepEqual([view.projects[0].gates[0].command, view.active?.[0].gates[0].command, view.active?.[0].gates[0].available], ['lint --all', 'lint', ''])
    assert.equal(view.projects[0].gates[0].last?.note, 'the command changed')
    assert.equal(view.active?.[0].gates[0].last?.note, undefined)
  })

  it('shows the approved rules also beside the same file when they have a problem', () => {
    const same = state(RULES, RULES)
    const view = detailedGatesView({ ...same, view: { ...same.view, activeProblems: ['a problem'] } }, [], machine)
    assert.deepEqual([view.active?.[0].project, view.activeProblems], ['example', ['a problem']])
  })

  it('gives the newest run of a gate in the project, with why it does not count', () => {
    const last = (...receipts: GateReceipt[]) => detailedGatesView(state(RULES, RULES), [record('a', [receipt({ at: T0 - 5, passed: false, exit: 1 })]), record('b', receipts)], machine).projects[0].gates[0].last
    assert.deepEqual(last(receipt()), { tip: TIP, at: T0, passed: true, durationMs: 1200 })
    assert.equal(last(receipt({ tip: 'b'.repeat(40) }))?.note, 'the session is at another commit now')
    assert.equal(last(receipt({ passed: false, exit: null }))?.note, 'it could not be run')
    assert.equal(last(receipt({ passed: false, exit: null, timedOut: true }))?.note, 'stopped at its time limit')
    assert.equal(last()?.at, T0 - 5)
  })

  it('gives no run of another project', () => {
    const other = { ...record('a', [receipt()]), project: 'other' }
    assert.equal(detailedGatesView(state(RULES, RULES), [other], machine).projects[0].gates[0].last, undefined)
  })
})
