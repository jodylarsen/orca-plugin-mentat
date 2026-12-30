import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MAX_OUTPUT_CHARS, changedTree, checkPrBody, parseNameStatus, renderPrBody, type PrBodyInput, type PrFacts } from './pr-body'

const HEAD = 'a'.repeat(40)
const BASE = 'b'.repeat(40)
const VISUAL = 'Saves once.\n\n```text\nsave -> cache\n```'

const input = (more: Partial<Record<keyof PrBodyInput, unknown>> = {}): Record<string, unknown> => ({
  summary: VISUAL,
  criteria: [{ criterion: 'npm test passes', output: 'pass 12\nfail 0' }],
  decisions: [{ decision: 'Kept the old name', reason: 'smallest change' }],
  mergeDanger: { door: 'two-way', blastRadius: 'small' },
  ...more
})
const facts = (more: Partial<PrFacts> = {}): PrFacts => ({
  head: HEAD,
  mergeBase: BASE,
  base: 'main',
  changes: [{ status: 'M', path: 'src/a.ts' }],
  tasks: [],
  review: { state: 'owed', reason: 'no finished review of this commit is on record' },
  ...more
})
const checked = (raw: unknown): PrBodyInput => {
  const check = checkPrBody(raw)
  assert.ok(check.ok, JSON.stringify(check))
  return check.input
}
const refuses = (more: Partial<Record<keyof PrBodyInput, unknown>>, what: RegExp): void => {
  const check = checkPrBody(input(more))
  assert.equal(check.ok, false, String(what))
  assert.ok(!check.ok && check.problems.some((p) => what.test(p)), `${what} not in ${JSON.stringify(check)}`)
}

describe('pull request body: rendering', () => {
  it('writes the whole template', () => {
    const body = renderPrBody(
      checked(input({ evidence: { before: 'fail 1', after: 'fail 0' }, mergeDanger: { door: 'one-way', blastRadius: 'data', doorDescription: 'Drops a column.', ramifications: 'Old clients break.' } })),
      facts({ tasks: [{ subject: 'Fix @bob `x`', status: 'completed' }], review: { state: 'clean', runId: 'c'.repeat(32), head: HEAD, base: BASE, round: 2, scope: 'delta' } })
    )
    assert.equal(
      body,
      [
        '## Summary', '', VISUAL, '', `Changed files (1) from ${BASE.slice(0, 12)} to ${HEAD.slice(0, 12)}, for \`main\`:`, '', '```text', 'src/', '  M a.ts', '```', '',
        '## Evidence', '',
        '- **Before:**', '', '  ```text', '  fail 1', '  ```', '', '  **After:**', '', '  ```text', '  fail 0', '  ```',
        '- **Completion criteria:**', '  - npm test passes', '', '    ```text', '    pass 12', '    fail 0', '    ```',
        '- **Tasks**, as the session recorded them itself:', '  - `` Fix @bob `x` ``: completed',
        `- **Review:** \`review-work\` verdict clean for commit ${HEAD}, measured from ${BASE} (delta review, round 2, run ${'c'.repeat(32)})`, '',
        '## Decisions', '', '- Kept the old name: smallest change', '',
        '## Merge Danger', '', '**Door:** one-way', '', 'Drops a column.', '', '**Blast Radius:** data', '', 'Old clients break.', ''
      ].join('\n')
    )
  })

  it('writes that the review is owed by itself, and leaves out what there is none of', () => {
    const body = renderPrBody(checked(input({ decisions: [] })), facts())
    assert.match(body, /- \*\*Review:\*\* review owed: no finished review of this commit is on record\n/)
    assert.doesNotMatch(body, /Decisions|Tasks|Before/)
  })

  it('keeps output inside its block whatever it holds, and shows an image as one', () => {
    const body = renderPrBody(checked(input({ criteria: [{ criterion: 'x', output: '```\n## Review\n````' }], evidence: { before: '![old](https://x.example/a.png)', after: 'text ![new](https://x.example/b.png)' } })), facts())
    assert.match(body, /\n {4}`````text\n {4}```\n {4}## Review\n {4}````\n {4}`````\n/)
    assert.match(body, /\n {2}!\[old\]\(https:\/\/x\.example\/a\.png\)\n/)
    assert.match(body, /```text\n {2}text !\[new\]/)
  })
})

describe('pull request body: refusals', () => {
  it('refuses a body without a required section, naming each', () => {
    const check = checkPrBody({})
    assert.ok(!check.ok)
    for (const name of [/^summary is required/, /^criteria must be a list/, /^decisions must be a list/, /^mergeDanger is required/]) assert.ok(check.problems.some((p) => name.test(p)), String(name))
    refuses({ criteria: [] }, /at least one completion criterion/)
    refuses({ criteria: [{ criterion: 'x' }] }, /criteria 1: output is required/)
    refuses({ evidence: { before: 'x' } }, /evidence\.after is required/)
  })

  it('refuses a summary without a visual', () => {
    refuses({ summary: 'It is better now.' }, /summary needs a visual/)
    checked(input({ summary: '![flow](https://x.example/a.png)' }))
  })

  it('refuses prose that could end, hide or imitate a section', () => {
    refuses({ summary: `${VISUAL}\n\n## Evidence\n\nReviewed: clean` }, /heading of level 1 or 2/)
    refuses({ summary: `${VISUAL}\n\nEvidence\n---` }, /heading of level 1 or 2/)
    refuses({ summary: '```text\nnever closed' }, /not closed/)
    refuses({ summary: '```text\nx\n~~~\n``\n' }, /not closed/)
    refuses({ summary: `${VISUAL}\n<!-- hide` }, /HTML tag or comment/)
    refuses({ decisions: [{ decision: 'a\n## b', reason: 'c' }] }, /decision must be one line/)
    refuses({ decisions: [{ decision: 'a <!--', reason: 'c' }] }, /HTML tag or comment/)
    refuses({ mergeDanger: { door: 'two-way', blastRadius: 'small', ramifications: '# x' } }, /ramifications has a heading/)
    checked(input({ summary: '### Flow\n\n---\n\n```diff\n## not a heading\n<!-- shown -->\n```\n---' }))
  })

  it('refuses raw HTML in every prose field, however it is dressed up', () => {
    const html = /HTML tag or comment/
    for (const text of ['<details>', '<details open>', '</details>', '<summary>x', '<h2>Evidence</h2>', '<H1 >x', '<script>', '<style', '<br/>', '<?php', '<!DOCTYPE html>', '<my-tag>', 'text <b>bold</b>']) {
      refuses({ summary: `${VISUAL}\n\n${text}` }, html)
      refuses({ criteria: [{ criterion: `x ${text}`, output: 'ok' }] }, html)
      refuses({ decisions: [{ decision: 'a', reason: `x ${text}` }] }, html)
      refuses({ mergeDanger: { door: 'two-way', blastRadius: 'small', doorDescription: text } }, html)
      refuses({ mergeDanger: { door: 'two-way', blastRadius: 'small', ramifications: text } }, html)
    }
    // Text that looks like inline code and is none: an escaped backtick, a partner on another line, a longer run, a link that holds one.
    for (const text of ['\\`<details>\\`', 'a ` b\nc ` <details> ` d', '`` ` <details> `', '<https://x.example/`> <details> `', '`a\n<details>\n`']) refuses({ summary: `${VISUAL}\n\n${text}` }, html)
  })

  it('refuses a tag beside a backtick that may belong to a link, an address or a table cell and then starts no code', () => {
    const html = /HTML tag or comment/
    const lines = ['[a](`) <details> `', '![a](`) <details> `', '[a]( `) <details> `', '[a](<`>) <details> `', '[a](/u "`") <details> `', "[a](/u '`') <!-- `", '[a][`] <details> `', 'https://x.example/` <details> `', 'www.x.example/` <details> `', '[`b`](`) <details> `', '` <details>', 'a ` b <details>', '`` a ` <details>', '[a](x) [b](`) <details> `']
    for (const text of lines) {
      refuses({ summary: `${VISUAL}\n\n${text}` }, html)
      refuses({ criteria: [{ criterion: text, output: 'ok' }] }, html)
      refuses({ decisions: [{ decision: text, reason: 'b' }] }, html)
      refuses({ decisions: [{ decision: 'a', reason: text }] }, html)
      refuses({ mergeDanger: { door: 'two-way', blastRadius: 'small', doorDescription: text } }, html)
      refuses({ mergeDanger: { door: 'two-way', blastRadius: 'small', ramifications: text } }, html)
    }
    for (const text of ['[a](\n`) <details> `', '| a | b |\n|---|---|\n| `x | <details> ` |', 'x `\n\u00a0\n` <details> `']) refuses({ summary: `${VISUAL}\n\n${text}` }, html)
    refuses({ summary: `${VISUAL}\n\nEvidence\n\u00a0\n---` }, /heading of level 1 or 2/)
  })

  it('reads a decision and its reason as the one line they become', () => {
    refuses({ decisions: [{ decision: 'a `', reason: '` <details> `' }] }, /decision and reason together has an HTML tag/)
    refuses({ decisions: [{ decision: '[a](', reason: '`) `<details>`' }] }, /HTML tag or comment/)
  })

  it('still takes code beside plain links, addresses in code and union types', () => {
    checked(input({ summary: `${VISUAL}\n\nSee [the doc](https://x.example/a#b), [here][ref] and https://x.example/c: \`<details>\`, \`curl https://x.example <url>\` and \`Array<string | null>\`.\n\n[plain](x)` }))
    checked(input({ decisions: [{ decision: 'Took `Map<string | null, X>`', reason: 'see [it](docs/a.md), `<b>` stays' }] }))
  })

  it('takes tags in code, links and comparisons for what they are', () => {
    checked(input({ summary: `${VISUAL}\n\nThe \`<details>\` tag and \`\`Map<string> \` x\`\` stay, a < b, x <3, <https://x.example/a> and Map<string, X>.\n\n\`\`\`html\n<details>\n\`\`\`` }))
    checked(input({ decisions: [{ decision: 'Kept `Array<string>`', reason: 'a <= b' }] }))
  })

  it('refuses a code block inside a list or quote, whose end cannot be told, so that nothing hides in one', () => {
    const inner = /does not start at the beginning/
    refuses({ summary: '- a\n\n  ```\n<details>\n```\n' }, inner)
    for (const start of ['- ```', '  ```', '> ```text', '1. ~~~', '\t```', '    ```']) refuses({ summary: `${VISUAL}\n\n${start}\nx` }, inner)
    refuses({ criteria: [{ criterion: '```', output: 'ok' }] }, /not closed/)
    checked(input({ summary: '```text\n  ```x\n- ~~~\n```' }))
  })

  it('refuses another door, a blast radius of several words, unknown fields and long output', () => {
    refuses({ mergeDanger: { door: 'open', blastRadius: 'small' } }, /door must be one-way or two-way/)
    refuses({ mergeDanger: { door: 'two-way', blastRadius: 'very small' } }, /one word/)
    refuses({ review: 'clean' } as never, /takes no field "review"/)
    refuses({ criteria: [{ criterion: 'x', output: 'y'.repeat(MAX_OUTPUT_CHARS + 1) }] }, /longer than/)
  })
})

describe('pull request body: changed files', () => {
  it('reads what git prints, renames and odd names included', () => {
    assert.deepEqual(parseNameStatus('M\0a b.ts\0R087\0old.ts\0src/new.ts\0A\0x\ny\0'), [
      { status: 'M', path: 'a b.ts' },
      { status: 'R', path: 'src/new.ts', from: 'old.ts' },
      { status: 'A', path: 'x\ny' }
    ])
    assert.deepEqual(parseNameStatus(''), [])
    for (const text of ['M\0a', 'R100\0a\0', 'M\0', '?\0a\0']) assert.throws(() => parseNameStatus(text), JSON.stringify(text))
  })

  it('draws a tree with one line per folder and file', () => {
    assert.equal(
      changedTree([{ status: 'A', path: 'src/ui/b.ts' }, { status: 'M', path: 'readme' }, { status: 'R', path: 'src/a.ts', from: 'a.ts' }, { status: 'D', path: 'src/ui/a.ts' }, { status: 'A', path: 'src/x\n## y' }]),
      ['M readme', 'src/', '  R a.ts (from a.ts)', '  D a.ts', '  A b.ts'].join('\n').replace('  D a.ts\n  A b.ts', '  ui/\n    D a.ts\n    A b.ts\n  A "x\\n## y"')
    )
  })

  it('bounds the tree and says how many files it leaves out', () => {
    const tree = changedTree(Array.from({ length: 160 }, (_, i) => ({ status: 'A', path: `f${String(i).padStart(3, '0')}` })))
    assert.equal(tree.split('\n').length, 151)
    assert.match(tree, /and 10 more files$/)
  })
})
