/**
 * The two requests that read and change the plugin's settings from the command line
 * (`orca plugin dev request <plugin-key> mentat.setSetting`). `src/setting-change.ts` judges; this reads
 * the manifest, makes the calls the worker gives it and words the answers. Neither request ever throws.
 */
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { errorText } from './driver-scrub'
import {
  judgeSettingChange,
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
      /** Set when the value is stored but the worker goes on with another one. */
      note?: string
    }
  | Refusal

export interface SettingRequestDeps {
  /** orca-plugin.json, or null when its place is not known. */
  manifest: string | null
  /** Reads the settings afresh; throws when that fails. */
  context: () => Promise<SettingContext>
  /** Stores the value and waits until the worker has taken it up. */
  store: (key: string, value: SettingValue) => Promise<void>
  /** What the worker uses for this setting now; undefined for one it does not keep. */
  inForce: (key: string) => unknown
  log: (line: string) => void
  logError: (source: string, err: unknown) => void
}

export interface SettingRequests {
  get: () => Promise<GetSettingsAnswer>
  set: (input: unknown) => Promise<SetSettingAnswer>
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

function readDefinitions(file: string | null): SettingDefinitions {
  try {
    if (file === null) throw new Error('its place is not known')
    return parseSettingDefinitions(JSON.parse(fs.readFileSync(file, 'utf8')))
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

  const noteFor = (key: string, value: SettingValue): { note?: string } => {
    const used = deps.inForce(key)
    if (used === undefined || trimmed(used) === trimmed(value)) return {}
    return { note: `Stored, but Mentat goes on with ${loggedSetting(key, used)}; see the plugin's log.` }
  }

  const change = async (input: unknown): Promise<SetSettingAnswer> => {
    const { key, value } = (typeof input === 'object' && input !== null ? input : {}) as { key?: unknown; value?: unknown }
    const definitions = readDefinitions(deps.manifest)
    const context = await deps.context()
    const judged = judgeSettingChange(definitions, key, value, context)
    if (!judged.ok) return refuse(judged.error)
    const previous = Object.hasOwn(context.stored, judged.key) ? context.stored[judged.key] : undefined
    await deps.store(judged.key, judged.value)
    deps.log(`Setting ${judged.key} changed from ${loggedSetting(judged.key, previous)} to ${loggedSetting(judged.key, judged.value)}`)
    return { ok: true, key: judged.key, previous: shownSetting(judged.key, previous), value: shownSetting(judged.key, judged.value), ...noteFor(judged.key, judged.value) }
  }

  return {
    async get() {
      try {
        return { ok: true, ...settingReport(readDefinitions(deps.manifest), await deps.context()) }
      } catch (err: unknown) {
        return refuse(errorText(err))
      }
    },
    async set(input) {
      try {
        return await change(input)
      } catch (err: unknown) {
        return refuse(errorText(err))
      }
    }
  }
}
