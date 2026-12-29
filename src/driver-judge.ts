/**
 * The judgement on one session (docs/session-driver.md sections 7 and 9): the facts completed with its
 * record as it is now, and the decision on them. A pass judges every session once. After an owner action
 * the sessions it is about are judged again on what the last pass read, so that the panel shows at once
 * where the work stands; that judgement is only shown, never stored: the next pass reads, decides,
 * stores and tells.
 */
import { completeFacts, copyOfMemory, knowsHolds, mergesOfOthers, type FactContext, type RemoteFacts, type Target, type World } from './driver-pass-facts'
import type { GateJobInFlight, Outcome } from './driver-pass-run'
import type { DriverRuntimeSettings } from './driver-settings'
import type { DriverRecord } from './driver-types'
import { withoutNews } from './driver-withheld-news'
import { decideSession } from './session-driver'

/** What every session of a pass is judged with. */
export interface Bench {
  ctx: FactContext
  world: World
  /** Others may write in the driver's folder: nothing about a session is raised. */
  unsafeFolder: boolean
}

export interface Case {
  target: Target
  remote: RemoteFacts
  record: DriverRecord | null
  /** All records, for the merges other sessions made in the same worktree. */
  records: readonly DriverRecord[]
  gateJob: GateJobInFlight | null
  now: number
}

/** `record` in the result is the one to store. */
export function judge({ ctx, world, unsafeFolder }: Bench, { target, remote, record, records, gateJob, now }: Case): Pick<Outcome, 'facts' | 'decision' | 'record' | 'worktreeMerges'> {
  const { identity, shadowedBy } = target
  const facts = completeFacts({ ctx, world, target, remote, record, gateJob, now })
  const worktreeMerges = mergesOfOthers(identity, records)
  const judged = decideSession({ record, identity, facts, policy: remote.policy, settings: ctx.settings, now, worktreeMerges, ...(shadowedBy !== undefined ? { shadowedBy } : {}) })
  const kept = unsafeFolder ? withoutNews(record, judged, null) : knowsHolds(world) ? judged : withoutNews(record, judged)
  return { facts, worktreeMerges, ...kept }
}

/** What the last pass that judged the sessions knew. */
export interface LastLook extends Bench {
  settings: DriverRuntimeSettings
  outcomes: readonly Outcome[]
}

const isSame = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/**
 * The last look with the sessions `keys` judged again on their records as they are now, and with them
 * the sessions of the same worktree that a merge of theirs held or holds. Reads no git and no forge, and
 * changes nothing a pass reads: the facts of the last pass are old, so what they would leave in the memory
 * must not take the place of what happened since.
 */
export function judgeAgain(look: LastLook, keys: ReadonlySet<string>, records: readonly DriverRecord[], at: { now: number; gateJob: GateJobInFlight | null }): LastLook {
  const byKey = new Map(records.map((r) => [r.key, r]))
  const { ctx } = look
  // Everything the pass judged with goes along; only the memory is a copy.
  const bench: Bench = { ...look, ctx: { ...ctx, deps: { ...ctx.deps, memory: copyOfMemory(ctx.deps.memory) } } }
  const outcomes = look.outcomes.map((o): Outcome => {
    const { target, remote } = o
    const record = byKey.get(target.identity.key)
    const isAbout = keys.has(target.identity.key) || !isSame(o.worktreeMerges, mergesOfOthers(target.identity, records))
    return record && isAbout ? { ...o, ...judge(bench, { target, remote, record, records, ...at }) } : o
  })
  return { ...look, outcomes }
}
