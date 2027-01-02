/**
 * The driver's news in `driver/news.jsonl`: the copy the supervisor reads at every mail check. Shapes are from the
 * journal: a session Orca no longer lists whose work is unfinished is `session-lost`, escalated.
 */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { NEWS_FILE, appendNews, newsEntries } from './driver-news-file'
import { runDriverPass } from './driver-runner'
import type { PluginSettings } from './protocol'
import { FakeWorld, HOUR, MINUTE, actSettings, passDeps, session, tree } from './fixtures/driver-fakes'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const base = { at: 5, host: 'local', session: 'local:s1', label: 'proj / s1', rule: 'session-lost', step: 'open a new session' }

describe('newsEntries', () => {
  it('makes one entry for each cause, with the step', () => {
    const entries = newsEntries({ ...base, causes: ['one', 'two'] })
    assert.deepEqual(entries.map((e) => e.text), ['one', 'two'])
    assert.equal(entries[0].step, 'open a new session')
    assert.equal(entries[0].session, 'local:s1')
  })
  it('puts text of a session on one line, cut and without secrets', () => {
    const [entry] = newsEntries({ ...base, causes: [`line one\nline two ${'x'.repeat(900)} token=ghp_${'a'.repeat(36)}`], step: null })
    assert.ok(!entry.text.includes('\n'))
    assert.ok(entry.text.length <= 400)
    assert.ok(!entry.text.includes('ghp_'))
    assert.equal(entry.step, '')
  })
})

describe('appendNews', () => {
  it('appends one JSON object a line and keeps what was there', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    appendNews(dir, newsEntries({ ...base, causes: ['a'] }))
    appendNews(dir, newsEntries({ ...base, at: 6, causes: ['b', 'c'] }))
    const lines = fs.readFileSync(path.join(dir, NEWS_FILE), 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l))
    assert.deepEqual(lines.map((l) => l.text), ['a', 'b', 'c'])
  })
  it('moves a full file aside, so the newest lines are always in the current one', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    appendNews(dir, newsEntries({ ...base, causes: ['old'] }))
    appendNews(dir, newsEntries({ ...base, causes: ['new'] }), 10)
    assert.match(fs.readFileSync(path.join(dir, `${NEWS_FILE}.1`), 'utf8'), /old/)
    assert.match(fs.readFileSync(path.join(dir, NEWS_FILE), 'utf8'), /new/)
  })
  it('writes nothing for no entries', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    appendNews(dir, [])
    assert.equal(fs.existsSync(path.join(dir, NEWS_FILE)), false)
  })
})

/** A session that was judged once and is gone since. */
async function gone(over: Partial<PluginSettings> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
  dirs.push(dir)
  const world = new FakeWorld()
  world.add([session('s1'), tree({ dirty: 1 })])
  const deps = passDeps(world, dir, { settings: actSettings(over) })
  await runDriverPass(deps)
  world.sessions = []
  const pass = async (wait: number) => {
    world.now += wait
    return runDriverPass(deps)
  }
  return { world, pass, file: path.join(deps.paths.dir, NEWS_FILE), dir: deps.paths.dir }
}
const read = (file: string): Array<Record<string, unknown>> =>
  fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l)) : []

describe('the news file in a pass', () => {
  it('gets an escalation once, with the session and the reason, whether or not mail goes out', async () => {
    const { world, pass, file } = await gone()
    world.noSender = 'there is no supervisor session'
    await pass(2 * HOUR)
    for (let i = 0; i < 3; i++) await pass(10 * MINUTE)
    const lines = read(file)
    assert.equal(lines.length, 1)
    assert.equal(lines[0].session, 'local:s1')
    assert.match(String(lines[0].text), /cannot be reached|no longer lists/i)
    assert.equal(typeof lines[0].at, 'number')
    assert.equal(world.mails.length, 0)
  })
  it('gets nothing for a session the driver only observes', async () => {
    const { pass, file } = await gone({ driverMode: 'observe' })
    await pass(2 * HOUR)
    assert.deepEqual(read(file), [])
  })
  it('does not stop the pass when the file cannot be written', async () => {
    const { world, pass, dir } = await gone()
    fs.mkdirSync(path.join(dir, NEWS_FILE))
    const { errors } = await pass(2 * HOUR)
    assert.ok(errors.some((e) => /the news file/.test(e)))
    assert.equal(world.mails.length, 1)
  })
})
