/** Phase one never writes a verdict or settles a place in the phase-two record.
 * A completed screen is durable even when publication or the expensive review fails. */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { renameWithRetry, sha256Hex, type PrReviewConfig, type ReviewerResult } from './pr-review.ts'
import { fastBlocks, fastNext } from './pr-review-process.ts'
import { publicText } from './pr-review-public-text.ts'
import { secretReason } from './pr-review-result.ts'
import { workCapKey, prCapKey } from './pr-review-delta-cap.ts'

export const fastWorkKey = (repository: string, branch: string, base: string) => workCapKey(repository, branch, base)
export const fastPrKey = (repository: string, number: number) => prCapKey(repository, number)
export const fastFolder = (runsDir: string, key: string) => path.join(runsDir, 'phase-one', key)

interface Screen {
  rounds: number
  head: string
  blocked: boolean
  medium: string[]
}

function save(file: string, data: unknown): void {
  const tmp = file + '.' + randomUUID() + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(data), { flag: 'wx', mode: 0o600 })
  try {
    renameWithRetry(tmp, file)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

function readScreen(dir: string): Screen | null {
  let raw: string
  try {
    raw = fs.readFileSync(path.join(dir, 'screen.json'), 'utf8')
  } catch (e: any) {
    if (e.code === 'ENOENT') return null
    throw e
  }
  const s = JSON.parse(raw)
  if (!s || !Number.isInteger(s.rounds) || s.rounds < 1 || s.rounds > 10 || typeof s.blocked !== 'boolean' ||
    typeof s.head !== 'string' || !/^[0-9a-f]{7,64}$/.test(s.head) || !Array.isArray(s.medium) ||
    !s.medium.every((m: unknown) => typeof m === 'string' && validLine(m))) throw new Error('Invalid phase 1 review record')
  return s
}

const validLine = (s: string) => s.length <= 3000 && !!s.trim() && !/[\p{C}\p{Zl}\p{Zp}]/u.test(s)

/** A constrained response, never a search for severity words inside arbitrary prose. */
export function fastFindings(results: ReviewerResult[], secrets: readonly string[]) {
  const medium = new Set<string>()
  let blocked = false
  if (!results.length) throw new Error('Phase 1 received no reviews')
  for (const r of results) {
    if (r.verdict === 'error') throw new Error('Phase 1 reviewer failed: ' + r.name)
    if (r.text.length > 32000 || secretReason(r.text, secrets)) throw new Error('Phase 1 answer too long or withheld: ' + r.name)
    if (r.verdict === 'clean' && r.text.trim() === 'No findings.') continue
    for (const line of r.text.trim().split(/\r?\n/)) {
      const m = /^\[(Critical|High|Medium|Low)\] (.+)$/.exec(line)
      if (r.verdict !== 'findings' || !m || !validLine(m[2]) || /\[(Critical|High|Medium|Low)\]/i.test(m[2])) {
        throw new Error('Invalid phase 1 answer from ' + r.name + '. Expected one severity-tagged finding per line or exactly "No findings."')
      }
      if (fastBlocks(m[1])) blocked = true
      if (m[1] === 'Medium') medium.add(m[2].trim())
    }
  }
  return { blocked, medium: [...medium] }
}

export interface FastStop {
  verdict: 'findings' | 'error'
  results: ReviewerResult[]
  outDir: string
  round: number
  next?: string
  detail?: string
}

export interface FastRequest {
  config: PrReviewConfig
  runsDir: string
  key: string
  head: string
  secrets: readonly string[]
  print: (s: string) => void
  continues?: (head: string) => Promise<boolean>
  review: (config: PrReviewConfig, outDir: string) => Promise<ReviewerResult[]>
  /** Open PRs file pending Mediums now. Work mode has no forge and uses pr_open. */
  publish?: (dir: string) => Promise<void>
}

export async function screenChange(req: FastRequest): Promise<FastStop | null> {
  const { config, head, print } = req
  const policy = config.process
  if (!policy?.fastRounds) return null
  const dir = fastFolder(req.runsDir, req.key)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  // Only one caller may spend this round. Never take over a live or ambiguous claim.
  const claim = path.join(dir, 'active')
  try {
    fs.writeFileSync(claim, String(process.pid), { mode: 0o600, flag: 'wx' })
  } catch (err: any) {
    if (err.code === 'EEXIST') throw new Error('Phase 1 already reserved. Check the process named in ' + claim + ' before removing a stale reservation.')
    throw err
  }
  try {
    const saved = readScreen(dir)
    const prev = saved && req.continues && saved.head !== head && !(await req.continues(saved.head)) ? null : saved
    const outDir = path.join(dir, 'answers')
    let current = prev
    let results: ReviewerResult[] = []
    if (!prev || (prev.blocked && prev.head !== head && prev.rounds < policy.fastRounds)) {
      const round = (prev?.rounds ?? 0) + 1
      print('Phase 1 · whole review ' + round + ' of ' + policy.fastRounds)
      const reviewers = config.reviewers.map(r => ({ ...r, model: policy.fastModels[r.name] }))
      results = await req.review({ ...config, reviewers }, outDir)
      let findings
      try {
        findings = fastFindings(results, req.secrets)
      } catch (err) {
        const detail = (err as Error).message
        print(detail)
        return { verdict: 'error', round, results, outDir, detail }
      }
      current = { head, rounds: round, blocked: findings.blocked, medium: [...new Set([...(prev?.medium ?? []), ...findings.medium])] }
      save(path.join(dir, 'screen.json'), current)
    }
    if (!current) throw new Error('Missing phase 1 record')
    if (current.blocked && current.head === head) {
      const next = fastNext(policy, current.rounds, !!req.publish, !!results.length, outDir)
      print('NEXT: ' + next)
      return { verdict: 'findings', results, next, outDir, round: current.rounds }
    }
    if (current.blocked) save(path.join(dir, 'screen.json'), { ...current, blocked: false, head })
    if (current.medium.length) {
      if (req.publish) await req.publish(dir)
      else print('Medium findings queued for repository issues when pr_open opens the pull request.')
    }
    print('Phase 2 · full review process')
    return null
  } finally {
    fs.unlinkSync(claim)
  }
}

export function phaseTwo(config: PrReviewConfig): PrReviewConfig {
  const policy = config.process
  if (!policy?.fastRounds) return config
  return { ...config, reviewers: config.reviewers.map(r => r.name === 'claude' ? { ...r, model: policy.phaseTwoClaude } : r) }
}

export interface FollowUpWriter {
  create: (title: string, body: string) => Promise<number>
  link: (comment: string) => Promise<'linked' | 'refused' | 'unknown'>
  covers?: (head: string) => Promise<boolean>
}

/** One checklist per batch, a receipt for each write. A lost reply needs reconciliation,
 * never a blind second POST. No reviewer text appears outside an indented code block. */
export async function publishMediums(dir: string, number: number, secrets: readonly string[], writer: FollowUpWriter): Promise<number[]> {
  const screen = readScreen(dir)
  if (!screen || screen.blocked || !screen.medium.length) return []
  if (writer.covers && !(await writer.covers(screen.head))) throw new Error('The phase 1 findings belong to another line of work')
  const issues: number[] = []
  for (let i = 0; i < screen.medium.length;) {
    let body = 'Medium findings from phase 1 review for #' + number + '. Verify each report before acting.\n'
    do {
      body += '\n- [ ] Medium\n\n      ' + publicText(screen.medium[i++]) + '\n'
    } while (i < screen.medium.length && body.length + screen.medium[i].length < 12000)
    if (secretReason(body, secrets)) throw new Error('Phase 1 follow-up withheld because it may contain a secret')
    const key = sha256Hex(body)
    const file = path.join(dir, key + '.json')
    const marker = '<!-- mentat-review-' + key + ' -->'
    let issue: number
    if (fs.existsSync(file)) {
      issue = JSON.parse(fs.readFileSync(file, 'utf8')).issue
    } else {
      fs.writeFileSync(file, JSON.stringify({ pending: marker }), { mode: 0o600, flag: 'wx' })
      issue = await writer.create('Medium review findings for #' + number, body + '\n' + marker)
      if (Number.isSafeInteger(issue) && issue > 0) save(file, { issue })
    }
    if (!Number.isSafeInteger(issue) || issue <= 0) throw new Error('Check the issue tracker for ' + marker + ' before reconciling ' + file)
    issues.push(issue)
  }
  const comment = 'Phase 1 Medium follow-ups: ' + issues.map(n => '#' + n).join(', ')
  const linked = path.join(dir, sha256Hex(comment + '/' + number) + '.linked')
  if (!fs.existsSync(linked)) {
    fs.writeFileSync(linked, 'false', { mode: 0o600, flag: 'wx' })
    const outcome = await writer.link(comment)
    if (outcome === 'refused') fs.unlinkSync(linked)
    if (outcome !== 'linked') throw new Error('Phase 1 PR comment was not confirmed')
    save(linked, true)
  } else if (fs.readFileSync(linked, 'utf8') !== 'true') {
    throw new Error('Check PR #' + number + ' for the follow-up comment before reconciling ' + linked)
  }
  return issues
}
