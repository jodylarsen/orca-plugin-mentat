/**
 * Mentat's entries in opencode's configuration file on disk: which file, what is written, what is
 * left alone, and what is told. Real files in a temporary folder through the real settings view;
 * no opencode is started.
 */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { nodeSettingsFiles, type SettingsFiles } from './agent-plugin-allow-rule'
import { jsoncValue, parseJsonc } from './agent-plugin-jsonc'
import { MAX_OPENCODE_BYTES, opencodeByHand, opencodeConfigDir, opencodeOwn, opencodePut, opencodeRecord, opencodeRemove, opencodeWant, type OpencodeIo } from './agent-plugin-opencode'
import { canonicalJson } from './agent-plugin-records'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const ARGS = ['--use-system-ca', '/p/cli.ts', '--config', '/state/pr-review.json']
const WANT = opencodeWant('/state/agent-plugin', { args: ARGS })
const SERVER = { type: 'local', command: ['node', ...ARGS] }
const SKILLS = path.join('/state/agent-plugin', 'mentat', 'skills')
const BY_HAND = 'Add them by hand.'

interface World {
  io: OpencodeIo
  dir: string
  json: string
  jsonc: string
  intents: string[][]
  how: { intent(identity: string[]): string; byHand: string }
}

function world(files: SettingsFiles = nodeSettingsFiles): World {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-opencode-'))
  tempDirs.push(home)
  const dir = path.join(home, '.config', 'opencode')
  const intents: string[][] = []
  return {
    io: { files, place: { env: {}, home } },
    dir,
    json: path.join(dir, 'opencode.json'),
    jsonc: path.join(dir, 'opencode.jsonc'),
    intents,
    how: { intent: (identity) => (intents.push(identity), ''), byHand: BY_HAND }
  }
}

const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}
const valueOf = (file: string): any => {
  const doc = parseJsonc(fs.readFileSync(file, 'utf8'))
  return jsoncValue(doc, doc.root)
}
const none = opencodeOwn(undefined, WANT)
const put = (w: World, want = WANT, identity?: readonly string[]) => opencodePut(w.io, want, opencodeOwn(identity, want), w.how)

describe('opencode: where the configuration is', () => {
  it('is OPENCODE_CONFIG_DIR, else opencode under XDG_CONFIG_HOME, else under .config in the home folder', () => {
    assert.deepEqual(opencodeConfigDir({ env: {}, home: '/home/u' }), { dir: path.join('/home/u', '.config', 'opencode'), problem: '' })
    assert.deepEqual(opencodeConfigDir({ env: { XDG_CONFIG_HOME: '/x' }, home: '/home/u' }), { dir: path.join('/x', 'opencode'), problem: '' })
    assert.deepEqual(opencodeConfigDir({ env: { XDG_CONFIG_HOME: '/x', OPENCODE_CONFIG_DIR: '/o' }, home: '/home/u' }), { dir: '/o', problem: '' })
    assert.equal(opencodeConfigDir({ env: {}, home: 'C:\\Users\\u', pathApi: path.win32 }).dir, 'C:\\Users\\u\\.config\\opencode')
  })

  it('is nowhere when a variable or the home folder is no absolute path', () => {
    assert.match(opencodeConfigDir({ env: { OPENCODE_CONFIG_DIR: 'rel' }, home: '/home/u' }).problem, /OPENCODE_CONFIG_DIR is not an absolute path/)
    assert.match(opencodeConfigDir({ env: { XDG_CONFIG_HOME: 'rel' }, home: '/home/u' }).problem, /XDG_CONFIG_HOME is not an absolute path/)
    assert.notEqual(opencodeConfigDir({ env: {}, home: '' }).problem, '')
    const w = world()
    const lost: OpencodeIo = { ...w.io, place: { env: { OPENCODE_CONFIG_DIR: 'rel' }, home: w.io.place.home } }
    assert.equal(opencodeRecord(lost, none).state, 'unreadable')
    assert.deepEqual([opencodePut(lost, WANT, none, w.how).acted, opencodeRemove(lost, none).acted], [false, false])
  })
})

describe('opencode: what Mentat writes', () => {
  it('is a local server that starts node with the arguments of the review tool, and the skills folder of the copy', () => {
    assert.deepEqual(WANT, { server: SERVER, skills: SKILLS })
    assert.deepEqual(opencodeWant('/state/agent-plugin', null), { server: null, skills: SKILLS })
  })

  it('knows its own by what it put on record and by what it writes today', () => {
    const old = canonicalJson({ type: 'local', command: ['node', '/old'] })
    // What it made is on record for each file by itself, by the file's path.
    const own = opencodeOwn([`s:${old}`, 'k:/old/skills', 'm:/c/opencode.json:mcp', 'm:/c/opencode.jsonc:skills', 'x:else'], WANT)
    assert.deepEqual(own, { servers: [old, canonicalJson(SERVER)], skills: ['/old/skills', SKILLS], made: ['/c/opencode.json:mcp', '/c/opencode.jsonc:skills'], wrote: [old] })
    assert.deepEqual(none, { servers: [canonicalJson(SERVER)], skills: [SKILLS], made: [], wrote: [] })
  })
})

describe('opencode: what is added by hand', () => {
  const snippetOf = (text: string): string => text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)

  it('is shown as a snippet in the nested form, which the installer reads as its own once the arguments are filled in', () => {
    const text = opencodeByHand('/state/agent-plugin', true)
    assert.deepEqual(JSON.parse(snippetOf(text)), { mcp: { servers: { mentat: { type: 'local', command: ['node', '<args>'] } } }, skills: [SKILLS] })
    assert.equal(text.includes('"mcp.servers.mentat"'), false)
    // How it goes into a file that has an "mcp" or "servers" already, and where the arguments are.
    assert.match(text, /add only the member that is missing/)
    assert.equal(text.includes(path.join('/state/agent-plugin', 'mentat', '.mcp.json')), true)
    const w = world()
    write(w.json, snippetOf(text).replace('"<args>"', ARGS.map((arg) => JSON.stringify(arg)).join(', ')))
    const before = fs.readFileSync(w.json, 'utf8')
    assert.equal(opencodeRecord(w.io, none).state, 'present')
    assert.deepEqual([put(w).problem, fs.readFileSync(w.json, 'utf8')], ['', before])
  })

  it('has no server without the review tools', () => {
    const text = opencodeByHand('/state/agent-plugin', false)
    assert.deepEqual(JSON.parse(snippetOf(text)), { skills: [SKILLS] })
    assert.equal(text.includes('<args>'), false)
  })
})

describe('opencode: putting the entries in', () => {
  it('makes opencode.json where there is no configuration, for the owner only, and tells what is its own now', () => {
    const w = world()
    const done = put(w)
    assert.deepEqual([done.problem, done.acted], ['', true])
    assert.deepEqual(valueOf(w.json), { mcp: { servers: { mentat: SERVER } }, skills: [SKILLS] })
    assert.equal(fs.existsSync(w.jsonc), false)
    if (process.platform !== 'win32') assert.equal(fs.statSync(w.json).mode & 0o777, 0o600)
    assert.deepEqual(done.identity, [`s:${canonicalJson(SERVER)}`, `k:${SKILLS}`, `m:${w.json}:mcp`, `m:${w.json}:mcp.servers`, `m:${w.json}:skills`])
    // The intent went on record before the file was written, without what the edit makes.
    assert.deepEqual(w.intents, [[`s:${canonicalJson(SERVER)}`, `k:${SKILLS}`]])
    assert.deepEqual(fs.readdirSync(w.dir), ['opencode.json'])
  })

  it('edits the file that is there, keeps its comments and its mode, and prefers opencode.json', () => {
    const w = world()
    write(w.jsonc, '{\n  // mine\n  "theme": "x",\n}\n')
    fs.chmodSync(w.jsonc, 0o644)
    assert.equal(put(w).problem, '')
    const text = fs.readFileSync(w.jsonc, 'utf8')
    assert.match(text, /\/\/ mine/)
    assert.deepEqual(valueOf(w.jsonc), { theme: 'x', mcp: { servers: { mentat: SERVER } }, skills: [SKILLS] })
    assert.equal(fs.existsSync(w.json), false)
    if (process.platform !== 'win32') assert.equal(fs.statSync(w.jsonc).mode & 0o777, 0o644)
    assert.deepEqual(fs.readdirSync(w.dir), ['opencode.jsonc'])

    const both = world()
    write(both.json, '{}')
    write(both.jsonc, '{}')
    assert.equal(put(both).problem, '')
    assert.deepEqual([valueOf(both.json).skills, valueOf(both.jsonc)], [[SKILLS], {}])
  })

  it('stays in the file that holds its entries, and writes nothing when they are as wanted', () => {
    const w = world()
    write(w.jsonc, '{}')
    const first = put(w)
    write(w.json, '{ "theme": "x" }')
    const before = fs.statSync(w.jsonc).mtimeMs
    const again = put(w, WANT, first.identity)
    assert.deepEqual([again.problem, again.acted], ['', true])
    assert.deepEqual(again.identity, first.identity)
    assert.deepEqual(valueOf(w.json), { theme: 'x' })
    assert.equal(fs.statSync(w.jsonc).mtimeMs, before)
    // Nothing was written, so no intent was needed for the second run.
    assert.equal(w.intents.length, 1)
  })

  it('replaces its own server when the review tool moved, and takes it out without the review tools', () => {
    const w = world()
    write(w.json, '{ "theme": "x" }')
    const first = put(w)
    const moved = opencodeWant('/state/agent-plugin', { args: ['/new/cli.ts'] })
    const second = put(w, moved, first.identity)
    assert.equal(second.problem, '')
    assert.deepEqual(valueOf(w.json).mcp.servers.mentat, { type: 'local', command: ['node', '/new/cli.ts'] })
    // The intent names the old and the new one: either may be in the file when the worker stops.
    assert.deepEqual(w.intents[1].filter((part) => part.startsWith('s:')).length, 2)
    const bare = put(w, opencodeWant('/state/agent-plugin', null), second.identity)
    assert.equal(bare.problem, '')
    assert.deepEqual(valueOf(w.json), { theme: 'x', skills: [SKILLS] })
    assert.deepEqual(bare.identity, [`k:${SKILLS}`, `m:${w.json}:skills`])
  })

  it('refuses beside a server named mentat that is another\'s, in either file, and writes nothing', () => {
    const theirs = '{ "mcp": { "servers": { "mentat": { "type": "local", "command": ["python3"] } } } }'
    for (const where of ['json', 'jsonc'] as const) {
      const w = world()
      write(w.json, '{}')
      write(w[where], theirs)
      const done = put(w)
      assert.match(done.problem, /server named mentat/i)
      assert.match(done.problem, /Add them by hand\./)
      assert.equal(done.problem.includes(w[where]), true)
      assert.deepEqual([done.acted, done.identity, w.intents.length], [false, undefined, 0])
      assert.equal(fs.readFileSync(w[where], 'utf8'), theirs)
    }
  })

  it('refuses a file it cannot read safely, and leaves it', () => {
    const cases: Array<[string, (w: World) => void, RegExp]> = [
      ['not JSON', (w) => write(w.json, '{ "theme": '), /cannot be read as JSON with comments/],
      ['empty', (w) => write(w.json, ''), /cannot be read as JSON with comments/],
      ['too large', (w) => write(w.json, `{ "a": "${'x'.repeat(MAX_OPENCODE_BYTES)}" }`), /too large/],
      ['not UTF-8', (w) => (fs.mkdirSync(w.dir, { recursive: true }), fs.writeFileSync(w.json, Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]))), /not UTF-8/],
      ['a link', (w) => (write(path.join(w.dir, 'real.json'), '{}'), fs.symlinkSync(path.join(w.dir, 'real.json'), w.json)), /a link, a folder/],
      ['a folder', (w) => fs.mkdirSync(w.json, { recursive: true }), /a link, a folder/],
      ['the other file', (w) => (write(w.json, '{}'), write(w.jsonc, '[')), /opencode\.jsonc/]
    ]
    for (const [what, make, why] of cases) {
      const w = world()
      make(w)
      const done = put(w)
      assert.match(done.problem, why, what)
      assert.match(done.problem, /Add them by hand\./, what)
      assert.deepEqual([done.acted, w.intents.length], [false, 0], what)
      assert.equal(opencodeRecord(w.io, none).state, 'unreadable', what)
    }
  })

  it('refuses a file in which another reader would end a comment where Mentat does not, and leaves it', () => {
    // The reviewer's file: for a reader that ends a line comment at a carriage return, the owner has servers under the old key here.
    const hidden = '{\n  // note\r"mcp": {"mentat": {"type": "local", "command": ["mine"]}, "github": {"type": "local", "command": ["gh"]}},\n  "theme": "x"\n}\n'
    for (const text of [hidden, hidden.replace('\r', '\u2028'), hidden.replace('\r', '\u2029'), hidden.replace('\r', '\u0085'), '{\r  "theme": "x"\r}\r']) {
      const w = world()
      write(w.json, text)
      const out = put(w)
      assert.match(out.problem, /cannot be read as JSON with comments/)
      assert.deepEqual([out.acted, w.intents, fs.readFileSync(w.json, 'utf8')], [false, [], text])
      assert.equal(opencodeRecord(w.io, none).state, 'unreadable')
      assert.equal(opencodeRemove(w.io, opencodeOwn([`s:${canonicalJson(SERVER)}`, `k:${SKILLS}`], WANT)).acted, false)
      assert.equal(fs.readFileSync(w.json, 'utf8'), text)
    }
  })

  it('does not write over what another saved between its read and its write', () => {
    let w: World
    const racing: SettingsFiles = {
      ...nodeSettingsFiles,
      replace: (file, data, how) => {
        fs.writeFileSync(file, '{ "theme": "saved meanwhile" }')
        nodeSettingsFiles.replace(file, data, how)
      }
    }
    w = world(racing)
    write(w.json, '{ "theme": "x" }')
    const done = put(w)
    assert.match(done.problem, /opencode\.json/)
    assert.deepEqual([done.acted, done.identity], [false, undefined])
    assert.equal(fs.readFileSync(w.json, 'utf8'), '{ "theme": "saved meanwhile" }')
  })

  it('does not make a file where another made one in the meantime', () => {
    let w: World
    const racing: SettingsFiles = {
      ...nodeSettingsFiles,
      create: (file, data, mode) => {
        write(file, '{ "theme": "made meanwhile" }')
        nodeSettingsFiles.create!(file, data, mode)
      }
    }
    w = world(racing)
    const done = put(w)
    assert.notEqual(done.problem, '')
    assert.deepEqual([done.acted, done.identity], [false, undefined])
    assert.equal(fs.readFileSync(w.json, 'utf8'), '{ "theme": "made meanwhile" }')
  })

  it('refuses, before anything is put on record or written, an edit that would make the file larger than Mentat reads', () => {
    const w = world()
    const head = '{ "theme": "'
    const before = `${head}${'x'.repeat(MAX_OPENCODE_BYTES - head.length - 4 - 10)}" }\n`
    assert.equal(Buffer.byteLength(before), MAX_OPENCODE_BYTES - 10)
    write(w.json, before)
    const done = put(w)
    assert.match(done.problem, /larger than Mentat reads/)
    assert.equal(done.problem.includes(BY_HAND), true)
    assert.deepEqual([done.acted, done.identity, w.intents], [false, undefined, []])
    assert.equal(fs.readFileSync(w.json, 'utf8'), before)
    // The file is still one Mentat reads, and nothing is said of another writer.
    assert.equal(opencodeRecord(w.io, none).state, 'absent')
  })

  it('keeps on record, for a second file that still holds an entry of its own, what makes that entry its own', () => {
    const w = world()
    const old = { type: 'local', command: ['node', '/old/cli.ts'] }
    const both = `{ "mcp": { "servers": { "mentat": ${JSON.stringify(old)} } }, "skills": [${JSON.stringify(SKILLS)}] }`
    write(w.json, both)
    write(w.jsonc, both)
    const was = [`s:${canonicalJson(old)}`, `k:${SKILLS}`, `m:${w.jsonc}:mcp`, `m:${w.jsonc}:mcp.servers`, `m:${w.jsonc}:skills`]
    const done = put(w, WANT, was)
    assert.deepEqual([done.problem, done.acted], ['', true])
    assert.deepEqual([valueOf(w.json).mcp.servers.mentat, valueOf(w.jsonc).mcp.servers.mentat], [SERVER, old])
    assert.deepEqual(done.identity, [`s:${canonicalJson(SERVER)}`, `k:${SKILLS}`, `s:${canonicalJson(old)}`, `m:${w.jsonc}:mcp`, `m:${w.jsonc}:mcp.servers`, `m:${w.jsonc}:skills`])
    // The entry in the second file is Mentat's still: it stops no install, and Remove takes it out with what Mentat made there.
    const again = put(w, WANT, done.identity)
    assert.deepEqual([again.problem, again.identity], ['', done.identity])
    const out = opencodeRemove(w.io, opencodeOwn(done.identity, WANT))
    assert.deepEqual([out.problem, out.note], ['', undefined])
    assert.deepEqual([valueOf(w.json), valueOf(w.jsonc)], [{ mcp: { servers: {} }, skills: [] }, {}])
    // Once no file holds the old entry, it is on record no more.
    assert.deepEqual(put(w, WANT, done.identity).identity, [`s:${canonicalJson(SERVER)}`, `k:${SKILLS}`])
  })

  it('takes its server out of every file for a plugin without the review tools, and does not say all is well while one stays', () => {
    const old = { type: 'local', command: ['node', '/old/cli.ts'] }
    const bare = opencodeWant('/state/agent-plugin', null)
    const make = (second: string): { w: World; identity: string[] } => {
      const w = world()
      write(w.json, `{ "skills": [${JSON.stringify(SKILLS)}] }`)
      write(w.jsonc, second)
      return { w, identity: [`s:${canonicalJson(old)}`, `k:${SKILLS}`, `m:${w.jsonc}:mcp`, `m:${w.jsonc}:mcp.servers`] }
    }
    // The first file has the skills folder and is the one that is edited; the server Mentat wrote is in the second.
    const { w, identity } = make(`{\n  // mine\n  "theme": "x",\n  "mcp": { "servers": { "mentat": ${JSON.stringify(old)} } }\n}\n`)
    const done = put(w, bare, identity)
    assert.deepEqual([done.problem, done.acted], ['', true])
    assert.deepEqual(valueOf(w.jsonc), { theme: 'x' })
    assert.equal(fs.readFileSync(w.jsonc, 'utf8').includes('// mine'), true)
    assert.deepEqual(valueOf(w.json), { skills: [SKILLS] })
    assert.deepEqual(done.identity, [`k:${SKILLS}`])
    assert.deepEqual(w.intents.length, 1)
    // A server that cannot be taken out (the owner's comment is in it): the run says so, and it stays Mentat's on record.
    const held = make(`{ "mcp": { "servers": { "mentat": { "type": "local", /* mine */ "command": ["node", "/old/cli.ts"] } } } }`)
    const before = fs.readFileSync(held.w.jsonc, 'utf8')
    const stuck = put(held.w, bare, held.identity)
    assert.match(stuck.problem, /holds a comment/)
    assert.equal(stuck.problem.includes(held.w.jsonc), true)
    assert.equal(stuck.acted, true)
    assert.equal(fs.readFileSync(held.w.jsonc, 'utf8'), before)
    assert.deepEqual(stuck.identity, [`k:${SKILLS}`, `s:${canonicalJson(old)}`, `m:${held.w.jsonc}:mcp`, `m:${held.w.jsonc}:mcp.servers`])
    // With the review tools the second file is left as it is, as before.
    const both = make(`{ "mcp": { "servers": { "mentat": ${JSON.stringify(old)} } } }`)
    assert.equal(put(both.w, WANT, both.identity).problem, '')
    assert.deepEqual(valueOf(both.w.jsonc).mcp.servers.mentat, old)
  })

  it('writes nothing when the intent cannot be put on record', () => {
    const w = world()
    write(w.json, '{}')
    const done = opencodePut(w.io, WANT, none, { intent: () => 'the record cannot be written', byHand: BY_HAND })
    assert.deepEqual([done.problem, done.acted], ['the record cannot be written', false])
    assert.equal(fs.readFileSync(w.json, 'utf8'), '{}')
  })

  it('says so when what it wrote is not there right afterwards, and keeps both on record', () => {
    let w: World
    const undoing: SettingsFiles = {
      ...nodeSettingsFiles,
      replace: (file, data, how) => {
        nodeSettingsFiles.replace(file, data, how)
        fs.writeFileSync(file, '{ "theme": "saved right after" }')
      }
    }
    w = world(undoing)
    write(w.json, '{}')
    const done = put(w)
    assert.match(done.problem, /changed/)
    assert.equal(done.acted, true)
    assert.deepEqual(done.identity, w.intents[0])
  })
})

describe('opencode: what a start may write', () => {
  const OWN = [`s:${canonicalJson(SERVER)}`, `k:${SKILLS}`]
  const atStart = (w: World, want = WANT, identity: readonly string[] | undefined = OWN, hadTools = true) => opencodePut(w.io, want, opencodeOwn(identity, want), { ...w.how, atStart: { hadTools } })
  const WITH_BOTH = `{ "mcp": { "servers": { "mentat": ${JSON.stringify(SERVER)} } }, "skills": [${JSON.stringify(SKILLS)}] }`
  const MOVED = opencodeWant('/state/agent-plugin', { args: ['/new/cli.ts'] })

  it('writes nothing, and makes no file, when the files it reads for the edit hold nothing of Mentat\'s, whatever was there a moment ago', () => {
    // What another saved since Mentat last looked: an empty object, the owner's settings, no file at all.
    for (const text of ['{}', '{ "theme": "x" }', null]) {
      const w = world()
      if (text !== null) write(w.json, text)
      const done = atStart(w)
      assert.match(done.problem, /opencode 1\.18\.24 and later/, String(text))
      assert.match(done.problem, /Press Install/, String(text))
      assert.deepEqual([done.acted, done.identity, w.intents], [false, undefined, []], String(text))
      assert.deepEqual([fs.existsSync(w.json) ? fs.readFileSync(w.json, 'utf8') : null, fs.existsSync(w.jsonc)], [text, false], String(text))
    }
    // The owner's press writes into the same files.
    const pressed = world()
    write(pressed.json, '{}')
    assert.equal(put(pressed).problem, '')
    assert.deepEqual(valueOf(pressed.json).skills, [SKILLS])
  })

  it('brings entries up to date that are there', () => {
    const w = world()
    write(w.json, WITH_BOTH)
    const done = atStart(w, MOVED)
    assert.deepEqual([done.problem, done.note], ['', undefined])
    assert.deepEqual(valueOf(w.json), { mcp: { servers: { mentat: MOVED.server } }, skills: [SKILLS] })
  })

  it('does not put back the server the owner took out by hand, and says so', () => {
    const w = world()
    const before = `{ "theme": "x", "skills": [${JSON.stringify(SKILLS)}] }`
    write(w.json, before)
    const done = atStart(w, MOVED)
    assert.deepEqual([done.problem, done.acted], ['', true])
    assert.match(done.note ?? '', /server mentat .* by hand.* Press Install/)
    assert.equal(fs.readFileSync(w.json, 'utf8'), before)
    // What was Mentat's server stays on record, so that the next start holds it back again.
    assert.deepEqual(done.identity?.filter((part) => part.startsWith('s:')), [`s:${canonicalJson(SERVER)}`])
    const again = atStart(w, MOVED, done.identity)
    assert.match(again.note ?? '', /server mentat/)
    assert.equal(fs.readFileSync(w.json, 'utf8'), before)
    // Install puts it in.
    assert.equal(put(w, MOVED, done.identity).problem, '')
    assert.deepEqual(valueOf(w.json).mcp.servers.mentat, MOVED.server)
  })

  it('does not put back the skills folder the owner took out by hand, still brings the server up to date, and says so', () => {
    const w = world()
    write(w.json, `{ "mcp": { "servers": { "mentat": ${JSON.stringify(SERVER)} } }, "skills": ["/mine"] }`)
    const done = atStart(w, MOVED)
    assert.deepEqual([done.problem, done.acted], ['', true])
    assert.match(done.note ?? '', /skills folder .* by hand.* Press Install/)
    assert.deepEqual(valueOf(w.json), { mcp: { servers: { mentat: MOVED.server } }, skills: ['/mine'] })
    assert.equal(put(w, MOVED, done.identity).problem, '')
    assert.deepEqual(valueOf(w.json).skills, ['/mine', SKILLS])
  })

  it('adds the server at a start when the plugin had no review tools before', () => {
    const w = world()
    write(w.json, `{ "skills": [${JSON.stringify(SKILLS)}] }`)
    const done = atStart(w, WANT, [`k:${SKILLS}`], false)
    assert.deepEqual([done.problem, done.note], ['', undefined])
    assert.deepEqual(valueOf(w.json).mcp.servers.mentat, SERVER)
    // With a server on record it was there once, whatever else the record says.
    const taken = world()
    write(taken.json, `{ "skills": [${JSON.stringify(SKILLS)}] }`)
    assert.match(atStart(taken, WANT, OWN, false).note ?? '', /server mentat/)
    assert.equal(valueOf(taken.json).mcp, undefined)
  })
})

describe('opencode: whether the plugin is there', () => {
  it('is absent without a file and without entries of its own, also beside another\'s server', () => {
    const w = world()
    assert.deepEqual(opencodeRecord(w.io, none), { state: 'absent', path: w.dir })
    write(w.json, '{ "mcp": { "servers": { "mentat": { "type": "local", "command": ["python3"] } } }, "skills": ["/mine"] }')
    assert.deepEqual(opencodeRecord(w.io, none), { state: 'absent', path: w.dir })
  })

  it('is present with its server or its skills folder, in either file', () => {
    for (const where of ['json', 'jsonc'] as const) {
      const w = world()
      write(w[where], `{ "skills": [${JSON.stringify(SKILLS)}] }`)
      assert.deepEqual(opencodeRecord(w.io, none), { state: 'present', path: w.dir })
      write(w[where], `{ "mcp": { "servers": { "mentat": ${JSON.stringify(SERVER)} } } }`)
      assert.deepEqual(opencodeRecord(w.io, none), { state: 'present', path: w.dir })
    }
  })
})

describe('opencode: taking the entries out', () => {
  it('leaves the file as it was before, and has nothing to do a second time', () => {
    const w = world()
    const before = '{\n  // mine\n  "theme": "x"\n}\n'
    write(w.json, before)
    const first = put(w)
    const done = opencodeRemove(w.io, opencodeOwn(first.identity, WANT))
    assert.deepEqual([done.problem, done.acted, done.note], ['', true, undefined])
    assert.equal(fs.readFileSync(w.json, 'utf8'), before)
    assert.equal(opencodeRecord(w.io, none).state, 'absent')
    const mtime = fs.statSync(w.json).mtimeMs
    assert.deepEqual([opencodeRemove(w.io, none).problem, fs.statSync(w.json).mtimeMs], ['', mtime])
    // Without any file there is nothing to do, and no file is made.
    const empty = world()
    assert.deepEqual([opencodeRemove(empty.io, none).problem, fs.existsSync(empty.dir)], ['', false])
  })

  it('keeps the file it made, as an empty object', () => {
    const w = world()
    const first = put(w)
    assert.equal(opencodeRemove(w.io, opencodeOwn(first.identity, WANT)).problem, '')
    assert.deepEqual(valueOf(w.json), {})
  })

  it('leaves a server named mentat that is another\'s, says where, and takes its own skills folder out', () => {
    const w = world()
    write(w.json, `{ "skills": ["/mine", ${JSON.stringify(SKILLS)}], "mcp": { "servers": { "mentat": { "type": "local", "command": ["python3"] } } } }`)
    const done = opencodeRemove(w.io, none)
    assert.deepEqual([done.problem, done.acted], ['', true])
    assert.match(done.note ?? '', /server named mentat/i)
    assert.equal((done.note ?? '').includes(w.json), true)
    assert.deepEqual([valueOf(w.json).skills, valueOf(w.json).mcp.servers.mentat.command], [['/mine'], ['python3']])
  })

  it('takes its entries out of both files, and never touches the containers of a file that has none of them', () => {
    const w = world()
    write(w.json, `{ "skills": [${JSON.stringify(SKILLS)}] }`)
    write(w.jsonc, '{ "skills": [], "mcp": { "servers": {} } }')
    const done = opencodeRemove(w.io, opencodeOwn([`m:${w.json}:skills`, `m:${w.json}:mcp`, `m:${w.json}:mcp.servers`, `m:${w.jsonc}:skills`, `m:${w.jsonc}:mcp`, `m:${w.jsonc}:mcp.servers`], WANT))
    assert.equal(done.problem, '')
    assert.deepEqual([valueOf(w.json), valueOf(w.jsonc)], [{}, { skills: [], mcp: { servers: {} } }])
  })

  it('leaves an entry that has a key twice inside it: it is another\'s, whatever it reads as', () => {
    const w = world()
    const twice = `{ "mcp": { "servers": { "mentat": { "command": ["python3", "mine.py"], "type": "local", "command": ${JSON.stringify(SERVER.command)} } } }, "skills": [${JSON.stringify(SKILLS)}] }`
    write(w.json, twice)
    const installed = put(w)
    assert.match(installed.problem, /did not write/)
    assert.deepEqual([installed.acted, fs.readFileSync(w.json, 'utf8')], [false, twice])
    const done = opencodeRemove(w.io, none)
    assert.equal(done.problem, '')
    assert.match(done.note ?? '', /server named mentat/i)
    assert.equal(fs.readFileSync(w.json, 'utf8').includes('"command": ["python3", "mine.py"], "type": "local"'), true)
    assert.deepEqual(valueOf(w.json).skills, [])
  })

  it('takes its own server out beside an entry under the old key, leaves that one, and says what it left and why', () => {
    const w = world()
    write(w.json, `{ "mcp": { "mentat": { "type": "local", "command": ["mine"] }, "servers": { "mentat": ${JSON.stringify(SERVER)} } }, "skills": [${JSON.stringify(SKILLS)}] }`)
    const done = opencodeRemove(w.io, none)
    assert.deepEqual([done.problem, done.acted], ['', true])
    assert.deepEqual(valueOf(w.json), { mcp: { mentat: { type: 'local', command: ['mine'] }, servers: {} }, skills: [] })
    assert.match(done.note ?? '', /mcp\.mentat/)
    assert.match(done.note ?? '', /not Mentat's/)
    assert.equal((done.note ?? '').includes(w.json), true)
    assert.equal(opencodeRecord(w.io, none).state, 'absent')
    assert.match(put(w).problem, /did not write/)
  })

  it('takes out of each file only the containers it made in that file', () => {
    const w = world()
    const first = put(w)
    // The owner's own list in the second file, with Mentat's folder in it.
    write(w.jsonc, `{ "skills": [${JSON.stringify(SKILLS)}], "mcp": { "servers": {} } }`)
    const done = opencodeRemove(w.io, opencodeOwn(first.identity, WANT))
    assert.equal(done.problem, '')
    assert.deepEqual([valueOf(w.json), valueOf(w.jsonc)], [{}, { skills: [], mcp: { servers: {} } }])
    // Nor by a mark that names no file, or a file of the same name in another folder.
    const other = world()
    write(other.json, `{ "skills": [${JSON.stringify(SKILLS)}] }`)
    assert.equal(opencodeRemove(other.io, opencodeOwn(['m:skills', 'm:opencode.json:skills', `m:${w.json}:skills`], WANT)).problem, '')
    assert.deepEqual(valueOf(other.json), { skills: [] })
  })

  it('says what it could not take out, and that nothing was changed when nothing was', () => {
    const w = world()
    const held = `{ "mcp": { "servers": { "mentat": { "type": "local", /* keep */ "command": ["node", "--use-system-ca", "/p/cli.ts", "--config", "/state/pr-review.json"] } } } }`
    write(w.json, held)
    const done = opencodeRemove(w.io, none)
    assert.match(done.problem, /holds a comment/)
    assert.equal(done.acted, false)
    assert.equal(fs.readFileSync(w.json, 'utf8'), held)
    const broken = world()
    write(broken.json, '{')
    const not = opencodeRemove(broken.io, none)
    assert.match(not.problem, /cannot be read as JSON with comments/)
    assert.equal(not.acted, false)
  })

  it('never takes for its own a container in a file that held nothing of Mentat\'s when it wrote there', () => {
    // Mentat made the file and its three containers; the owner then replaced it with containers of their own.
    const w = world()
    const first = put(w)
    assert.deepEqual(first.identity?.filter((part) => part.startsWith('m:')), [`m:${w.json}:mcp`, `m:${w.json}:mcp.servers`, `m:${w.json}:skills`])
    const owners = '{ "mcp": {}, "skills": [] }'
    write(w.json, owners)
    const second = put(w, WANT, first.identity)
    assert.equal(second.problem, '')
    // Only what this install made is on record: `servers`, not the owner's `mcp` and `skills`.
    assert.deepEqual(second.identity?.filter((part) => part.startsWith('m:')), [`m:${w.json}:mcp.servers`])
    const out = opencodeRemove(w.io, opencodeOwn(second.identity, WANT))
    assert.equal(out.problem, '')
    // Empty as the owner had them (an edit that puts a member in and takes it out again may leave a line end inside).
    assert.deepEqual(valueOf(w.json), { mcp: {}, skills: [] })
  })

  it('keeps on record, after a Remove that failed in one file, no container of a file it cleared', () => {
    const w = world()
    const first = put(w)
    // The owner copied Mentat's server into the second file and put a comment in it: that one cannot be taken out.
    const copied = `{ "mcp": { "servers": { "mentat": { "type": "local", /* mine */ "command": ${JSON.stringify(SERVER.command)} } } } }`
    write(w.jsonc, copied)
    const out = opencodeRemove(w.io, opencodeOwn(first.identity, WANT))
    assert.match(out.problem, /holds a comment/)
    assert.deepEqual(valueOf(w.json), {})
    assert.deepEqual(out.identity, [`s:${canonicalJson(SERVER)}`, `k:${SKILLS}`])
    // The owner's own containers in the cleared file stay through an Install and a Remove later.
    const owners = '{ "mcp": {}, "skills": [] }'
    write(w.json, owners)
    fs.rmSync(w.jsonc)
    const again = put(w, WANT, out.identity)
    assert.equal(again.problem, '')
    assert.equal(opencodeRemove(w.io, opencodeOwn(again.identity, WANT)).problem, '')
    // Empty as the owner had them (an edit that puts a member in and takes it out again may leave a line end inside).
    assert.deepEqual(valueOf(w.json), { mcp: {}, skills: [] })
    // A Remove that went well has nothing to keep.
    assert.equal(opencodeRemove(w.io, opencodeOwn(first.identity, WANT)).identity, undefined)
  })

  it('does not write over what another saved between its read and its write', () => {
    let w: World
    const racing: SettingsFiles = {
      ...nodeSettingsFiles,
      replace: (file, data, how) => {
        fs.writeFileSync(file, `{ "theme": "saved meanwhile", "skills": [${JSON.stringify(SKILLS)}] }`)
        nodeSettingsFiles.replace(file, data, how)
      }
    }
    w = world(racing)
    write(w.json, `{ "skills": [${JSON.stringify(SKILLS)}] }`)
    const done = opencodeRemove(w.io, none)
    assert.notEqual(done.problem, '')
    assert.equal(valueOf(w.json).theme, 'saved meanwhile')
  })
})
