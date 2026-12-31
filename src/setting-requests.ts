/**
 * The two requests that read and change the plugin's settings from the command line
 * (`orca plugin dev request <plugin-key> mentat.setSetting`). `src/setting-change.ts` judges; this reads
 * the manifest, makes the calls the worker gives it and words the answers. Neither request ever throws.
 */
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { cleanText, errorText } from './driver-scrub'
import { isManaged } from './setting-groups'
import { buildSettingsView, type SettingsView } from './settings-view'
import {
  callerProblem,
  judgeSettingChange,
  panelCallerProblem,
  loggedSetting,
  parseSettingDefinitions,
  settingReport,
  shownSetting,
  type SettingContext,
  type SettingDefinitions,
  type SettingReport,
  type SettingValue
} from './setting-change'

type Refusal = { ok: false; error: string }
export type GetSettingsAnswer = ({ ok: true } & SettingReport) | Refusal
export type SetSettingAnswer =
  | {
      ok: true
      key: string
      previous: SettingValue | null
      value: SettingValue | null
      /** Set when the value is stored but not in force, or not known to be. */
      note?: string
    }
  | Refusal

export interface StoredSetting {
  /** The value as it was stored: a target is trimmed first. */
  value: SettingValue
  /** Why the worker could not take it up, or null. */
  problem: string | null
}

export interface SettingRequestDeps {
  /** orca-plugin.json, or null when its place is not known. */
  manifest: string | null
  /** Reads the settings afresh; throws when that fails. */
  context: () => Promise<SettingContext>
  /** Changes the setting and waits until the worker has taken it up, or failed to. Throws when it was refused or not stored. */
  store: (key: string, value: SettingValue) => Promise<StoredSetting>
  /** The settings as Orca has them now; throws when that fails. */
  readStored: () => Promise<Readonly<Record<string, unknown>>>
  /** Why the worker itself set a setting back, when it did; null when it knows of no reason. */
  whySetBack: (key: string) => string | null
  /** What the worker uses for this setting now; undefined for one it does not keep. */
  inForce: (key: string) => unknown
  log: (line: string) => void
  logError: (source: string, err: unknown) => void
}

export type SettingsViewAnswer = { ok: true; view: SettingsView } | Refusal

export interface SettingRequests {
  /** `caller` is the context Orca passes to the handler; anybody but the command line is refused before anything is read. */
  get: (caller: unknown) => Promise<GetSettingsAnswer>
  set: (input: unknown, caller: unknown) => Promise<SetSettingAnswer>
  /** The Settings tab's view of the settings. `caller` must be Mentat's own panel: the command line has `get`. */
  view: (caller: unknown) => Promise<SettingsViewAnswer>
  /**
   * A change the Settings tab sends. It is judged as `set` judges it (the manifest, then the setting's own
   * validator) and stored the same way. A setting Mentat manages itself is refused: it has its own control.
   */
  setFromPanel: (input: unknown, caller: unknown) => Promise<SetSettingAnswer>
}

/** orca-plugin.json next to `src/`, or null when Orca loads the worker from a non-file URL. */
export function manifestFile(): string | null {
  try {
    const url = new URL('../orca-plugin.json', import.meta.url)
    return url.protocol === 'file:' ? fileURLToPath(url) : null
  } catch {
    return null
  }
}

function readManifest(file: string | null): unknown {
  try {
    if (file === null) throw new Error('its place is not known')
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err: unknown) {
    throw new Error(`The settings in orca-plugin.json cannot be read, so none can be shown or changed: ${errorText(err)}`)
  }
}

function readDefinitions(file: string | null): SettingDefinitions {
  const manifest = readManifest(file)
  try {
    return parseSettingDefinitions(manifest)
  } catch (err: unknown) {
    throw new Error(`The settings in orca-plugin.json cannot be read, so none can be shown or changed: ${errorText(err)}`)
  }
}

const trimmed = (value: unknown): unknown => (typeof value === 'string' ? value.trim() : value)

export function createSettingRequests(deps: SettingRequestDeps): SettingRequests {
  const refuse = (error: string): Refusal => {
    deps.logError('settings', error)
    return { ok: false, error }
  }

  /** What is stored now, with the reason when that cannot be told. */
  const readBack = async (key: string): Promise<{ value: unknown } | { error: string }> => {
    try {
      const stored = await deps.readStored()
      return { value: Object.hasOwn(stored, key) ? stored[key] : undefined }
    } catch (err: unknown) {
      return { error: `the settings could not be read back: ${errorText(err)}` }
    }
  }

  const notKept = (key: string, asked: SettingValue, now: unknown): string => {
    const why = deps.whySetBack(key)
    return why === null
      ? `${key} is stored as ${loggedSetting(key, now)} now, not as ${loggedSetting(key, asked)}: the change was not stored, or was undone at once.`
      : `${key} was not changed: Mentat set it back to ${loggedSetting(key, now)}, because ${cleanText(why)}`
  }

  const noteFor = (key: string, value: SettingValue, problem: string | null): { note?: string } => {
    if (problem !== null) return { note: `Stored, but Mentat could not take it up: ${cleanText(problem)}` }
    const used = deps.inForce(key)
    if (used === undefined || trimmed(used) === trimmed(value)) return {}
    return { note: `Stored, but not in force: Mentat uses ${loggedSetting(key, used)}.` }
  }

  const change = async (input: unknown): Promise<SetSettingAnswer> => {
    const { key: named, value: asked } = (typeof input === 'object' && input !== null ? input : {}) as { key?: unknown; value?: unknown }
    const definitions = readDefinitions(deps.manifest)
    const context = await deps.context()
    const judged = judgeSettingChange(definitions, named, asked, context)
    if (!judged.ok) return refuse(judged.error)
    const { key } = judged
    const previous = Object.hasOwn(context.stored, key) ? context.stored[key] : undefined
    const { value, problem } = await deps.store(key, judged.value)
    const now = await readBack(key)
    if ('value' in now && now.value !== value) return refuse(notKept(key, value, now.value))
    const note = noteFor(key, value, problem ?? ('error' in now ? now.error : null))
    deps.log(`Setting ${key} is now ${loggedSetting(key, value)}, before: ${loggedSetting(key, previous)}${note.note ? `. ${note.note}` : ''}`)
    return { ok: true, key, previous: shownSetting(key, previous), value: shownSetting(key, value), ...note }
  }

  return {
    async get(caller) {
      const stranger = callerProblem(caller)
      if (stranger) return refuse(stranger)
      try {
        return { ok: true, ...settingReport(readDefinitions(deps.manifest), await deps.context()) }
      } catch (err: unknown) {
        return refuse(errorText(err))
      }
    },
    async set(input, caller) {
      const stranger = callerProblem(caller)
      if (stranger) return refuse(stranger)
      try {
        return await change(input)
      } catch (err: unknown) {
        return refuse(errorText(err))
      }
    },
    async view(caller) {
      const stranger = panelCallerProblem(caller)
      if (stranger) return refuse(stranger)
      try {
        const manifest = readManifest(deps.manifest)
        return { ok: true, view: buildSettingsView(manifest, settingReport(parseSettingDefinitions(manifest), await deps.context())) }
      } catch (err: unknown) {
        return refuse(errorText(err))
      }
    },
    async setFromPanel(input, caller) {
      const stranger = panelCallerProblem(caller)
      if (stranger) return refuse(stranger)
      try {
        const named = (typeof input === 'object' && input !== null ? (input as { key?: unknown }).key : undefined)
        if (typeof named === 'string' && isManaged(named)) return refuse(`${cleanText(named).slice(0, 80)} is set by Mentat, not here: use the control the tab names for it.`)
        return await change(input)
      } catch (err: unknown) {
        return refuse(errorText(err))
      }
    }
  }
}
