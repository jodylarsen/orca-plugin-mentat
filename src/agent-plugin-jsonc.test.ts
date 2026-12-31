/** The JSONC reader behind the edits of opencode's configuration: what it reads, where each thing is, and what it refuses. */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { MAX_JSONC_DEPTH, duplicateKey, jsoncValue, parseJsonc } from './agent-plugin-jsonc'

const valueOf = (text: string): unknown => {
  const doc = parseJsonc(text)
  return jsoncValue(doc, doc.root)
}

describe('JSONC: what is read', () => {
  it('reads JSON, with comments, trailing commas, a byte order mark and either line end', () => {
    assert.deepEqual(valueOf('{"a":1,"b":[true,false,null,"x",-1.5e3],"c":{}}'), { a: 1, b: [true, false, null, 'x', -1500], c: {} })
    assert.deepEqual(valueOf('\uFEFF{\r\n  // one\r\n  "a": 1, /* two */\r\n  "b": [1, 2,],\r\n}\r\n'), { a: 1, b: [1, 2] })
    assert.deepEqual(valueOf('/* before */ [ ] // after'), [])
    assert.deepEqual(valueOf('"a\\u0041\\n\\"/"'), 'aA\n"/')
    assert.deepEqual(valueOf('{"// not a comment": "/* nor this */"}'), { '// not a comment': '/* nor this */' })
  })

  it('says where each key, value, comma and comment is', () => {
    const text = '{ "a": 1, // c\n  "b": [10, 20], }'
    const doc = parseJsonc(text)
    const [a, b] = doc.root.props
    assert.deepEqual([text.slice(a.keyStart, a.keyEnd), text.slice(a.value.start, a.value.end), text[a.comma]], ['"a"', '1', ','])
    assert.deepEqual([b.key, text.slice(b.value.start, b.value.end), text[b.comma]], ['b', '[10, 20]', ','])
    assert.deepEqual(b.value.items.map((item) => [text.slice(item.value.start, item.value.end), item.comma === -1 ? '' : text[item.comma]]), [['10', ','], ['20', '']])
    assert.deepEqual(doc.comments.map((c) => text.slice(c.start, c.end)), ['// c'])
    assert.deepEqual([doc.root.start, doc.root.end], [0, text.length])
  })

  it('keeps a key named __proto__ a key, and tells a key that is there twice', () => {
    const doc = parseJsonc('{"__proto__": {"x": 1}, "a": 1, "a": 2}')
    const value = jsoncValue(doc, doc.root) as Record<string, unknown>
    assert.deepEqual(Object.keys(value), ['__proto__', 'a'])
    assert.equal(({} as Record<string, unknown>).x, undefined)
    assert.equal(value.a, 2)
    assert.equal(duplicateKey(doc.root), 'a')
    assert.equal(duplicateKey(parseJsonc('{"a": 1, "b": {"a": 1, "a": 2}}').root), undefined)
    // The empty name is a name like any other: twice is twice.
    assert.equal(duplicateKey(parseJsonc('{"": 0, "": 1, "a": 1, "a": 2}').root), '')
    assert.equal(duplicateKey(parseJsonc('{"": 0, "a": 1}').root), undefined)
  })
})

describe('JSONC: what is refused', () => {
  it('refuses what is no JSONC, with where', () => {
    const bad = ['', '{', '{"a"}', '{"a":}', '{"a":1 "b":2}', '{,}', '[1,,2]', "{'a':1}", '{"a":1} x', '{"a":"x', '/* open', '{"a":01}', '{"a":+1}', '{"a":.5}', '{"a":tru}', '{"a":"\t"}', '{"a":"\\x"}', '{a:1}', '{"a":1}\u0000', 'NaN']
    for (const text of bad) assert.throws(() => parseJsonc(text), /at character \d+|is empty/, JSON.stringify(text))
  })

  it('takes only the space, the tab and the line ends for white space: a Unicode space is none', () => {
    for (const space of ['\u00A0', '\u2028', '\u3000', '\uFEFF', '\u000B', '\u000C']) {
      assert.throws(() => parseJsonc(`{${space}"a": 1}`), /at character 1/, space.codePointAt(0)!.toString(16))
      assert.throws(() => parseJsonc(`{"a":${space}1}`), /at character/, space.codePointAt(0)!.toString(16))
    }
    // Inside a string and inside a comment it is text.
    assert.deepEqual(valueOf('{"a\u00A0": "\u2028"} // \u00A0'), { 'a\u00A0': '\u2028' })
  })

  it('refuses nesting past the limit, and reads long input in time that grows with its length', () => {
    assert.throws(() => parseJsonc('['.repeat(MAX_JSONC_DEPTH + 1) + ']'.repeat(MAX_JSONC_DEPTH + 1)), /nested deeper/)
    assert.doesNotThrow(() => parseJsonc('['.repeat(MAX_JSONC_DEPTH) + ']'.repeat(MAX_JSONC_DEPTH)))
    const started = Date.now()
    assert.throws(() => parseJsonc('['.repeat(1_000_000)), /nested deeper/)
    assert.throws(() => parseJsonc(`{"a": "${'\\'.repeat(999_999)}`))
    assert.throws(() => parseJsonc(`/*${'*'.repeat(1_000_000)}`))
    assert.throws(() => parseJsonc(`${'/'.repeat(1_000_001)}`))
    assert.deepEqual(valueOf(`[${'1,'.repeat(200_000)}]`), new Array(200_000).fill(1))
    assert.deepEqual(valueOf(`${'// x\n'.repeat(200_000)}{}`), {})
    assert.ok(Date.now() - started < 5000, 'took too long')
  })
})

describe('JSONC: a line end other readers know and this one does not', () => {
  const NAMES: Array<[string, string]> = [['\u2028', 'U+2028'], ['\u2029', 'U+2029'], ['\u0085', 'U+0085']]

  it('refuses a carriage return that no line feed follows, wherever it is', () => {
    // For another reader the comment ends at the carriage return, and "mcp" is a key; here it would be comment.
    const hidden = '{\n  // note\r"mcp": {"mentat": {"type": "local", "command": ["x"]}},\n  "theme": "x"\n}\n'
    const files = [hidden, '{\r"a": 1\r}', '{"a": 1}\r', '\r{"a": 1}', '{ /* a\rb */ "a": 1 }', '{"a": 1, // x\r\r\n "b": 2}', '{"a": 1}\r\n\r']
    for (const text of files) assert.throws(() => parseJsonc(text), /a carriage return without a line feed at character \d+/, JSON.stringify(text))
    // Windows line ends are line ends, in a comment's line too.
    assert.deepEqual(valueOf('{\r\n  // note\r\n  "a": 1, /* b\r\nc */\r\n}\r\n'), { a: 1 })
  })

  it('refuses a line comment that holds a character other readers end the line at', () => {
    for (const [ch, name] of NAMES) {
      assert.throws(() => parseJsonc(`{\n  // note${ch}"mcp": {},\n  "theme": "x"\n}`), new RegExp(`a line comment with ${name.replace('+', '\\+')} in it at character 4`), name)
      assert.throws(() => parseJsonc(`{"a": 1} //${ch}`), /a line comment with/, name)
      // In a text and in a comment between its own marks it ends nothing.
      assert.deepEqual(valueOf(`{"a": "${ch}" /* ${ch} */}`), { a: ch }, name)
    }
  })
})
