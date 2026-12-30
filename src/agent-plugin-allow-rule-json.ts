/**
 * An allow rule that is one entry of `permissions.allow` in a JSON settings file: Antigravity's
 * and Qwen Code's. Pure: the text of a settings file in, a reading or the changed text out. The
 * rule itself is the caller's constant (`agent-plugin-allow-rule.ts`); nothing here names a tool.
 *
 * A file is changed only when it can be written back byte for byte as it is, with the one entry
 * added or taken out (`writerOf`).
 */
import type { RuleReading } from './agent-plugin-allow-rule-toml'

type Json = Record<string, unknown>
export const isObject = (value: unknown): value is Json => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

/** The containers of the rule in a settings file that Mentat may have had to make. */
export type MadeContainer = 'permissions' | 'allow'
export const CONTAINERS: readonly MadeContainer[] = ['permissions', 'allow']

/** The allow entry of one agent tool, and the entries under `permissions.deny` or `permissions.ask` that decide against it. */
export interface JsonRuleSpec {
  rule: string
  /** Whether an entry of `permissions.deny` or `permissions.ask` covers the tool. */
  against(entry: string): boolean
}

/** What the settings say of the tool: the allow entry, and a rule of the owner's against it, each by itself. */
export interface JsonRuleReading extends RuleReading {
  /** The owner's list that names the tool: it decides, whatever `allow` holds. */
  against?: 'deny' | 'ask'
  /** The entry of that list that names it. */
  againstEntry?: string
}

function parseSettings(text: string): { root: Json; allow: unknown[] | undefined } | { reason: string } {
  let root: unknown
  try {
    root = JSON.parse(text)
  } catch {
    return { reason: 'is not JSON' }
  }
  if (!isObject(root)) return { reason: 'is not a JSON object' }
  const permissions = root.permissions
  if (permissions === undefined) return { root, allow: undefined }
  if (!isObject(permissions)) return { reason: 'has a "permissions" that is not an object' }
  const allow = permissions.allow
  if (allow !== undefined && !Array.isArray(allow)) return { reason: 'has a permissions.allow that is not a list' }
  return { root, allow }
}

export function jsonRule(text: string, spec: JsonRuleSpec): JsonRuleReading {
  const parsed = parseSettings(text)
  if ('reason' in parsed) return { state: 'unreadable', reason: parsed.reason }
  const permissions = (parsed.root.permissions ?? {}) as Json
  const entryIn = (key: 'deny' | 'ask'): string | undefined => {
    const list: unknown = permissions[key]
    return Array.isArray(list) ? list.find((entry): entry is string => typeof entry === 'string' && spec.against(entry)) : undefined
  }
  const against = (['deny', 'ask'] as const).find((key) => entryIn(key) !== undefined)
  return { state: parsed.allow?.includes(spec.rule) ? 'present' : 'absent', ...(against ? { against, againstEntry: entryIn(against) } : {}) }
}

/** The containers the rule needs that the settings do not have yet. */
export function jsonMade(text: string): MadeContainer[] {
  const parsed = parseSettings(text)
  if ('reason' in parsed) return []
  return parsed.root.permissions === undefined ? ['permissions', 'allow'] : parsed.allow === undefined ? ['allow'] : []
}

/** JSON as Go writes it: `<`, `>`, `&` and the two line separators escaped. They occur only inside strings. */
const goEscaped = (json: string): string => json.replace(/[<>&\u2028\u2029]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)

/**
 * How to write the settings so that the file comes out byte for byte as it is: its indentation,
 * line ends, final newline and escapes. Throws when no such way is found (a compact file, an array
 * on one line, a number written `1.0`, a key twice): rewriting would then change what is not
 * Mentat's to change.
 */
function writerOf(text: string, root: Json): (value: Json) => string {
  const indent = /^\{\r?\n([ \t]+)"/.exec(text)?.[1] ?? '  '
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const tail = /(\r?\n)*$/.exec(text)?.[0] ?? ''
  for (const escape of [(json: string) => json, goEscaped]) {
    const write = (value: Json): string => escape(JSON.stringify(value, null, indent)).replaceAll('\n', eol) + tail
    if (write(root) === text) return write
  }
  throw new Error('is not written the way Mentat can write it back, so the rule cannot be changed without changing the rest of the file')
}

function settingsOf(text: string): { root: Json; allow: unknown[]; write: (value: Json) => string } {
  const parsed = parseSettings(text)
  if ('reason' in parsed) throw new Error(parsed.reason)
  return { root: parsed.root, allow: parsed.allow ?? [], write: writerOf(text, parsed.root) }
}

/** The settings with the rule as the last entry of `permissions.allow`. Throws when the file cannot be written back as it is. */
export function addJsonRule(text: string, rule: string): string {
  const { root, allow, write } = settingsOf(text)
  if (allow.includes(rule)) return text
  return write({ ...root, permissions: { ...((root.permissions ?? {}) as Json), allow: [...allow, rule] } })
}

/**
 * The settings without the allow entry: one entry, the first. A list or a `permissions` that this leaves empty goes too
 * only when Mentat made it (`made`): an empty one the owner had stays.
 */
export function dropJsonRule(text: string, rule: string, made: readonly MadeContainer[] = []): string {
  const { root, allow, write } = settingsOf(text)
  const at = allow.indexOf(rule)
  if (at < 0) return text
  // Mentat wrote one entry: an identical one beside it is the owner's.
  const left = allow.filter((_entry, index) => index !== at)
  const { allow: _allow, ...others } = (root.permissions ?? {}) as Json
  const permissions = left.length || !made.includes('allow') ? { ...(root.permissions as Json), allow: left } : others
  const { permissions: _permissions, ...rest } = root
  return write(Object.keys(permissions).length || !made.includes('permissions') ? { ...root, permissions } : rest)
}
