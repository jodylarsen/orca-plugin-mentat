/** Whose the extension or server named `mentat` is, and what is said of headless reviews in Hermes. Pure. */
import assert from 'node:assert/strict'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { headlessWithoutRule, identityThere, identityWritten, knownForeign, notMentatsProblem, type OwnershipFacts } from './agent-plugin-ownership'
import type { ToolRecord } from './agent-plugin-records'

const ARGS = ['--use-system-ca', '/plugin/src/pr-review-mcp-cli.ts', '--config', '/state/pr-review.json']
const OLD_ARGS = ['--use-system-ca', '/plugin-0.1.6/src/pr-review-mcp-cli.ts', '--config', '/state/pr-review.json']
const facts = (over: Partial<OwnershipFacts> = {}): OwnershipFacts => ({ stableDir: '/state/agent-plugin', mcp: { args: ARGS }, pathApi: path.posix, ...over })
const QWEN = '/q/extensions/mentat/.qwen-extension-install.json'
const HERMES = '/h/config.yaml'
const server = (entry: ToolRecord['entry']): ToolRecord => ({ state: 'present', path: HERMES, entry })
const extension = (source: string, kind = 'local', state: ToolRecord['state'] = 'present'): ToolRecord => ({ state, path: QWEN, source, kind })
const plain = (command: string | undefined, args: string[] | undefined, off = false) => ({ ...(command === undefined ? {} : { command }), ...(args ? { args } : {}), off, plain: true })

describe('ownership: the identity of what is there, and of what Mentat writes', () => {
  it('is the kind and source of the extension, the command and arguments of the server', () => {
    assert.deepEqual(identityThere('qwen-code', extension('/state/agent-plugin/mentat/'), path.posix), ['local', '/state/agent-plugin/mentat', ''])
    assert.deepEqual(identityThere('qwen-code', { ...extension('/state/agent-plugin/mentat/'), server: '{"command":"node"}' }, path.posix), ['local', '/state/agent-plugin/mentat', '{"command":"node"}'])
    assert.deepEqual(identityThere('qwen-code', extension('https://github.com/x/mentat', 'git'), path.posix), ['git', 'https://github.com/x/mentat', ''])
    assert.equal(identityThere('qwen-code', { state: 'present', path: QWEN }, path.posix), null)
    assert.deepEqual(identityThere('hermes', server(plain('node', ARGS))), ['node', ...ARGS])
    assert.deepEqual(identityThere('hermes', server(plain(undefined, ARGS))), ['', ...ARGS])
    assert.equal(identityThere('hermes', server({ command: 'node', args: ARGS, off: false, plain: false })), null)
    assert.equal(identityThere('hermes', server(plain('node', undefined))), null)
    assert.equal(identityThere('hermes', { state: 'present', path: HERMES }), null)
    assert.deepEqual(identityWritten('qwen-code', facts()), ['local', '/state/agent-plugin/mentat', ''])
    assert.deepEqual(identityWritten('qwen-code', facts({ server: '{"command":"node"}' })), ['local', '/state/agent-plugin/mentat', '{"command":"node"}'])
    assert.deepEqual(identityWritten('hermes', facts()), ['node', ...ARGS])
    assert.equal(identityWritten('hermes', facts({ mcp: null })), null)
    assert.equal(identityWritten('claude', facts()), null)
  })
})

describe('ownership: Qwen Code', () => {
  it('is free where nothing is, and Mentat\'s when it is what Mentat writes or what Mentat\'s record says it installed', () => {
    assert.equal(notMentatsProblem('qwen-code', { state: 'absent', path: QWEN }, facts()), '')
    assert.equal(notMentatsProblem('qwen-code', extension('/state/agent-plugin/mentat'), facts()), '')
    assert.equal(notMentatsProblem('qwen-code', extension('/state/agent-plugin/mentat/', 'local', 'disabled'), facts()), '')
    assert.equal(notMentatsProblem('qwen-code', extension('/old-state/agent-plugin/mentat'), facts({ stored: ['local', '/old-state/agent-plugin/mentat'] })), '')
  })

  it('is the owner\'s in any other case, whatever Mentat installed there before', () => {
    const stored = ['local', '/state/agent-plugin/mentat']
    for (const seen of [extension('/elsewhere/mentat'), extension('/state/agent-plugin'), extension('/state/agent-plugin/mentat/../../x'), extension('/state/agent-plugin/mentat', 'link'), extension('https://github.com/x/mentat', 'git'), { state: 'present', path: QWEN }, { state: 'disabled', path: QWEN }] as ToolRecord[]) {
      assert.match(notMentatsProblem('qwen-code', seen, facts({ stored })), /an extension named mentat is already in Qwen Code \(.*\) and is not Mentat's, so Mentat left it/, JSON.stringify(seen))
    }
  })

  it('says it cannot tell while the record cannot be read', () => {
    assert.match(notMentatsProblem('qwen-code', { state: 'unreadable', path: QWEN, reason: 'x' }, facts({ stored: ['local', '/state/agent-plugin/mentat'] })), /cannot be read \(x\), so Mentat cannot tell whether an extension named mentat there is its own/)
  })
})

describe('ownership: Hermes', () => {
  it('is Mentat\'s with what Mentat writes today or wrote at its last install, with node or no command yet', () => {
    assert.equal(notMentatsProblem('hermes', { state: 'absent', path: HERMES }, facts()), '')
    assert.equal(notMentatsProblem('hermes', server(plain('node', ARGS)), facts()), '')
    assert.equal(notMentatsProblem('hermes', server(plain('node', ARGS, true)), facts()), '', 'switched off by the owner, and still Mentat\'s')
    assert.equal(notMentatsProblem('hermes', server(plain(undefined, ARGS)), facts()), '')
    // A new version lives in another folder: the entry is the one of the last install.
    assert.equal(notMentatsProblem('hermes', server(plain('node', OLD_ARGS)), facts({ stored: ['node', ...OLD_ARGS] })), '')
    assert.equal(notMentatsProblem('hermes', server(plain(undefined, OLD_ARGS)), facts({ stored: ['node', ...OLD_ARGS] })), '')
    // Without review tools this Mentat writes no server: only what it stored can say the entry is its own.
    assert.equal(notMentatsProblem('hermes', server(plain('node', ARGS)), facts({ mcp: null, stored: ['node', ...ARGS] })), '')
  })

  it('is the owner\'s in any other shape, whatever Mentat installed there before', () => {
    const stored = ['node', ...ARGS]
    const others: Array<ToolRecord['entry']> = [
      plain('python', ARGS),
      plain('python', ['my-server.py']),
      plain('node', [...ARGS, '--verbose']),
      plain('node', ARGS.slice(0, 3)),
      plain('node', OLD_ARGS),
      { command: 'node', args: ARGS, off: false, plain: false },
      plain('node', undefined),
      plain(undefined, undefined),
      undefined
    ]
    for (const entry of others) assert.match(notMentatsProblem('hermes', server(entry), facts({ stored })), /a server named mentat is already in Hermes' configuration \(\/h\/config\.yaml\) and is not Mentat's, so Mentat left it/, JSON.stringify(entry))
    assert.notEqual(notMentatsProblem('hermes', server(plain('node', ARGS)), facts({ mcp: null })), '')
    assert.notEqual(notMentatsProblem('hermes', server(plain('node', ARGS)), facts({ mcp: null, stored: [] })), '')
    assert.match(notMentatsProblem('hermes', { state: 'unreadable', path: HERMES, reason: 'y' }, facts({ stored })), /cannot tell whether a server named mentat there is its own/)
  })

  it('never stands in the way of the tools that name their plugin by its marketplace', () => {
    for (const id of ['claude', 'codex', 'antigravity'] as const) assert.equal(notMentatsProblem(id, { state: 'unreadable', path: '/x' }, facts()), '')
  })
})

describe('headless reviews without a rule', () => {
  it('may start only with an entry Mentat can follow, complete and switched on', () => {
    assert.deepEqual(headlessWithoutRule('Hermes', server(plain('node', ARGS))), { allowed: true, detail: '' })
    const off = headlessWithoutRule('Hermes', server(plain('node', ARGS, true)))
    assert.equal(off.allowed, false)
    assert.match(off.detail, /switched off in Hermes's configuration \(\/h\/config\.yaml\)/)
    assert.equal(headlessWithoutRule('Hermes', { state: 'absent', path: HERMES }).allowed, false)
    assert.match(headlessWithoutRule('Hermes', server(plain(undefined, ARGS))).detail, /cannot start a review: .* has no command/)
    assert.match(headlessWithoutRule('Hermes', server(plain('node', undefined))).detail, /cannot start a review: .* has no arguments/)
    assert.deepEqual([headlessWithoutRule('Hermes', server(plain('node', []))).allowed, /has no arguments/.test(headlessWithoutRule('Hermes', server(plain('node', []))).detail)], [false, true])
  })

  it('is unknown, never allowed, for what Mentat cannot follow', () => {
    for (const seen of [server({ command: 'node', args: ARGS, off: false, plain: false }), server({ off: true, plain: false }), server(undefined), { state: 'unreadable', path: HERMES, reason: 'z' }] as ToolRecord[]) {
      assert.equal(headlessWithoutRule('Hermes', seen).allowed, 'unknown', JSON.stringify(seen))
    }
    assert.match(headlessWithoutRule('Hermes', { state: 'unreadable', path: HERMES, reason: 'z' }).detail, /cannot be read \(z\)/)
    assert.match(headlessWithoutRule('Hermes', server(undefined)).detail, /in a form Mentat does not follow/)
  })
})

describe('ownership, review of the whole diff, round 8: Qwen Code is Mentat\'s by its origin and its server', () => {
  const MINE = '{"command":"node"}'
  const OTHER = '{"command":"python3"}'
  const own = (more: object = {}) => ({ ...extension('/state/agent-plugin/mentat'), ...more })
  it('a server that is there must be one Mentat installed; none there is nothing of the owner\'s', () => {
    assert.equal(notMentatsProblem('qwen-code', own({ server: MINE }), facts({ server: MINE })), '')
    assert.equal(notMentatsProblem('qwen-code', own(), facts({ server: MINE })), '', 'no server in the extension')
    assert.equal(notMentatsProblem('qwen-code', own({ server: MINE }), facts({ server: null, stored: ['local', '/state/agent-plugin/mentat', MINE] })), '', 'what the record says Mentat installed')
    assert.equal(notMentatsProblem('qwen-code', own({ server: MINE }), facts({ server: MINE, stored: ['local', '/state/agent-plugin/mentat'] })), '', 'a record without a server: today\'s decides')
    for (const stored of [undefined, ['local', '/state/agent-plugin/mentat'], ['local', '/state/agent-plugin/mentat', MINE]]) {
      assert.match(notMentatsProblem('qwen-code', own({ server: OTHER }), facts({ server: MINE, stored })), /^the extension's server was changed since Mentat installed it.*remove or reinstall it in Qwen Code yourself$/)
      assert.equal(knownForeign('qwen-code', own({ server: OTHER }), facts({ server: MINE, stored })), true)
    }
  })

  it('a manifest that cannot be read is not told, behind Mentat\'s origin; another origin is known whatever the manifest is', () => {
    const unread = { serverProblem: 'qwen-extension.json cannot be read (x)' }
    assert.match(notMentatsProblem('qwen-code', own(unread), facts({ server: MINE })), /cannot tell whether the extension's server is its own/)
    assert.equal(knownForeign('qwen-code', own(unread), facts({ server: MINE })), false)
    const foreign = { ...extension('https://github.com/x/mentat', 'git'), ...unread }
    assert.match(notMentatsProblem('qwen-code', foreign, facts({ server: MINE })), /is not Mentat's/)
    assert.equal(knownForeign('qwen-code', foreign, facts({ server: MINE })), true)
  })
})
