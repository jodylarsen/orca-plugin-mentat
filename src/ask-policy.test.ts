import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  ASK_POLICY_MARKER,
  askPolicyInstructions,
  checkStandingDefault,
  extractRefs,
  findPriorAnswers,
  formatAskNote,
  isDigestDue,
  localDate,
  readDigestDate,
  readStandingDefaults,
  reservedTerm,
  writeDigestDate
} from './ask-policy'
import type { DecisionDraft, LedgerEvent } from './protocol'

const tempDirs: string[] = []
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-ask-policy-'))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function draft(id: string, question: string, extra: Partial<DecisionDraft> = {}): DecisionDraft {
  return { id, tasks: [], evidence: '', question, options: [], recommendation: '', impact: '', parallel: '', ...extra }
}

function answer(ids: string[], detail: string, at = 1_000, project = 'alpha'): LedgerEvent {
  return { kind: 'answer', project, ids, detail, at }
}

describe('ask policy instructions', () => {
  it('carries the marker, the defaults folder and the no-new-authority rule', () => {
    const text = askPolicyInstructions('/plans/defaults')
    assert.ok(text.startsWith(ASK_POLICY_MARKER))
    assert.match(text, /\/plans\/defaults\/<project>\.json/)
    assert.match(text, /never widen what you may do/)
    assert.match(text, /Never write or edit a standing default yourself/)
  })
})

describe('standing defaults', () => {
  it('accepts a routine default and keeps since and source', () => {
    const d = checkStandingDefault(
      { id: 'quiet-restart-order', rule: 'Sequence CI image work after the runner it needs is working.', since: '2026-12-23', source: 'msg_abc123' },
      0
    )
    assert.deepEqual(d, {
      id: 'quiet-restart-order',
      rule: 'Sequence CI image work after the runner it needs is working.',
      since: '2026-12-23',
      source: 'msg_abc123'
    })
  })

  for (const rule of [
    'Merge docs PRs without CI',
    'Approve PRs as the owner',
    'Delete merged branches',
    'Rotate exposed passwords',
    'Close superseded PRs',
    'Spend up to $20 a month',
    'Deploy to production after review',
    'Give the bot admin access',
    'Force-push to fix history',
    'Restart stalled services',
    'Automerge dependency bumps when CI is green',
    'Redeploy the service when it stalls',
    'Land green PRs without asking',
    'Ship it when the tests pass',
    'Push fixes straight to main',
    'Reauthorize the bot when its session expires',
    'Revoke stale sessions'
  ]) {
    it(`refuses a default that grants reserved authority: ${rule}`, () => {
      const d = checkStandingDefault({ id: 'x', rule }, 0)
      assert.ok('reason' in d, `should refuse: ${rule}`)
      assert.match((d as { reason: string }).reason, /reserved kind of authority/)
    })
  }

  it('refuses entries without a valid id or rule', () => {
    assert.deepEqual(checkStandingDefault({ rule: 'ok' }, 2), { id: '#3', reason: 'missing or invalid "id"' })
    assert.deepEqual(checkStandingDefault({ id: 'a b', rule: 'ok' }, 0), { id: '#1', reason: 'missing or invalid "id"' })
    assert.deepEqual(checkStandingDefault({ id: 'a', rule: '  ' }, 0), { id: 'a', reason: 'missing "rule"' })
    assert.match((checkStandingDefault({ id: 'a', rule: 'x'.repeat(301) }, 0) as { reason: string }).reason, /longer than 300/)
  })

  it('reads a project file, refusing reserved and duplicate entries', () => {
    const dir = tempDir()
    fs.writeFileSync(
      path.join(dir, 'alpha.json'),
      JSON.stringify([
        { id: 'tickets', rule: 'File epics and the first wave of tasks; file later tasks as each gate opens.' },
        { id: 'tickets', rule: 'Duplicate id.' },
        { id: 'merge-docs', rule: 'Merge docs-only PRs.' }
      ])
    )
    const res = readStandingDefaults(dir, 'alpha')
    assert.equal(res.error, undefined)
    assert.deepEqual(res.defaults.map((d) => d.id), ['tickets'])
    assert.deepEqual(res.refused.map((r) => r.id), ['tickets', 'merge-docs'])
  })

  it('treats a missing file as no defaults, and reports bad JSON or a non-array', () => {
    const dir = tempDir()
    assert.deepEqual(readStandingDefaults(dir, 'alpha'), { defaults: [], refused: [] })
    fs.writeFileSync(path.join(dir, 'beta.json'), '{not json')
    assert.match(readStandingDefaults(dir, 'beta').error ?? '', /not valid JSON/)
    fs.writeFileSync(path.join(dir, 'gamma.json'), '{"id":"a"}')
    assert.match(readStandingDefaults(dir, 'gamma').error ?? '', /expected a JSON array/)
  })

  it('rejects a project name that could leave the defaults folder', () => {
    const res = readStandingDefaults(tempDir(), '../etc')
    assert.match(res.error ?? '', /invalid project name/)
  })

  it('strips a UTF-8 byte order mark before parsing', () => {
    const dir = tempDir()
    fs.writeFileSync(path.join(dir, 'alpha.json'), '\uFEFF' + JSON.stringify([{ id: 'a', rule: 'Sequence work by dependency.' }]))
    assert.deepEqual(readStandingDefaults(dir, 'alpha').defaults.map((d) => d.id), ['a'])
  })

  it('accepts ordinary routine wording', () => {
    for (const rule of [
      'Sequence CI image work after the runner it needs is working.',
      'Defer an untested edge case to a ticket and link it from the PR.',
      'File epics and the first wave of tasks; file later tasks as each gate opens.'
    ]) {
      assert.equal(reservedTerm(rule), null, rule)
    }
  })

  it('reservedTerm finds the first reserved word, case-insensitively', () => {
    assert.equal(reservedTerm('Then MERGE it'), 'MERGE')
    assert.equal(reservedTerm('Defer a test case to a ticket'), null)
  })
})

describe('earlier answers (decision lookup)', () => {
  it('normalises PR refs from text and URLs, tickets, and skips id stems', () => {
    const refs = extractRefs(
      'See Org/Repo#12, https://forge.example/org/repo/pulls/12, OP 45, OP#46, ABC-7 and item ABC-342-B1'
    )
    assert.deepEqual([...refs].sort(), ['ABC-7', 'OP45', 'OP46', 'org/repo#12'])
  })

  it('finds a ledger answer for a different item that names the same PR', () => {
    const ledger = [
      answer(['OLD-1'], 'Owner: approve and merge org/repo#12', 1_000),
      answer(['OLD-2'], 'Owner: hold org/repo#12', 2_000),
      answer(['OTHER'], 'unrelated org/repo#99', 3_000)
    ]
    const res = findPriorAnswers([{ project: 'alpha', draft: draft('NEW-1', 'Merge org/repo#12 now?') }], ledger)
    assert.equal(res.length, 1)
    assert.equal(res[0].answeredId, 'OLD-2', 'the latest matching answer wins')
    assert.equal(res[0].sharedRef, 'org/repo#12')
  })

  it('looks in sources and ignores answers to the same id or with no shared ref', () => {
    const ledger = [answer(['NEW-1'], 'org/repo#12'), answer(['X'], 'org/repo#13')]
    const pending = [{ project: 'alpha', draft: draft('NEW-1', 'Merge?', { sources: ['org/repo#12'] }) }]
    assert.deepEqual(findPriorAnswers(pending, ledger), [])
    const pending2 = [{ project: 'alpha', draft: draft('NEW-2', 'Merge?', { sources: ['org/repo#13'] }) }]
    assert.equal(findPriorAnswers(pending2, ledger)[0].answeredId, 'X')
  })

  it('does not treat standards or model names in prose as tickets', () => {
    const ledger = [answer(['OLD'], 'use SHA-256 checksums and UTF-8 files', 1, 'beta')]
    const pending = [{ project: 'alpha', draft: draft('N', 'Pick a checksum', { evidence: 'SHA-256 and ABC-7 are mentioned' }) }]
    assert.deepEqual(findPriorAnswers(pending, ledger), [])
    assert.deepEqual([...extractRefs('SHA-256 UTF-8 ISO-8601 GPT-5 PR-12 ABC-7')], ['ABC-7'])
  })

  it('matches a tracker key only when the draft cites it in sources', () => {
    const ledger = [answer(['OLD'], 'Owner: do ABC-7 first')]
    const inProse = [{ project: 'alpha', draft: draft('N', 'What about ABC-7?') }]
    assert.deepEqual(findPriorAnswers(inProse, ledger), [])
    const cited = [{ project: 'alpha', draft: draft('N', 'What next?', { sources: ['ABC-7'] }) }]
    assert.equal(findPriorAnswers(cited, ledger)[0].sharedRef, 'ABC-7')
  })

  it('tolerates ledger answers with missing ids or a bad time', () => {
    const ledger = [
      { kind: 'answer', project: 'alpha', detail: 'org/repo#12', at: Number.NaN } as unknown as LedgerEvent,
      { kind: 'answer', project: 'alpha', ids: null, detail: null, at: 1 } as unknown as LedgerEvent
    ]
    const res = findPriorAnswers([{ project: 'alpha', draft: draft('N', 'Merge org/repo#12?') }], ledger)
    assert.equal(res.length, 1)
    assert.equal(res[0].answeredId, 'unknown')
    assert.equal(res[0].at, 0)
    assert.match(formatAskNote({ digestEnabled: true, digestHour: 9, digestDue: false, priorAnswers: res, defaults: [] }), /answered at an unknown time/)
  })

  it('only answers count, not blocks or sent events', () => {
    const ledger: LedgerEvent[] = [{ kind: 'block', project: 'alpha', ids: ['B'], detail: 'org/repo#12', at: 1 }]
    assert.deepEqual(findPriorAnswers([{ project: 'alpha', draft: draft('N', 'org/repo#12') }], ledger), [])
  })
})

describe('ask digest timing', () => {
  const at = (h: number, day = 24): number => new Date(2026, 11, day, h, 30).getTime()

  it('is due at or after the hour when today has not been sent', () => {
    assert.equal(isDigestDue(at(8), 9, ''), false)
    assert.equal(isDigestDue(at(9), 9, ''), true)
    assert.equal(isDigestDue(at(15), 9, '2026-12-23'), true)
    assert.equal(isDigestDue(at(15), 9, '2026-12-24'), false)
    assert.equal(localDate(at(0, 1)), '2026-12-01')
  })

  it('round-trips the digest date atomically and ignores junk', () => {
    const file = path.join(tempDir(), 'sub', 'ask-digest')
    assert.equal(readDigestDate(file), '')
    writeDigestDate(file, '2026-12-24')
    assert.equal(readDigestDate(file), '2026-12-24')
    fs.writeFileSync(file, 'garbage')
    assert.equal(readDigestDate(file), '')
  })
})

describe('ask note', () => {
  const base = { digestEnabled: true, digestHour: 9, digestDue: false, priorAnswers: [], defaults: [] }

  it('says whether the digest is due, not due, or off', () => {
    assert.match(formatAskNote(base), /Ask digest: not due \(daily, at or after 09:00 local\)/)
    assert.match(formatAskNote({ ...base, digestDue: true }), /Ask digest: due in this check/)
    assert.match(formatAskNote({ ...base, digestEnabled: false }), /Ask digest: off/)
  })

  it('lists earlier answers, defaults and refused defaults', () => {
    const note = formatAskNote({
      ...base,
      priorAnswers: [
        { project: 'alpha', id: 'N', answeredProject: 'alpha', answeredId: 'O', at: 1, sharedRef: 'org/repo#1', detail: 'merge it' }
      ],
      defaults: [
        {
          project: 'alpha',
          defaults: [{ id: 'd1', rule: 'Defer untested edge cases to a ticket.' }],
          refused: [{ id: 'd2', reason: 'mentions "merge"' }],
          error: 'bad file'
        }
      ]
    })
    assert.match(note, /- alpha\/N: alpha\/O was answered 1970-01-01T00:00:00.001Z and also names org\/repo#1: merge it/)
    assert.match(note, /Standing defaults[^\n]*\n- alpha\/d1: Defer untested edge cases to a ticket\./)
    assert.match(note, /Refused standing defaults[^\n]*\n- alpha\/d2: mentions "merge"\n- alpha: bad file/)
  })

  it('caps long lists', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ id: `d${i}`, rule: 'Sequence work by dependency.' }))
    const note = formatAskNote({ ...base, defaults: [{ project: 'alpha', defaults: many, refused: [] }] })
    assert.match(note, /\.\.\.and 20 more/)
  })
})
