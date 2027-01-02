/**
 * What the findings of a review mean under the owner's merge rules (~/AGENTS.md, docs/review-process.md):
 * from the last whole round on only the severities the process blocks on stop a merge, and a delta
 * review blocks only in the changed files. The shapes are those of real run folders: `verdict.json`
 * has no severity, each reviewer's answer is `<name>.md` with lines `[Severity] \`path:line\` — what`.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { reviewFactFor } from './driver-forge'
import { writeVerdictFile, type ProviderVerdict } from './pr-review'
import type { ReviewFact } from './driver-types'

const sha = (c: string) => c.repeat(40)
const [R1, R2, R3, D1, D2, D3, D4, D5] = ['1', '2', '3', '4', '5', '6', '7', '8'].map(sha)
const BASE = sha('c')
const at = (h: number, m = 0) => `2026-01-01T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000Z`
const tmp: string[] = []
const runs = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'driver-standing-'))
  tmp.push(dir)
  return dir
}

type Answers = Record<string, string>
const finding = (severity: string, file = 'a.ts') => `[${severity}] \`${file}:12\` — thing\n\nAn input that breaks it.\n\n**Fix:** do it.`
const NONE = 'No findings.\n\nReviewed.'

function providers(answers: Answers): ProviderVerdict[] {
  return Object.entries(answers).map(([name, text]) => ({ name, verdict: text.startsWith('No findings') ? 'clean' : 'findings', errorKind: null }))
}
function write(dir: string, folder: string, answers: Answers | null, base: Record<string, unknown>): string {
  const out = path.join(dir, folder)
  const list = providers(answers ?? { codex: finding('High') })
  const verdict = list.some((p) => p.verdict === 'findings') ? 'findings' : 'clean'
  writeVerdictFile(out, { schema: 1, repo: 'owner/repo', number: 7, base: BASE, diffHash: 'd'.repeat(64), ci: 'success', verdict, errorKind: null, providers: list, startedAt: at(0), ...base } as never)
  if (answers) for (const [name, text] of Object.entries(answers)) fs.writeFileSync(path.join(out, `${name}.md`), text)
  return out
}
const whole = (dir: string, head: string, round: number, hour: number, answers: Answers | null) =>
  write(dir, `owner__repo-7-${head.slice(0, 12)}`, answers, { kind: 'whole', head, round, finishedAt: at(hour) })
const delta = (dir: string, head: string, from: string, round: number, hour: number, answers: Answers | null, files = ['a.ts']) =>
  write(dir, `owner__repo-7-${head.slice(0, 12)}-delta-${from.slice(0, 12)}`, answers, {
    kind: 'delta', head, fromHead: from, round, finishedAt: at(hour), deltaHash: 'f'.repeat(64),
    files: files.map((p) => ({ path: p, oldPath: null, status: 'M', binary: false, hunks: [] })), fullTextFiles: files, coverage: { ok: true, problems: [] }
  })
const threeRounds = (dir: string, last: Answers | null) => {
  whole(dir, R1, 1, 1, { codex: finding('High') })
  whole(dir, R2, 2, 2, { codex: finding('Medium') })
  whole(dir, R3, 3, 3, last)
}
const factAt = (dir: string, head: string) => reviewFactFor(dir, 'owner/repo', 7, head).review as ReviewFact
/** The standing without the reviewer's text. */
const standingAt = (dir: string, head: string) => {
  const standing = factAt(dir, head).standing
  if (!standing) return undefined
  const { finding: _finding, ...rest } = standing
  return rest
}

describe('the standing of findings', () => {
  after(() => tmp.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

  it('says a whole round 3 with only Medium and Low findings blocks nothing', () => {
    const dir = runs()
    threeRounds(dir, { codex: `${finding('Medium')}\n\n${finding('Low')}`, claude: NONE })
    assert.deepEqual(standingAt(dir, R3), { stage: 'at-cap', blocks: false, wholeCap: 3, deltaCap: 5 })
  })
  it('says a whole round 3 with a High or a Critical finding blocks', () => {
    for (const severity of ['High', 'Critical']) {
      const dir = runs()
      threeRounds(dir, { codex: `${finding('Medium')}\n\n${finding(severity)}` })
      assert.deepEqual(standingAt(dir, R3), { stage: 'at-cap', blocks: true, wholeCap: 3, deltaCap: 5 }, severity)
    }
  })
  it('says a round before the cap blocks on any finding', () => {
    const dir = runs()
    threeRounds(dir, { codex: finding('Low') })
    assert.deepEqual(standingAt(dir, R2), { stage: 'before-cap', blocks: true, wholeCap: 3, deltaCap: 5 })
  })
  it('gives no standing where a severity cannot be read: no answer file, or a finding with no tag', () => {
    const dir = runs()
    threeRounds(dir, null)
    fs.rmSync(path.join(dir, `owner__repo-7-${R3.slice(0, 12)}`, 'codex.md'), { force: true })
    assert.equal(factAt(dir, R3).standing, undefined)
    const other = runs()
    threeRounds(other, { codex: 'The change looks wrong in several places.' })
    assert.equal(factAt(other, R3).standing, undefined)
  })
  it('reads the tag behind a bullet or bold, in any case', () => {
    const dir = runs()
    threeRounds(dir, { codex: '- **[HIGH]** `a.ts:1` — x', claude: '* [low] `a.ts:1` — y' })
    assert.equal(factAt(dir, R3).standing?.blocks, true)
  })
  it('blocks a delta only for a Critical or High finding in a changed file, and numbers the delta', () => {
    const dir = runs()
    threeRounds(dir, { codex: finding('Medium') })
    delta(dir, D1, R3, 4, 4, { codex: finding('High', 'docs/other.md') }, ['a.ts'])
    assert.deepEqual(standingAt(dir, D1), { stage: 'delta', blocks: false, deltaNumber: 1, deltaCap: 5, wholeCap: 3 })
    delta(dir, D2, D1, 5, 5, { codex: finding('High', 'a.ts') })
    assert.deepEqual(standingAt(dir, D2), { stage: 'delta', blocks: true, deltaNumber: 2, deltaCap: 5, wholeCap: 3 })
    delta(dir, D3, D2, 6, 6, { codex: '[High] a finding that names no file' })
    assert.deepEqual(standingAt(dir, D3), { stage: 'delta', blocks: true, deltaNumber: 3, deltaCap: 5, wholeCap: 3 })
  })
  it('takes the blocking severities and the caps from the process it is given', () => {
    const dir = runs()
    threeRounds(dir, { codex: finding('High') })
    const rules = { wholeRoundCap: 3, deltaReviewCap: 5, blocking: { beforeCap: ['critical', 'high', 'medium', 'low'], atCap: ['critical'], delta: ['critical'] } } as never
    const fact = reviewFactFor(dir, 'owner/repo', 7, R3, Date.now(), 3, rules).review as ReviewFact
    assert.deepEqual({ ...fact.standing }, { stage: 'at-cap', blocks: false, wholeCap: 3, deltaCap: 5 })
  })
  it('counts deltas of the pull request in order, and carries the cap', () => {
    const dir = runs()
    threeRounds(dir, { codex: finding('Medium') })
    const heads = [D1, D2, D3, D4, D5]
    heads.forEach((h, i) => delta(dir, h, i === 0 ? R3 : heads[i - 1], 4 + i, 4 + i, { codex: finding('High') }))
    assert.deepEqual(standingAt(dir, D5), { stage: 'delta', blocks: true, deltaNumber: 5, deltaCap: 5, wholeCap: 3 })
  })

  describe('fails closed on what it cannot read as a plain finding', () => {
    const standing = (answer: string, more: Answers = {}) => {
      const dir = runs()
      threeRounds(dir, { codex: answer, ...more })
      return factAt(dir, R3).standing
    }
    const low = finding('Low')
    for (const [name, rest] of [
      ['a numbered finding', '1. [Critical] `a.ts:9` — data loss'],
      ['a heading', '### [Critical] `a.ts:9` — data loss'],
      ['a severity word first', 'Critical: `a.ts:9` — data loss'],
      ['a severity in words behind a label', 'Finding 2 — High: writes are lost on retry'],
      ['a quoted finding', '> [High] `a.ts:9` — lost']
    ] as const) {
      it(`${name} beside a Low one`, () => {
        const s = standing(`${low}\n\n${rest}`)
        assert.ok(s === undefined || s.blocks, `${name}: ${JSON.stringify(s)}`)
      })
    }
    it('a reviewer that failed, or a run with an error kind', () => {
      const dir = runs()
      whole(dir, R1, 1, 1, { codex: finding('High') })
      whole(dir, R2, 2, 2, { codex: finding('Medium') })
      const out = whole(dir, R3, 3, 3, { codex: finding('Low') })
      const file = path.join(out, 'verdict.json')
      const v = JSON.parse(fs.readFileSync(file, 'utf8'))
      v.providers.push({ name: 'claude', verdict: 'error', errorKind: 'timeout' })
      fs.writeFileSync(file, JSON.stringify(v))
      assert.equal(factAt(dir, R3).standing, undefined)
    })
    it('a delta whose coverage has problems', () => {
      const dir = runs()
      threeRounds(dir, { codex: finding('Medium') })
      const out = delta(dir, D1, R3, 4, 4, { codex: finding('Low') })
      const file = path.join(out, 'verdict.json')
      const v = JSON.parse(fs.readFileSync(file, 'utf8'))
      v.coverage = { ok: false, problems: ['x'] }
      fs.writeFileSync(file, JSON.stringify(v))
      const lookup = reviewFactFor(dir, 'owner/repo', 7, D1)
      assert.deepEqual([lookup.review, lookup.source], [null, 'error'], 'the verdict file is refused altogether')
    })
  })
  describe('in a delta review takes a finding for unchanged only when it plainly names another file', () => {
    const blocks = (answer: string, files = ['a.ts']) => {
      const dir = runs()
      threeRounds(dir, { codex: finding('Medium') })
      delta(dir, D1, R3, 4, 4, { codex: answer }, files)
      return factAt(dir, D1).standing?.blocks
    }
    it('blocks for a line and column behind the file, a symbol, a name with no span, a folder root and the same file', () => {
      assert.equal(blocks('[High] `a.ts:12:4` — lost'), true)
      assert.equal(blocks('[High] `parseArgs` — lost'), true)
      assert.equal(blocks('[High] a.ts, in `load()` — crash'), true)
      assert.equal(blocks('[Critical] src/a.ts: data loss'), true)
      assert.equal(blocks('[High] `src/a.ts:3` — lost', ['a.ts']), true)
      assert.equal(blocks('[High] `Class.method` — lost'), true)
      assert.equal(blocks('[High] `a.ts` — in a line the delta did not change'), true, 'the grain is the file')
    })
    it('does not block for a High finding in another file', () => {
      assert.equal(blocks('[High] `docs/other.md:9` — lost'), false)
    })
    it('counts only the delta reviews after the last whole round', () => {
      const dir = runs()
      whole(dir, R1, 1, 1, { codex: finding('High') })
      delta(dir, D1, R1, 2, 2, { codex: finding('High') })
      delta(dir, D2, D1, 3, 3, { codex: finding('High') })
      whole(dir, R2, 4, 4, { codex: finding('Medium') })
      whole(dir, R3, 5, 5, { codex: finding('Medium') })
      delta(dir, D3, R3, 6, 6, { codex: finding('High') })
      assert.equal(factAt(dir, D3).standing?.deltaNumber, 1)
    })
  })

  describe('round 2 of the review of this module', () => {
    const delta1 = (answer: string, files = ['a.ts']) => {
      const dir = runs()
      threeRounds(dir, { codex: finding('Medium') })
      delta(dir, D1, R3, 4, 4, { codex: answer }, files)
      return factAt(dir, D1).standing
    }
    it('blocks on a finding that names a changed file after an unchanged one, or a ref, a folder or a symbol first', () => {
      assert.equal(delta1('[High] `docs/spec.md` promises a retry that `a.ts:40` no longer does')?.blocks, true)
      assert.equal(delta1('[High] `origin/main` is overwritten by the new push in a.ts')?.blocks, true)
      assert.equal(delta1('[High] `src/` is cleaned too early')?.blocks, true)
      assert.equal(delta1('[High] `read/write` loses data')?.blocks, true)
    })
    it('lets a finding pass as unchanged when every path it names is another file and the rest are symbols', () => {
      assert.equal(delta1('[High] `docs/x.md:3` — `Class.method` disagrees with `docs/y.md`')?.blocks, false)
    })
    it('gives no standing for a finding with no tag, a label far from the line start, or an untagged location line', () => {
      const low = '[Low] `a.ts:1` — wording'
      assert.equal(delta1(`${low}\n\n\`a.ts:9\` — every write is lost on retry`), undefined)
      assert.equal(delta1(`${low}\n\nFinding 2 — Writes can be acknowledged before the destination transaction commits — Critical: retry loses data.`), undefined)
      assert.equal(delta1(`${low}\n\nSeverity: High`), undefined)
    })
    it('reads a tagged finding whose text only mentions a severity word', () => {
      const s = delta1('[Low] `docs/x.md:1` — the log repeats\n\nWith a high retry count the log repeats. Fix: lower the limit to a low value.')
      assert.equal(s?.blocks, false)
    })
    it('quotes the first blocking finding for the owner, cleaned and cut', () => {
      const dir = runs()
      threeRounds(dir, { codex: finding('Medium') })
      delta(dir, D1, R3, 4, 4, { codex: `[High] \`a.ts:12\` — lost ${'x'.repeat(500)}` })
      const text = factAt(dir, D1).standing?.finding ?? ''
      assert.match(text, /^\[High\] `a.ts:12` — lost x/)
      assert.ok(text.length <= 300)
    })
    it('counts only delta reviews that every reviewer answered toward the cap', () => {
      const dir = runs()
      threeRounds(dir, { codex: finding('Medium') })
      const half = delta(dir, D1, R3, 4, 4, { codex: finding('High') })
      const file = path.join(half, 'verdict.json')
      const v = JSON.parse(fs.readFileSync(file, 'utf8'))
      v.providers.push({ name: 'claude', verdict: 'error', errorKind: 'timeout' })
      fs.writeFileSync(file, JSON.stringify(v))
      delta(dir, D2, R3, 5, 5, { codex: finding('High') })
      assert.equal(factAt(dir, D2).standing?.deltaNumber, 1)
    })
  })

  describe('round 3 of the review of this module', () => {
    const delta1 = (answer: string, files = ['src/auth.ts']) => {
      const dir = runs()
      threeRounds(dir, { codex: finding('Medium') })
      delta(dir, D1, R3, 4, 4, { codex: answer }, files)
      return factAt(dir, D1).standing
    }
    it('blocks when a changed file is named anywhere on the line, quoted or not, by path or by name', () => {
      assert.equal(delta1('[Critical] `docs/auth.md:10` describes the permission check removed from src/auth.ts:42')?.blocks, true)
      assert.equal(delta1('[High] `docs/spec.md` promises a retry but auth.ts:40 no longer retries')?.blocks, true)
      assert.equal(delta1('[High] `docs/x.md` is contradicted: `app/job.rb:4` drops writes', ['app/job.rb'])?.blocks, true)
    })
    it('does not take a longer file name for a changed one', () => {
      assert.equal(delta1('[High] `docs/x.md:3` and userid.ts:9 lose data', ['src/id.ts'])?.blocks, false)
      assert.equal(delta1('[High] `docs/x.md:3` and (src/id.ts:9) lose data', ['src/id.ts'])?.blocks, true)
    })
    it('reads the lines under a finding too, and a longer extension or name is another file', () => {
      assert.equal(delta1('[Critical] `docs/auth.md:10` — revoked users keep access\nThe guard removed at src/auth.ts:42 was the only check.')?.blocks, true)
      assert.equal(delta1('[High] `docs/x.md:3` — src/id.tsx:9 drops writes\nnothing else', ['src/id.ts'])?.blocks, false)
    })
    it('gives no standing for a colon after a location, or a spaced hyphen after a label', () => {
      for (const other of ['`a.ts:9`: every write is lost on retry', 'Finding 2 - High - writes are lost']) {
        const dir = runs()
        threeRounds(dir, { codex: finding('Medium') })
        delta(dir, D1, R3, 4, 4, { codex: `[Low] \`docs/x.md:1\` — wording\n${other}` }, ['src/auth.ts'])
        assert.equal(factAt(dir, D1).standing, undefined, other)
      }
    })
    it('gives no standing for a severity in a shape the tag reader skipped', () => {
      const low = '[Low] `docs/x.md:1` — wording'
      for (const other of ['Finding 2: [High] `a.ts:9` loses data', '**Severity:** High', '| High | a.ts | data loss |']) {
        assert.equal(delta1(`${low}\n\n${other}`), undefined, other)
      }
    })
    it('counts only whole rounds that every reviewer answered for the stage', () => {
      const dir = runs()
      for (const [head, hour] of [[R1, 1], [R2, 2]] as const) {
        const out = whole(dir, head, hour, hour, { codex: finding('Medium') })
        const file = path.join(out, 'verdict.json')
        const v = JSON.parse(fs.readFileSync(file, 'utf8'))
        v.providers.push({ name: 'claude', verdict: 'error', errorKind: 'timeout' })
        fs.writeFileSync(file, JSON.stringify(v))
      }
      whole(dir, R3, 3, 3, { codex: finding('Low') })
      assert.equal(factAt(dir, R3).standing?.stage, 'before-cap')
    })
  })

  it('gives a delta no standing behind fewer answered whole rounds than the process asks for', () => {
    const dir = runs()
    for (const [head, hour] of [[R1, 1], [R2, 2], [R3, 3]] as const) {
      const out = whole(dir, head, hour, hour, { codex: finding('Medium') })
      const file = path.join(out, 'verdict.json')
      const v = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (hour === 3) v.providers.push({ name: 'claude', verdict: 'error', errorKind: 'timeout' })
      fs.writeFileSync(file, JSON.stringify(v))
    }
    delta(dir, D1, R3, 4, 4, { codex: finding('Medium') })
    assert.equal(factAt(dir, D1).standing, undefined)
  })
})
