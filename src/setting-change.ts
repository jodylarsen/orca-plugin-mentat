/**
 * Judges a change of one plugin setting that comes from the command line (`mentat.setSetting`), and
 * describes the settings as they are (`mentat.getSettings`). A value is refused, never corrected: by the
 * definition in orca-plugin.json first, then by the validator the setting already has where it is used.
 * No rule for one setting is written here a second time. Pure: the worker reads, stores and logs.
 */
import { DEFAULT_DIGEST_WINDOW, digestWindow, parseClock } from './ask-policy'
import { cleanText } from './driver-scrub'
import { driverSettingsFrom, storedDriverSettings, type DriverPathApi } from './driver-settings'
import { PR_REVIEW_SETTING_KEYS, prReviewSettingProblem } from './pr-review'
import type { PluginSettings } from './protocol'
import { HANDLE_RE, isSupervisorTargetValue } from './supervisor-target'

export type SettingValue = string | number | boolean

/** One entry of `contributes.settings`. */
export type SettingDefinition = { key: string } & (
  | { type: 'boolean'; default: boolean }
  | { type: 'integer'; default: number; minimum: number; maximum: number }
  | { type: 'string'; default: string; maxLength: number }
)

/** A `Map`, so that a name such as `constructor` finds nothing. */
export type SettingDefinitions = ReadonlyMap<string, SettingDefinition>

export interface SettingContext {
  /** The settings as Orca has them, whatever their type. */
  stored: Readonly<Record<string, unknown>>
  /** The settings the worker uses now. */
  settings: PluginSettings
  home: string
  pathApi?: DriverPathApi
  platform?: NodeJS.Platform
  /** Why a prompt folder is refused. The worker answers, because where a link leads takes a look at the disk. */
  promptDirProblem: (value: string) => string | undefined
}

export type SettingJudgement = { ok: true; key: string; value: SettingValue } | { ok: false; error: string }

export interface SettingReportRow {
  key: string
  type: SettingDefinition['type']
  default: SettingValue
  /** False when Orca reports no value. Orca may report the default for a setting nobody changed. */
  isStored: boolean
  stored: SettingValue | null
  valid: boolean
}

export interface SettingReport {
  settings: SettingReportRow[]
  problems: string[]
}

const MAX_NAMED_KEY_CHARS = 80
const MAX_LOGGED_CHARS = 120
/** Control characters, and the line and paragraph separators. */
const UNSEEN_RE = /[\u0000-\u001f\u007f\u2028\u2029]/

const isRecord = (raw: unknown): raw is Record<string, unknown> => typeof raw === 'object' && raw !== null && !Array.isArray(raw)

function readDefinition(raw: unknown): SettingDefinition | null {
  if (!isRecord(raw) || typeof raw.key !== 'string' || raw.key === '') return null
  const { key, type, default: fallback, minimum, maximum, maxLength } = raw
  if (type === 'boolean' && typeof fallback === 'boolean') return { key, type, default: fallback }
  if (type === 'integer' && typeof fallback === 'number' && typeof minimum === 'number' && typeof maximum === 'number') return { key, type, default: fallback, minimum, maximum }
  if (type === 'string' && typeof fallback === 'string' && typeof maxLength === 'number') return { key, type, default: fallback, maxLength }
  return null
}

/** The settings a manifest declares. Throws when one of them cannot be judged by: nothing is accepted on a guess. */
export function parseSettingDefinitions(manifest: unknown): SettingDefinitions {
  const contributes = isRecord(manifest) ? manifest.contributes : undefined
  const list = isRecord(contributes) ? contributes.settings : undefined
  if (!Array.isArray(list) || list.length === 0) throw new Error('orca-plugin.json declares no settings')
  const definitions = new Map<string, SettingDefinition>()
  for (const [index, raw] of list.entries()) {
    const definition = readDefinition(raw)
    if (!definition) throw new Error(`orca-plugin.json: setting ${index + 1} has no usable key, type, default or limits`)
    if (definitions.has(definition.key)) throw new Error(`orca-plugin.json declares ${definition.key} twice`)
    definitions.set(definition.key, definition)
  }
  return definitions
}

/** Why `value` does not fit the definition, or null. */
function typeProblem(definition: SettingDefinition, value: unknown): string | null {
  const { key } = definition
  if (definition.type === 'boolean') return typeof value === 'boolean' ? null : `${key}: must be true or false`
  if (definition.type === 'integer') {
    const { minimum, maximum } = definition
    const fits = typeof value === 'number' && Number.isInteger(value) && value >= minimum && value <= maximum
    return fits ? null : `${key}: must be a whole number from ${minimum} to ${maximum}`
  }
  if (typeof value !== 'string') return `${key}: must be text`
  if (value.length > definition.maxLength) return `${key}: is longer than ${definition.maxLength} characters`
  return UNSEEN_RE.test(value) ? `${key}: has a control character or a line break in it` : null
}

function digestProblem(key: string, value: string, stored: SettingContext['stored']): string | null {
  if (parseClock(value) === null) return `${key}: must be a time as HH:MM (24-hour)`
  const { askDigestStart, askDigestEnd, askDigestIntervalMinutes }: Record<string, unknown> = { ...stored, [key]: value }
  // digestWindow uses the default window when the end is not after the start: a window with other ends was replaced.
  const window = digestWindow(askDigestStart, askDigestEnd, askDigestIntervalMinutes)
  const start = parseClock(askDigestStart) ?? DEFAULT_DIGEST_WINDOW.start
  const end = parseClock(askDigestEnd) ?? DEFAULT_DIGEST_WINDOW.end
  return window.start === start && window.end === end ? null : `${key}: the last batch must be later than the first; to move both, set the one that keeps this true first`
}

/** What the setting's own validator says about a value of the right type, or null. */
function ruleProblem(key: string, value: SettingValue, context: SettingContext): string | null {
  if (key.startsWith('driver')) {
    const changed = { ...context.settings, ...storedDriverSettings({ ...context.stored, [key]: value }) }
    const { problems } = driverSettingsFrom(changed, context.home, context.pathApi)
    return problems.filter((problem) => problem.startsWith(`${key}:`)).join('; ') || null
  }
  if (PR_REVIEW_SETTING_KEYS.includes(key)) return prReviewSettingProblem(key, value, context.platform)
  if (typeof value !== 'string') return null
  switch (key) {
    case 'supervisorPromptDir':
      return context.promptDirProblem(value) ?? null
    case 'supervisorTarget':
      return isSupervisorTargetValue(value) ? null : `${key}: is not a supervisor session choice (empty, project:<id> or session:<handle>)`
    case 'supervisorTerminal':
    case 'automationId':
      return value === '' || HANDLE_RE.test(value) ? null : `${key}: is not a terminal handle or automation ID`
    case 'askDigestStart':
    case 'askDigestEnd':
      return digestProblem(key, value, context.stored)
    default:
      return null
  }
}

/** Why `value` cannot be used, or null. A validator quotes the value, cut to length, so one that holds a secret is not quoted at all. */
function settingProblem(definition: SettingDefinition, value: unknown, context: SettingContext): string | null {
  const wrongType = typeProblem(definition, value)
  if (wrongType) return wrongType
  const problem = ruleProblem(definition.key, value as SettingValue, context)
  if (problem?.includes('"') && typeof value === 'string' && cleanText(value) !== value) {
    return `${definition.key}: the value cannot be used; it seems to hold a secret, so it is not repeated here`
  }
  return problem
}

/** The validators also say what is used instead of a bad value. A refusal changes nothing, so that part is left out. */
const withoutFallback = (problem: string): string => problem.replace(/; (?:using [^;]*$|it is left out)/g, '')

/** Whether the setting `key` may be set to `value`. */
export function judgeSettingChange(definitions: SettingDefinitions, key: unknown, value: unknown, context: SettingContext): SettingJudgement {
  if (typeof key !== 'string') return { ok: false, error: 'The key must be the name of a setting.' }
  const definition = definitions.get(key)
  if (!definition) return { ok: false, error: `There is no setting ${JSON.stringify(cleanText(key).slice(0, MAX_NAMED_KEY_CHARS))}.` }
  const problem = settingProblem(definition, value, context)
  return problem ? { ok: false, error: withoutFallback(problem) } : { ok: true, key, value: value as SettingValue }
}

/** A stored value as it may be returned: secrets redacted, null when there is none. */
export function shownSetting(value: unknown): SettingValue | null {
  if (value === undefined || value === null) return null
  if (typeof value === 'number' || typeof value === 'boolean') return value
  return cleanText(typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value)))
}

/** The same for one line of the log. */
export function loggedSetting(value: unknown): string {
  const text = JSON.stringify(shownSetting(value))
  return text.length > MAX_LOGGED_CHARS ? `${text.slice(0, MAX_LOGGED_CHARS)}…` : text
}

/** Every declared setting as it is, and what is wrong with the stored values. */
export function settingReport(definitions: SettingDefinitions, context: SettingContext): SettingReport {
  const rows = [...definitions.values()].map((definition) => {
    const { key, type, default: fallback } = definition
    const value = Object.hasOwn(context.stored, key) ? context.stored[key] : undefined
    const isStored = value !== undefined && value !== null
    const problem = isStored ? settingProblem(definition, value, context) : null
    return { row: { key, type, default: fallback, isStored, stored: shownSetting(value), valid: problem === null }, problem }
  })
  return { settings: rows.map(({ row }) => row), problems: rows.flatMap(({ problem }) => problem ?? []) }
}
