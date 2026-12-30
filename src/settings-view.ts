/**
 * What the Settings tab shows: the groups of `src/setting-groups.ts`, each setting with its title, text
 * and limits from the manifest and its value from the settings report. The manifest stays the one
 * definition of a setting, and `settingReport` the one reading of the stored values (a secret is already
 * left out of it). Pure: the worker reads the manifest and the stored settings and passes them in.
 */
import type { SettingReport, SettingValue } from './setting-change'
import { SETTING_GROUPS, controlFor, guardFor, type Control } from './setting-groups'

export interface SettingsViewRow {
  key: string
  title: string
  description: string
  type: 'boolean' | 'integer' | 'string'
  default: SettingValue
  /** The stored value as it may be shown, or null when nothing is stored or the stored value is not valid. */
  value: SettingValue | null
  isStored: boolean
  /** False when the stored value breaks the setting's own rules: the form shows the default and says so. */
  valid: boolean
  control: Control
  /** Why the panel asks again before it sends a change, or null. */
  guard: string | null
  minimum?: number
  maximum?: number
  maxLength?: number
}

export interface SettingsViewGroup {
  id: string
  title: string
  about: string
  rows: SettingsViewRow[]
}

export interface SettingsView {
  groups: SettingsViewGroup[]
  /** What is wrong with the stored values, from the report. */
  problems: string[]
}

interface ManifestText {
  title: string
  description: string
  minimum?: number
  maximum?: number
  maxLength?: number
}

const isRecord = (raw: unknown): raw is Record<string, unknown> => typeof raw === 'object' && raw !== null && !Array.isArray(raw)
const textOf = (raw: unknown): string => (typeof raw === 'string' ? raw : '')
const numberOf = (raw: unknown): number | undefined => (typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined)

/** The text and limits of each setting the manifest declares, by key. A setting that cannot be read is left out. */
function manifestTexts(manifest: unknown): Map<string, ManifestText> {
  const declared = isRecord(manifest) && isRecord(manifest.contributes) && Array.isArray(manifest.contributes.settings) ? manifest.contributes.settings : []
  const texts = new Map<string, ManifestText>()
  for (const raw of declared) {
    if (!isRecord(raw) || typeof raw.key !== 'string') continue
    texts.set(raw.key, {
      title: textOf(raw.title) || raw.key,
      description: textOf(raw.description),
      minimum: numberOf(raw.minimum),
      maximum: numberOf(raw.maximum),
      maxLength: numberOf(raw.maxLength)
    })
  }
  return texts
}

export function buildSettingsView(manifest: unknown, report: SettingReport): SettingsView {
  const texts = manifestTexts(manifest)
  const reported = new Map(report.settings.map((row) => [row.key, row] as const))
  const groups = SETTING_GROUPS.map((group): SettingsViewGroup => ({
    id: group.id,
    title: group.title,
    about: group.about,
    rows: group.entries.flatMap((entry): SettingsViewRow[] => {
      const row = reported.get(entry.key)
      const text = texts.get(entry.key)
      if (!row || !text) return []
      return [
        {
          key: entry.key,
          title: text.title,
          description: text.description,
          type: row.type,
          default: row.default,
          value: row.valid ? row.stored : null,
          isStored: row.isStored,
          valid: row.valid,
          control: controlFor(entry.key, row.type),
          guard: guardFor(entry.key),
          ...(text.minimum !== undefined ? { minimum: text.minimum } : {}),
          ...(text.maximum !== undefined ? { maximum: text.maximum } : {}),
          ...(text.maxLength !== undefined ? { maxLength: text.maxLength } : {})
        }
      ]
    })
  }))
  return { groups, problems: [...report.problems] }
}
