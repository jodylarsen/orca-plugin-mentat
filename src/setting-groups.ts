/**
 * How the Settings tab lays out the settings declared in orca-plugin.json: the groups, the control each
 * setting gets and which changes the panel asks to confirm. The manifest stays the one definition of a
 * setting's type, limits and default; nothing about those is written here. A test fails when a declared
 * setting has no place in a group, so a new setting cannot be left out of the tab. Pure.
 */

export type Control =
  | { kind: 'toggle' }
  | { kind: 'number' }
  | { kind: 'text' }
  | { kind: 'time' }
  | { kind: 'path' }
  | { kind: 'select'; options: readonly string[] }
  /** Mentat sets it; the tab shows it and says where it is changed. */
  | { kind: 'managed'; where: string }

export interface SettingEntry {
  key: string
  control?: Control
  /** Why a change is confirmed in the panel before it is sent, or absent when it is not. */
  guard?: string
}

export interface SettingGroup {
  id: string
  title: string
  about: string
  entries: readonly SettingEntry[]
}

const RUNS_PROGRAM = 'This is a program Mentat will run.'
const READS_PATH = 'Mentat will read from this place.'
// The text does not say "more": the lookup sees only the key, so it cannot tell a change that narrows what the driver does from one that widens it.
const CHANGES_DRIVER = 'This changes what the driver may do.'
// Neutral: the lookup sees only the key, so the text is shown whichever way the toggle goes.
const REMOVES_WORKTREES = 'This is whether Mentat removes finished review worktrees by itself, every hour.'
const SENDS_OUT = 'This changes when agents may open pull requests and issues on the forge.'

const plain = (...keys: string[]): SettingEntry[] => keys.map((key) => ({ key }))

export const SETTING_GROUPS: readonly SettingGroup[] = [
  {
    id: 'supervisor',
    title: 'Supervisor session',
    about: 'Which session the wakes use. Mentat sets these when you pick a session on the Mentat tab.',
    entries: [
      { key: 'supervisorTarget', control: { kind: 'managed', where: 'the Session picker on the Mentat tab' } },
      { key: 'supervisorTerminal', control: { kind: 'managed', where: 'the Session picker on the Mentat tab' } },
      { key: 'automationId', control: { kind: 'managed', where: 'Orca automations' } }
    ]
  },
  {
    id: 'clock',
    title: 'Clock and checks',
    about: 'When Mentat wakes, how often the supervisor reviews itself, and when a stuck check is raised again.',
    entries: plain('clockEnabled', 'intervalSeconds', 'selfReviewEveryWakes', 'checkTimeoutMinutes', 'supervisorBusyWarnMinutes')
  },
  {
    id: 'worktrees',
    title: 'Review worktrees',
    about: 'Retiring the detached worktrees that finished reviews leave behind.',
    entries: [{ key: 'retireReviewEnabled', guard: REMOVES_WORKTREES, control: { kind: 'toggle' } }, { key: 'retireReviewQuietHours' }]
  },
  {
    id: 'questions',
    title: 'Questions to the owner',
    about: 'When non-urgent questions are batched, and how the ask policy reaches custom prompts.',
    entries: [
      { key: 'askDigestEnabled' },
      { key: 'askDigestStart', control: { kind: 'time' } },
      { key: 'askDigestEnd', control: { kind: 'time' } },
      { key: 'askDigestIntervalMinutes' },
      { key: 'askPolicyForCustomPrompts' }
    ]
  },
  {
    id: 'prompts',
    title: 'Prompts, briefings and agent plugins',
    about: 'Where the supervisor prompt lives, how large it may grow, when the briefing agent runs and whether the Mentat plugin is installed into agent tools.',
    entries: [
      { key: 'promptMaxChars' },
      { key: 'supervisorPromptDir', control: { kind: 'path' }, guard: READS_PATH },
      { key: 'briefingEveryHours' },
      { key: 'agentPluginsAutoInstall' }
    ]
  },
  {
    id: 'scope',
    title: 'Panel and scope',
    about: 'What the panel collects and shows, and which projects and link hosts Mentat leaves out or allows.',
    entries: [
      { key: 'includePairedHosts' },
      { key: 'refreshSeconds' },
      { key: 'excludedProjects' },
      { key: 'allowedLinkHosts', guard: 'Mentat will open links to these hosts.' }
    ]
  },
  {
    id: 'driver',
    title: 'Session driver',
    about: 'How Mentat watches the sessions of the projects it drives, and what it may do about them.',
    entries: [
      { key: 'driverMode', control: { kind: 'select', options: ['off', 'observe', 'act'] }, guard: CHANGES_DRIVER },
      { key: 'driverIntervalSeconds' },
      { key: 'driverActProjects', guard: CHANGES_DRIVER },
      { key: 'driverDefaultCriteria', guard: CHANGES_DRIVER },
      { key: 'driverIdleMinutes' },
      { key: 'driverMaxNudgesPerDay' },
      { key: 'driverRunGates', guard: CHANGES_DRIVER },
      { key: 'driverPolicyFile', control: { kind: 'path' }, guard: READS_PATH },
      { key: 'driverAnswerNextStep', guard: CHANGES_DRIVER },
      { key: 'driverDriveChats', guard: CHANGES_DRIVER },
      { key: 'driverVerifyRetirement', guard: CHANGES_DRIVER },
      { key: 'driverRetireWhenDue', guard: CHANGES_DRIVER },
      { key: 'driverPairedHosts', guard: CHANGES_DRIVER },
      { key: 'driverDisabledRules', guard: CHANGES_DRIVER },
      { key: 'driverHostsOff', guard: CHANGES_DRIVER },
      { key: 'driverActHosts', guard: CHANGES_DRIVER },
      { key: 'driverNudgeMerge', guard: CHANGES_DRIVER },
      { key: 'driverCloseHandStarted', guard: CHANGES_DRIVER }
    ]
  },
  {
    id: 'review',
    title: 'Pull request review',
    about: 'The forge, the reviewers and the limits of mentat-pr-review, and what holds back opening pull requests and issues there. Which reviewers take part and what blocks a merge is set on the Review tab.',
    entries: [
      { key: 'prReviewForgeApiUrl', guard: 'Mentat will send the diff and the token to this address.' },
      { key: 'prReviewTokenFile', control: { kind: 'path' }, guard: READS_PATH },
      { key: 'prOpenForgeUser', guard: SENDS_OUT },
      { key: 'prOpenMaxOpenPrs', guard: SENDS_OUT },
      { key: 'prReviewCodexCommand', guard: RUNS_PROGRAM },
      { key: 'prReviewCodexModel' },
      { key: 'prReviewClaudeCommand', guard: RUNS_PROGRAM },
      { key: 'prReviewClaudeModel' },
      { key: 'prReviewGoogleCommand', guard: RUNS_PROGRAM },
      { key: 'prReviewGoogleModel' },
      { key: 'prReviewSlots' },
      { key: 'prReviewCiWaitMinutes' },
      { key: 'prReviewNoCiGraceMinutes' },
      { key: 'prReviewCiPollSeconds' },
      { key: 'prReviewReviewerTimeoutMinutes' },
      { key: 'prReviewMaxDiffKb' }
    ]
  }
]

const entries: ReadonlyMap<string, SettingEntry> = new Map(SETTING_GROUPS.flatMap((group) => group.entries.map((entry) => [entry.key, entry] as const)))

/** Every setting entry of every group, in the order of the tab. A key in two groups appears twice: `entries` is the lookup and hides that. */
export const groupedKeys = (): string[] => SETTING_GROUPS.flatMap((group) => group.entries.map((entry) => entry.key))

/** The control for a setting. `fallback` is the control for its manifest type, for one the tab has no opinion about. */
export function controlFor(key: string, type?: 'boolean' | 'integer' | 'string'): Control {
  const set = entries.get(key)?.control
  if (set) return set
  if (type === 'boolean') return { kind: 'toggle' }
  if (type === 'integer') return { kind: 'number' }
  if (type === 'string') return { kind: 'text' }
  return BY_NAME_TYPE.get(key) ?? { kind: 'text' }
}

/** True for a setting Mentat sets itself, which the tab shows and does not edit. */
export const isManaged = (key: string): boolean => entries.get(key)?.control?.kind === 'managed'

/** The reason the panel confirms a change of this setting, or null. */
export const guardFor = (key: string): string | null => entries.get(key)?.guard ?? null

// Types of the toggles and numbers, so that `controlFor` needs no type from the caller. Checked against each setting's manifest type by the test.
const BY_NAME_TYPE: ReadonlyMap<string, Control> = new Map<string, Control>([
  ...['clockEnabled', 'askDigestEnabled', 'askPolicyForCustomPrompts', 'agentPluginsAutoInstall', 'includePairedHosts', 'driverRunGates', 'driverAnswerNextStep', 'driverDriveChats', 'driverPairedHosts', 'driverVerifyRetirement', 'driverRetireWhenDue', 'driverNudgeMerge', 'driverCloseHandStarted', 'retireReviewEnabled'].map((key): [string, Control] => [key, { kind: 'toggle' }]),
  ...['intervalSeconds', 'selfReviewEveryWakes', 'checkTimeoutMinutes', 'supervisorBusyWarnMinutes', 'askDigestIntervalMinutes', 'promptMaxChars', 'briefingEveryHours', 'refreshSeconds', 'driverIntervalSeconds', 'driverIdleMinutes', 'driverMaxNudgesPerDay', 'prReviewSlots', 'prReviewCiWaitMinutes', 'prReviewNoCiGraceMinutes', 'prReviewCiPollSeconds', 'prReviewReviewerTimeoutMinutes', 'prReviewMaxDiffKb', 'prOpenMaxOpenPrs', 'retireReviewQuietHours'].map((key): [string, Control] => [key, { kind: 'number' }])
])
