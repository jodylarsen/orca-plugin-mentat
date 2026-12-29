import type { CriterionKind, DriverGateProjectView, DriverGatesView, DriverView, JournalEntry, WorkState } from '../src/driver-types'
import type { StateMachineView } from '../src/protocol'

/** A gate, with what the tab shows of it when the worker sends it. */
export type DriverTabGate = DriverGateProjectView['gates'][number] & {
  /** `''`: the command can run on this machine; otherwise why not; absent: not checked. */
  available?: string
  last?: { tip: string; at: number; passed: boolean; durationMs: number; note?: string }
}
export type DriverTabProject = Omit<DriverGateProjectView, 'gates'> & { gates: DriverTabGate[] }
export type DriverTabGates = Omit<DriverGatesView, 'projects' | 'active'> & {
  projects: DriverTabProject[]
  /** The approved rules in force, when they differ from the file shown. */
  active?: DriverTabProject[]
}
/** The view, plus two fields the tab shows when the worker sends them. */
export type DriverTabView = Omit<DriverView, 'gates'> & {
  gates: DriverTabGates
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
export function canApproveRules(gates: DriverTabGates | undefined): boolean
export function driverTabHtml(
  view: DriverTabView | undefined,
  ui?: DriverTabUi,
  opts?: { machine?: StateMachineView; nowMs?: number }
): string
