/**
 * The cap on delta reviews (`ReviewProcess.deltaReviewCap`): which heads count, when a further
 * head is refused, and the words of the refusal and of the next step once the cap is reached.
 *
 * The heads that count are kept in a record of their own, `<runsDir>/delta-cap/<key>/<head>.json`,
 * one file for each head. A run folder is no good for this count: a second run on a head replaces
 * the verdict in it, also with an error, and `--out` puts the verdict somewhere else. An entry is
 * written by one atomic rename and never read, changed and written back, so two runs cannot lose
 * each other's.
 *
 * Like the other `pr-review-*.ts` files this one is run by Node directly: `node:` builtins and
 * sibling `pr-review-*.ts` imports only, erasable TypeScript only. `pr-review-process.ts` imports
 * it, so it takes only types from there.
 */
import fs from 'node:fs'
import path from 'node:path'
import { renameWithRetry, sha256Hex } from './pr-review.ts'
import type { ReviewFlow } from './pr-review-process.ts'

/** The folder under `<stateDir>/pr-review` that holds the record. No run folder has this name: theirs start with `OWNER__REPO-`, or lie in `work/`. */
export const DELTA_CAP_FOLDER = 'delta-cap'
const KEY_CHARS = 32
const HEAD_CHARS = 12
const HEAD_RE = /^[0-9a-f]{7,64}$/
const ENTRY_RE = /^([0-9a-f]{7,64})\.json$/

/** A head that counts against the cap. `findings` is null when the record does not say how its last review ended. */
export interface CountedHead {
  head: string
  findings: boolean | null
  finishedAt: number
}

/** The key of a pull request's record. The case of the repository name does not make another pull request of it. */
export const prCapKey = (repo: string, number: number): string => sha256Hex(JSON.stringify(['pr', repo.toLowerCase(), number])).slice(0, KEY_CHARS)

/**
 * The key of the record of work with no pull request: the repository key, the branch name and the
 * merge base. Nothing else tells one line of work from another once its history is rewritten, so
 * a branch name that is used again at the same merge base goes on with the count it had: the cap
 * is then reached early and the owner is asked, which is the safe side.
 */
export const workCapKey = (repo: string, branch: string, base: string): string => sha256Hex(JSON.stringify(['work', repo, branch, base])).slice(0, KEY_CHARS)

const folderOf = (runsDir: string, key: string): string => path.join(runsDir, DELTA_CAP_FOLDER, key)

function readEntry(file: string, head: string): CountedHead {
  const unknown: CountedHead = { head, findings: null, finishedAt: 0 }
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { head?: unknown; verdict?: unknown; finishedAt?: unknown } | null
    const finishedAt = typeof raw?.finishedAt === 'string' ? Date.parse(raw.finishedAt) : NaN
    if (raw?.head !== head || (raw.verdict !== 'clean' && raw.verdict !== 'findings') || !Number.isFinite(finishedAt)) return unknown
    return { head, findings: raw.verdict === 'findings', finishedAt }
  } catch {
    return unknown
  }
}

/**
 * The heads on record under `key`. An entry that cannot be read still counts, by the name of its
 * file. No record is an empty one; a record that is there and cannot be listed throws, since
 * taking it for empty would let a review past the cap.
 */
export function readCountedHeads(runsDir: string, key: string): CountedHead[] {
  const folder = folderOf(runsDir, key)
  let entries: string[]
  try {
    entries = fs.readdirSync(folder)
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT') return []
    throw new Error(`cannot read the record of delta reviews in ${folder} (${code ?? 'error'}), so the cap on delta reviews cannot be checked`)
  }
  const heads: CountedHead[] = []
  for (const entry of entries) {
    const match = ENTRY_RE.exec(entry)
    if (match) heads.push(readEntry(path.join(folder, entry), match[1]))
  }
  return heads
}

/** Put a head on record, or replace its entry with the result of a later review. Throws when it cannot be written. */
export function recordCountedHead(runsDir: string, key: string, entry: { head: string; verdict: 'clean' | 'findings'; finishedAt: string }): void {
  if (!HEAD_RE.test(entry.head)) throw new Error(`${JSON.stringify(entry.head.slice(0, 80))} is not a commit id`)
  const folder = folderOf(runsDir, key)
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
  const file = path.join(folder, `${entry.head}.json`)
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify({ schema: 1, head: entry.head, verdict: entry.verdict, finishedAt: entry.finishedAt }) + '\n', { mode: 0o600 })
    renameWithRetry(tmp, file)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
}

/**
 * Every head that counts: those on record, and those of the delta runs still in the run folders
 * (`fromRuns`), which is all there is of a review from before the record was kept. Of two entries
 * for one head the one that finished later stands.
 */
export function countedHeads(runsDir: string, key: string, fromRuns: readonly CountedHead[]): CountedHead[] {
  const byHead = new Map<string, CountedHead>()
  for (const entry of [...readCountedHeads(runsDir, key), ...fromRuns]) {
    const known = byHead.get(entry.head)
    if (!known || entry.finishedAt > known.finishedAt) byHead.set(entry.head, entry)
  }
  return [...byHead.values()]
}

export interface DeltaCapState {
  /** The distinct heads that count, without the head under review unless it counts already. */
  heads: string[]
  /** The head under review is not among them: reviewing it would be one more. */
  isNew: boolean
  /** As many heads count as the process allows, or more. */
  reached: boolean
  /** The counted head whose review finished last. */
  last: CountedHead | null
}

export function deltaCapState(cap: number, counted: readonly CountedHead[], head: string): DeltaCapState {
  const heads = [...new Set(counted.map((c) => c.head))]
  const last = counted.reduce<CountedHead | null>((best, c) => (!best || c.finishedAt > best.finishedAt ? c : best), null)
  return { heads, isNew: !heads.includes(head), reached: heads.length >= cap, last }
}

/**
 * Put the head of a review that was given on record, and say how many heads then count. A delta
 * review counts, and so does any review of a head once the cap is reached: that one ran because
 * the owner allowed it, or the head counted already. A run in which a reviewer gave no review
 * counts for nothing and takes nothing from the record. `problem` is why the entry could not be
 * written; the head is then still counted for the next step of this run.
 */
export function recordReview(runsDir: string, key: string, state: DeltaCapState, review: { head: string; verdict: 'clean' | 'findings' | 'error'; isDelta: boolean; finishedAt: string }): { round: number; problem: unknown } {
  const { head, verdict, finishedAt } = review
  if (verdict === 'error' || !(review.isDelta || state.reached)) return { round: state.heads.length, problem: null }
  let problem: unknown = null
  try {
    recordCountedHead(runsDir, key, { head, verdict, finishedAt })
  } catch (err) {
    problem = err ?? new Error('unknown error')
  }
  return { round: state.isNew ? state.heads.length + 1 : state.heads.length, problem }
}

const unitOf = (flow: ReviewFlow): string => (flow === 'work' ? 'line of work' : 'pull request')
const thingOf = (flow: ReviewFlow): string => (flow === 'work' ? 'work' : 'pull request')
/** Both ways to say that the owner allowed one more review: a session may start its reviews with the command or with the MCP tool, whichever it used last. */
const ALLOWED = '--delta-after-cap (review_work: "delta_after_cap": true)'
const OWNER_BRIEF = 'the finding, its failure scenario and whether it can occur in the shipped program'

/**
 * Why a review of `head` is refused, or null. Once the cap is reached no further head is reviewed
 * by the tool itself, whatever kind of review it would be: a session that goes on fixing and
 * reviewing gets this each time, and rewriting the history so that the tool would pick a whole
 * review gets it too. A head that counts already is the same review again and is never refused.
 * The words are about the head that is not reviewed; merging is offered only when the last
 * counted review left a finding to decide on.
 */
export function deltaCapRefusal(cap: number, state: DeltaCapState, head: string, flow: ReviewFlow): string | null {
  if (!state.isNew || !state.reached) return null
  const short = head.slice(0, HEAD_CHARS)
  const n = state.heads.length
  const merge =
    state.last?.findings === true
      ? ` The last of those reviews, of head ${state.last.head.slice(0, HEAD_CHARS)}, had findings, so the owner may also merge and file the finding as a follow-up. Give the owner ${OWNER_BRIEF}, and say that head ${short} is not reviewed.`
      : ''
  return (
    `delta reviews stop at ${cap} on one ${unitOf(flow)}, and ${n} head${n === 1 ? ' has' : 's have'} had one. ` +
    `Head ${short} is not reviewed, and no further head is reviewed before the owner decides. ` +
    `Do not fix and review again by yourself: put the decision to the owner: allow one more review, of this head, or hold the ${thingOf(flow)}.` +
    merge +
    ` Only when the owner has allowed one more review, start it again with ${ALLOWED}: it lets this one head through.`
  )
}

export interface DeltaCapStepInput {
  kind: 'whole' | 'delta'
  /** The heads that count after this run. */
  round: number
  cap: number
  head: string
  flow: ReviewFlow
  /** Which findings block in this review, as a sentence. */
  blocks: string
  /** What to do with the findings that do not block, as a sentence that starts with a space; may be empty. */
  rest: string
}

/**
 * The next step after a review with findings once the cap is reached: the session does not fix and
 * review again, the owner decides. The command it names for the owner's "once more" is one the
 * tool takes as it stands.
 */
export function deltaCapStep(input: DeltaCapStepInput): string {
  const { kind, round, cap, flow } = input
  const which =
    kind === 'delta'
      ? round === cap
        ? `This was the last delta review (${round} of ${cap}).`
        : `This delta review was past the cap (delta review ${round}, cap ${cap}).`
      : `The delta reviews of this ${unitOf(flow)} are used up (${round === cap ? `${round} of ${cap}` : `${round}, cap ${cap}`}).`
  const again =
    flow === 'pr'
      ? `push, and review with --delta-from ${input.head.slice(0, HEAD_CHARS)} --repo-dir DIR ${ALLOWED}`
      : `${flow === 'work' ? 'commit' : 'commit and push'}, and start the review with ${ALLOWED}`
  return (
    `${which} ${input.blocks} ` +
    `If there is one, do not fix it and review again by yourself: put the decision to the owner: merge and file the finding as a follow-up, fix it and review once more, or hold the ${thingOf(flow)}. ` +
    `Give the owner ${OWNER_BRIEF}.` +
    input.rest +
    ` Only when the owner has chosen to fix and review once more: fix it, ${again}.`
  )
}
