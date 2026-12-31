/**
 * The edits of opencode's configuration file: Mentat's own two entries put in and taken out with
 * every other byte kept, each result proved before it is given, and everything else refused.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { jsoncValue, parseJsonc } from './agent-plugin-jsonc'
import { insertMember, renderValue } from './agent-plugin-jsonc-edit'
import { canonicalJson } from './agent-plugin-records'
import { NOT_MENTATS_SERVER, opencodeEntries, withMentat, withoutMentat, type OpencodeEdit, type OpencodeOwn, type OpencodeWant } from './agent-plugin-opencode-edit'

const SKILLS = '/state/agent-plugin/mentat/skills'
const SERVER = { type: 'local', command: ['node', '--use-system-ca', '/p/cli.ts', '--config', '/state/pr-review.json'] }
const WANT: OpencodeWant = { server: SERVER, skills: SKILLS }
const NONE: OpencodeOwn = { servers: [], skills: [], made: [] }
const valueOf = (text: string): any => {
  const doc = parseJsonc(text)
  return jsoncValue(doc, doc.root)
}
const comments = (text: string): string[] => parseJsonc(text).comments.map((c) => text.slice(c.start, c.end))
const good = (edit: OpencodeEdit): { text: string; changed: boolean; made: string[]; leftServer?: true } => {
  assert.equal(edit.problem, undefined)
  return edit as { text: string; changed: boolean; made: string[]; leftServer?: true }
}
const ownAfter = (made: string[]): OpencodeOwn => ({ servers: [canonicalJson(SERVER)], skills: [SKILLS], made })
/** Every line of a file of several lines is still there, in order: its text without blanks and commas, and without the brackets it ends with. A file on one line is changed inside that line. */
const keepsLines = (before: string, after: string): void => {
  if (!before.trimEnd().includes('\n')) return
  const bare = (text: string): string => text.replace(/[ \t\r\n,]/g, '')
  const whole = bare(after)
  let at = 0
  for (const line of before.split('\n').map((one) => bare(one).replace(/[{}[\],]*$/, '')).filter(Boolean)) {
    const found = whole.indexOf(line, at)
    assert.notEqual(found, -1, `lost: ${line}`)
    at = found + line.length
  }
}

const FILES: Array<[string, string]> = [
  ['an empty object', '{}'],
  ['an empty object over lines', '{\n}\n'],
  ['one line', '{"theme":"x","autoupdate":true}'],
  ['comments and a trailing comma', '{\n  // my comment\n  "$schema": "https://opencode.ai/config.json",\n  "theme": "x", /* trailing */\n}\n'],
  ['a comment behind the last value', '{\n  "theme": "x" // why\n}\n'],
  ['tabs and Windows line ends', '{\r\n\t"theme": "x",\r\n\t"model": "a/b"\r\n}\r\n'],
  ['other servers', '{\n  "mcp": {\n    "timeout": { "startup": 5 },\n    "servers": {\n      // the owner\'s\n      "github": { "type": "local", "command": ["gh-mcp"] }\n    }\n  }\n}\n'],
  ['an empty servers object and skills of the owner', '{\n  "skills": ["/mine/skills", "https://example.com/.well-known/skills/"],\n  "mcp": { "servers": {} }\n}\n'],
  ['a byte order mark', '\uFEFF{\n  "theme": "x"\n}\n'],
  ['mcp without servers', '{ "mcp": { "timeout": { "startup": 5 } }, "skills": [] }']
]

describe('opencode: putting Mentat\'s entries in', () => {
  it('adds the server and the skills folder to any file it can read, keeps every other byte, and is proved', () => {
    for (const [what, before] of FILES) {
      const edit = good(withMentat(before, WANT, NONE))
      const was = valueOf(before)
      const now = valueOf(edit.text)
      assert.equal(edit.changed, true, what)
      assert.deepEqual(now.mcp.servers.mentat, SERVER, what)
      assert.deepEqual(now.skills, [...(was.skills ?? []), SKILLS], what)
      // Nothing else of the settings changed.
      const rest = structuredClone(now)
      delete rest.mcp.servers.mentat
      rest.skills = rest.skills.filter((one: string) => one !== SKILLS)
      const expected = structuredClone(was)
      expected.mcp = { ...(expected.mcp ?? {}), servers: { ...(expected.mcp?.servers ?? {}) } }
      expected.skills = expected.skills ?? []
      assert.equal(canonicalJson(rest), canonicalJson(expected), what)
      assert.deepEqual(comments(edit.text), comments(before), what)
      keepsLines(before, edit.text)
      assert.equal(edit.text.includes('\r\n'), before.includes('\r\n'), what)
      assert.equal(edit.text.startsWith('\uFEFF'), before.startsWith('\uFEFF'), what)
      // What it made is told, so that Remove takes exactly that out again.
      assert.deepEqual(edit.made, [...(was.mcp ? [] : ['mcp']), ...(was.mcp?.servers ? [] : ['mcp.servers']), ...(was.skills ? [] : ['skills'])], what)
      // The same again changes nothing.
      const again = good(withMentat(edit.text, WANT, ownAfter(edit.made)))
      assert.deepEqual([again.changed, again.text === edit.text], [false, true], what)
    }
  })

  it('leaves strict JSON strict', () => {
    for (const before of ['{}', '{"theme":"x"}', '{\n  "theme": "x",\n  "mcp": { "servers": { "a": { "type": "local", "command": ["a"] } } }\n}\n']) {
      const edit = good(withMentat(before, WANT, NONE))
      assert.doesNotThrow(() => JSON.parse(edit.text), before)
      assert.doesNotThrow(() => JSON.parse(good(withoutMentat(edit.text, ownAfter(edit.made))).text), before)
    }
  })

  it('replaces its own server in place, and a skills folder of its own that moved', () => {
    const old = { type: 'local', command: ['node', '/old/cli.ts'] }
    const before = `{\n  "skills": ["/mine", "/old/agent-plugin/mentat/skills"],\n  "mcp": { "servers": { "mentat": ${JSON.stringify(old)}, "github": { "type": "local", "command": ["gh"] } } } // end\n}\n`
    const own: OpencodeOwn = { servers: [canonicalJson(old)], skills: ['/old/agent-plugin/mentat/skills'], made: [] }
    const edit = good(withMentat(before, WANT, own))
    const now = valueOf(edit.text)
    assert.deepEqual([now.mcp.servers.mentat, now.mcp.servers.github, now.skills], [SERVER, { type: 'local', command: ['gh'] }, ['/mine', SKILLS]])
    assert.deepEqual(comments(edit.text), ['// end'])
    assert.deepEqual(edit.made, [])
    // Without the review tools its own server goes, and the skills stay.
    const bare = good(withMentat(edit.text, { server: null, skills: SKILLS }, ownAfter([])))
    assert.deepEqual([valueOf(bare.text).mcp.servers, valueOf(bare.text).skills], [{ github: { type: 'local', command: ['gh'] } }, ['/mine', SKILLS]])
  })

  it('never changes a server named mentat that is not what Mentat wrote, under either key', () => {
    const theirs = '{ "mcp": { "servers": { "mentat": { "type": "local", "command": ["python3", "mine.py"] } } } }'
    const edited = `{ "mcp": { "servers": { "mentat": ${JSON.stringify({ ...SERVER, disabled: true })} } } }`
    const oldKey = '{ "mcp": { "mentat": { "type": "local", "command": ["node"] } } }'
    for (const before of [theirs, edited, oldKey]) {
      for (const own of [NONE, ownAfter([])]) {
        const edit = withMentat(before, WANT, own)
        assert.match(edit.problem ?? '', /a server named mentat is there that Mentat did not write/, before)
      }
    }
    // Also without the review tools: what is another's is not taken out.
    assert.match(withMentat(theirs, { server: null, skills: SKILLS }, NONE).problem ?? '', /did not write/)
  })

  it('refuses a layout it cannot edit safely, and says which', () => {
    const cases: Array<[string, RegExp]> = [
      ['[]', /is not an object/],
      ['{ "mcp": [] }', /"mcp" is not an object/],
      ['{ "mcp": { "servers": [] } }', /"mcp\.servers" is not an object/],
      ['{ "skills": { "paths": ["/mine"] } }', /"skills" is not a list/],
      ['{ "skills": "/mine" }', /"skills" is not a list/],
      ['{ "skills": ["/mine", 5] }', /"skills" holds something that is no text/],
      ['{ "mcp": {}, "mcp": {} }', /"mcp" is there twice/],
      ['{ "skills": [], "theme": 1, "skills": [] }', /"skills" is there twice/],
      ['{ "mcp": { "servers": {}, "servers": {} } }', /"servers" is there twice/],
      ['{ "theme": ', /cannot be read as JSON with comments/],
      ['{\u00A0"theme": 1 }', /cannot be read as JSON with comments/]
    ]
    for (const [before, why] of cases) {
      assert.match(withMentat(before, WANT, NONE).problem ?? '', why, before)
      assert.match(withoutMentat(before, ownAfter([])).problem ?? '', why, before)
    }
  })

  it('refuses a list that holds its own skills folder more often than any install leaves it, and reads the file no more often for it', () => {
    const many = `{ "skills": [${Array.from({ length: 40 }, () => JSON.stringify(SKILLS)).join(', ')}] }`
    assert.match(withoutMentat(many, ownAfter([])).problem ?? '', /more than 8 times/)
    // An older folder of its own that often is refused the same way when the new one takes its place.
    assert.match(withMentat(many, { server: null, skills: '/new/skills' }, { servers: [], skills: [SKILLS], made: [] }).problem ?? '', /more than 8 times/)
    const few = `{ "skills": [${Array.from({ length: 3 }, () => JSON.stringify(SKILLS)).join(', ')}, "/mine"] }`
    assert.deepEqual(valueOf(good(withoutMentat(few, ownAfter([]))).text), { skills: ['/mine'] })
  })

  it('counts the folder it wants among its own, with one limit for Install and Remove, and leaves it in the list once', () => {
    const copies = (count: number): string => `{ "skills": [${Array.from({ length: count }, () => JSON.stringify(SKILLS)).join(', ')}] }`
    // Nine of the folder of today: what Remove refuses, Install refuses too, and says the same.
    assert.match(withoutMentat(copies(9), ownAfter([])).problem ?? '', /more than 8 times/)
    assert.match(withMentat(copies(9), WANT, NONE).problem ?? '', /more than 8 times/)
    assert.match(withMentat(`{ "skills": ["/old", ${copies(8).slice(13, -3)}] }`, WANT, { servers: [], skills: ['/old'], made: [] }).problem ?? '', /more than 8 times/)
    // Eight: Install leaves one, and Remove takes that one out.
    const settled = good(withMentat(copies(8), { server: null, skills: SKILLS }, NONE))
    assert.deepEqual(valueOf(settled.text), { skills: [SKILLS] })
    assert.deepEqual(valueOf(good(withoutMentat(settled.text, ownAfter([]))).text), { skills: [] })
    // The one that stays is the first of the wanted folder, else the first of its own, in its place.
    const own: OpencodeOwn = { servers: [], skills: ['/old'], made: [] }
    const want: OpencodeWant = { server: null, skills: SKILLS }
    const mixed = `{ "skills": ["/a", "/old", ${JSON.stringify(SKILLS)}, "/b", "/old", ${JSON.stringify(SKILLS)}] }`
    assert.deepEqual(valueOf(good(withMentat(mixed, want, own)).text), { skills: ['/a', SKILLS, '/b'] })
    assert.deepEqual(valueOf(good(withMentat('{ "skills": ["/a", "/old", "/b", "/old"] }', want, own)).text), { skills: ['/a', SKILLS, '/b'] })
    const once = `{ "skills": ["/a", ${JSON.stringify(SKILLS)}] }`
    assert.equal(good(withMentat(once, want, own)).changed, false)
  })

  it('refuses to replace or take out an entry of its own that holds a comment', () => {
    const before = `{ "mcp": { "servers": { "mentat": { "type": "local", /* keep */ "command": ["node", "/old/cli.ts"] } } } }`
    const own: OpencodeOwn = { servers: [canonicalJson({ type: 'local', command: ['node', '/old/cli.ts'] })], skills: [], made: [] }
    assert.match(withMentat(before, WANT, own).problem ?? '', /holds a comment/)
    assert.match(withoutMentat(before, own).problem ?? '', /holds a comment/)
  })
})

describe('opencode: taking Mentat\'s entries out', () => {
  it('leaves the settings as they were before, with the comments, and takes out only the containers it made', () => {
    for (const [what, before] of FILES) {
      const put = good(withMentat(before, WANT, NONE))
      const out = good(withoutMentat(put.text, ownAfter(put.made)))
      assert.equal(out.changed, true, what)
      assert.equal(canonicalJson(valueOf(out.text)), canonicalJson(valueOf(before)), what)
      assert.deepEqual(comments(out.text), comments(before), what)
      keepsLines(before, out.text)
      assert.equal(out.leftServer, undefined, what)
      assert.deepEqual([good(withoutMentat(out.text, ownAfter(put.made))).changed], [false], what)
    }
    // Byte for byte where the file was one of the plain forms.
    for (const before of ['{\n  "theme": "x"\n}\n', '{\n  "theme": "x",\n  "mcp": {\n    "servers": {\n      "a": { "type": "local", "command": ["a"] }\n    }\n  }\n}\n']) {
      const put = good(withMentat(before, WANT, NONE))
      assert.equal(good(withoutMentat(put.text, ownAfter(put.made))).text, before)
    }
  })

  it('takes its entries out of a container it made that holds a comment, and keeps that container', () => {
    const before = `{\n  "mcp": {\n    "servers": {\n      // my servers go here\n      "mentat": ${JSON.stringify(SERVER)}\n    }\n  },\n  "skills": [\n    /* mine */\n    ${JSON.stringify(SKILLS)}\n  ]\n}\n`
    const own = ownAfter(['mcp', 'mcp.servers', 'skills'])
    const out = good(withoutMentat(before, own))
    assert.equal(out.changed, true)
    assert.deepEqual(valueOf(out.text), { mcp: { servers: {} }, skills: [] })
    assert.deepEqual(comments(out.text), comments(before))
    // An empty list beside it that Mentat made goes; the commented one stays.
    const mixed = good(withoutMentat(before.replace('/* mine */', ''), own))
    assert.deepEqual(valueOf(mixed.text), { mcp: { servers: {} } })
  })

  it('takes the server out for a tree without the review tools, also from a container it made that holds a comment', () => {
    const before = `{\n  "mcp": {\n    "servers": {\n      // my servers go here\n      "mentat": ${JSON.stringify(SERVER)}\n    }\n  },\n  "skills": [${JSON.stringify(SKILLS)}]\n}\n`
    const out = good(withMentat(before, { server: null, skills: SKILLS }, ownAfter(['mcp', 'mcp.servers', 'skills'])))
    assert.deepEqual(valueOf(out.text), { mcp: { servers: {} }, skills: [SKILLS] })
    assert.deepEqual(comments(out.text), comments(before))
    // The containers that are still there stay on record as made by Mentat.
    assert.deepEqual([...out.made].sort(), ['mcp', 'mcp.servers', 'skills'])
  })

  it('keeps a container it made once the owner put something in it', () => {
    const put = good(withMentat('{}', WANT, NONE))
    const doc = valueOf(put.text)
    doc.mcp.servers.github = { type: 'local', command: ['gh'] }
    doc.skills.push('/mine')
    const out = good(withoutMentat(JSON.stringify(doc, null, 2), ownAfter(put.made)))
    assert.deepEqual(valueOf(out.text), { mcp: { servers: { github: { type: 'local', command: ['gh'] } } }, skills: ['/mine'] })
  })

  it('leaves a server named mentat that is another\'s, says so, and still takes its own skills folder out', () => {
    const before = `{ "skills": ["/mine", ${JSON.stringify(SKILLS)}], "mcp": { "servers": { "mentat": { "type": "local", "command": ["python3"] } } } }`
    const out = good(withoutMentat(before, ownAfter([])))
    assert.deepEqual([out.leftServer, valueOf(out.text).skills, valueOf(out.text).mcp.servers.mentat.command], [true, ['/mine'], ['python3']])
    const oldKey = good(withoutMentat('{ "mcp": { "mentat": { "type": "local", "command": ["node"] } } }', ownAfter([])))
    assert.deepEqual([oldKey.leftServer, oldKey.changed], [true, false])
  })
})

describe('opencode: a key that is there twice', () => {
  const twice = `{ "mcp": { "servers": { "mentat": { "command": ["python3", "mine.py"], "type": "local", "command": ${JSON.stringify(SERVER.command)} } } }, "skills": [${JSON.stringify(SKILLS)}] }`

  it('takes an entry with a key twice inside it for another\'s, though it reads as what Mentat writes', () => {
    // Read as JSON the later key wins, and the entry would compare as Mentat's own.
    assert.equal(canonicalJson(valueOf(twice).mcp.servers.mentat), canonicalJson(SERVER))
    assert.deepEqual(opencodeEntries(twice), { serverTwice: true, skills: [SKILLS] })
    const out = good(withoutMentat(twice, ownAfter([])))
    assert.equal(out.leftServer, true)
    assert.equal(out.text.includes('"command": ["python3", "mine.py"], "type": "local"'), true)
    assert.deepEqual(valueOf(out.text).skills, [])
    assert.equal(withMentat(twice, WANT, ownAfter([])).problem, NOT_MENTATS_SERVER)
    // At any depth.
    const deep = `{ "mcp": { "servers": { "mentat": { "type": "local", "command": ["node"], "environment": { "A": "1", "A": "1" } } } } }`
    const own: OpencodeOwn = { servers: [canonicalJson({ type: 'local', command: ['node'], environment: { A: '1' } })], skills: [], made: [] }
    assert.equal(good(withoutMentat(deep, own)).leftServer, true)
    assert.equal(good(withoutMentat(deep, own)).changed, false)
  })

  it('refuses a file in which a key on the way to its entries is there twice, and says which', () => {
    const server = JSON.stringify(SERVER)
    const files: Array<[string, string]> = [
      ['mcp', `{ "mcp": { "servers": { "mentat": ${server} } }, "mcp": {} }`],
      ['servers', `{ "mcp": { "servers": {}, "servers": { "mentat": ${server} } } }`],
      ['mentat', `{ "mcp": { "servers": { "mentat": { "type": "local", "command": ["mine"] }, "mentat": ${server} } } }`],
      ['skills', `{ "skills": ["/mine"], "skills": [${JSON.stringify(SKILLS)}] }`]
    ]
    for (const [key, text] of files) {
      assert.throws(() => opencodeEntries(text), new RegExp(`"${key}" is there twice`), key)
      assert.match(withMentat(text, WANT, ownAfter([])).problem ?? '', /is there twice/, key)
      assert.match(withoutMentat(text, ownAfter([])).problem ?? '', /is there twice/, key)
    }
  })
})

describe('opencode: an empty name that is there twice', () => {
  const server = JSON.stringify(SERVER)

  it('refuses a file in which the empty name is there twice on the way to its entries, though a later key is there twice too', () => {
    // The empty name twice stood in front of the key that counts and hid it.
    const files: Array<[string, string]> = [
      ['skills', `{ "": 0, "": 1, "skills": [], "skills": [${JSON.stringify(SKILLS)}] }`],
      ['mcp', `{ "": 0, "": 1, "mcp": {}, "mcp": { "servers": { "mentat": ${server} } } }`],
      ['servers', `{ "mcp": { "": 0, "": 1, "servers": {}, "servers": { "mentat": ${server} } } }`],
      ['mentat', `{ "mcp": { "servers": { "": 0, "": 1, "mentat": { "type": "local", "command": ["mine"] }, "mentat": ${server} } } }`]
    ]
    for (const [key, text] of files) {
      assert.throws(() => opencodeEntries(text), /"" is there twice/, key)
      for (const edit of [withMentat(text, WANT, ownAfter([])), withMentat(text, WANT, NONE), withoutMentat(text, ownAfter([]))]) assert.match(edit.problem ?? '', /"" is there twice/, key)
    }
  })

  it('takes an entry with the empty name twice inside it for another\'s', () => {
    const inside = `{ "mcp": { "servers": { "mentat": { "": 0, "": 1, "command": ["python3", "mine.py"], "type": "local", "command": ${JSON.stringify(SERVER.command)} } } } }`
    const mine: OpencodeOwn = { servers: [canonicalJson({ '': 1, ...SERVER })], skills: [], made: [] }
    assert.deepEqual(opencodeEntries(inside), { serverTwice: true, skills: [] })
    assert.deepEqual([good(withoutMentat(inside, mine)).leftServer, good(withoutMentat(inside, mine)).changed], [true, false])
    assert.equal(withMentat(inside, WANT, mine).problem, NOT_MENTATS_SERVER)
  })
})

describe('opencode: an entry under the old key beside Mentat\'s own', () => {
  const legacy = '{ "type": "local", "command": ["mine"] }'
  const both = `{ "mcp": { "mentat": ${legacy}, "servers": { "mentat": ${JSON.stringify(SERVER)} } }, "skills": ["/mine", ${JSON.stringify(SKILLS)}] }`

  it('takes Mentat\'s own server and skills folder out, leaves the entry under the old key, and says that it did', () => {
    const out = good(withoutMentat(both, ownAfter(['mcp.servers'])))
    assert.deepEqual(valueOf(out.text), { mcp: { mentat: { type: 'local', command: ['mine'] } }, skills: ['/mine'] })
    assert.equal(out.leftServer, true)
    assert.deepEqual(opencodeEntries(out.text), { oldKeyServer: true, skills: ['/mine'] })
  })

  it('still refuses an install beside it', () => {
    assert.equal(withMentat(both, WANT, ownAfter([])).problem, NOT_MENTATS_SERVER)
    assert.equal(withMentat(`{ "mcp": { "mentat": ${legacy} } }`, WANT, NONE).problem, NOT_MENTATS_SERVER)
  })
})

describe('opencode: what a file holds', () => {
  it('tells the server named mentat, under the present key and the old one, and the skills folders', () => {
    assert.deepEqual(opencodeEntries('{}'), { skills: [] })
    assert.deepEqual(opencodeEntries(good(withMentat('{}', WANT, NONE)).text), { server: canonicalJson(SERVER), skills: [SKILLS] })
    assert.deepEqual(opencodeEntries('{ "mcp": { "mentat": { "enabled": false } }, "skills": ["/a"] }'), { oldKeyServer: true, skills: ['/a'] })
    assert.throws(() => opencodeEntries('{ "mcp": 5 }'), /"mcp" is not an object/)
    assert.throws(() => opencodeEntries('{'), /cannot be read as JSON with comments/)
  })
})

describe('opencode: a file with very many comments', () => {
  const COMMENTS = 200_000
  const crowded = `{\n  "theme": "x"${'/**/'.repeat(COMMENTS)}\n}`

  it('finds the end of a line behind its comments in steps that grow with their number, not with its square', () => {
    const doc = parseJsonc(crowded)
    assert.equal(doc.comments.length, COMMENTS)
    // Every look at a comment is counted, and the edit is stopped when it looks far more often than there are comments.
    let looks = 0
    const counted = new Proxy(doc.comments, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key) && ++looks > COMMENTS * 20) throw new Error('looked at the comments too often')
        return Reflect.get(target, key, receiver) as unknown
      }
    })
    const text = insertMember({ ...doc, comments: counted }, doc.root, (how) => `"a": ${renderValue(1, how)}`)
    assert.deepEqual(valueOf(text), { theme: 'x', a: 1 })
    assert.ok(looks <= COMMENTS * 20)
  })

  it('gets Mentat\'s entries in time', () => {
    const started = Date.now()
    const edit = good(withMentat(crowded, WANT, NONE))
    assert.deepEqual(valueOf(edit.text), { theme: 'x', mcp: { servers: { mentat: SERVER } }, skills: [SKILLS] })
    assert.equal(comments(edit.text).length, COMMENTS)
    // Seconds at most on a loaded machine; the square of the comments took minutes.
    assert.ok(Date.now() - started < 30_000, 'took too long')
    assert.equal(good(withoutMentat(edit.text, ownAfter(edit.made))).text, crowded)
  })
})
