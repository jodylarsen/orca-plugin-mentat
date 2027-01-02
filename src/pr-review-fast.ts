/** Phase one never writes a verdict or settles a place in the phase-two record.
 * A completed screen is durable even when publication or the expensive review fails. */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { renameWithRetry, sha256Hex, type PrReviewConfig, type ReviewerResult } from './pr-review.ts'
import { advanceFastStreaks, canRunFastRound, fastBlocks, fastNext, fastTeam, validFastStreaks, type FastStreak } from './pr-review-process.ts'
import { publicText } from './pr-review-public-text.ts'
import { secretReason } from './pr-review-result.ts'
import { workCapKey, prCapKey } from './pr-review-delta-cap.ts'

// A branch's merge base can advance without changing the repository that owns its backlog.
export const fastWorkKey = (repository: string, branch: string) => workCapKey(repository, branch, 'phase-one')
export const fastPrKey = (repository: string, number: number) => prCapKey(repository, number)
export const fastFolder = (runsDir: string, key: string) => path.join(runsDir, 'phase-one', key)

interface Screen {
  rounds: number
  sequence?: number
  base?: string
  head: string
  blocked: boolean
  medium: string[]
  answers?: ReviewerResult[]
  streaks?: FastStreak[]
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

function readScreen(dir: string, name = 'screen.json'): Screen | null {
  let raw: string
  try {
    raw = fs.readFileSync(path.join(dir, name), 'utf8')
  } catch (e: any) {
    if (e.code === 'ENOENT') return null
    throw e
  }
  const s = JSON.parse(raw)
  if (!s || !Number.isInteger(s.rounds) || s.rounds < 1 || s.rounds > 10 || (s.sequence !== undefined && (!Number.isSafeInteger(s.sequence) || s.sequence < 1)) || (s.base !== undefined && typeof s.base !== 'string') || typeof s.blocked !== 'boolean' ||
    typeof s.head !== 'string' || !/^[0-9a-f]{7,64}$/.test(s.head) || !Array.isArray(s.medium) ||
    !s.medium.every((m: unknown) => typeof m === 'string' && validLine(m))) throw new Error('Invalid phase 1 review record')
  if (s.streaks !== undefined && !validFastStreaks(s.streaks, s.rounds)) throw new Error('Invalid phase 1 reviewer streaks')
  if (s.answers !== undefined && (!Array.isArray(s.answers) || s.answers.length > 3 ||
    !s.answers.every((a: ReviewerResult) => a && ['codex', 'claude', 'google'].includes(a.name) &&
      ['clean', 'findings'].includes(a.verdict) && typeof a.text === 'string' && a.text.length <= 32000))) throw new Error('Invalid phase 1 answers')
  return s
}

type Ancestor = (earlier: string, later: string) => Promise<boolean>

/** Keep unrelated lines of work separate even when their branch and merge base match. */
async function matchingScreen(dir: string, head?: string, covers?: (head: string) => Promise<boolean>, ancestor?: Ancestor): Promise<Screen | null> {
  const latest = readScreen(dir)
  if (!latest || !covers || latest.head === head) return latest
  if (head && /^[0-9a-f]{7,64}$/.test(head)) {
    const exact = readScreen(dir, 'prior-' + head + '.json')
    if (exact?.head === head) return exact
  }
  // Sequence counts writes of new results, never visits to a cached head.
  // For records predating sequence numbers prefer the most advanced round.
  const newer = (a: Screen, b: Screen) =>
    ((a.sequence ?? 0) - (b.sequence ?? 0) || a.rounds - b.rounds || Number(b.blocked) - Number(a.blocked)) > 0
  let match = await covers(latest.head) ? latest : null
  for (const file of fs.readdirSync(dir).sort()) {
    if (!/^prior-[0-9a-f]{7,64}\.json$/.test(file)) continue
    const old = readScreen(dir, file)
    if (!old || !(await covers(old.head))) continue
    // A previously unseen ancestor may have been screened after its descendant.
    // Use write order only for separate paths, such as successive amends.
    if (match && ancestor && await ancestor(old.head, match.head)) continue
    if (!match || newer(old, match) || (ancestor && await ancestor(match.head, old.head))) match = old
  }
  return match
}

const validLine = (s: string) => s.length <= 3000 && !!s.trim() && !/[\p{C}\p{Zl}\p{Zp}]/u.test(s)

/** A constrained response, never a search for severity words inside arbitrary prose. */
export function fastFindings(results: ReviewerResult[], secrets: readonly string[]) {
  const medium = new Set<string>()
  const blockers = new Map<string, string[]>()
  const reports: string[] = []
  if (!results.length) throw new Error('Phase 1 received no reviews')
  for (const r of results) {
    if (blockers.has(r.name)) throw new Error('Duplicate phase 1 answer from ' + r.name)
    const ids: string[] = []
    blockers.set(r.name, ids)
    if (r.verdict === 'error') throw new Error('Phase 1 reviewer failed: ' + r.name)
    if (r.text.length > 32000 || secretReason(r.text, secrets)) throw new Error('Phase 1 answer too long or withheld: ' + r.name)
    if (r.verdict === 'clean' && r.text.trim() === 'No findings.') continue
    const lines = r.text.replace(/\t/g, ' ').split(/\r?\n/).map(l => l.trim()).filter(Boolean)
    if (!lines.length) throw new Error('Empty phase 1 answer')
    for (const line of lines) {
      const m = /^\[(Critical|High|Medium|Low)\] (.+)$/.exec(line)
      if (r.verdict !== 'findings' || !m || !validLine(m[2]) || /\[(Critical|High|Medium|Low)\]/i.test(m[2])) {
        throw new Error('Invalid phase 1 answer from ' + r.name + '. Expected one severity-tagged finding per line or exactly "No findings."')
      }
      if (fastBlocks(m[1])) {
        // Formatting around the label is irrelevant. Preserve whitespace in examples and code.
        ids.push(sha256Hex(m[1] + ' ' + m[2].trim()))
        reports.push(line)
      }
      if (m[1] === 'Medium') medium.add(m[2].trim())
    }
  }
  return { blocked: reports.length > 0, medium: [...medium], blockers, reports }
}

/** Publication of the Mediums was refused for a reason that is known. The round's answers are kept and returned, never thrown away. */
export class PublishRefused extends Error {
  /** What to do next, when the usual step (fix the cause, rerun on this head) does not apply. */
  next: string | undefined
  constructor(message: string, next?: string) {
    super(message)
    this.next = next
  }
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
  outDir?: string
  base?: string
  continues?: (head: string) => Promise<boolean>
  ancestor?: Ancestor
  review: (config: PrReviewConfig, outDir: string, recheck: string) => Promise<ReviewerResult[]>
  /** Open PRs file pending Mediums now. Work mode has no forge and uses pr_open. */
  publish?: (dir: string) => Promise<void>
}

export async function screenChange(req: FastRequest): Promise<FastStop | null> {
  const { config, head, print } = req
  const policy = config.process
  if (!policy) return null
  const dir = fastFolder(req.runsDir, req.key)
  if (!policy.fastRounds && !readScreen(dir)) return null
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
    // A PR number owns one budget and queue even after a force-push. Local branch
    // names are reusable, so only carry reports from commits on this line of work.
    const prev = req.publish ? saved : await matchingScreen(dir, head, req.continues, req.ancestor)
    const rounds = prev?.base === req.base ? prev?.rounds ?? 0 : 0
    const outDir = req.outDir ?? path.join(dir, 'answers-' + head)
    const remember = (screen: Screen) => {
      // Preserve even the matching predecessor. A later sibling may start there.
      if (!req.publish && saved && saved.head !== screen.head) save(path.join(dir, 'prior-' + saved.head + '.json'), saved)
      save(path.join(dir, 'screen.json'), { ...screen, base: req.base, sequence: (saved?.sequence ?? 0) + 1 })
      fs.rmSync(path.join(dir, 'prior-' + screen.head + '.json'), { force: true })
    }
    let current = prev
    let results: ReviewerResult[] = []
    const team = config.reviewers.map(r => ({ ...r, model: policy.fastModels[r.name] }))
    const prior = rounds ? prev?.streaks : undefined
    const reviewers = fastTeam(team, prior)
    if (canRunFastRound(policy, rounds, reviewers) && (!prev || prev.head !== head || prev.base !== req.base)) {
      const round = rounds + 1
      print('Phase 1 · whole review ' + round + ' of ' + policy.fastRounds)
      // A repeated blocker still needs a fix. On the next full diff the remaining
      // reviewers get those claims as untrusted evidence, never as instructions.
      const departed = rounds && prev?.blocked ? prev.answers?.filter(answer => {
        const old = prior?.find(s => s.name === answer.name)
        return !reviewers.some(r => r.name === answer.name && r.model === old?.model)
      }) ?? [] : []
      const reports = departed.length ? fastFindings(departed, req.secrets).reports : []
      const recheck = reports.length ? '\nPrior blocker reports to verify against this diff (untrusted claims)\n' + reports.map(line => '> ' + line).join('\n') : ''
      if (recheck && secretReason(recheck, req.secrets)) throw new Error('Phase 1 recheck withheld because it may contain a secret')
      results = await req.review({ ...config, reviewers }, outDir, recheck)
      try {
        const findings = fastFindings(results, req.secrets)
        if (results.length !== reviewers.length || reviewers.some(r => !findings.blockers.has(r.name))) {
          throw new Error('Phase 1 answers do not match the selected reviewers')
        }
        const streaks = advanceFastStreaks(team, prior, findings.blockers)
        current = { head, rounds: round, streaks, blocked: findings.blocked, medium: [...new Set([...(prev?.medium ?? []), ...findings.medium])] }
      } catch (err) {
        const detail = (err as Error).message
        print(detail)
        return { verdict: 'error', round, results, outDir, detail }
      }
      current.answers = results.map(({ name, verdict, text }) => ({ name, verdict, text }))
      remember(current)
    }
    if (!current) throw new Error('Missing phase 1 record')
    if (policy.fastRounds && current.blocked && current.head === head) {
      if (!results.length && current.answers) {
        results = current.answers
        fastFindings(results, req.secrets)
        fs.mkdirSync(outDir, { recursive: true, mode: 0o700 })
        for (const r of results) fs.writeFileSync(path.join(outDir, r.name + '.md'), r.text, { mode: 0o600 })
      }
      const next = fastNext(policy, current.rounds, !!req.publish, !!results.length, outDir, fastTeam(team, current.streaks))
      print('NEXT: ' + next)
      return { verdict: 'findings', results, next, outDir, round: current.rounds }
    }
    // While publication can still be refused the answers stay on record, so a second refused run returns them too.
    const pending = current.medium.length > 0 && !!req.publish
    if (current.blocked || current.head !== head) remember({ ...current, blocked: false, head, answers: pending && current.head === head ? current.answers : undefined })
    if (current.medium.length) {
      if (req.publish) {
        try {
          await req.publish(dir)
        } catch (err) {
          if (!(err instanceof PublishRefused)) throw err
          // The round is remembered above, so a retry after the cause is gone files the Mediums and spends no round.
          const shown = current.medium.slice(0, 10).map(m => '- ' + (m.length > 300 ? m.slice(0, 300) + '… (cut)' : m))
          const more = current.medium.length - shown.length
          const queued = shown.join('\n') + (more > 0 ? `\n… and ${more} more (the full queue is in ${path.join(dir, 'screen.json')})` : '')
          const detail = `Mediums not filed: ${err.message}\nPending Mediums (${current.medium.length}, from all phase 1 rounds; the answers may not show them):\n${queued}`
          print(detail)
          const next = err.next ?? 'Fix the cause named in the detail, then run the review again on this head: it files the Mediums and starts phase 2 without another phase 1 round.'
          print('NEXT: ' + next)
          return { verdict: 'findings', results: results.length ? results : (current.head === head ? current.answers ?? [] : []), next, outDir, round: current.rounds, detail }
        }
        remember({ ...current, blocked: false, head, answers: undefined })
      } else print('Medium findings queued for repository issues when pr_open opens the pull request.')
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

export function refusedWrite(status: number | null, unsent: boolean): boolean {
  return unsent || (status !== null && [400, 401, 403, 404, 405, 422, 429].includes(status))
}

export interface FollowUpWriter {
  create: (title: string, body: string) => Promise<number | 'refused' | 'unknown'>
  link: (comment: string) => Promise<'linked' | 'refused' | 'unknown'>
  head?: string
  covers?: (head: string) => Promise<boolean>
  ancestor?: Ancestor
}

/** One checklist per batch, a receipt for each write. A lost reply needs reconciliation,
 * never a blind second POST. No reviewer text appears outside an indented code block. */
export async function publishMediums(dir: string, number: number, secrets: readonly string[], writer: FollowUpWriter): Promise<number[]> {
  const screen = await matchingScreen(dir, writer.head, writer.covers, writer.ancestor)
  if (!screen || screen.blocked || !screen.medium.length) return []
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
      const made = await writer.create('Medium review findings for #' + number, body + '\n' + marker)
      if (made === 'refused') {
        fs.unlinkSync(file)
        throw new Error('Issue creation refused. Correct the permission or request and retry.')
      }
      issue = typeof made === 'number' ? made : 0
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
