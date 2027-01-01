import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { CHECK_COMPLETE_TOOL, CHECK_RECIPIENT_FILE, COMPLETED_FILE, REQUESTED_FILE, createCheckTools, writeCheckRecipient } from './check-mcp'
import { tryLock } from './lock-file'
import { TaskRefused } from './task-store'

const tempDirs: string[] = []
const stateDir = (requested?: string, completed?: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-check-mcp-'))
  tempDirs.push(dir)
  if (requested !== undefined) fs.writeFileSync(path.join(dir, REQUESTED_FILE), requested)
  if (completed !== undefined) fs.writeFileSync(path.join(dir, COMPLETED_FILE), completed)
  // Mentat records which session it sent the open check to.
  if (requested !== undefined && /^\d+\n?$/.test(requested)) writeCheckRecipient(dir, Number(requested), { handle: SUPERVISOR, pane: PANE })
  return dir
}
const SUPERVISOR = 'term_sup'
const PANE = 'tab1:leaf1'
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const completedOf = (dir: string): string => fs.readFileSync(path.join(dir, COMPLETED_FILE), 'utf8')
const call = (dir: string, args: Record<string, unknown>, handle = SUPERVISOR, pane = PANE) =>
  createCheckTools({ stateDir: dir, session: () => ({ handle, pane }) }).call(CHECK_COMPLETE_TOOL, args)

describe('check_complete tool', () => {
  it('offers one tool that takes only the cycle, and no path', () => {
    const group = createCheckTools({ stateDir: stateDir(), session: () => ({ handle: SUPERVISOR, pane: PANE }) })
    assert.deepEqual(group.definitions.map((d) => d.name), [CHECK_COMPLETE_TOOL])
    const schema = group.definitions[0].inputSchema as { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean }
    assert.deepEqual(Object.keys(schema.properties), ['cycle'])
    assert.deepEqual(schema.required, ['cycle'])
    assert.equal(schema.additionalProperties, false)
  })

  it('records the open check in the completed file of its own state folder, as the number and a newline', async () => {
    const dir = stateDir('493\n', '491\n')
    const result = (await call(dir, { cycle: 493 })) as Record<string, unknown>
    assert.equal(completedOf(dir), '493\n')
    assert.equal(result.recorded, true)
    assert.equal(result.cycle, 493)
  })

  it('writes through a temporary file and a rename, leaving no temporary file behind', async () => {
    const dir = stateDir('7\n', '6\n')
    const before = fs.statSync(path.join(dir, COMPLETED_FILE)).ino
    await call(dir, { cycle: 7 })
    assert.notEqual(fs.statSync(path.join(dir, COMPLETED_FILE)).ino, before, 'the file was replaced, not written in place')
    assert.deepEqual(fs.readdirSync(dir).sort(), [CHECK_RECIPIENT_FILE, COMPLETED_FILE, REQUESTED_FILE].sort())
  })

  it('creates the completed file when no check has completed yet', async () => {
    const dir = stateDir('1\n')
    await call(dir, { cycle: 1 })
    assert.equal(completedOf(dir), '1\n')
  })

  it('a second call for the same check changes nothing and says it is already recorded', async () => {
    const dir = stateDir('5\n', '5\n')
    const result = (await call(dir, { cycle: 5 })) as Record<string, unknown>
    assert.equal(result.recorded, false)
    assert.match(String(result.message), /already recorded/)
    assert.equal(completedOf(dir), '5\n')
  })

  it('refuses a cycle that is not the check Mentat sent', async () => {
    const dir = stateDir('9\n', '8\n')
    await assert.rejects(call(dir, { cycle: 10 }), (err: unknown) => err instanceof TaskRefused && /check 9/.test((err as Error).message))
    await assert.rejects(call(dir, { cycle: 7 }), TaskRefused)
    assert.equal(completedOf(dir), '8\n')
  })

  it('refuses when no check is open', async () => {
    const dir = stateDir('4\n', '4\n')
    await assert.rejects(call(dir, { cycle: 6 }), (err: unknown) => err instanceof TaskRefused && /no check is open/i.test((err as Error).message))
    const none = stateDir()
    await assert.rejects(call(none, { cycle: 1 }), TaskRefused)
    assert.equal(fs.existsSync(path.join(none, COMPLETED_FILE)), false)
  })

  it('refuses anything but a positive whole cycle, and any other argument such as a path', async () => {
    const dir = stateDir('3\n', '2\n')
    for (const cycle of [0, -3, 2.5, '3', null, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(call(dir, { cycle }), TaskRefused, String(cycle))
    }
    await assert.rejects(call(dir, {}), TaskRefused)
    await assert.rejects(call(dir, { cycle: 3, completed_path: path.join(dir, 'elsewhere') }), TaskRefused)
    assert.equal(completedOf(dir), '2\n')
    assert.equal(fs.existsSync(path.join(dir, 'elsewhere')), false)
  })

  it('refuses to guess when a counter file is not a number', async () => {
    const dir = stateDir('garbage', '2\n')
    await assert.rejects(call(dir, { cycle: 3 }), (err: unknown) => err instanceof TaskRefused && /requested/.test((err as Error).message))
    assert.equal(completedOf(dir), '2\n')
  })

  it('refuses a session other than the one Mentat sent the check to (review round 1)', async () => {
    const dir = stateDir('12\n', '11\n')
    await assert.rejects(call(dir, { cycle: 12 }, 'term_other', 'tab2:leaf2'), (err: unknown) => err instanceof TaskRefused && /sent to another session/.test((err as Error).message))
    await assert.rejects(call(dir, { cycle: 12 }, '', ''), TaskRefused, 'a session outside an Orca terminal')
    assert.equal(completedOf(dir), '11\n')
  })

  it('refuses when Mentat has no record of the session for the open check', async () => {
    const dir = stateDir('12\n', '11\n')
    writeCheckRecipient(dir, 11, { handle: SUPERVISOR, pane: PANE })
    await assert.rejects(call(dir, { cycle: 12 }), TaskRefused, 'a record of another check')
    fs.rmSync(path.join(dir, CHECK_RECIPIENT_FILE))
    await assert.rejects(call(dir, { cycle: 12 }), TaskRefused, 'no record')
    fs.writeFileSync(path.join(dir, CHECK_RECIPIENT_FILE), 'not json')
    await assert.rejects(call(dir, { cycle: 12 }), TaskRefused, 'an unreadable record')
    assert.equal(completedOf(dir), '11\n')
  })

  it('accepts the same pane under a new handle: Orca renames a terminal at a restart, a server keeps its first handle (review round 2)', async () => {
    const dir = stateDir('12\n', '11\n')
    writeCheckRecipient(dir, 12, { handle: 'term_new', pane: PANE })
    await call(dir, { cycle: 12 }, 'term_old', PANE)
    assert.equal(completedOf(dir), '12\n')
  })

  it('refuses while another live process holds the counter lock, however old its claim (review rounds 2 and 3)', async () => {
    const dir = stateDir('12\n', '11\n')
    const held = tryLock(path.join(dir, 'completed.lock'))
    assert.ok(held)
    // Older than any age-based takeover would allow, and younger than the machine (lock-file.ts clears claims from before a boot).
    const old = new Date(Date.now() - 30_000)
    for (const name of fs.readdirSync(dir).filter((n) => n.startsWith('completed.lock'))) fs.utimesSync(path.join(dir, name), old, old)
    await assert.rejects(call(dir, { cycle: 12 }), (err: unknown) => err instanceof TaskRefused && /call again/.test((err as Error).message))
    assert.equal(completedOf(dir), '11\n')
    held.release()
    await call(dir, { cycle: 12 })
    assert.equal(completedOf(dir), '12\n')
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('completed.lock')), [])
  })

  it('refuses the last completed number while a newer check is open (review)', async () => {
    const dir = stateDir('9\n', '8\n')
    await assert.rejects(call(dir, { cycle: 8 }), (err: unknown) => err instanceof TaskRefused && /Mentat sent check 9/.test((err as Error).message))
  })

  it('records a check the supervisor finished before Mentat wrote the counter: the recipient is written before delivery (review)', async () => {
    const dir = stateDir('12\n', '12\n')
    writeCheckRecipient(dir, 13, { handle: SUPERVISOR, pane: PANE })
    await call(dir, { cycle: 13 })
    assert.equal(completedOf(dir), '13\n')
  })

  it('never blocks on a FIFO in place of a counter or the recipient record (review)', { skip: process.platform === 'win32' }, async () => {
    const dir = stateDir('12\n', '11\n')
    fs.rmSync(path.join(dir, CHECK_RECIPIENT_FILE))
    execFileSync('mkfifo', [path.join(dir, CHECK_RECIPIENT_FILE)])
    await assert.rejects(call(dir, { cycle: 12 }), TaskRefused)
    fs.rmSync(path.join(dir, REQUESTED_FILE))
    execFileSync('mkfifo', [path.join(dir, REQUESTED_FILE)])
    await assert.rejects(call(dir, { cycle: 12 }), TaskRefused)
    assert.equal(completedOf(dir), '11\n')
  })

  it('refuses another tool name', async () => {
    const group = createCheckTools({ stateDir: stateDir('1\n'), session: () => ({ handle: SUPERVISOR, pane: PANE }) })
    await assert.rejects(group.call('check_other', { cycle: 1 }), TaskRefused)
  })
})
