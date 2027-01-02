/**
 * The session driver's settings (docs/session-driver.md, section 8): the defaults, and what a pass
 * uses once the texts in them are read. A value that cannot be used is replaced by its default and
 * named in `problems`, so the panel can say so. Pure: no file access.
 */
import * as path from 'node:path'
import type { RepoNames } from './driver-shared-names'
import type { CriterionKind, DriverMode, DriverSettings, RuleId } from './driver-types'
import { clashingNames, isWritableName, writableName } from './project-name'
import type { PluginSettings } from './protocol'
import { hostList } from './driver-host-names'
import { DEFAULT_DRIVER_SETTINGS, NUDGE_RULES } from './session-driver'
import { nameList, oneLine, parseCriteriaList, prerequisiteProblems, withPrerequisites } from './work-item'

type DriverSettingKey = Extract<keyof PluginSettings, `driver${string}`>

/** The defaults in orca-plugin.json. */
export const DRIVER_SETTING_DEFAULTS: Readonly<Pick<PluginSettings, DriverSettingKey>> = {
  driverMode: 'observe',
  driverIntervalSeconds: 120,
  driverActProjects: '',
  driverDefaultCriteria: 'committed,pushed,pr-open,ci-green,pr-merged',
  driverIdleMinutes: 10,
  driverMaxNudgesPerDay: 8,
  driverRunGates: false,
  driverPolicyFile: '',
  driverAnswerNextStep: true,
  driverDriveChats: false,
  driverPairedHosts: false,
  driverVerifyRetirement: false,
  driverRetireWhenDue: false,
  driverDisabledRules: '',
  driverNudgeMerge: false,
  driverHostsOff: '',
  driverActHosts: '',
  driverCloseHandStarted: false
}

/** Smallest and largest value of the number settings, as in orca-plugin.json. */
export const DRIVER_SETTING_RANGES = {
  driverIntervalSeconds: [30, 3600],
  driverIdleMinutes: [2, 1440],
  driverMaxNudgesPerDay: [1, 50]
} as const

export interface DriverRuntimeSettings extends DriverSettings, RepoNames {
  pairedHosts?: boolean
  intervalSeconds: number
  /** Absolute path of the project rules file. */
  policyFile: string
  /** What was wrong in the settings, for the panel; the value used instead is the default. */
  problems: string[]
}

/** The part of `node:path` used here; `path.win32` fits it, so tests can try Windows rules anywhere. */
export type DriverPathApi = Pick<typeof path, 'isAbsolute' | 'join' | 'resolve' | 'normalize'>

interface Read<T> {
  value: T
  problems: string[]
}

const MODES: readonly DriverMode[] = ['off', 'observe', 'act']
/** Criteria about one piece of work only: a named file, or the owner's word for it. */
const NOT_A_DEFAULT: readonly CriterionKind[] = ['file-exists', 'owner-accepted']

/**
 * The driver's settings as Orca stored them, whatever their type; one nobody made is the default.
 * Nothing is corrected here: `driverSettingsFrom`, which every reader goes through, judges the values.
 */
export function storedDriverSettings(raw: object): Pick<PluginSettings, DriverSettingKey> {
  const made = Object.entries(raw).filter(([key, value]) => Object.hasOwn(DRIVER_SETTING_DEFAULTS, key) && value !== undefined && value !== null)
  return { ...DRIVER_SETTING_DEFAULTS, ...Object.fromEntries(made) }
}

export function isDriverMode(value: unknown): value is DriverMode {
  return (MODES as readonly unknown[]).includes(value)
}

function readMode(value: unknown): Read<DriverMode> {
  if (isDriverMode(value)) return { value, problems: [] }
  const fallback = DRIVER_SETTING_DEFAULTS.driverMode
  return { value: fallback, problems: [`driverMode: "${oneLine(String(value), 40)}" is not off, observe or act; using ${fallback}`] }
}

function readNumber(settings: PluginSettings, key: keyof typeof DRIVER_SETTING_RANGES): Read<number> {
  const value: unknown = settings[key]
  const [min, max] = DRIVER_SETTING_RANGES[key]
  if (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max) return { value, problems: [] }
  const fallback = DRIVER_SETTING_DEFAULTS[key]
  return { value: fallback, problems: [`${key}: not a whole number from ${min} to ${max}; using ${fallback}`] }
}

type TextKey = 'driverActProjects' | 'driverDefaultCriteria' | 'driverPolicyFile' | 'driverDisabledRules' | 'driverHostsOff' | 'driverActHosts'
type FlagKey = 'driverRunGates' | 'driverAnswerNextStep' | 'driverDriveChats' | 'driverPairedHosts' | 'driverVerifyRetirement' | 'driverRetireWhenDue' | 'driverNudgeMerge' | 'driverCloseHandStarted'

/** The text of a setting, read further by `read`; another type is the default and a problem. */
function readText<T>(settings: PluginSettings, key: TextKey, read: (text: string) => Read<T>): Read<T> {
  const value: unknown = settings[key]
  if (typeof value === 'string') return read(value)
  return { value: read(DRIVER_SETTING_DEFAULTS[key]).value, problems: [`${key}: not a text; using the default`] }
}

function readFlag(settings: PluginSettings, key: FlagKey): Read<boolean> {
  const value: unknown = settings[key]
  if (typeof value === 'boolean') return { value, problems: [] }
  const fallback = DRIVER_SETTING_DEFAULTS[key]
  return { value: fallback, problems: [`${key}: not on or off; using ${fallback ? 'on' : 'off'}`] }
}

/** Why an entry is no project name, with the spelling that is one. */
function notAProject(name: string): string {
  const accepted = writableName(name)
  const how = accepted ? `; write "${oneLine(accepted, 80)}"${/\s/.test(name) ? ', or a comma between two names' : ''}` : ''
  return `driverActProjects: "${oneLine(name, 60)}" is not a project name; it is left out${how}`
}

/** Entries are separated by commas, tabs or line breaks. A blank is part of a name, so that one is never split into two. */
function readProjects(text: string): Read<Set<string>> {
  const entries = [...new Set(text.split(/[,\t\r\n]+/).map((entry) => entry.trim()).filter(Boolean))]
  const names = new Set(entries.map((entry) => entry.toLowerCase()).filter(isWritableName))
  const clashes = clashingNames(names)
  const refused = new Set(clashes.flat())
  return {
    value: new Set([...names].filter((name) => !refused.has(name))),
    problems: [
      ...entries.filter((entry) => !isWritableName(entry.toLowerCase())).map(notAProject),
      ...clashes.map((group) => `driverActProjects: ${group.map((name) => `"${name}"`).join(' and ')} stand for the same project; all of them are left out, so keep one`)
    ]
  }
}

/** Only a rule that sends a nudge can be switched off: one that only tells or escalates is none. */
function readDisabledRules(text: string): Read<ReadonlySet<RuleId>> {
  const ids = [...new Set(text.toLowerCase().split(/[\s,]+/).filter(Boolean))]
  const known = new Set<string>(NUDGE_RULES)
  return {
    value: new Set(NUDGE_RULES.filter((rule) => ids.includes(rule))),
    problems: ids.filter((id) => !known.has(id)).map((id) => `driverDisabledRules: "${oneLine(id, 60)}" is not a kind of nudge; it is left out`)
  }
}

/** The kinds of nudge that are off: those the owner listed, and the merge unless it has been switched on by its own setting. */
const switchedOffRules = (listed: ReadonlySet<RuleId>, nudgeMerge: boolean): ReadonlySet<RuleId> =>
  new Set(NUDGE_RULES.filter((rule) => listed.has(rule) || (rule === 'merge' && !nudgeMerge)))

/**
 * Never a list that asks for less than the owner wrote: one that lacks a criterion others need is used
 * with it added, and one with a name nobody can check gives no list, so that no work is judged by it.
 * The problem is reported until the setting is corrected.
 */
function readCriteria(text: string): Read<readonly CriterionKind[]> {
  const { kinds, problems } = parseCriteriaList(text)
  const used = (value: readonly CriterionKind[], why: string): Read<readonly CriterionKind[]> => ({ value, problems: [`driverDefaultCriteria: ${why}; using ${value.join(', ')}`] })
  // The setting's own default, not DEFAULT_DRIVER_SETTINGS: that one names `gates-pass`, which would
  // block the work of every project that has no gates.
  if (kinds.length === 0 && problems.length === 0) return used(parseCriteriaList(DRIVER_SETTING_DEFAULTS.driverDefaultCriteria).kinds, 'the list is empty')
  const misplaced = kinds.filter((k) => NOT_A_DEFAULT.includes(k))
  const unusable = [...problems, ...(misplaced.length > 0 ? [`${nameList(misplaced)} can only be set for one piece of work`] : [])]
  if (unusable.length > 0) return { value: [], problems: [`driverDefaultCriteria: ${unusable.join('; ')}; work without criteria of its own is not driven until this is corrected`] }
  const gaps = prerequisiteProblems(kinds)
  return gaps.length > 0 ? used(withPrerequisites(kinds), gaps.join('; ')) : { value: kinds, problems: [] }
}

/** Absolute without help from the current drive: under Windows rules `/srv` is not. */
function isAbsoluteOnItsOwn(text: string, windows: boolean, pathApi: DriverPathApi): boolean {
  return pathApi.isAbsolute(text) && (!windows || /^([A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(text))
}

function readPolicyFile(raw: string, home: string, pathApi: DriverPathApi): Read<string> {
  const fallback = pathApi.join(home, '.mentat', 'driver-projects.json')
  const refused = (why: string): Read<string> => ({ value: fallback, problems: [`driverPolicyFile: ${why}; using the default file`] })
  if (/[\0\r\n]/.test(raw)) return refused('the path has a line break or a NUL character in it')
  const text = raw.trim()
  if (!text) return { value: fallback, problems: [] }
  const windows = pathApi.normalize('a/b') !== 'a/b'
  if (windows && /^[\\/]{2}[.?][\\/]/.test(text)) return refused('the path names a device, not a file')
  if (text.startsWith('~/') || (windows && text.startsWith('~\\'))) {
    const file = pathApi.join(home, text.slice(2))
    // What every path inside home starts with: the home folder and its separator.
    const inside = pathApi.join(home, 'x').slice(0, -1)
    return file.startsWith(inside) && file.length > inside.length ? { value: file, problems: [] } : refused('a path that starts with ~/ must name a file under the home folder')
  }
  return isAbsoluteOnItsOwn(text, windows, pathApi) ? { value: text, problems: [] } : refused('the path must be absolute or start with ~/')
}

/** What a pass uses. Fields without a setting come from `DEFAULT_DRIVER_SETTINGS`. */
export function driverSettingsFrom(settings: PluginSettings, home: string, pathApi: DriverPathApi = path): DriverRuntimeSettings {
  const mode = readMode(settings.driverMode)
  const interval = readNumber(settings, 'driverIntervalSeconds')
  const idle = readNumber(settings, 'driverIdleMinutes')
  const perDay = readNumber(settings, 'driverMaxNudgesPerDay')
  const projects = readText(settings, 'driverActProjects', readProjects)
  const criteria = readText(settings, 'driverDefaultCriteria', readCriteria)
  const policy = readText(settings, 'driverPolicyFile', (text) => readPolicyFile(text, home, pathApi))
  const runGates = readFlag(settings, 'driverRunGates')
  const answerNextStep = readFlag(settings, 'driverAnswerNextStep')
  const driveChats = readFlag(settings, 'driverDriveChats')
  const retirement = readFlag(settings, 'driverVerifyRetirement')
  const retireWhenDue = readFlag(settings, 'driverRetireWhenDue')
  const paired = readFlag(settings, 'driverPairedHosts')
  const disabled = readText(settings, 'driverDisabledRules', readDisabledRules)
  const nudgeMerge = readFlag(settings, 'driverNudgeMerge')
  const hostsOff = readText(settings, 'driverHostsOff', (text) => ({ value: hostList(text), problems: [] }))
  const actHosts = readText(settings, 'driverActHosts', (text) => ({ value: hostList(text), problems: [] }))
  const closeHandStarted = readFlag(settings, 'driverCloseHandStarted')
  return {
    ...DEFAULT_DRIVER_SETTINGS,
    mode: mode.value,
    actProjects: projects.value,
    defaultCriteria: criteria.value,
    idleMinutes: idle.value,
    maxNudgesPerDay: perDay.value,
    runGates: runGates.value,
    answerNextStep: answerNextStep.value,
    driveChats: driveChats.value,
    verifyRetirement: retirement.value,
    retireWhenDue: retireWhenDue.value,
    closeHandStarted: closeHandStarted.value,
    pairedHosts: settings.includePairedHosts === true && paired.value,
    disabledRules: switchedOffRules(disabled.value, nudgeMerge.value),
    hostsOff: hostsOff.value,
    actHosts: actHosts.value,
    intervalSeconds: interval.value,
    policyFile: policy.value,
    excludedProjects: settings.excludedProjects,
    problems: [mode, interval, projects, criteria, idle, perDay, policy, runGates, answerNextStep, driveChats, paired, retirement, retireWhenDue, disabled, nudgeMerge, closeHandStarted, hostsOff, actHosts].flatMap((r) => r.problems)
  }
}
