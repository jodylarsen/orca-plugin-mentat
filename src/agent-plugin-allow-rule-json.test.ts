/**
 * The JSON allow rule: taking the rule out works on every layout of a valid settings file and
 * leaves every other byte as it is; adding stays as strict as it was.
 */
import assert from 'node:assert/strict'
import * as jsonRules from './agent-plugin-allow-rule-json'
import { describe, it } from 'node:test'
import { addJsonRule, dropJsonRule, jsonRule } from './agent-plugin-allow-rule-json'

const RULE = 'mcp__mentat__review_work'
const R = `"${RULE}"`
const spec = { rule: RULE, against: () => false }

describe('JSON allow rule: taking it out of any layout', () => {
  const cases: Array<[string, string, string]> = [
    ['compact, only entry', `{"$version":3,"permissions":{"allow":[${R}]}}`, '{"$version":3,"permissions":{"allow":[]}}'],
    ['compact, first', `{"permissions":{"allow":[${R},"a","b"]}}`, '{"permissions":{"allow":["a","b"]}}'],
    ['compact, middle', `{"permissions":{"allow":["a",${R},"b"]}}`, '{"permissions":{"allow":["a","b"]}}'],
    ['compact, last', `{"permissions":{"allow":["a","b",${R}]},"x":1.0}`, '{"permissions":{"allow":["a","b"]},"x":1.0}'],
    ['array on one line, spaces', `{\n  "permissions": { "allow": [ "a", ${R}, "b" ] }\n}\n`, '{\n  "permissions": { "allow": [ "a", "b" ] }\n}\n'],
    ['array on one line, last, no final newline', `{\n  "permissions": {"allow": ["a", ${R}]}\n}`, '{\n  "permissions": {"allow": ["a"]}\n}'],
    ['CRLF, middle', `{\r\n  "permissions": {\r\n    "allow": [\r\n      "a",\r\n      ${R},\r\n      "b"\r\n    ]\r\n  }\r\n}\r\n`, '{\r\n  "permissions": {\r\n    "allow": [\r\n      "a",\r\n      "b"\r\n    ]\r\n  }\r\n}\r\n'],
    ['tabs and a number Mentat would write otherwise, last', `{\n\t"n": 1e2,\n\t"permissions": {\n\t\t"allow": [\n\t\t\t"a",\n\t\t\t${R}\n\t\t]\n\t}\n}\n`, '{\n\t"n": 1e2,\n\t"permissions": {\n\t\t"allow": [\n\t\t\t"a"\n\t\t]\n\t}\n}\n'],
    ['the rule written with an escape', '{"permissions":{"allow":["a","mcp__mentat__review\\u005fwork"]}}', '{"permissions":{"allow":["a"]}}'],
    ['the same text elsewhere stays', `{"permissions":{"deny":[${R}],"allow":[["x",${R}],${R},${R}]},"note":${R}}`, `{"permissions":{"deny":[${R}],"allow":[["x",${R}],${R}]},"note":${R}}`],
    ['a key twice: the one JSON reads', `{"permissions":{"allow":[${R}]},"permissions":{"allow":["x",${R}]}}`, `{"permissions":{"allow":[${R}]},"permissions":{"allow":["x"]}}`]
  ]
  for (const [name, before, after] of cases) {
    it(name, () => {
      assert.equal(jsonRule(before, spec).state, 'present')
      assert.equal(dropJsonRule(before, RULE), after)
      // One entry goes: an identical one beside it is the owner's and stays.
      assert.equal(jsonRule(after, spec).state, name === 'the same text elsewhere stays' ? 'present' : 'absent')
    })
  }

  it('a file Mentat can write back whole still loses the containers Mentat made', () => {
    const plain = '{\n  "$version": 3\n}'
    assert.equal(dropJsonRule(addJsonRule(plain, RULE), RULE, ['permissions', 'allow']), plain)
  })

  it('leaves a file without the rule as it is, and refuses what is not JSON', () => {
    assert.equal(dropJsonRule('{"permissions":{"allow":["a"]}}', RULE), '{"permissions":{"allow":["a"]}}')
    assert.throws(() => dropJsonRule('{"permissions":', RULE), /is not JSON/)
  })

  it('is proved without going down into the rest of the file: tens of thousands of nested lists elsewhere', () => {
    const DEPTH = 50000
    const deep = `${'['.repeat(DEPTH)}${']'.repeat(DEPTH)}`
    const before = `{"x":${deep},"permissions":{"allow":["a",${R}]},"y":${deep}}`
    assert.equal(dropJsonRule(before, RULE), `{"x":${deep},"permissions":{"allow":["a"]},"y":${deep}}`)
  })

  it('adding stays strict: no rule is written into a layout Mentat cannot write back', () => {
    assert.throws(() => addJsonRule('{"permissions":{"allow":["a"]}}', RULE), /is not written the way Mentat can write it back/)
  })
})

describe('allow rule in JSON settings, review of the whole diff, round 8', () => {
  it('finds the line ends at the end of a file by one scan from the end', () => {
    const tail = (jsonRules as unknown as { newlineTail(text: string, step?: () => void): string }).newlineTail
    const count = (text: string): [string, number] => {
      let steps = 0
      return [tail(text, () => { steps += 1 }), steps]
    }
    assert.deepEqual(count('{}\n'), ['\n', 1])
    assert.deepEqual(count('{}\r\n\n\r\n'), ['\r\n\n\r\n', 3])
    assert.deepEqual(count('{}'), ['', 0])
    assert.deepEqual(count('{}\r\r\n'), ['\r\n', 1])
    // A long run of line ends that is not at the end is never looked at.
    assert.deepEqual(count(`{}${'\n'.repeat(200_000)} `), ['', 0])
    assert.deepEqual(count(`{}${'\n'.repeat(200_000)} \n`), ['\n', 1])
  })
})
