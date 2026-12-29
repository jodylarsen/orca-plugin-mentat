import type { CriterionKind, DriverGatesView, DriverView, JournalEntry, WorkState } from '../src/driver-types'
import type { StateMachineView } from '../src/protocol'

/** The view, plus two fields the tab shows when the worker sends them. */
export type DriverTabView = DriverView & {
  /** Seconds between passes, to tell a late pass; absent: 120. */
  intervalSeconds?: number
  /** `problems` of `driverSettingsFrom`. */
  settingsProblems?: string[]
}

/** The panel's own state of the tab, kept by driver-actions.js. */
export interface DriverTabUi {
  /** What request is running; '' when none is. */
  busy?: string
  /** Why the last request failed. */
  error?: string
  /** The open criteria editor and what is ticked in it. */
  editor?: { key: string; kinds: CriterionKind[] } | null
  /** The question waiting for its answer, with what was on screen when it was asked. */
  confirm?: { kind: 'act'; projects: string[] } | { kind: 'approve'; sha256: string } | null
  statesOpen?: boolean
}

export const STATE_ORDER: WorkState[]
export const CRITERION_LABELS: Record<CriterionKind, string>
export const EDITABLE_CRITERIA: CriterionKind[]
export function criterionLabel(kind: string): string
export function workStateText(machine: StateMachineView | undefined, state: string): string
export function heartbeat(view: DriverTabView, nowMs: number): { text: string; warning: string }
export function journalText(entry: JournalEntry, machine: StateMachineView | undefined): string
export function pathMachine(machine: StateMachineView): StateMachineView
export function canApproveRules(gates: DriverGatesView | undefined): boolean
export function driverTabHtml(
  view: DriverTabView | undefined,
  ui?: DriverTabUi,
  opts?: { machine?: StateMachineView; nowMs?: number }
): string
