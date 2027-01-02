/** Closing a finished session: the record is on disk before the terminal is closed, and a fresh read can stop it. */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { closeFinishedSession } from './driver-close-act'
import { MIN, NOW } from './session-driver-fixtures'
import { OrcaCliError } from './supervisor-state'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

// Built at run time so that no token-shaped text stands in the source.
const FAKE_TOKEN = ['ghp', 'a'.repeat(36)].join('_')
const ROW = { orcaSessionId: 'sess-1', state: 'done', terminalHandle: 'term_a', lastAssistantMessage: `All done. token ${FAKE_TOKEN}`, updatedAt: NOW - 30 * MIN }
const TARGET = { host: 'local', sessionId: 'sess-1', handle: 'term_a', agent: 'claude', label: 'one-off', project: 'proj', worktreePath: '/w/main', reason: 'no-work' as const }

/** A fake Orca: the calls it got, in order, and what the reads return. */
function fake(over: { row?: unknown; screen?: unknown; closeFails?: boolean; closeFailsAfterClosing?: boolean; secondListFails?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-close-'))
  dirs.push(dir)
  const calls: string[] = []
  const recordsAtClose: string[][] = []
  let lists = 0
  let closedOnce = false
  const cli = async (args: string[]): Promise<unknown> => {
    calls.push(args.slice(0, 2).join(' '))
    if (args[0] === 'agent' && args[1] === 'list') {
      lists += 1
      if (over.secondListFails && lists === 2) throw new Error('list failed')
      return { agents: over.closeFailsAfterClosing && closedOnce ? [] : [over.row ?? ROW] }
    }
    if (args[0] === 'terminal' && args[1] === 'read') return { terminal: over.screen ?? { source: 'screen', tail: [] } }
    if (args[0] === 'terminal' && args[1] === 'close') {
      recordsAtClose.push(fs.existsSync(path.join(dir, 'closed-sessions')) ? fs.readdirSync(path.join(dir, 'closed-sessions')) : [])
      if (over.closeFailsAfterClosing) {
        closedOnce = true
        throw new Error('timed out')
      }
      if (over.closeFails) throw new OrcaCliError('refused', 'action_failed')
      return { close: { handle: 'term_a' } }
    }
    throw new Error(`unexpected ${args.join(' ')}`)
  }
  return { dir, calls, recordsAtClose, deps: { cli, dir, now: () => NOW } }
}

describe('closeFinishedSession', () => {
  it('writes the record, with the last message and session ID, before it closes', async () => {
    const f = fake()
    const res = await closeFinishedSession(f.deps, TARGET)
    assert.deepEqual(res, { closed: true })
    assert.equal(f.recordsAtClose[0]?.length, 1, 'the record existed when the close ran')
    const file = path.join(f.dir, 'closed-sessions', f.recordsAtClose[0]![0]!)
    const record = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(record.sessionId, 'sess-1')
    assert.equal(record.handle, 'term_a')
    assert.match(record.readWith, /orca agent read orca_session_id:sess-1/)
    assert.match(record.lastMessage, /^All done\./)
    assert.ok(!record.lastMessage.includes(FAKE_TOKEN), 'a secret is redacted')
    assert.equal(fs.statSync(file).mode & 0o077, 0, 'readable by the owner only')
  })
  it('closes nothing when the record cannot be written', async () => {
    const f = fake()
    fs.writeFileSync(path.join(f.dir, 'closed-sessions'), 'a file where the folder should be')
    const res = await closeFinishedSession(f.deps, TARGET)
    assert.equal(res.closed, false)
    assert.ok(!f.calls.includes('terminal close'))
  })
  it('stops when the terminal now has unsent text', async () => {
    const f = fake({ screen: { source: 'screen', draft: 'half a sentence' } })
    assert.deepEqual(await closeFinishedSession(f.deps, TARGET), { closed: false, why: 'unsent text appeared in the terminal', held: true })
    assert.ok(!f.calls.includes('terminal close'))
  })
  it('stops when the draft cannot be read', async () => {
    const f = fake({ screen: { source: 'stream' } })
    assert.equal((await closeFinishedSession(f.deps, TARGET)).closed, false)
    assert.ok(!f.calls.includes('terminal close'))
  })
  it('stops when the agent is no longer done', async () => {
    const f = fake({ row: { ...ROW, state: 'working' } })
    assert.equal((await closeFinishedSession(f.deps, TARGET)).closed, false)
    assert.ok(!f.calls.includes('terminal close'))
  })
  it('stops when the session was active again since the plan', async () => {
    const f = fake({ row: { ...ROW, updatedAt: NOW - 1 * MIN } })
    assert.equal((await closeFinishedSession({ ...f.deps }, { ...TARGET, idleSince: NOW - 30 * MIN })).closed, false)
  })
  it('stops when another session is listed in the same terminal', async () => {
    const f = fake()
    const inner = f.deps.cli
    const res = await closeFinishedSession({ ...f.deps, cli: async (args: string[]) => (args[0] === 'agent' ? { agents: [ROW, { ...ROW, orcaSessionId: 'sess-2', state: 'working' }] } : inner(args)) }, TARGET)
    assert.deepEqual(res, { closed: false, why: 'another session is listed in the same terminal', held: true })
    assert.ok(!f.calls.includes('terminal close'))
  })
  it('stops when the session is listed under another terminal', async () => {
    const f = fake({ row: { ...ROW, terminalHandle: 'term_other' } })
    assert.equal((await closeFinishedSession(f.deps, TARGET)).closed, false)
  })
  it('stops when the agent row has no time to compare against', async () => {
    const { updatedAt: _t, ...bare } = ROW
    const f = fake({ row: bare })
    assert.equal((await closeFinishedSession(f.deps, { ...TARGET, idleSince: NOW - 30 * MIN })).closed, false)
    assert.ok(!f.calls.includes('terminal close'))
  })
  it('refuses a session ID that is not a plain file name', async () => {
    const f = fake({ row: { ...ROW, orcaSessionId: '../x' } })
    assert.equal((await closeFinishedSession(f.deps, { ...TARGET, sessionId: '../x' })).closed, false)
    assert.ok(!f.calls.includes('terminal close'))
  })
  it('redacts a secret that the length limit would have cut in two', async () => {
    const long = `${FAKE_TOKEN}${'x'.repeat(1980)}`
    const f = fake({ row: { ...ROW, lastAssistantMessage: long } })
    await closeFinishedSession(f.deps, TARGET)
    const file = path.join(f.dir, 'closed-sessions', fs.readdirSync(path.join(f.dir, 'closed-sessions'))[0]!)
    assert.ok(!JSON.parse(fs.readFileSync(file, 'utf8')).lastMessage.includes('a'.repeat(16)))
  })
  it('leaves no record when the second look fails before anything is closed', async () => {
    const f = fake({ secondListFails: true })
    assert.equal((await closeFinishedSession(f.deps, TARGET)).closed, false)
    assert.deepEqual(fs.readdirSync(path.join(f.dir, 'closed-sessions')), [])
  })
  it('keeps the record, and says unknown, when the close call failed but the session is gone', async () => {
    const f = fake({ closeFailsAfterClosing: true })
    const res = await closeFinishedSession(f.deps, TARGET)
    assert.equal(res.closed, false)
    assert.equal((res as { unknown?: true }).unknown, true)
    assert.equal(fs.readdirSync(path.join(f.dir, 'closed-sessions')).length, 1)
  })
  it('says the screen could not be read, not that text appeared, when the second read is unreadable', async () => {
    const f = fake()
    let reads = 0
    const inner = f.deps.cli
    const res = await closeFinishedSession({ ...f.deps, cli: async (args: string[]) => (args[0] === 'terminal' && args[1] === 'read' && ++reads === 2 ? { terminal: { source: 'stream' } } : inner(args)) }, TARGET)
    assert.deepEqual(res, { closed: false, why: 'unsent text could not be looked for' })
  })
  it('keeps the record, and says unknown, when the close call timed out and the session is still listed', async () => {
    const f = fake()
    const inner = f.deps.cli
    const res = await closeFinishedSession({ ...f.deps, cli: async (args: string[]) => { if (args[1] === 'close') throw new Error('timed out'); return inner(args) } }, TARGET)
    assert.equal((res as { unknown?: true }).unknown, true)
    assert.equal(fs.readdirSync(path.join(f.dir, 'closed-sessions')).length, 1)
  })
  it('does not close when the driver no longer may, and leaves no record', async () => {
    const f = fake()
    const res = await closeFinishedSession({ ...f.deps, stillAllowed: () => false }, TARGET)
    assert.equal(res.closed, false)
    assert.ok(!f.calls.includes('terminal close'))
    assert.deepEqual(fs.readdirSync(path.join(f.dir, 'closed-sessions')), [])
  })
  it('keeps the record when Orca answers with a code that does not say it refused', async () => {
    const f = fake()
    const inner = f.deps.cli
    const res = await closeFinishedSession({ ...f.deps, cli: async (args: string[]) => { if (args[1] === 'close') throw new OrcaCliError('runtime timeout', 'runtime_timeout'); return inner(args) } }, TARGET)
    assert.equal((res as { unknown?: true }).unknown, true)
    assert.equal(fs.readdirSync(path.join(f.dir, 'closed-sessions')).length, 1)
  })
  it('reports a refused close and leaves no record that says it closed', async () => {
    const f = fake({ closeFails: true })
    const res = await closeFinishedSession(f.deps, TARGET)
    assert.equal(res.closed, false)
    assert.match(String((res as { why: string }).why), /refused/)
    assert.deepEqual(fs.readdirSync(path.join(f.dir, 'closed-sessions')), [])
  })
})
