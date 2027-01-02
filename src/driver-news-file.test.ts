/**
 * The driver's news in `driver/news.jsonl`: the copy the supervisor reads at every mail check. Shapes are from the
 * journal: a session Orca no longer lists whose work is unfinished is `session-lost`, escalated.
 */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { NEWS_FILE, BACKLOG_KEPT, NEWS_KEEP_ARCHIVES, NEWS_KEEP_LINES, appendLines, appendNews, appendNewsWithBacklog, newsEntries } from './driver-news-file'
import { runDriverPass } from './driver-runner'
import type { PluginSettings } from './protocol'
import { FakeWorld, HOUR, MINUTE, actSettings, session, tree } from './fixtures/driver-fakes-world'
import { passDeps } from './fixtures/driver-fakes-pass'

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
    fs.mkdirSync(path.join(dir, `${NEWS_FILE}.${String(1000).padStart(15, '0')}`))
    assert.throws(() => appendNews(dir, newsEntries({ ...base, causes: ['lost?'] }), 10, 1000, () => []))
    assert.match(fs.readFileSync(path.join(dir, NEWS_FILE), 'utf8'), /kept/)
  })
  it('leaves no archive behind when rotation fails, however often it is tried', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    appendNews(dir, newsEntries({ ...base, causes: ['kept'] }))
    for (let i = 1; i <= 4; i++) fs.mkdirSync(path.join(dir, `${NEWS_FILE}.${String(i * 1000).padStart(15, '0')}`))
    const before = names(dir)
    for (let i = 1; i <= 4; i++) assert.throws(() => appendNews(dir, newsEntries({ ...base, causes: ['x'] }), 10, i * 1000, () => []))
    assert.deepEqual(names(dir), before)
  })
  it('counts the news as written once the file is in place, and reports an archive that could not be removed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    appendNews(dir, newsEntries({ ...base, causes: ['first'] }))
    fs.mkdirSync(path.join(dir, `${NEWS_FILE}.000000000000001`))
    fs.writeFileSync(path.join(dir, `${NEWS_FILE}.000000000000001`, 'x'), 'x')
    for (let i = 2; i <= NEWS_KEEP_ARCHIVES + 1; i++) fs.writeFileSync(path.join(dir, `${NEWS_FILE}.${String(i).padStart(15, '0')}`), '')
    const owner = {}
    const result = appendNewsWithBacklog(owner, dir, newsEntries({ ...base, causes: ['second'] }), 10)
    assert.match(result.warning ?? '', /could not be removed/)
    assert.match(fs.readFileSync(path.join(dir, NEWS_FILE), 'utf8'), /second/)
    appendNewsWithBacklog(owner, dir, [])
    assert.equal(fs.readFileSync(path.join(dir, NEWS_FILE), 'utf8').match(/second/g)?.length, 1, 'not written twice')
  })
  it('cuts a write that failed part way back, so no entry is half there or written twice', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    appendNews(dir, newsEntries({ ...base, causes: ['before'] }))
    const file = path.join(dir, NEWS_FILE)
    assert.throws(
      () =>
        appendLines(file, 'a\nb\n', (fd, data) => {
          fs.writeSync(fd, data.subarray(0, 3))
          throw new Error('ENOSPC')
        }),
      /ENOSPC/
    )
    assert.deepEqual(lines(file).map((l) => JSON.parse(l).text), ['before'])
  })
  it('writes on after a short write, and cuts back a write that stops making progress', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    const file = path.join(dir, NEWS_FILE)
    appendLines(file, 'one\ntwo\n', (fd, data, offset) => fs.writeSync(fd, data, offset, Math.min(3, data.length - offset)))
    assert.equal(fs.readFileSync(file, 'utf8'), 'one\ntwo\n')
    let calls = 0
    assert.throws(() => appendLines(file, 'three\n', (fd, data, offset) => (calls++ === 0 ? fs.writeSync(fd, data, offset, 2) : 0)), /took no more bytes/)
    assert.equal(fs.readFileSync(file, 'utf8'), 'one\ntwo\n')
  })
  it('gives entries of one millisecond different times, so a checkpoint on the time splits none', () => {
    const made = newsEntries({ ...base, at: 5, causes: ['a', 'b', 'c'] })
    assert.ok(made[0].at < made[1].at && made[1].at < made[2].at)
  })
  it('puts new entries after the newest one in the file, after a restart or a clock set back', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    appendNews(dir, [{ at: 1_000_000, host: 'local', session: 's', label: 'l', rule: 'r', text: 'old', step: '' }])
    appendNews(dir, [{ at: 500, host: 'local', session: 's', label: 'l', rule: 'r', text: 'new', step: '' }, { at: 500, host: 'local', session: 's', label: 'l', rule: 'r', text: 'newer', step: '' }])
    const ats = lines(path.join(dir, NEWS_FILE)).map((l) => JSON.parse(l).at)
    assert.deepEqual(ats, [1_000_000, 1_000_001, 1_000_002])
  })
  it('writes the dropped marker after the entries that waited, which keep their times', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    const owner = {}
    fs.mkdirSync(path.join(dir, NEWS_FILE))
    const many = Array.from({ length: BACKLOG_KEPT + 1 }, (_, i) => newsEntries({ ...base, at: 1000 + i * 10, causes: [`n${i}`] })[0])
    assert.throws(() => appendNewsWithBacklog(owner, dir, many))
    fs.rmSync(path.join(dir, NEWS_FILE), { recursive: true })
    appendNewsWithBacklog(owner, dir, [])
    const written = lines(path.join(dir, NEWS_FILE)).map((l) => JSON.parse(l))
    assert.equal(written.length, BACKLOG_KEPT + 1)
    assert.equal(written[0].at, many[1].at, 'the times of the entries that waited are kept')
    const marker = written.at(-1)
    assert.equal(marker.rule, 'news-file')
    assert.match(marker.text, /^1 news lines could not be written/)
    assert.ok(marker.at > written.at(-2).at)
  })
  it('finds the greatest time in a file that is not in order', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    const e = (at: number, text: string) => ({ at, host: 'local', session: 's', label: 'l', rule: 'r', text, step: '' })
    fs.writeFileSync(path.join(dir, NEWS_FILE), `${JSON.stringify(e(1_000_000, 'a'))}\n${JSON.stringify(e(500, 'b'))}\n`)
    appendNews(dir, [e(600, 'c')])
    assert.equal(lines(path.join(dir, NEWS_FILE)).map((l) => JSON.parse(l).at).at(-1), 1_000_001)
  })
  it('leaves an archive it did not make, and the file as it was, when the name is taken', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    appendNews(dir, newsEntries({ ...base, causes: ['first'] }))
    const name = `${NEWS_FILE}.${String(5000).padStart(15, '0')}`
    fs.writeFileSync(path.join(dir, name), 'theirs')
    // The listing did not show it (another rotation made it meanwhile): the exclusive create refuses the name.
    assert.throws(() => appendNews(dir, newsEntries({ ...base, causes: ['second'] }), 10, 5000, () => []), /EEXIST/)
    assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), 'theirs')
    assert.match(fs.readFileSync(path.join(dir, NEWS_FILE), 'utf8'), /first/)
    assert.deepEqual(names(dir).filter((n) => n.includes('.next')), [])
  })
  it('fails the rotation when the archives cannot be listed, and leaves everything as it was', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    appendNews(dir, newsEntries({ ...base, causes: ['first'] }))
    const before = names(dir)
    assert.throws(() => appendNews(dir, newsEntries({ ...base, causes: ['second'] }), 10, 5000, () => { throw new Error('EACCES') }), /EACCES/)
    assert.deepEqual(names(dir), before)
    assert.ok(!/second/.test(fs.readFileSync(path.join(dir, NEWS_FILE), 'utf8')))
  })
  it('removes the archive and the staging files when the last step fails, and leaves the file as it was', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    appendNews(dir, newsEntries({ ...base, causes: ['first'] }))
    const before = names(dir)
    const beforeText = fs.readFileSync(path.join(dir, NEWS_FILE), 'utf8')
    assert.throws(
      () =>
        appendNews(dir, newsEntries({ ...base, causes: ['second'] }), 10, 7000, undefined, {
          rename: () => {
            throw new Error('EIO')
          },
          link: (from, to) => fs.linkSync(from, to)
        }),
      /EIO/
    )
    assert.deepEqual(names(dir), before)
    assert.equal(fs.readFileSync(path.join(dir, NEWS_FILE), 'utf8'), beforeText)
  })
  const noLinks = (code: string) => ({
    rename: (from: string, to: string) => fs.renameSync(from, to),
    link: () => {
      throw Object.assign(new Error(code), { code })
    }
  })
  it('writes the archive in place where the file system has no hard links', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    appendNews(dir, newsEntries({ ...base, causes: ['first'] }))
    appendNews(dir, newsEntries({ ...base, causes: ['second'] }), 10, 8000, undefined, noLinks('EPERM'))
    const archive = names(dir).find((n) => /^news\.jsonl\.\d{15}$/.test(n))!
    assert.match(fs.readFileSync(path.join(dir, archive), 'utf8'), /first/)
    assert.match(fs.readFileSync(path.join(dir, NEWS_FILE), 'utf8'), /second/)
    assert.deepEqual(names(dir).filter((n) => n.includes('.stage.') || n.includes('.next.')), [])
  })
  it('does not take another failure of the link for a file system without links', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    appendNews(dir, newsEntries({ ...base, causes: ['first'] }))
    const before = names(dir)
    assert.throws(() => appendNews(dir, newsEntries({ ...base, causes: ['second'] }), 10, 8000, undefined, noLinks('EIO')), /EIO/)
    assert.deepEqual(names(dir), before)
  })
  it('removes the archive it made in place when the last step then fails', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    appendNews(dir, newsEntries({ ...base, causes: ['first'] }))
    const before = names(dir)
    const io = { ...noLinks('EPERM'), rename: () => { throw new Error('EIO') } }
    assert.throws(() => appendNews(dir, newsEntries({ ...base, causes: ['second'] }), 10, 8000, undefined, io), /EIO/)
    assert.deepEqual(names(dir), before)
  })
  it('removes staging files that a crash left behind, and only old ones', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    appendNews(dir, newsEntries({ ...base, causes: ['first'] }))
    const old = path.join(dir, `${NEWS_FILE}.next.123.aaaaaaaaaaaa`)
    const fresh = path.join(dir, `${NEWS_FILE}.stage.124.bbbbbbbbbbbb`)
    fs.writeFileSync(old, 'x')
    fs.writeFileSync(fresh, 'x')
    const day = Date.now() / 1000 - 86400
    fs.utimesSync(old, day, day)
    appendNews(dir, newsEntries({ ...base, causes: ['second'] }), 10, Date.now())
    assert.ok(!fs.existsSync(old))
    assert.ok(fs.existsSync(fresh))
  })
  it('never replaces an archive, when two rotations share a time', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    appendNews(dir, newsEntries({ ...base, causes: ['first'] }))
    appendNews(dir, newsEntries({ ...base, causes: ['second'] }), 10, 1000)
    appendNews(dir, newsEntries({ ...base, causes: ['third'] }), 10, 1000)
    const archives = names(dir).filter((n) => /^news\.jsonl\.\d+$/.test(n))
    assert.equal(archives.length, 2)
    assert.match(fs.readFileSync(path.join(dir, archives[0]), 'utf8'), /first/)
  })
  it('bounds the carried tail by bytes, so long lines do not rotate at once', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    const long = Array.from({ length: 300 }, (_, i) => newsEntries({ ...base, causes: [`${i} ${'x'.repeat(380)}`] })[0])
    appendNews(dir, long, 1e9)
    appendNews(dir, newsEntries({ ...base, causes: ['next'] }), 64 * 1024, 2000)
    assert.ok(fs.statSync(path.join(dir, NEWS_FILE)).size <= 64 * 1024 + 2000)
  })
  it('counts the news as written when the archives cannot be listed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    appendNews(dir, newsEntries({ ...base, causes: ['first'] }))
    let calls = 0
    const result = appendNews(dir, newsEntries({ ...base, causes: ['second'] }), 10, 1000, () => {
      if (calls++ < 2) return []
      throw new Error('EIO')
    })
    assert.match(result.warning ?? '', /could not be listed/)
    assert.match(fs.readFileSync(path.join(dir, NEWS_FILE), 'utf8'), /second/)
  })
  it('says how many lines a full backlog dropped, once the file can be written', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-newsfile-'))
    dirs.push(dir)
    const owner = {}
    fs.mkdirSync(path.join(dir, NEWS_FILE))
    const many = Array.from({ length: BACKLOG_KEPT + 3 }, (_, i) => newsEntries({ ...base, at: i, causes: [`n${i}`] })[0])
    assert.throws(() => appendNewsWithBacklog(owner, dir, many))
    fs.rmSync(path.join(dir, NEWS_FILE), { recursive: true })
    appendNewsWithBacklog(owner, dir, [])
    const texts = lines(path.join(dir, NEWS_FILE)).map((l) => JSON.parse(l).text)
    assert.match(texts.at(-1) ?? '', /^3 news lines could not be written/)
    assert.equal(texts.length, BACKLOG_KEPT + 1)
    assert.equal(texts[0], 'n3')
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
