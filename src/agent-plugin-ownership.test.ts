/** Whose the extension or server named `mentat` is, and what is said of headless reviews in Hermes. Pure. */
import assert from 'node:assert/strict'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { headlessWithoutRule, notMentatsProblem, type OwnershipFacts } from './agent-plugin-ownership'
import type { ToolRecord } from './agent-plugin-records'

const ARGS = ['--use-system-ca', '/plugin/src/pr-review-mcp-cli.ts', '--config', '/state/pr-review.json']
const facts = (over: Partial<OwnershipFacts> = {}): OwnershipFacts => ({ stableDir: '/state/agent-plugin', mcp: { args: ARGS }, pathApi: path.posix, ...over })
const QWEN = '/q/extensions/mentat/.qwen-extension-install.json'
const HERMES = '/h/config.yaml'
const server = (entry: ToolRecord['entry']): ToolRecord => ({ state: 'present', path: HERMES, entry })

describe('ownership: Qwen Code', () => {
  it('is free where nothing is, and Mentat\'s when installed from the stable copy or seen after Mentat\'s install', () => {
    assert.equal(notMentatsProblem('qwen-code', { state: 'absent', path: QWEN }, facts()), '')
    assert.equal(notMentatsProblem('qwen-code', { state: 'present', path: QWEN, source: '/state/agent-plugin/mentat' }, facts()), '')
    assert.equal(notMentatsProblem('qwen-code', { state: 'disabled', path: QWEN, source: '/state/agent-plugin/mentat/' }, facts()), '')
    assert.equal(notMentatsProblem('qwen-code', { state: 'present', path: QWEN, source: '/elsewhere' }, facts({ sawAt: QWEN })), '')
  })

  it('is the owner\'s from any other source, from no folder, or seen in another record', () => {
    for (const seen of [
      { state: 'present', path: QWEN, source: '/elsewhere/mentat' },
      { state: 'present', path: QWEN, source: '/state/agent-plugin' },
      { state: 'present', path: QWEN, source: '/state/agent-plugin/mentat/../../x' },
      { state: 'present', path: QWEN },
      { state: 'disabled', path: QWEN }
    ] as ToolRecord[]) {
      assert.match(notMentatsProblem('qwen-code', seen, facts({ sawAt: '/other/record' })), /an extension named mentat is already in Qwen Code \(.*\) and is not Mentat's, so Mentat left it/, JSON.stringify(seen))
    }
  })

  it('says it cannot tell while the record cannot be read, also with a record of Mentat\'s install', () => {
    assert.match(notMentatsProblem('qwen-code', { state: 'unreadable', path: QWEN, reason: 'x' }, facts({ sawAt: QWEN })), /cannot be read \(x\), so Mentat cannot tell whether an extension named mentat there is its own/)
  })
})

describe('ownership: Hermes', () => {
  it('is Mentat\'s with exactly its arguments and node, or no command yet', () => {
    assert.equal(notMentatsProblem('hermes', { state: 'absent', path: HERMES }, facts()), '')
    assert.equal(notMentatsProblem('hermes', server({ command: 'node', args: ARGS, off: false, plain: true }), facts()), '')
    assert.equal(notMentatsProblem('hermes', server({ command: 'node', args: ARGS, off: true, plain: true }), facts()), '')
    assert.equal(notMentatsProblem('hermes', server({ args: ARGS, off: false, plain: true }), facts()), '')
    assert.equal(notMentatsProblem('hermes', server({ command: 'python', args: ['x'], off: false, plain: false }), facts({ sawAt: HERMES })), '')
  })

  it('is the owner\'s in any other shape', () => {
    const others: Array<ToolRecord['entry']> = [
      { command: 'python', args: ARGS, off: false, plain: true },
      { command: 'node', args: [...ARGS, '--verbose'], off: false, plain: true },
      { command: 'node', args: ARGS.slice(0, 3), off: false, plain: true },
      { command: 'node', args: ARGS, off: false, plain: false },
      { command: 'node', off: false, plain: true },
      { off: false, plain: true },
      undefined
    ]
    for (const entry of others) assert.match(notMentatsProblem('hermes', server(entry), facts()), /a server named mentat is already in Hermes' configuration \(\/h\/config\.yaml\) and is not Mentat's, so Mentat left it/, JSON.stringify(entry))
    // Without review tools this Mentat writes no server: only its record can say the entry is its own.
    assert.notEqual(notMentatsProblem('hermes', server({ command: 'node', args: ARGS, off: false, plain: true }), facts({ mcp: null })), '')
    assert.match(notMentatsProblem('hermes', { state: 'unreadable', path: HERMES, reason: 'y' }, facts({ sawAt: HERMES })), /cannot tell whether a server named mentat there is its own/)
  })

  it('never stands in the way of the tools that name their plugin by its marketplace', () => {
    for (const id of ['claude', 'codex', 'antigravity'] as const) assert.equal(notMentatsProblem(id, { state: 'unreadable', path: '/x' }, facts()), '')
  })
})

describe('headless reviews without a rule', () => {
  it('may start with the server there and on, not while it is off or gone, and unknown while unread', () => {
    assert.deepEqual(headlessWithoutRule('Hermes', server({ command: 'node', args: ARGS, off: false, plain: true })), { allowed: true, detail: '' })
    assert.deepEqual(headlessWithoutRule('Hermes', { state: 'present', path: HERMES }), { allowed: true, detail: '' })
    const off = headlessWithoutRule('Hermes', server({ command: 'node', args: ARGS, off: true, plain: true }))
    assert.equal(off.allowed, false)
    assert.match(off.detail, /switched off in Hermes's configuration \(\/h\/config\.yaml\)/)
    assert.equal(headlessWithoutRule('Hermes', { state: 'absent', path: HERMES }).allowed, false)
    const blind = headlessWithoutRule('Hermes', { state: 'unreadable', path: HERMES, reason: 'z' })
    assert.equal(blind.allowed, 'unknown')
    assert.match(blind.detail, /cannot be read \(z\)/)
  })
})
