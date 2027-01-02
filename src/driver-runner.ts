/**
 * One pass of the session driver (docs/session-driver.md section 7): read, decide, store, act.
 *
 * Every dependency is injected and a pass never throws. A session is decided on in one synchronous
 * step (read its record, decide, write), so the owner's changes from the panel and the end of a gate
 * job can come at any time without being lost.
 */
import { isDeepStrictEqual } from 'node:util'
import { resolveThroughLinks } from './open-target'
import { chatReadsText, earlierReadsText } from './driver-chat-message'
import type { ChatReadCounts } from './driver-chat-types'
import { forgesNotAsked, trackForges, type ForgeNews } from './driver-forge-health'
import type { ForgeHealth, ForgeHostReads } from './driver-forge-types'
import { MAX_MAIL_LINES, causeLines, datedLine, newsMail } from './driver-news-mail'
import { appendNewsWithBacklog, newsEntries } from './driver-news-file'
import { cleanText } from './driver-scrub'
import { storedSender, storedStretch, trackSender, trackStandstill, type SenderHealth, type Stretch } from './driver-sender'
import { shownClosing, trackFolder, type FolderHealth, type FolderState } from './driver-folder-health'
import { bootTimeMs, orcaRuntimeId, readList, listSessions } from './driver-facts'
import { judge, type Bench, type LastLook } from './driver-judge'
import { carryOut } from './driver-pass-actions'
import { closeFinishedSessions } from './driver-close-pass'
import { retireDue } from './driver-retire-step'
import {
  LOCAL_HOST,
  collectRemoteFacts,
  createGitReader,
  drivenByWorktree,
  eachLimited,
  goneIdentity,
  heldDoubleOf,
  readChatMessages,
  readWorld,
  sessionLabel,
  shadowOf,
  type FactContext,
  type RemoteFacts,
  type Target,
  type World
} from './driver-pass-facts'
import { changeRecord, entryFor, errorText, journal, storeFailed, type DriverPassDeps, type NudgeSendResult, type Outcome, type PassRun } from './driver-pass-run'
import { canonicalPath } from './driver-place'
import { projectNameProblems } from './driver-project-names'
import type { PolicyState } from './driver-policy-store'
import type { DriverRuntimeSettings } from './driver-settings'
import { appendJournal, archiveRecord, listRecords, readHeartbeat, readJournalTail, readRecord, writeHeartbeat, writeRecord, type DriverHeartbeat } from './driver-store'
import type { DriverRecord, DriverSessionView, DriverView, JournalEntry, SessionIdentity, WorkState } from './driver-types'
import { RECENT_ENTRIES, buildDriverView, checkRows } from './driver-view'
import { hostNamesOf, isHostOff } from './driver-host-names'
import { isObserved } from './session-driver-guards'
import { mergeReadAt, openMerges } from './session-driver-merge'
import { initialRecord, recordNudge, transferWork, withAdvisoryRun, withIntent } from './session-driver'
import { hasOwnersSay } from './session-driver-work'
import { isForgeRead, workKey } from './work-item'
import { withoutMarks, withoutNews } from './driver-withheld-news'
import { workStateLabel } from './work-states'

export type { DriverPassDeps, GateRunRequest, NudgeRequest, NudgeSendResult } from './driver-pass-run'

const CONCURRENCY = 4
/** A record that only has a new `lastSeenAt` is written this often. */
const SEEN_WRITE_MS = 10 * 60_000
export const ARCHIVE_AFTER_MS = 24 * 60 * 60_000
/** Unfinished work whose session is gone is looked at, and listed, this long while its worktree is there. */
export const LOST_WORK_KEPT_MS = 14 * 24 * 60 * 60_000
const MAX_NOTIFICATIONS = 5
const NOTIFICATION_TITLE = 'Mentat driver'
/** Work in these states loses nothing when its worktree is removed. */
const FINISHED: ReadonlySet<WorkState> = new Set<WorkState>(['merged', 'done', 'unmanaged'])

export interface DriverPassResult {
  view: DriverView
  /** The rows for the supervisor's check, also those the view leaves out. Absent when the sessions were not judged. */
  rows?: DriverSessionView[]
  /** What the view's rows and those for the supervisor's check are made from; its sessions are judged again after an owner action. Absent when the sessions were not judged. */
  look?: LastLook
  /** Why the pass sent and ran nothing, or null. */
  blocked?: string | null
  /** Another process holds the lock: nothing was read or written. */
  skipped?: string
  /** Why the pass ended before it judged the sessions. */
  error?: string
  changed: boolean
  sent: number
  started: number
  errors: string[]
}

// ---------------------------------------------------------------------------
// Deciding on one session
// ---------------------------------------------------------------------------

/** What an earlier pass or process left unfinished. Whether a message left cannot be learned: it counts as sent. */
function recoverIntent(run: PassRun, before: DriverRecord | null): { record: DriverRecord | null; recovered: boolean } {
  const isLost = before?.advisoryRun && run.deps.gateJob()?.requestKey !== before.advisoryRun.requestKey
  const record = before && isLost ? withAdvisoryRun(before, null) : before
  const intent = record?.intent
  if (!record || !intent) return { record, recovered: false }
  if (intent.action === 'run-gates' && run.deps.gateJob()?.requestKey === intent.requestKey) return { record, recovered: false }
  const cleared = withIntent(record, null)
  if (intent.action !== 'nudge') return { record: cleared, recovered: false }
  return { record: recordNudge(cleared, { at: intent.startedAt, rule: intent.rule, factsKey: intent.factsKey, result: 'unknown' }), recovered: true }
}

/** Whether the record carries the work with this key, or remembers it. */
const knowsWork = (record: DriverRecord | null, key: string): boolean =>
  record?.work?.key === key || (record?.pastWork ?? []).some((p) => p.work.key === key)

/**
 * The record of a session that takes over work another session of the worktree carried, with that
 * work's history. The record that gets it is written first: a crash in between loses nothing, and
 * the next pass finds the work with the session that carries it.
 */
function takeOverWork(run: PassRun, target: Target, remote: RemoteFacts, mine: DriverRecord | null, records: ReadonlyMap<string, DriverRecord>): DriverRecord | null {
  const { identity, shadowedBy } = target
  const { paths } = run.deps
  // Only the session that carries the worktree's work, with the work it has not had itself.
  if (shadowedBy !== undefined || target.entry?.hasRole || !target.entry || !remote.git?.branch) return mine
  // What held the work must not be lost with the session it was held for.
  if (heldDoubleOf(run.world, target.entry)) return mine
  const key = workKey(identity.host, identity.worktreePath, remote.git.branch)
  if (knowsWork(mine, key)) return mine
  const others = [...records.values()].filter((r) => r.key !== identity.key && knowsWork(r, key)).sort((a, b) => b.lastSeenAt - a.lastSeenAt)
  // Read again: another session of this pass may have been written since.
  const from = others.map((r) => readRecord(paths, r.key, run.now).record).find((r) => knowsWork(r, key))
  const moved = from && transferWork(from, mine ?? initialRecord(identity, run.now), key, run.now)
  if (!from || !moved) return mine
  try {
    const to = writeRecord(paths, moved.to, mine?.rev ?? 0)
    const left = to.ok && writeRecord(paths, moved.from, from.rev)
    if (to.ok && left && left.ok) return to.record
    storeFailed(run, 'another process changed a record')
    return to.ok ? to.record : mine
  } catch (err: unknown) {
    storeFailed(run, errorText(err))
    return readRecord(paths, identity.key, run.now).record
  }
}

/** The record as it reads back from its file, without what every pass changes. */
function contentOf(record: DriverRecord): unknown {
  const { lastSeenAt: _seen, rev: _rev, ...rest } = record
  return JSON.parse(JSON.stringify(rest))
}

function needsWrite(before: DriverRecord | null, next: DriverRecord): boolean {
  return !before || !isDeepStrictEqual(contentOf(before), contentOf(next)) || next.lastSeenAt - before.lastSeenAt > SEEN_WRITE_MS
}

function store(run: PassRun, before: DriverRecord | null, next: DriverRecord): DriverRecord | null {
  if (before && !needsWrite(before, next)) return before
  try {
    const res = writeRecord(run.deps.paths, next, before?.rev ?? 0)
    if (res.ok) return res.record
    storeFailed(run, 'another process changed a record')
  } catch (err: unknown) {
    storeFailed(run, errorText(err))
  }
  return null
}

function decisionEntries(run: PassRun, o: Outcome, before: DriverRecord | null): JournalEntry[] {
  const { reason, alarms, actions } = o.decision
  // The record's own state: a pass that does not know who is held leaves finished work in it.
  const { state } = o.record
  const nudge = o.recovered && o.record.nudges.at(-1)
  // A session seen for the first time is news only when it has work.
  const moved = before ? before.state !== state : state !== 'unmanaged'
  return [
    ...(nudge ? [entryFor(run, o, { event: 'nudge', result: 'unknown', rule: nudge.rule, factsKey: nudge.factsKey, detail: 'the driver stopped before it knew whether this message left' })] : []),
    ...(moved ? [entryFor(run, o, { event: 'state', result: 'done', detail: reason, ...(before ? { from: before.state } : {}) })] : []),
    ...alarms.map((a) => entryFor(run, o, { event: 'alarm', result: 'done', detail: `${a.kind}: ${a.detail}` })),
    ...actions.flatMap((a) => (a.kind === 'escalate' ? [entryFor(run, o, { event: 'escalate', result: 'done', detail: a.summary })] : []))
  ]
}

/** Read the record, decide and write, in one synchronous step. */
function decideOne(run: PassRun, bench: Bench, target: Target, remote: RemoteFacts, records: ReadonlyMap<string, DriverRecord>): void {
  const { key } = target.identity
  const { deps, now } = run
  const read = readRecord(deps.paths, key, now)
  if (read.error) storeFailed(run, read.error)
  const before = takeOverWork(run, target, remote, read.record, records)
  const { record: found, recovered } = recoverIntent(run, before)
  const undo = deps.memory.untold.get(key)
  const record = found && undo ? undo(found) : found
  const judged = judge(bench, { target, remote, record, records: [...records.values()], gateJob: deps.gateJob(), now })
  const stored = store(run, before, judged.record)
  const outcome: Outcome = { target, remote, recovered, ...judged, record: stored ?? judged.record }
  run.outcomes.set(key, outcome)
  run.judgedWith.set(key, record)
  // Without a stored record the next pass finds the same news again: it is told then.
  if (!stored) return
  deps.memory.untold.delete(key)
  journal(run, decisionEntries(run, outcome, read.record))
}

// ---------------------------------------------------------------------------
// The pass
// ---------------------------------------------------------------------------

/** Also work that was not driven when its session went, for want of usable criteria or of a branch: how it stands was not judged. */
const isLost = ({ work, state, rule }: DriverRecord): boolean => work !== null && (!FINISHED.has(state) || rule === 'no-work')

/** The worktree of a session that is gone has been on another branch for a day, so the changes the record was kept for cannot be told any more. On no branch it may be in the middle of a rebase. */
const isLeftBehind = (record: DriverRecord, remote: RemoteFacts, now: number): boolean =>
  Boolean(remote.worktreeOn) && now - (record.leftBranchAt ?? now) >= ARCHIVE_AFTER_MS && openMerges(record).length === 0 && !mayBeMerged(record, remote)

/** The pull request of such work was not read in this pass, or is merged and no pass has judged that yet. */
function mayBeMerged({ work }: DriverRecord, remote: RemoteFacts): boolean {
  const { git, pr, prSource } = remote
  if (!work || !git || pr === null) return prSource === 'error'
  return pr !== 'none' && pr.merged && (!isForgeRead(work, remote) || mergeReadAt(work, git) === null)
}

/** How long after its session was last seen a record is kept. In a worktree that is there, unfinished work can still be lost, and the next session goes on with what the owner said. */
const keptForMs = (record: DriverRecord, worktreeGone: boolean): number => (!worktreeGone && (isLost(record) || hasOwnersSay(record)) ? LOST_WORK_KEPT_MS : ARCHIVE_AFTER_MS)

function retirementPending(record: DriverRecord): boolean {
  const { work, lastTip, rule, state } = record
  return !!work && state !== 'done' && (state === 'merged' || rule === 'exit-routine' ||
    (lastTip !== undefined && (work.exitAskedTip === lastTip || work.retirementTip === lastTip)))
}

/** Each read covers all missing worktrees in the pass. */
async function registeredWorktrees(run: PassRun): Promise<Set<string> | null> {
  const result = await readList(run.deps.cli, ['worktree', 'list', '--environment', 'local', '--limit', '2000'], 'worktrees')
  if (!result.ok || result.items.length >= 2000) return null
  const paths = new Set<string>()
  for (const entry of result.items) {
    if (!entry || typeof entry !== 'object' || !('hostId' in entry) || typeof entry.hostId !== 'string' || !entry.hostId) return null
    if (entry.hostId !== LOCAL_HOST) continue
    if (!('path' in entry) || typeof entry.path !== 'string' || !entry.path) return null
    const place = resolveThroughLinks(entry.path)
    if (!('real' in place)) return null
    paths.add(place.real)
  }
  return paths
}

/** The records of sessions Orca no longer lists: those whose work is still looked at, and those whose time is over. A merge without its checks that the owner has not acknowledged keeps its record. */
async function goneTargets(run: PassRun, records: readonly DriverRecord[], driven: ReadonlyMap<string, SessionIdentity>): Promise<{ targets: Target[]; over: DriverRecord[] }> {
  const { deps, now, world } = run
  const over: DriverRecord[] = []
  const previous = deps.memory.absentRetirements
  const removals = new Set<string>()
  deps.memory.absentRetirements = removals
  const missing = records.filter((r) => r.host === LOCAL_HOST && !world.listed.has(r.sessionId))
  const absent = new Set(missing.filter((r) => !deps.worktreeExists(goneIdentity(r).worktreePath)))
  const verify = deps.settings.verifyRetirement
  // A merge and exit can both happen between passes. Verify registration even if no merge was
  // observed, without treating that disappearance as evidence of a merge.
  const check = new Set(verify ? [...absent].filter((r) => retirementPending(r) ||
    r.work?.criteria.some((c) => c.kind === 'pr-merged' || c.kind === 'merged-to-base')) : [])
  // Two complete scans, shared by all candidates. Any returned session, registration, or
  // failed read vetoes retirement. Orca does not expose an atomic snapshot of both lists.
  const back = new Set<string>()
  const registered = new Set<string>()
  let confirmed = false
  for (let scan = 0; check.size && scan < 2; scan++) {
    const listed = await registeredWorktrees(run)
    if (!listed) break
    for (const place of listed) registered.add(place)
    const fresh = await listSessions(deps.cli)
    if (!fresh.ok) {
      run.errors.push(`Could not recheck session removal: ${fresh.reason}`)
      break
    }
    for (const row of fresh.agents) {
      if (row && typeof row === 'object' && 'orcaSessionId' in row && typeof row.orcaSessionId === 'string') back.add(row.orcaSessionId)
    }
    confirmed = scan === 1
  }
  const targets = missing.flatMap((record): Target[] => {
    const identity = goneIdentity(record)
    const pending = verify && retirementPending(record)
    const checking = check.has(record)
    if (checking && back.has(record.sessionId)) return []
    const worktreeGone = absent.has(record) && (!checking || !deps.worktreeExists(identity.worktreePath))
    const place = canonicalPath(identity.worktreePath)
    const other = driven.get(place)
    const target = { identity, entry: null, ...(other ? { shadowedBy: sessionLabel(other) } : {}) }
    if (checking && worktreeGone && (pending || now - record.lastSeenAt < ARCHIVE_AFTER_MS)) {
      const resolved = resolveThroughLinks(identity.worktreePath)
      if ('real' in resolved && registered.has(resolved.real)) {
        return [{ ...target, retirementProblem: 'Orca still lists the worktree after its folder disappeared.' }]
      }
      if (!confirmed || !('real' in resolved)) return [{ ...target, retirementProblem: 'Mentat could not verify removal of the worktree in Orca.' }]
    }
    if (pending && worktreeGone && !openMerges(record).length) {
      // Agent and registration reads are separate. Require absence across passes too.
      if (record.work?.retirementDirty || record.state === 'needs_commit') return [{ ...target, worktreeGone }]
      const key = JSON.stringify([record.key, place, record.work?.key, record.lastTip])
      removals.add(key)
      if (!previous?.has(key)) return []
    }
    const settled = worktreeGone && (pending || (FINISHED.has(record.state) && !isLost(record)))
    const waitsForOwner = openMerges(record).length > 0
    const goneMs = now - record.lastSeenAt
    const awaitingCleanup = pending && !worktreeGone
    if (!waitsForOwner && !awaitingCleanup && (settled || goneMs >= keptForMs(record, worktreeGone))) {
      over.push(record)
      return []
    }
    // Without a work item nothing is lost, and a session that is gone is given no new one. Finished work is only kept for the next session after a day.
    if (!waitsForOwner && !awaitingCleanup && (!record.work || (!isLost(record) && goneMs >= ARCHIVE_AFTER_MS))) return []
    return [{ ...target, ...(worktreeGone ? { worktreeGone } : {}) }]
  })
  return { targets, over }
}

/** After every session was judged: some records are found to be over only while their worktree is read. */
function archiveAll(run: PassRun, records: readonly DriverRecord[]): void {
  for (const { key } of records) {
    try {
      archiveRecord(run.deps.paths, key, run.now)
      run.deps.memory.untold.delete(key)
      run.changed = true
    } catch (err: unknown) {
      storeFailed(run, errorText(err))
    }
  }
}

function liveTargets(world: World, driven: ReadonlyMap<string, SessionIdentity>, records: ReadonlyMap<string, DriverRecord>): Target[] {
  // A session that had a worktree before is not looked at while Orca names none: its work stays as it was.
  const homeless = world.homeless.filter(({ identity }) => !records.get(identity.key)?.worktreePath).map((entry): Target => ({ identity: entry.identity, entry, noRepository: true }))
  const placed = world.entries.map((entry) => {
    const shadowedBy = shadowOf(entry, driven)
    return { identity: entry.identity, entry, ...(shadowedBy !== undefined ? { shadowedBy } : {}) }
  })
  return [...placed, ...homeless]
}

/** A message whose sending was never settled may have arrived: it counts for the limits of every session. */
function enterLostMessages(run: PassRun, records: readonly DriverRecord[]): void {
  const { deliveries } = run.deps
  try {
    for (const { intent } of records) if (intent?.action === 'nudge') deliveries.note({ id: intent.requestKey, at: intent.startedAt, result: 'unknown' })
    deliveries.times()
  } catch (err: unknown) {
    const why = `it is not known how many messages went out: ${errorText(err)}`
    run.errors.push(why)
    run.blocked ??= why
  }
}

async function judgeSessions(run: PassRun, bench: Bench): Promise<ChatReadCounts> {
  const { deps, world } = run
  const listed = listRecords(deps.paths, run.now)
  for (const error of listed.errors) storeFailed(run, error)
  enterLostMessages(run, listed.records)
  const records = new Map(listed.records.map((r) => [r.key, r]))
  const driven = drivenByWorktree(world.entries, records)
  const gone = await goneTargets(run, listed.records, driven)
  // A record whose time is over hands nothing on, also when no pass came to archive it in time.
  const inTime = new Map([...records].filter(([, record]) => !gone.over.includes(record)))
  const live = liveTargets(world, driven, records)
  const chats = await readChatMessages(deps, world, live, run.now)
  await eachLimited([...live, ...gone.targets], CONCURRENCY, async (target) => {
    try {
      const record = records.get(target.identity.key) ?? null
      const remote = await collectRemoteFacts(run.ctx, target, record)
      if (record && isLeftBehind(record, remote, run.now)) {
        // What the owner said about it waits for a session that comes back to the branch, and nobody is shown it meanwhile.
        if (!hasOwnersSay(record)) gone.over.push(record)
        return
      }
      if (remote.problem) run.errors.push(`${sessionLabel(target.identity)}: ${remote.problem}`)
      decideOne(run, bench, target, remote, inTime)
    } catch (err: unknown) {
      run.errors.push(`${sessionLabel(target.identity)}: ${errorText(err)}`)
    }
  })
  archiveAll(run, gone.over)
  return chats
}

const hasNews = ({ decision: { alarms, actions } }: Outcome): boolean => alarms.length > 0 || actions.some((a) => a.kind === 'escalate')

const sessionsWithNews = (run: PassRun, { observed }: { observed: boolean }): Outcome[] =>
  [...run.outcomes.values()].filter((o) => hasNews(o) && isObserved(run.deps.settings, o.target.identity.project, hostNamesOf(o.target.identity)) === observed)

function tell(run: Pick<PassRun, 'deps' | 'errors'>, body: string): void {
  try {
    run.deps.notify(NOTIFICATION_TITLE, body)
  } catch (err: unknown) {
    run.errors.push(`a notification: ${errorText(err)}`)
  }
}

/**
 * One notification per session with news, at most five and one line for the rest. An observed session
 * raises none; the heartbeat counts those that were left out.
 */
const newsLine = ({ target, decision }: Outcome): string => `${sessionLabel(target.identity)}: ${workStateLabel(decision.state)}. ${decision.alarms[0]?.detail ?? decision.reason}`

/** One line for each cause the decision carries, so that a second alarm of a session is mailed too. */
const newsLinesOf = ({ target, decision }: Outcome): string[] =>
  causeLines(`${sessionLabel(target.identity)}: ${workStateLabel(decision.state)}.`, decision.alarms, decision.actions.some((a) => a.kind === 'escalate') ? decision.reason : '')

function notifyNews(run: PassRun): void {
  const lines = sessionsWithNews(run, { observed: false }).map(newsLine)
  const more = lines.length - MAX_NOTIFICATIONS
  const shown = more > 0 ? [...lines.slice(0, MAX_NOTIFICATIONS - 1), `and ${more + 1} more; see the Driver tab.`] : lines
  for (const body of shown) tell(run, body)
}

/**
 * Writes the news of this pass to the news file, whatever mail and notifications do: the file is the copy the
 * supervisor reads at every mail check. Each cause is raised once, so each is written once; what could not be
 * written waits for the next pass. A failed write is reported and is never a reason for the pass to stop.
 */
function writeNewsFile(run: PassRun): void {
  try {
    const entries = sessionsWithNews(run, { observed: false }).flatMap((outcome) => {
      const { identity } = outcome.target
      const { decision } = outcome
      const causes = causeLines('', decision.alarms, decision.actions.some((a) => a.kind === 'escalate') ? decision.reason : '').map((c) => c.slice(1))
      return newsEntries({ at: run.now, host: identity.host, session: identity.key, label: sessionLabel(identity), rule: decision.rule, causes, step: decision.next })
    })
    const { warning } = appendNewsWithBacklog(run.deps.memory, run.deps.paths.dir, entries)
    if (warning) run.errors.push(`the news file: ${warning}`)
  } catch (err: unknown) {
    run.errors.push(`the news file: ${errorText(err)}`)
  }
}

/** News that waited longer than this for a supervisor session is dropped: the scheduled check and the Driver tab still have it. */
const MAIL_KEPT_MS = 24 * 60 * 60_000
/** Mails of one pass at most: a long outage ends in a few batches, not in a flood. */
const MAX_MAILS_PER_PASS = 3

/**
 * Mails the news of this pass to the supervisor session, with what an earlier pass could not deliver. News is
 * raised once for each cause (the marks of the records), so each line goes once: a mail Orca refused is tried
 * again in the next pass, one that may have arrived is not. With no supervisor session to send as, or where the
 * driver may not act, the lines wait. A line of a session that is observed by now is dropped, and only the
 * lines a mail carried leave the queue. The scheduled check's text carries the same news while a check runs.
 */
async function mailNews(run: PassRun): Promise<void> {
  const { deps, now } = run
  if (!deps.sendNews) return
  try {
    await mailQueued(run, deps.sendNews, now)
  } catch (err: unknown) {
    // Mail is never a reason for the pass to send no nudge and run no gate.
    run.errors.push(`the mail of news: ${errorText(err)}`)
  }
}

/** What a queued line remembers of its session's paired host, so that a line for a host that is only observed is not mailed. */
const hostOf = (identity: SessionIdentity): { hostNames?: readonly string[] } => {
  const hostNames = hostNamesOf(identity)
  return hostNames ? { hostNames } : {}
}

async function mailQueued(run: PassRun, sendNews: NonNullable<DriverPassDeps['sendNews']>, now: number): Promise<void> {
  const { deps } = run
  const { unmailed } = deps.memory
  for (const outcome of sessionsWithNews(run, { observed: false })) {
    for (const line of newsLinesOf(outcome)) unmailed.set(`${outcome.target.identity.key}\n${line}`, { line, project: outcome.target.identity.project, at: now, ...hostOf(outcome.target.identity) })
  }
  let expired = 0
  for (const [key, item] of unmailed) {
    if (isObserved(deps.settings, item.project, item.hostNames) || (item.hostNames && isHostOff(deps.settings.hostsOff, { host: item.hostNames[0], label: item.hostNames.at(-1) ?? item.hostNames[0] }))) unmailed.delete(key)
    else if (now - item.at > MAIL_KEPT_MS) {
      unmailed.delete(key)
      expired++
    }
  }
  if (expired > 0) deps.logError?.('driver', `${expired} news lines were not mailed to the supervisor within a day and were dropped; the Driver tab has them`)
  if (unmailed.size === 0 || deps.senderProblem()) return
  // A batch that Orca refused goes behind the others and is not tried again in this pass, so that one line it cannot take does not hold up the rest.
  const refused = new Set<string>()
  for (let sent = 0; sent < MAX_MAILS_PER_PASS; sent++) {
    // A line that was in a refused mail carries its own limit, halved at each refusal, so that the line Orca cannot take is found while the others are delivered.
    const due: Array<[string, (typeof unmailed extends Map<string, infer V> ? V : never)]> = []
    let limit = MAX_MAIL_LINES
    for (const entry of unmailed) {
      if (due.length >= limit) break
      if (refused.has(entry[0]) || deps.mayAct(entry[1].project, entry[1].hostNames) !== null) continue
      const own = entry[1].batch ?? MAX_MAIL_LINES
      // A line that was isolated waits for a mail of its own size, never behind lines that would make it larger.
      if (due.length >= own) continue
      due.push(entry)
      limit = Math.min(limit, own)
    }
    const mail = newsMail(due.map(([, item]) => datedLine(item.line, item.at)))
    if (!mail) return
    let res: NudgeSendResult
    try {
      res = await sendNews(mail)
    } catch (err: unknown) {
      run.errors.push(`a mail of ${due.length} news lines: ${errorText(err)}`)
      for (const [key] of due) unmailed.delete(key)
      return
    }
    if (res.result === 'failed') {
      deps.logError?.('driver', `the mail of news to the supervisor was refused: ${cleanText(res.detail ?? '')}`)
      const batch = Math.max(1, Math.floor(due.length / 2))
      for (const [key, item] of due) {
        unmailed.delete(key)
        unmailed.set(key, { ...item, batch: Math.min(item.batch ?? MAX_MAIL_LINES, batch) })
        refused.add(key)
      }
      continue
    }
    for (const [key] of due) unmailed.delete(key)
    if (res.result === 'unknown') {
      // It may have arrived, so it is not repeated; the owner is told it is uncertain, and the rest waits for the next pass.
      deps.logError?.('driver', `the mail of ${due.length} news lines to the supervisor may not have arrived: ${cleanText(res.detail ?? '')}`)
      return
    }
  }
}

/** A line about a forge, which is about no session. */
const forgeEntry = (run: PassRun, { host, text }: ForgeNews): JournalEntry => ({
  at: run.deps.now(), key: `forge:${host}`, label: `Forge ${host}`, to: 'unmanaged', rule: 'facts-unknown', event: 'forge', result: 'done', mode: run.deps.settings.mode, detail: text
})

/** What the pass learned about the forges. A notification about them is about the driver itself, so it goes out in observe mode too. */
function noteForges(run: PassRun, stored: unknown): { reads: ForgeHostReads[]; health: ForgeHealth[] } {
  const reads = run.deps.forgeMeter.take()
  const { forges: health, journal: lines, notify } = trackForges(stored, reads)
  journal(run, lines.map((news) => forgeEntry(run, news)))
  for (const { text } of notify) tell(run, text)
  return { reads, health }
}

/** What the pass learned about sending. Like a forge that does not answer, it is about the driver and no session, but only `act` mode sends. */
function noteSender(run: PassRun, stored: unknown): SenderHealth | undefined {
  if (run.deps.settings.mode !== 'act') return undefined
  const { health, notify, fault } = trackSender(stored, { problem: run.deps.senderProblem(), held: run.waitingForSender, now: run.deps.now() })
  if (fault) run.deps.logError?.('driver', fault)
  if (notify) tell(run, notify)
  return health
}

/** A pass that may act and could do nothing, for a reason that is about no session. While the heartbeat cannot be written the stretch is kept in memory. */
function noteStandstill(deps: DriverPassDeps, { run, error, folder }: Work, stored: unknown, errors: string[]): Stretch | undefined {
  const { mode, actProjects } = deps.settings
  if (mode !== 'act' || actProjects.size === 0) return undefined
  // The owner was told of that at once. The stretch goes on when the folder is safe again.
  if (folder?.unsafe) return storedStretch(deps.memory.standstill ?? stored)
  const hasActed = run !== undefined && run.sent + run.started > 0
  const problem = hasActed ? null : (error ?? run?.blocked ?? run?.missingBindings ?? run?.verificationProblem ?? null)
  const { standstill, notify } = trackStandstill(deps.memory.standstill ?? stored, problem)
  if (notify) tell({ deps, errors }, notify)
  return standstill
}

/** What the pass found of the driver's own folder. Told before the sessions are read, because that can fail. */
function noteFolder(deps: DriverPassDeps): FolderNote {
  const state = deps.folderState()
  const now = deps.now()
  const { told, health, notify, journal: lines } = trackFolder(deps.memory.folder, readHeartbeat(deps.paths)?.folder, state, { dir: deps.paths.dir, now })
  deps.memory.folder = told
  const errors = state.problem ? [state.problem] : []
  try {
    if (lines.length > 0) appendJournal(deps.paths, lines.map((text): JournalEntry => ({ at: state.closedAt ?? now, key: 'driver-folder', label: 'Driver folder', to: 'unmanaged', rule: 'role', event: 'folder', result: 'done', mode: deps.settings.mode, detail: text })))
  } catch (err: unknown) {
    errors.push(`the journal: ${errorText(err)}`)
  }
  for (const text of notify) tell({ deps, errors }, text)
  return { unsafe: state.unsafe, problem: state.problem, errors, isNews: lines.length > 0, ...(health ? { health } : {}) }
}

/**
 * A session's news as if it had not been found: the first pass over a safe folder finds and tells it. The
 * outcome goes first, so that nothing is told whatever the store does. While the store does not take the
 * change, the marks to take out are kept in memory for the next pass.
 */
function takeBackNews(run: PassRun, key: string, outcome: Outcome): void {
  const { paths, memory } = run.deps
  const before = run.judgedWith.get(key) ?? null
  const kept: Outcome = { ...outcome, ...withoutNews(before, outcome, null) }
  run.outcomes.set(key, kept)
  // On the record as it is now: an owner action can have changed it since it was judged.
  const undo = (record: DriverRecord): DriverRecord => withoutMarks(before, outcome, record)
  memory.untold.set(key, undo)
  const first = changeRecord(paths, key, run.now, undo)
  const res = 'error' in first ? changeRecord(paths, key, run.now, undo) : first
  if ('error' in res) return storeFailed(run, res.error)
  memory.untold.delete(key)
  run.outcomes.set(key, { ...kept, record: res.record })
}

/** The folder looked at again right before sessions are told of: it can have been opened, and records been changed, since the pass began. */
function lookAgain(run: PassRun, first: FolderNote): FolderNote {
  if (first.unsafe) return first
  const note = noteFolder(run.deps)
  run.errors.push(...note.errors.filter((e) => !first.errors.includes(e)))
  if (note.unsafe) {
    run.blocked = note.problem
    for (const [key, outcome] of run.outcomes) if (hasNews(outcome)) takeBackNews(run, key, outcome)
  }
  return { ...note, isNews: first.isNews || note.isNews }
}

function contextOf(deps: DriverPassDeps, policy: PolicyState, now: number, restarted: boolean): FactContext {
  return {
    deps,
    settings: deps.settings,
    rules: policy.config,
    rulesApproved: policy.approvedSha256 !== '',
    bootAt: bootTimeMs(now, deps.uptime()),
    ...(restarted ? { orcaStartedAt: now } : {}),
    readGit: createGitReader(deps.git)
  }
}

interface FolderNote {
  unsafe: boolean
  problem: string | null
  health?: FolderHealth
  errors: string[]
  /** The journal has a new line. */
  isNews: boolean
}

interface Work {
  run?: PassRun
  bench?: Bench
  /** What the owner was told of the driver's folder; absent when the pass did not look at it. */
  folder?: FolderNote
  error?: string
  runtimeId?: string
  forges?: ReturnType<typeof noteForges>
  projectProblems?: string[]
  /** Set when the pass got as far as sending. */
  sending?: { health?: SenderHealth }
  chats?: ChatReadCounts
}

async function passUnderLock(given: DriverPassDeps, policy: PolicyState, first: FolderNote, now: number): Promise<Work> {
  // With the approved copy unreadable, no project's rules are known: criteria that came from them would be rebuilt wrongly.
  if (policy.error) return { error: policy.error }
  // The settings with the repositories as they were last read: the second look reads them again.
  const withNames = (settings: DriverRuntimeSettings): DriverRuntimeSettings => ({ ...settings, repoNames: given.memory.repoNames })
  // What a pass that broke off left behind is not this one's.
  given.forgeMeter.take()
  given.onStep?.('reading the sessions')
  const read = await readWorld(given, now)
  if (!read.ok) return { error: read.reason }
  const deps = { ...given, settings: withNames(given.settings), settingsNow: () => withNames(given.settingsNow()) }
  const { world } = read
  const lastBeat = readHeartbeat(deps.paths)
  const before = lastBeat?.runtimeId
  const runtimeId = (await orcaRuntimeId(deps.cli)) ?? before
  const restarted = before !== undefined && runtimeId !== before
  const ctx = contextOf(deps, policy, now, restarted)
  const run: PassRun = { deps, ctx, rules: policy.config, policySha256: policy.approvedSha256, now, world, errors: [...world.problems, ...world.warnings], blocked: (first.unsafe ? first.problem : null) ?? world.problems[0] ?? null, outcomes: new Map(), judgedWith: new Map(), changed: false, sent: 0, refused: 0, started: 0, waitingForSender: 0, simulated: { sent: 0, refused: 0, started: 0 } }
  deps.onStep?.('reading and judging the work of each session')
  const bench: Bench = { ctx, world, unsafeFolder: first.unsafe }
  const chats = await judgeSessions(run, bench)
  const folder = lookAgain(run, first)
  notifyNews(run)
  writeNewsFile(run)
  await mailNews(run)
  deps.onStep?.('sending messages and starting gate runs')
  await carryOut(run)
  await closeFinishedSessions(run)
  await retireDue(run)
  const forges = noteForges(run, lastBeat?.forges)
  const projectProblems = projectNameProblems({ settings: deps.settings, rules: policy.config, repos: world.repos })
  const health = noteSender(run, lastBeat?.noSender)
  return { run, chats, bench: { ...bench, unsafeFolder: folder.unsafe }, folder, forges, projectProblems, sending: { ...(health ? { health } : {}) }, ...(runtimeId !== undefined ? { runtimeId } : {}) }
}

/** The pass's own report: heartbeat and view. Both are written also when the pass ended early. */
function finish(deps: DriverPassDeps, policy: PolicyState, now: number, work: Work, off = false): DriverPassResult {
  const { run, error } = work
  const errors = [...(deps.carriedErrors ?? []), ...(error ? [error] : []), ...(run?.errors ?? [])]
  const durationMs = deps.now() - now
  const recent = tail(deps, errors)
  const outcomes = off ? [] : run ? [...run.outcomes.values()] : null
  const lastBeat = readHeartbeat(deps.paths)
  const runtimeId = work.runtimeId ?? lastBeat?.runtimeId
  const forges = work.forges?.health ?? forgesNotAsked(lastBeat?.forges)
  const noSender = work.sending || off ? work.sending?.health : storedSender(lastBeat?.noSender)
  const folder = work.folder ? work.folder.health : shownClosing(deps.memory.folder, lastBeat?.folder, { dir: deps.paths.dir, now: deps.now() })
  const standstill = noteStandstill(deps, work, lastBeat?.standstill, errors)
  const leftOut = run ? sessionsWithNews(run, { observed: true }).length : 0
  const notNotified = run && (leftOut > 0 || deps.settings.mode === 'observe') ? { notNotified: leftOut } : {}
  const beat: DriverHeartbeat = { at: now, durationMs, sessions: outcomes?.length ?? 0, errors, pid: deps.pid, ...(runtimeId !== undefined ? { runtimeId } : {}), ...notNotified, ...(forges.length > 0 ? { forges } : {}), ...(noSender ? { noSender } : {}), ...(standstill ? { standstill } : {}), ...(folder ? { folder } : {}), ...(work.chats ? { chats: work.chats } : {}) }
  try {
    writeHeartbeat(deps.paths, beat)
    deps.memory.standstill = undefined
  } catch (err: unknown) {
    deps.memory.standstill = standstill ?? { passes: 0 }
    errors.push(`the heartbeat: ${errorText(err)}`)
  }
  const view = buildDriverView({ settings: run?.deps.settings ?? deps.settings, policy, now, durationMs, running: true, errors, recent, outcomes, off, folder: folder?.text ?? '', ...(work.forges ? { forges: work.forges.reads } : {}), ...(work.chats ? { chats: chatReadsText(work.chats), earlierMessages: earlierReadsText(work.chats) } : {}), ...(work.projectProblems ? { projectProblems: work.projectProblems } : {}), ...(work.sending ? { noSender: work.sending.health?.text ?? '' } : {}), ...(deps.previousView ? { previous: deps.previousView } : {}) })
  const look = run && work.bench && { ...work.bench, settings: run.deps.settings, outcomes: [...run.outcomes.values()] }
  const rows = look ? checkRows(look, now) : off ? [] : undefined
  return { view, ...(rows ? { rows } : {}), ...(look ? { look } : {}), blocked: run?.blocked ?? null, ...(error ? { error } : {}), changed: (run?.changed ?? false) || (work.folder?.isNews ?? false), sent: run?.sent ?? 0, started: run?.started ?? 0, errors }
}

function tail(deps: DriverPassDeps, errors: string[]): JournalEntry[] {
  try {
    return readJournalTail(deps.paths, RECENT_ENTRIES)
  } catch (err: unknown) {
    errors.push(`the journal: ${errorText(err)}`)
    return []
  }
}

function skippedResult(deps: DriverPassDeps, policy: PolicyState, now: number, reason: string): DriverPassResult {
  const skipped = `another process holds the driver lock (${reason})`
  const { previousView: previous } = deps
  const view = buildDriverView({ settings: deps.settings, policy, now, durationMs: 0, running: false, errors: [skipped], recent: previous?.recent ?? [], outcomes: null, ...(previous ? { previous } : {}) })
  return { view: { ...view, lastPassAt: previous?.lastPassAt ?? null, lastPassMs: previous?.lastPassMs ?? null }, skipped, changed: false, sent: 0, started: 0, errors: [skipped] }
}

/** One pass. Never throws: what went wrong is in the result, the view and the heartbeat. */
export async function runDriverPass(given: DriverPassDeps): Promise<DriverPassResult> {
  const now = given.now()
  const policy = given.readPolicy()
  if (given.settings.mode === 'off') return finish(given, policy, now, {}, true)
  const lock = given.takeLock()
  if (!lock.ok) return skippedResult(given, policy, now, lock.reason)
  try {
    // While others may write there the pass only observes: the approved rules in it could be anybody's.
    const note = noteFolder(given)
    const { errors } = note
    const deps: DriverPassDeps = errors.length > 0 ? { ...given, carriedErrors: [...(given.carriedErrors ?? []), ...errors] } : given
    let work: Work
    try {
      work = await passUnderLock(deps, policy, note, now)
    } catch (err: unknown) {
      work = { error: errorText(err) }
    }
    return finish(deps, policy, now, { folder: note, ...work })
  } finally {
    lock.release()
  }
}
