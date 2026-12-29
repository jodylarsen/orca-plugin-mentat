/**
 * What the owner sends from the Driver tab (docs/session-driver.md section 9): the work a request is
 * about, the criteria in it, and the words for the journal. Pure. Nothing here trusts the panel: a
 * request that does not say which work it was made for is refused.
 */
import type { CriterionKind, CriterionResult, DriverHold, DriverMode, DriverRecord, JournalEntry } from './driver-types'
import type { OwnerAction, ShownWork } from './session-driver'
import { shownMerge, workByKey } from './session-driver-merge'
import { criteriaFor, oneLine, parseCriteriaList, shortSha } from './work-item'

/** The longest journal line about an owner action. */
const MAX_DETAIL_CHARS = 1_000

/** The session and the work of the row the owner acted on. */
export type Shown = ShownWork & { key: string }

const fieldsOf = (request: unknown): Record<string, unknown> => (typeof request === 'object' && request !== null ? (request as Record<string, unknown>) : {})

const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === 'string')

/** Reads which session and work a request is about. */
export function readShown(request: unknown): Shown | { error: string } {
  const { key, workKey, workRev, tip, pr, unverified } = fieldsOf(request)
  if (typeof key !== 'string') return { error: 'That session is not known to the driver.' }
  if (typeof workKey !== 'string' || typeof workRev !== 'number' || !Number.isInteger(workRev)) return { error: 'The request does not say which work it is about. Look at the session again.' }
  return { key, workKey, workRev, ...(typeof tip === 'string' ? { tip } : {}), ...(typeof pr === 'number' ? { pr } : {}), ...(isTextList(unverified) ? { unverified } : {}) }
}

/** The criteria the owner entered, checked again whatever the panel checked. */
export function readCriteria(request: unknown): OwnerAction | { error: string } {
  const { criteria: names, files = [] } = fieldsOf(request)
  if (!isTextList(names)) return { error: 'The criteria must be a list of names.' }
  if (!isTextList(files)) return { error: 'The files must be a list of paths.' }
  const { kinds, problems: unknown } = parseCriteriaList(names.join(','))
  if (unknown.length > 0) return { error: unknown.join('; ') }
  if (files.length > 0 && !kinds.includes('file-exists')) return { error: 'Files were named without the criterion file-exists.' }
  const { criteria, problems } = criteriaFor(kinds, files)
  return problems.length > 0 ? { error: problems.join('; ') } : { kind: 'criteria', criteria }
}

export function readHold(request: unknown): OwnerAction | { error: string } {
  const { hold } = fieldsOf(request)
  return hold === 'uncertain' || hold === 'cap' ? { kind: 'reset', hold } : { error: 'The hold must be "uncertain" or "cap".' }
}

/** What is known about each criterion until the next pass looks: what the last one found about the same one, or nothing. */
export function knownResults(before: DriverRecord, after: DriverRecord): CriterionResult[] {
  const { work, lastTip } = after
  const accepted = work?.acceptedAt !== undefined && work.acceptedTip !== undefined && work.acceptedTip === lastTip
  return (work?.criteria ?? []).map(({ id, kind, path }) => {
    if (kind === 'owner-accepted' && accepted) return { id, kind, status: 'met', evidence: 'you accepted the work' }
    const same = before.work?.criteria.find((c) => c.kind === kind && c.path === path)
    const known = same && before.criteria.find((c) => c.id === same.id && c.kind === kind)
    return known ? { ...known, id } : { id, kind, status: 'unknown', evidence: 'checked at the next pass' }
  })
}

const HOLD_TEXT: Record<DriverHold, string> = {
  uncertain: 'cleared the hold for a message whose delivery is uncertain',
  cap: 'reset the limits on messages and fix rounds'
}

function mergeText(record: DriverRecord, shown: ShownWork): string {
  const work = workByKey(record, shown.workKey)
  const merge = work && shownMerge(work, shown)
  return merge ? oneLine(`acknowledged that PR #${merge.pr} of ${merge.branch} was merged without ${merge.unverified.join(', ')}`, MAX_DETAIL_CHARS) : 'acknowledged a merge'
}

/** What the owner did, in words. `before`: the record it was done on. */
export function actionText(action: OwnerAction, shown: ShownWork, before: DriverRecord): string {
  if (action.kind === 'accept') return `accepted the work at ${shortSha(shown.tip ?? '')}`
  if (action.kind === 'acknowledge') return mergeText(before, shown)
  if (action.kind === 'reset') return action.hold ? HOLD_TEXT[action.hold] : 'reset the work'
  const kinds = [...new Set(action.criteria.map((c): CriterionKind => c.kind))]
  const files = action.criteria.flatMap((c) => c.path ?? [])
  return oneLine(`set the criteria: ${kinds.join(', ')}${files.length > 0 ? `; files: ${files.join(', ')}` : ''}`, MAX_DETAIL_CHARS)
}

/** The journal line of an owner action: on a session's work, or on the driver as a whole. */
export function ownerEntry(at: number, mode: DriverMode, detail: string, about: Pick<DriverRecord, 'key' | 'label' | 'state' | 'rule'>): JournalEntry {
  const { key, label, state, rule } = about
  return { at, key, ...(label ? { label } : {}), to: state, rule, event: 'owner', result: 'done', mode, detail }
}
