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

describe('the standing of findings', () => {
  after(() => tmp.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

  it('says a whole round 3 with only Medium and Low findings blocks nothing', () => {
    const dir = runs()
    threeRounds(dir, { codex: `${finding('Medium')}\n\n${finding('Low')}`, claude: NONE })
    assert.deepEqual(factAt(dir, R3).standing, { stage: 'at-cap', blocks: false })
  })
  it('says a whole round 3 with a High or a Critical finding blocks', () => {
    for (const severity of ['High', 'Critical']) {
      const dir = runs()
      threeRounds(dir, { codex: `${finding('Medium')}\n\n${finding(severity)}` })
      assert.deepEqual(factAt(dir, R3).standing, { stage: 'at-cap', blocks: true }, severity)
    }
  })
  it('says a round before the cap blocks on any finding', () => {
    const dir = runs()
    threeRounds(dir, { codex: finding('Low') })
    assert.deepEqual(factAt(dir, R2).standing, { stage: 'before-cap', blocks: true })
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
    assert.deepEqual(factAt(dir, D1).standing, { stage: 'delta', blocks: false, deltaNumber: 1, deltaCap: 5 })
    delta(dir, D2, D1, 5, 5, { codex: finding('High', 'a.ts') })
    assert.deepEqual(factAt(dir, D2).standing, { stage: 'delta', blocks: true, deltaNumber: 2, deltaCap: 5 })
    delta(dir, D3, D2, 6, 6, { codex: '[High] a finding that names no file' })
    assert.deepEqual(factAt(dir, D3).standing, { stage: 'delta', blocks: true, deltaNumber: 3, deltaCap: 5 })
  })
  it('takes the blocking severities and the caps from the process it is given', () => {
    const dir = runs()
    threeRounds(dir, { codex: finding('High') })
    const rules = { wholeRoundCap: 3, deltaReviewCap: 5, blocking: { beforeCap: ['critical', 'high', 'medium', 'low'], atCap: ['critical'], delta: ['critical'] } } as never
    const fact = reviewFactFor(dir, 'owner/repo', 7, R3, Date.now(), 3, rules).review as ReviewFact
    assert.deepEqual(fact.standing, { stage: 'at-cap', blocks: false })
  })
  it('counts deltas of the pull request in order, and carries the cap', () => {
    const dir = runs()
    threeRounds(dir, { codex: finding('Medium') })
    const heads = [D1, D2, D3, D4, D5]
    heads.forEach((h, i) => delta(dir, h, i === 0 ? R3 : heads[i - 1], 4 + i, 4 + i, { codex: finding('High') }))
    assert.deepEqual(factAt(dir, D5).standing, { stage: 'delta', blocks: true, deltaNumber: 5, deltaCap: 5 })
  })
})
