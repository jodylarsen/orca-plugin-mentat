/**
 * The driver's news in `driver/news.jsonl`: the copy the supervisor reads at every mail check. Shapes are from the
 * journal: a session Orca no longer lists whose work is unfinished is `session-lost`, escalated.
 */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { NEWS_FILE, NEWS_KEEP_ARCHIVES, NEWS_KEEP_LINES, appendNews, appendNewsWithBacklog, newsEntries } from './driver-news-file'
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
  it('puts text of a session on one line and cuts it', () => {
    const [entry] = newsEntries({ ...base, causes: [`line one\nline two ${'x'.repeat(900)}`], step: null })
    assert.ok(!entry.text.includes('\n'))
    assert.ok(entry.text.length <= 400)
    assert.equal(entry.step, '')
  })
  it('scrubs a secret that is within the cut, and keeps the text around it', () => {
    const [entry] = newsEntries({ ...base, causes: [`push failed, token=ghp_${'a'.repeat(36)} was refused`], step: null })
    assert.ok(!entry.text.includes('ghp_'))
    assert.match(entry.text, /push failed/)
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
  const names = (dir: string): string[] => fs.readdirSync(dir).sort()
  const lines = (file: string): string[] => fs.readFileSync(file, 'utf8').trimEnd().split('\n')
  it('moves a full file to an archive and carries its last lines into the new one', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    const many = Array.from({ length: NEWS_KEEP_LINES + 50 }, (_, i) => `n${i}`)
    for (const text of many) appendNews(dir, newsEntries({ ...base, causes: [text] }))
    appendNews(dir, newsEntries({ ...base, causes: ['new'] }), 10, 1000)
    const archive = names(dir).find((n) => /^news\.jsonl\.\d+$/.test(n))!
    assert.equal(lines(path.join(dir, archive)).length, many.length)
    const current = lines(path.join(dir, NEWS_FILE)).map((l) => JSON.parse(l).text)
    assert.equal(current.length, NEWS_KEEP_LINES + 1)
    assert.equal(current.at(-1), 'new')
    assert.equal(current.at(-2), 'n249')
  })
  it('never loses the first entries at a second rotation', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    appendNews(dir, newsEntries({ ...base, causes: ['first'] }))
    appendNews(dir, newsEntries({ ...base, causes: ['second'] }), 10, 1000)
    appendNews(dir, newsEntries({ ...base, causes: ['third'] }), 10, 2000)
    const all = names(dir).filter((n) => n.startsWith(NEWS_FILE)).map((n) => fs.readFileSync(path.join(dir, n), 'utf8')).join('')
    for (const text of ['first', 'second', 'third']) assert.match(all, new RegExp(text))
    assert.match(fs.readFileSync(path.join(dir, NEWS_FILE), 'utf8'), /first/, 'the tail of the old file is in the current one')
  })
  it('keeps only the newest archives', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    appendNews(dir, newsEntries({ ...base, causes: ['x'] }))
    for (let i = 1; i <= NEWS_KEEP_ARCHIVES + 3; i++) appendNews(dir, newsEntries({ ...base, causes: [`r${i}`] }), 10, i * 1000)
    assert.equal(names(dir).filter((n) => /^news\.jsonl\.\d+$/.test(n)).length, NEWS_KEEP_ARCHIVES)
  })
  it('leaves the file as it was when the new one cannot be written', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    appendNews(dir, newsEntries({ ...base, causes: ['kept'] }))
    fs.mkdirSync(path.join(dir, `${NEWS_FILE}.next`))
    assert.throws(() => appendNews(dir, newsEntries({ ...base, causes: ['lost?'] }), 10, 1000))
    assert.match(fs.readFileSync(path.join(dir, NEWS_FILE), 'utf8'), /kept/)
  })
  it('starts a new line after a fragment that a cut-short write left', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    fs.writeFileSync(path.join(dir, NEWS_FILE), '{"at":5,"host":"lo')
    appendNews(dir, newsEntries({ ...base, causes: ['whole'] }))
    const last = lines(path.join(dir, NEWS_FILE)).at(-1)!
    assert.equal(JSON.parse(last).text, 'whole')
  })
  it('tries what could not be written again at the next write', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    const owner = {}
    fs.mkdirSync(path.join(dir, NEWS_FILE))
    assert.throws(() => appendNewsWithBacklog(owner, dir, newsEntries({ ...base, causes: ['a'] })))
    fs.rmSync(path.join(dir, NEWS_FILE), { recursive: true })
    appendNewsWithBacklog(owner, dir, newsEntries({ ...base, causes: ['b'] }))
    assert.deepEqual(lines(path.join(dir, NEWS_FILE)).map((l) => JSON.parse(l).text), ['a', 'b'])
    appendNewsWithBacklog(owner, dir, newsEntries({ ...base, causes: ['c'] }))
    assert.deepEqual(lines(path.join(dir, NEWS_FILE)).map((l) => JSON.parse(l).text), ['a', 'b', 'c'])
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
  it('does not stop the pass when the file cannot be written, and writes the news once it can', async () => {
    const { world, pass, dir, file } = await gone()
    fs.mkdirSync(path.join(dir, NEWS_FILE))
    const { errors } = await pass(2 * HOUR)
    assert.ok(errors.some((e) => /the news file/.test(e)))
    assert.equal(world.mails.length, 1)
    fs.rmSync(path.join(dir, NEWS_FILE), { recursive: true })
    await pass(MINUTE)
    assert.equal(read(file).length, 1)
  })
})
