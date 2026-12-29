import type { CriterionKind, DriverGateProjectView, DriverGatesView, DriverSessionView, DriverView, JournalEntry, WorkState } from '../src/driver-types'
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
export type DriverHold = 'uncertain' | 'cap'
export type DriverTabSession = DriverSessionView & { holds?: DriverHold[] }

/** The view, with the fields the tab shows when the worker sends them. */
export type DriverTabView = Omit<DriverView, 'gates' | 'sessions' | 'escalations' | 'driveChats' | 'watchdog'> & {
  gates: DriverTabGates
  sessions: DriverTabSession[]
  escalations: DriverTabSession[]
  /** The `driverDriveChats` setting. */
  driveChats?: boolean
  /** A pass that has run too long, and the step it is in. */
  watchdog?: string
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
  /** A refused owner action, shown at the row of that session. */
  rowError?: { key: string; text: string } | null
  /** The open criteria editor: the work it was opened on and what was entered in it. */
  editor?: {
    key: string
    workKey?: string
    workRev?: number
    kinds: CriterionKind[]
    files?: string[]
    /** The path being typed. */
    draft?: string
    problem?: string
    /** The work names files and the view did not say which. */
    pathsUnknown?: boolean
  } | null
  /** The question waiting for its answer, with what was on screen when it was asked. */
  confirm?:
    | { kind: 'act'; projects: string[] }
    | { kind: 'approve'; sha256: string }
    | { kind: 'clear-hold'; key: string; workKey?: string; workRev?: number; hold: DriverHold }
    | { kind: 'acknowledge-merge'; key: string; workKey?: string; workRev?: number; tip?: string; pr?: number }
    | null
  statesOpen?: boolean
}

export const STATE_ORDER: WorkState[]
export const CRITERION_LABELS: Record<CriterionKind, string>
export const EDITABLE_CRITERIA: CriterionKind[]
export function criterionLabel(kind: string): string
export function workStateText(machine: StateMachineView | undefined, state: string): string
export function filePathProblem(path: string): string
export const MAX_FILE_PATH: number
export function judged(view: DriverTabView, nowMs: number): { text: string; warning: string } | null
export function heartbeat(view: DriverTabView, nowMs: number): { text: string; warning: string }
export function journalText(entry: JournalEntry, machine: StateMachineView | undefined): string
export function pathMachine(machine: StateMachineView): StateMachineView
export function canApproveRules(gates: DriverTabGates | undefined): boolean
export function driverTabHtml(
  view: DriverTabView | undefined,
  ui?: DriverTabUi,
  opts?: { machine?: StateMachineView; nowMs?: number }
): string
