/**
 * The cap on delta reviews (`ReviewProcess.deltaReviewCap`): which heads count, how a run takes
 * its place before the reviewers are asked, when a further head is refused, and the words of the
 * refusal and of the next step once the cap is reached.
 *
 * Every review that was given is kept in a record of its own,
 * `<runsDir>/delta-cap/<key>/<head>.json`, one file for each head, with the kind of review (and
 * `<head>.delta` beside it once a delta review of the head was given, which no later entry takes
 * back). The
 * run folders are no good for this count: a second run on a head replaces the verdict in its
 * folder, also with an error, and `--out` puts the verdict somewhere else. Against the cap count
 * every head with a delta review, and every head reviewed after the first `wholeRoundCap` heads
 * whatever kind its review was: a history that is rewritten after every review gets whole reviews
 * only, and those must use the delta reviews up as well.
 *
 * A run writes a place of its own for its head, `<head>.<run>.pending`, before the reviewers are
 * asked (`admitReview`) and looks at the record again after that, so two runs that overlap cannot
 * both take the last place, and a record that cannot be written stops the run before anything is
 * reviewed. A head counts while it has an entry or the place of any run that may still be going.
 * No run writes over or removes what another wrote, but for the entry of a review that was given,
 * which is replaced whole by the next review of that head.
 *
 * Like the other `pr-review-*.ts` files this one is run by Node directly: `node:` builtins and
 * sibling `pr-review-*.ts` imports only, erasable TypeScript only. `pr-review-process.ts` imports
 * it, so it takes only types from there.
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { renameWithRetry, sha256Hex, type PrReviewConfig } from './pr-review.ts'
import type { ReviewFlow } from './pr-review-process.ts'

/** The folder under `<stateDir>/pr-review` that holds the record. No run folder has this name: theirs start with `OWNER__REPO-`, or lie in `work/`. */
export const DELTA_CAP_FOLDER = 'delta-cap'
const KEY_CHARS = 32
const HEAD_CHARS = 12
const HEAD_RE = /^[0-9a-f]{7,64}$/
const ENTRY_RE = /^([0-9a-f]{7,64})\.json$/
const TOKEN_RE = /^[A-Za-z0-9-]{1,64}$/
/** Says that a delta review of the head was given. Created once and never removed, so that no later entry can take that back. */
const DELTA_RE = /^([0-9a-f]{7,64})\.delta$/
const CLAIM_RE = /^([0-9a-f]{7,64})\.([A-Za-z0-9-]{1,64})\.pending$/
const MINUTE_MS = 60_000
/** Reviewers a run can have, each asked at most twice, and time for the forge, git and a wait for a free slot. */
const MAX_REVIEWERS = 3
const PENDING_SLACK_MINUTES = 30

export type ReviewKind = 'whole' | 'delta'

/**
 * One head on record. `kind` is null for an entry that cannot be read: it counts as a delta review.
 * `pending`: a run holds this place and has not ended; `findings` is then null and `finishedAt` 0.
 */
export interface RecordedHead {
  head: string
  kind: ReviewKind | null
  findings: boolean | null
  /** When the head was first on record: the order of the heads goes by it. */
  firstAt: number
  finishedAt: number
  pending: boolean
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

/**
 * How long the place of a run that has not ended is counted. A run that was killed never gives its
 * place up, and it must not hold it for ever; a run that is alive must not lose it. So: the longest
 * a run of these settings takes (the CI wait, every reviewer asked twice) and half an hour more.
 */
export const pendingMaxAgeMs = (config: Pick<PrReviewConfig, 'ciWaitMinutes' | 'noCiGraceMinutes' | 'reviewerTimeoutMinutes'>): number =>
  (config.ciWaitMinutes + config.noCiGraceMinutes + 2 * config.reviewerTimeoutMinutes * MAX_REVIEWERS + PENDING_SLACK_MINUTES) * MINUTE_MS

const folderOf = (runsDir: string, key: string): string => path.join(runsDir, DELTA_CAP_FOLDER, key)
const fileOf = (runsDir: string, key: string, head: string): string => path.join(folderOf(runsDir, key), `${head}.json`)
/** The place of one run on a head: a file of its own, so that no run writes over, or removes, what another wrote. */
const claimOf = (runsDir: string, key: string, head: string, token: string): string => path.join(folderOf(runsDir, key), `${head}.${token}.pending`)
const codeOf = (err: unknown): string => (err as NodeJS.ErrnoException | null)?.code ?? 'error'
const cannotWrite = (runsDir: string, key: string, err: unknown): Error =>
  new Error(`cannot write the record of reviews in ${folderOf(runsDir, key)} (${codeOf(err)}), so the cap on delta reviews cannot be kept`)

function checkHead(head: string): void {
  if (!HEAD_RE.test(head)) throw new Error(`${JSON.stringify(head.slice(0, 80))} is not a commit id`)
}

interface StoredEntry extends RecordedHead {
  /** Of a pending entry: which run wrote it. */
  token: string | null
  /** Of a pending entry: when it was written last. */
  startedAt: number
}

const timeOf = (value: unknown): number => (typeof value === 'string' ? Date.parse(value) : NaN)

/** An entry file, or null when there is none. One that is there and cannot be understood counts as a delta review of unknown result. */
function readEntry(file: string, head: string): StoredEntry | null {
  const unknown: StoredEntry = { head, kind: null, findings: null, firstAt: 0, finishedAt: 0, pending: false, token: null, startedAt: 0 }
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err) {
    return codeOf(err) === 'ENOENT' || codeOf(err) === 'ENOTDIR' ? null : unknown
  }
  try {
    const raw = JSON.parse(text) as Record<string, unknown> | null
    const firstAt = timeOf(raw?.firstAt)
    if (raw?.head !== head || (raw.kind !== 'whole' && raw.kind !== 'delta') || !Number.isFinite(firstAt)) return unknown
    if (raw.pending === true) {
      const startedAt = timeOf(raw.startedAt)
      if (typeof raw.token !== 'string' || !Number.isFinite(startedAt)) return unknown
      return { head, kind: raw.kind, findings: null, firstAt, finishedAt: 0, pending: true, token: raw.token, startedAt }
    }
    const finishedAt = timeOf(raw.finishedAt)
    if ((raw.verdict !== 'clean' && raw.verdict !== 'findings') || !Number.isFinite(finishedAt)) return unknown
    return { head, kind: raw.kind, findings: raw.verdict === 'findings', firstAt, finishedAt, pending: false, token: null, startedAt: 0 }
  } catch {
    return unknown
  }
}

/**
 * The place of a run that has not ended, or null when it is gone. One that cannot be understood
 * is taken for a delta review's, as old as its file.
 */
function readClaim(file: string, head: string, now: number): StoredEntry | null {
  const pending = { head, findings: null, finishedAt: 0, pending: true, token: null }
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown> | null
    const startedAt = timeOf(raw?.startedAt)
    if (raw?.head === head && (raw.kind === 'whole' || raw.kind === 'delta') && Number.isFinite(startedAt)) return { ...pending, kind: raw.kind, firstAt: startedAt, startedAt }
  } catch (err) {
    if (codeOf(err) === 'ENOENT') return null
  }
  let written = now
  try {
    written = fs.statSync(file).mtimeMs
  } catch (err) {
    if (codeOf(err) === 'ENOENT') return null
  }
  return { ...pending, kind: null, firstAt: written, startedAt: written }
}

/** Two places on one head are one head: a delta review if either is one, taken when the first was. */
const joined = (a: StoredEntry, b: StoredEntry): StoredEntry => ({
  ...a,
  kind: a.kind === b.kind ? a.kind : a.kind === null || b.kind === null ? null : 'delta',
  firstAt: Math.min(a.firstAt, b.firstAt),
  startedAt: Math.max(a.startedAt, b.startedAt)
})

/** The files of a record. No folder is an empty record; one that cannot be listed throws. */
function namesIn(folder: string): string[] {
  try {
    return fs.readdirSync(folder)
  } catch (err: unknown) {
    if (codeOf(err) === 'ENOENT') return []
    throw new Error(`cannot read the record of reviews in ${folder} (${codeOf(err)}), so the cap on delta reviews cannot be checked`)
  }
}

/** Every place under `key`, of any age. No folder is no place. */
function readClaims(runsDir: string, key: string, now: number): StoredEntry[] {
  const folder = folderOf(runsDir, key)
  const names = namesIn(folder)
  const claims: StoredEntry[] = []
  for (const name of names) {
    const match = CLAIM_RE.exec(name)
    const claim = match ? readClaim(path.join(folder, name), match[1], now) : null
    if (claim) claims.push(claim)
  }
  return claims
}

function readStored(runsDir: string, key: string, now: number, maxAgeMs: number, between?: () => void): StoredEntry[] {
  const folder = folderOf(runsDir, key)
  // The places first, the entries after them: a run that settles writes its entry before it removes
  // its place, so a head that is settled meanwhile is found in one of the two.
  const places = new Map<string, StoredEntry>()
  for (const claim of readClaims(runsDir, key, now)) {
    // The place of a run that never ended is not counted for ever.
    if (now - claim.startedAt > maxAgeMs) continue
    const other = places.get(claim.head)
    places.set(claim.head, other ? joined(other, claim) : claim)
  }
  between?.()
  const names = namesIn(folder)
  const deltas = new Set(names.map((name) => DELTA_RE.exec(name)?.[1]))
  const entries = new Map<string, StoredEntry>()
  for (const name of names) {
    const match = ENTRY_RE.exec(name)
    const entry = match ? readEntry(path.join(folder, name), match[1]) : null
    if (!entry || (entry.pending && now - entry.startedAt > maxAgeMs)) continue
    // A delta review that was given, or that a run may still be giving, is never hidden by a whole review of the head.
    const place = places.get(entry.head)
    const delta = entry.kind === 'whole' && (deltas.has(entry.head) || (place !== undefined && place.kind !== 'whole'))
    entries.set(entry.head, delta ? { ...entry, kind: 'delta' } : entry)
  }
  // A head counts while it has an entry or the place of any run that may still be going.
  return [...entries.values(), ...[...places.values()].filter((place) => !entries.has(place.head))]
}

const shown = ({ head, kind, findings, firstAt, finishedAt, pending }: StoredEntry): RecordedHead => ({ head, kind, findings, firstAt, finishedAt, pending })

/**
 * The heads on record under `key`: the reviews that were given, and the places of runs that have
 * not ended and are not older than `maxAgeMs`. No record is an empty one; a record that is there
 * and cannot be listed throws, since taking it for empty would let a review past the cap.
 */
export function readRecord(runsDir: string, key: string, now: number, maxAgeMs: number, between?: () => void): RecordedHead[] {
  return readStored(runsDir, key, now, maxAgeMs, between).map(shown)
}

const iso = (ms: number): string => new Date(ms).toISOString()

/** Write an entry whole, in place of what is there. */
function replaceEntry(runsDir: string, key: string, head: string, body: Record<string, unknown>): void {
  const file = fileOf(runsDir, key, head)
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.mkdirSync(folderOf(runsDir, key), { recursive: true, mode: 0o700 })
    fs.writeFileSync(tmp, JSON.stringify({ schema: 1, head, ...body }) + '\n', { mode: 0o600 })
    renameWithRetry(tmp, file)
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      // The folder itself is what cannot be used: there is no temporary file to remove.
    }
    throw cannotWrite(runsDir, key, err)
  }
}

/** Write an entry only when the head has none. False when it has one. */
function createEntry(runsDir: string, key: string, head: string, body: Record<string, unknown>): boolean {
  try {
    fs.mkdirSync(folderOf(runsDir, key), { recursive: true, mode: 0o700 })
  } catch (err) {
    throw cannotWrite(runsDir, key, err)
  }
  try {
    fs.writeFileSync(fileOf(runsDir, key, head), JSON.stringify({ schema: 1, head, ...body }) + '\n', { mode: 0o600, flag: 'wx' })
    return true
  } catch (err) {
    if (codeOf(err) === 'EEXIST') return false
    throw cannotWrite(runsDir, key, err)
  }
}

function markDelta(runsDir: string, key: string, head: string): void {
  try {
    fs.mkdirSync(folderOf(runsDir, key), { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(folderOf(runsDir, key), `${head}.delta`), '', { mode: 0o600, flag: 'wx' })
  } catch (err) {
    if (codeOf(err) !== 'EEXIST') throw cannotWrite(runsDir, key, err)
  }
}

/** A review found in the run folders: all there is of a review from before the record was kept. */
export interface FoundReview {
  head: string
  kind: ReviewKind
  verdict: 'clean' | 'findings'
  finishedAt: number
}

/**
 * Put the reviews found in the run folders on record, each head that has no entry yet. Called at
 * the start of every run, before any verdict is removed: a later run on a head may replace its
 * verdict with an error, and the head must stay counted. Of several runs on one head: a delta
 * review if any was one, the time of the first, the result of the last. Throws when an entry
 * cannot be written.
 */
export function importReviews(runsDir: string, key: string, found: readonly FoundReview[]): void {
  const byHead = new Map<string, FoundReview[]>()
  for (const review of found) {
    if (!HEAD_RE.test(review.head) || !Number.isFinite(review.finishedAt)) continue
    byHead.set(review.head, [...(byHead.get(review.head) ?? []), review])
  }
  for (const [head, runs] of byHead) {
    if (fs.existsSync(fileOf(runsDir, key, head))) continue
    const last = runs.reduce((a, b) => (b.finishedAt > a.finishedAt ? b : a))
    const firstAt = Math.min(...runs.map((r) => r.finishedAt))
    createEntry(runsDir, key, head, { kind: runs.some((r) => r.kind === 'delta') ? 'delta' : 'whole', verdict: last.verdict, firstAt: iso(firstAt), finishedAt: iso(last.finishedAt) })
  }
}

export interface CapLimits {
  /** `deltaReviewCap` of the process. */
  cap: number
  /** `wholeRoundCap` of the process: so many heads may have a whole review that does not count. */
  wholeCap: number
}

export interface CapState {
  /** The heads that count against the cap, the places of runs that have not ended among them. */
  counted: number
  /** Those of them whose review was given. */
  settled: number
  /** Every head on record. */
  total: number
  /** The head under review is not on record: reviewing it would be one more. */
  isNew: boolean
  /** The counted head whose review ended last. */
  last: RecordedHead | null
}

/** The entries that count: every one that is no whole review, and every one after the first `wholeCap` heads. */
function countedOf(record: readonly RecordedHead[], wholeCap: number): RecordedHead[] {
  const ordered = [...record].sort((a, b) => a.firstAt - b.firstAt || (a.head < b.head ? -1 : 1))
  return ordered.filter((entry, i) => entry.kind !== 'whole' || i >= wholeCap)
}

export function capState(record: readonly RecordedHead[], head: string, limits: CapLimits): CapState {
  const counted = countedOf(record, limits.wholeCap)
  const given = counted.filter((e) => !e.pending)
  return {
    counted: counted.length,
    settled: given.length,
    total: record.length,
    isNew: !record.some((e) => e.head === head),
    last: given.reduce<RecordedHead | null>((best, e) => (!best || e.finishedAt > best.finishedAt ? e : best), null)
  }
}

/** Whether a review of a head that is not on record must be refused, judged from the other heads. */
function overCap(others: readonly RecordedHead[], kind: ReviewKind, limits: CapLimits): boolean {
  const wouldCount = kind === 'delta' || others.length >= limits.wholeCap
  return wouldCount && countedOf(others, limits.wholeCap).length >= limits.cap
}

export interface AdmitRequest {
  head: string
  kind: ReviewKind
  limits: CapLimits
  /** The caller says that the owner allowed one more review (`--delta-after-cap`). */
  allowed: boolean
  now: number
  maxAgeMs: number
  /** Names this run: only the run that wrote a pending entry removes it. */
  token: string
  /** Called after this run's place is written and before it looks again (tests). */
  reserved?: () => void
  /** Called after this run read the record and before it writes its place (tests). */
  looked?: () => void
}

export type Admission =
  | { admitted: true; /** Set when this run wrote a place of its own and so must give it up when it ends. */ token: string | null; state: CapState }
  | { admitted: false; /** A run that has not ended holds the last place: wait, do not ask the owner. */ busy: boolean; state: CapState }

/** Why a head was refused: for the cap, or only because a run that is still going holds the last place. */
function refusedFor(others: readonly RecordedHead[], head: string, limits: CapLimits): Admission {
  const state = capState(others, head, limits)
  return { admitted: false, busy: state.settled < limits.cap, state }
}

/**
 * Take the place of a review of `head` before the reviewers are asked. A head whose review was
 * given is the same review again and is always let in. Any other head is refused once the cap is
 * reached, whatever kind of review it would be, unless the owner allowed it. Otherwise the run
 * writes a place of its own, a file no other run writes or removes, and the record is read again:
 * the run goes on only when the other heads still leave it room. Of two runs that do this at the
 * same moment each sees the other's place, since each writes before it looks, so at most one of
 * them goes on. Nothing that is there is ever written over: a head stays counted while it has an
 * entry or the place of any run that may still be going. Throws when the record cannot be read or
 * written: nothing is then reviewed.
 */
export function admitReview(runsDir: string, key: string, req: AdmitRequest): Admission {
  const { head, kind, limits } = req
  checkHead(head)
  if (!TOKEN_RE.test(req.token)) throw new Error('the name of this run cannot name its place in the record of reviews')
  const known = readStored(runsDir, key, req.now, req.maxAgeMs)
  if (known.some((e) => e.head === head && !e.pending)) return { admitted: true, token: null, state: capState(known.map(shown), head, limits) }
  const before = known.filter((e) => e.head !== head).map(shown)
  if (!req.allowed && overCap(before, kind, limits)) return refusedFor(before, head, limits)
  req.looked?.()
  try {
    fs.mkdirSync(folderOf(runsDir, key), { recursive: true, mode: 0o700 })
    fs.writeFileSync(claimOf(runsDir, key, head, req.token), JSON.stringify({ schema: 1, head, kind, startedAt: iso(req.now) }) + '\n', { mode: 0o600, flag: 'wx' })
  } catch (err) {
    throw cannotWrite(runsDir, key, err)
  }
  req.reserved?.()
  const others = readStored(runsDir, key, req.now, req.maxAgeMs).filter((e) => e.head !== head).map(shown)
  if (!req.allowed && overCap(others, kind, limits)) {
    releaseReview(runsDir, key, head, req.token)
    return refusedFor(others, head, limits)
  }
  return { admitted: true, token: req.token, state: capState(others, head, limits) }
}

/** Give up the place this run took, when it ends without a review or its review is on record. Only its own place is removed; never throws. */
export function releaseReview(runsDir: string, key: string, head: string, token: string): void {
  try {
    if (HEAD_RE.test(head) && TOKEN_RE.test(token)) fs.rmSync(claimOf(runsDir, key, head, token), { force: true })
  } catch {
    // The place then stays until it is too old to count.
  }
}

/**
 * Put a review that was given on record, in place of the entry of an earlier review of the head if
 * there is one. The head keeps the time it was first on record, which is that of the first place a
 * run took on it, and a head that had a delta review stays one. Throws when the entry cannot be written: the review then does not count
 * and the run must not end with a verdict.
 */
export function settleReview(runsDir: string, key: string, review: { head: string; kind: ReviewKind; verdict: 'clean' | 'findings'; now: number; /** Called after the head's entry was read and before it is written (tests). */ read?: () => void }): void {
  checkHead(review.head)
  const earlier = readEntry(fileOf(runsDir, key, review.head), review.head)
  const kind: ReviewKind = review.kind === 'delta' || (earlier !== null && earlier.kind !== 'whole') ? 'delta' : 'whole'
  review.read?.()
  let places: StoredEntry[] = []
  try {
    places = readClaims(runsDir, key, review.now).filter((claim) => claim.head === review.head)
  } catch {
    // A folder that cannot be listed cannot be written either: the write below says so.
  }
  const firstAt = earlier && earlier.firstAt > 0 ? earlier.firstAt : Math.min(review.now, ...places.map((claim) => claim.firstAt))
  // Another run may write a whole review of this head over the entry: the delta review is marked in a file of its own first.
  if (kind === 'delta') markDelta(runsDir, key, review.head)
  replaceEntry(runsDir, key, review.head, { kind, verdict: review.verdict, firstAt: iso(firstAt), finishedAt: iso(review.now) })
}

export interface PlaceRequest {
  head: string
  kind: ReviewKind
  limits: CapLimits
  allowed: boolean
  flow: ReviewFlow
  now: number
  maxAgeMs: number
}

/** The place a run holds in the record from before the reviewers are asked until it ends. */
export interface ReviewPlace {
  /** The review was given: put it on record, and say how many heads then count. Throws when it cannot be written. */
  settle: (verdict: 'clean' | 'findings', now: number) => number
  /** The run ends without a review. Does nothing once `settle` was called. */
  release: () => void
}

/**
 * What a run does before anything is reviewed or removed: put the reviews found in the run folders
 * on record, then take its place. `refusal` is what the run is told when it gets none. Throws when
 * the record cannot be read or written.
 */
export function takePlace(runsDir: string, key: string, found: readonly FoundReview[], req: PlaceRequest): { refusal: string; place: null } | { refusal: null; place: ReviewPlace } {
  importReviews(runsDir, key, found)
  const admission = admitReview(runsDir, key, { ...req, token: randomUUID() })
  if (!admission.admitted) return { refusal: capRefusal(req.limits.cap, admission.state, req.head, req.flow, admission.busy), place: null }
  let token = admission.token
  return {
    refusal: null,
    place: {
      settle: (verdict, now) => {
        // A review that was given and could not be written keeps its place, and so stays counted while that is fresh.
        const mine = token
        token = null
        settleReview(runsDir, key, { head: req.head, kind: req.kind, verdict, now })
        if (mine) releaseReview(runsDir, key, req.head, mine)
        return capState(readRecord(runsDir, key, now, req.maxAgeMs), req.head, req.limits).counted
      },
      release: () => {
        if (token) releaseReview(runsDir, key, req.head, token)
        token = null
      }
    }
  }
}

/**
 * Whether a review of this head would be refused for the cap, without taking a place: for a run
 * that is refused for another reason of the process and must say the cap first. Null when not.
 */
export function capWouldRefuse(runsDir: string, key: string, found: readonly FoundReview[], req: PlaceRequest): string | null {
  importReviews(runsDir, key, found)
  const record = readRecord(runsDir, key, req.now, req.maxAgeMs)
  // As `admitReview` judges: only a head whose review was given is let in whatever the count, and a head is not one of its own others.
  if (req.allowed || record.some((e) => e.head === req.head && !e.pending)) return null
  const others = record.filter((e) => e.head !== req.head)
  if (!overCap(others, req.kind, req.limits)) return null
  const state = capState(others, req.head, req.limits)
  return capRefusal(req.limits.cap, state, req.head, req.flow, state.settled < req.limits.cap)
}

/** What a run says when the reviewers answered and the review could not be put on record. */
export const notRecorded = (reason: string): string =>
  `the reviewers answered, but the review could not be put on record for the cap on delta reviews (${reason}), so it does not count and no verdict was stored. Put the record folder right and run the same review again.`

/** The next step of such a run. */
export const NOT_RECORDED_STEP = 'This run is neither clean nor a round: its review is not on record. Run the same review again once the record folder can be written; do not merge on this result.'

const unitOf = (flow: ReviewFlow): string => (flow === 'work' ? 'line of work' : 'pull request')
const thingOf = (flow: ReviewFlow): string => (flow === 'work' ? 'work' : 'pull request')
/** Both ways to say that the owner allowed one more review: a session may start its reviews with the command or with the MCP tool, whichever it used last. */
const ALLOWED = '--delta-after-cap (review_work: "delta_after_cap": true)'
const OWNER_BRIEF = 'the finding, its failure scenario and whether it can occur in the shipped program'

/**
 * What a refused run is told. Once the cap is reached no further head is reviewed by the tool
 * itself, whatever kind of review it would be: a session that goes on fixing and reviewing gets
 * this each time, and rewriting the history so that the tool would pick a whole review gets it
 * too. The words are about the head that is not reviewed; merging is offered only when the last
 * counted review left a finding to decide on. `busy`: the cap is not reached, a run that is
 * still going holds the last place; that is no decision of the owner's.
 */
export function capRefusal(cap: number, state: CapState, head: string, flow: ReviewFlow, busy: boolean): string {
  const short = head.slice(0, HEAD_CHARS)
  const start = `delta reviews stop at ${cap} on one ${unitOf(flow)}, and `
  if (busy) return `${start}a review that is still running holds the last of them. Head ${short} is not reviewed. Wait for that review to end, then start this one again.`
  const n = state.counted
  const merge =
    state.last?.findings === true
      ? ` The last of those reviews, of head ${state.last.head.slice(0, HEAD_CHARS)}, had findings, so the owner may also merge and file the finding as a follow-up. Give the owner ${OWNER_BRIEF}, and say that head ${short} is not reviewed.`
      : ''
  return (
    `${start}${n} head${n === 1 ? ' already counts' : 's already count'} against that. ` +
    `Head ${short} is not reviewed, and no further head is reviewed before the owner decides. ` +
    `Do not fix and review again by yourself: put the decision to the owner: allow one more review, of this head, or hold the ${thingOf(flow)}.` +
    merge +
    ` Only when the owner has allowed one more review, start it again with ${ALLOWED}: it lets this one head through.`
  )
}

export interface DeltaCapStepInput {
  kind: ReviewKind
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
