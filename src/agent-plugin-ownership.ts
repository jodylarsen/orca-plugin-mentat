/**
 * Whose the thing named `mentat` in an agent tool is, for the two tools whose commands would
 * replace or delete whatever has that name: Qwen Code's extension and Hermes' MCP server. Pure.
 *
 * One rule: Mentat changes or removes it only when what is there now is what Mentat installed.
 * What is there has an identity, read from the tool's own record: the kind and source of the
 * extension's install; the command and arguments of the server's entry. It is Mentat's when that
 * identity equals
 *   - the one stored with Mentat's record at its last install that went well (`identity`), or
 *   - the one this Mentat writes today (an install from the plugin's folder in the stable copy;
 *     `node` with the arguments of this Mentat's MCP entry).
 * Where the plugin was seen proves nothing: the owner may have put something else under the name
 * in the same place. Anything else is the owner's: no command runs and nothing changes. A record
 * that cannot be read, or an entry that cannot be decoded, has no identity, so nothing runs.
 *
 * Also here: what is said of headless reviews for a tool that asks for no approval (Hermes), which
 * depends on the same reading of its record.
 */
import * as path from 'node:path'
import { AGENT_PLUGIN_NAME } from './agent-plugin-copy'
import type { HeadlessReview } from './agent-plugin-allow-rule'
import { NAMED_MENTAT_ONLY, type AgentPluginAgentId, type McpArgs } from './agent-plugin-commands'
import type { HermesEntry } from './agent-plugin-hermes-record'
import type { ToolRecord } from './agent-plugin-records'

/** What a thing named `mentat` is: Qwen Code `[kind, source, server]` (the extension's own MCP server `mentat`, '' when it has none; a record from before the server was kept has two parts), Hermes `[command, ...args]`. */
export type Identity = readonly string[]

export interface OwnershipFacts {
  stableDir: string
  /** The node arguments of this Mentat's MCP entry; null when it has no review tools. */
  mcp: McpArgs
  /** The server entry this Mentat generates for an agent tool to copy (`canonicalJson` of `mcpFileEntry`); null without the review tools. */
  server?: string | null
  /** `identity` of Mentat's stored record for the tool: what its last install that went well put there. */
  stored?: Identity
  pathApi?: Pick<typeof path, 'join' | 'resolve'>
}

const LEFT = 'so Mentat left it as it is'
const same = (a: Identity, b: Identity): boolean => a.length === b.length && a.every((value, index) => value === b[index])

/** The identity of what the tool's record shows; null when it shows none Mentat can read. */
export function identityThere(id: AgentPluginAgentId, seen: ToolRecord, pathApi: Pick<typeof path, 'resolve'> = path): Identity | null {
  if (id === 'qwen-code') return seen.source && seen.kind ? [seen.kind, seen.kind === 'local' ? pathApi.resolve(seen.source) : seen.source, seen.server ?? ''] : null
  const entry = seen.entry
  return id === 'hermes' && entry?.plain && entry.args ? [entry.command ?? '', ...entry.args] : null
}

/** The identity of what this Mentat installs; null for a tool it writes no such thing into (Hermes without the review tools). */
export function identityWritten(id: AgentPluginAgentId, facts: Pick<OwnershipFacts, 'stableDir' | 'mcp' | 'server' | 'pathApi'>): Identity | null {
  const p = facts.pathApi ?? path
  if (id === 'qwen-code') return ['local', p.resolve(p.join(facts.stableDir, AGENT_PLUGIN_NAME)), facts.server ?? '']
  return id === 'hermes' && facts.mcp ? ['node', ...facts.mcp.args] : null
}

/** Equal, or for Hermes equal but for a command that is not set yet: an install of Mentat's that was cut short after its first key. */
function isMine(id: AgentPluginAgentId, there: Identity, mine: Identity | null | undefined): boolean {
  if (!mine?.length) return false
  return same(there, mine) || (id === 'hermes' && there[0] === '' && same(there.slice(1), mine.slice(1)))
}

const ORIGIN_PARTS = 2
/**
 * Qwen Code's extension against what Mentat installed (`mine`: its stored identity and what it
 * writes today). The origin (kind and source) must be one of Mentat's, or it is `foreign`. Then
 * the server: none in the extension is nothing of the owner's to lose; one that is there must be
 * one Mentat installed, or it is `changed`. A stored identity without a server (an older record)
 * says nothing of the server, so that today's decides.
 */
function qwenVerdict(there: Identity, mine: ReadonlyArray<Identity | null | undefined>): 'own' | 'foreign' | 'changed' {
  const known = mine.filter((one): one is Identity => Boolean(one?.length))
  if (!known.some((one) => same(there.slice(0, ORIGIN_PARTS), one.slice(0, ORIGIN_PARTS)))) return 'foreign'
  const server = there[ORIGIN_PARTS] ?? ''
  return server === '' || known.some((one) => one[ORIGIN_PARTS] === server) ? 'own' : 'changed'
}

const QWEN_SERVER_CHANGED = "the extension's server was changed since Mentat installed it, so Mentat left it as it is; remove or reinstall it in Qwen Code yourself"

/** The whole of a server entry as read, in one text: every key it has. Null for an entry with anything the reader does not decode, which is then nobody's that Mentat can tell. */
export function entryText(entry: HermesEntry | undefined): string | null {
  return entry?.plain ? JSON.stringify([entry.command ?? null, entry.args ?? null, entry.enabled ?? null]) : null
}

/**
 * The whole entry a plan expects after its server-writing steps so far: what was there before the
 * plan (`before`: Mentat's own entry, or none) with this Mentat's arguments and, once the command
 * was set (`whole`), `node`. Any other key or value there is another's change.
 */
export function expectedEntry(before: HermesEntry | undefined, args: readonly string[], whole: boolean): string {
  return JSON.stringify([whole ? 'node' : (before?.command ?? null), [...args], before?.enabled ?? null])
}

/** Whether the record shows exactly that entry. */
export const showsEntry = (seen: ToolRecord, expected: string): boolean => seen.state === 'present' && entryText(seen.entry) === expected

/**
 * Why the server `mentat` of the installed Qwen Code extension is not the one Mentat installed
 * (`unreadable`: its manifest cannot be read, so nothing is told); null when it is. `generated`:
 * the entry of the stable copy (`canonicalJson` of `mcpFileEntry`), null without the review tools.
 * The install record alone does not say it: the extension's own manifest names the program that
 * runs as `mentat`.
 */
export function qwenServerProblem(seen: ToolRecord, generated: string | null): { why: string; unreadable: boolean } | null {
  if (seen.state === 'absent' || seen.noRecord) return null
  if (seen.serverProblem) return { why: `the installed extension's ${seen.serverProblem}`, unreadable: true }
  if ((seen.server ?? null) === generated) return null
  // Behind an install record that cannot be read, a server that is there and is another is known all the same; one that is missing says nothing.
  if (seen.state === 'unreadable' && seen.server === undefined) return null
  const where = seen.path ? ` (${seen.path.replace(/\.qwen-extension-install\.json$/, 'qwen-extension.json')})` : ''
  return { why: `the MCP server mentat of the installed extension${where} is not the one Mentat installed`, unreadable: false }
}

/** What the record shows has an identity, and it is Mentat's: for Qwen Code the origin and the server, with a manifest that was read. */
function isOwn(id: AgentPluginAgentId, seen: ToolRecord, facts: OwnershipFacts): boolean {
  const there = identityThere(id, seen, facts.pathApi)
  if (there === null) return false
  if (id === 'qwen-code') return !seen.serverProblem && qwenVerdict(there, [facts.stored, identityWritten(id, facts)]) === 'own'
  return isMine(id, there, facts.stored) || isMine(id, there, identityWritten(id, facts))
}

/** For Qwen Code with a readable origin: `foreign`, `changed`, `unknown` (the manifest cannot be read behind an origin of Mentat's) or `own`. */
function qwenStanding(seen: ToolRecord, facts: OwnershipFacts): 'own' | 'foreign' | 'changed' | 'unknown' | null {
  const there = identityThere('qwen-code', seen, facts.pathApi)
  if (there === null) return null
  const verdict = qwenVerdict(there, [facts.stored, identityWritten('qwen-code', facts)])
  // Another origin is known whatever the manifest is; behind Mentat's own, a manifest that cannot be read leaves the server unknown.
  return verdict !== 'foreign' && seen.serverProblem ? 'unknown' : verdict
}

/**
 * What is named `mentat` in the tool is known not to be Mentat's, also where the rest of the
 * record cannot be read: the origin Qwen Code's install record names is another (whatever its
 * enablement file is), or the thing has no install record at all. A record that was read whole
 * and has no identity of Mentat's is known too, but for an entry the reader cannot decode.
 */
export function knownForeign(id: AgentPluginAgentId, seen: ToolRecord, facts: OwnershipFacts): boolean {
  if (!NAMED_MENTAT_ONLY.includes(id) || seen.state === 'absent') return false
  if (seen.noRecord) return true
  if (id === 'qwen-code') {
    const standing = qwenStanding(seen, facts)
    return standing === 'foreign' || standing === 'changed'
  }
  if (seen.state === 'unreadable') return false
  return !isOwn(id, seen, facts)
}

/**
 * Why Mentat may not change or remove what is named `mentat` in the tool; '' when nothing is there,
 * when it is Mentat's own, and for a tool whose commands touch nothing else (Claude Code, Codex,
 * Antigravity: their plugin is named by its marketplace).
 */
export function notMentatsProblem(id: AgentPluginAgentId, seen: ToolRecord, facts: OwnershipFacts): string {
  if (!NAMED_MENTAT_ONLY.includes(id)) return ''
  const tool = id === 'hermes' ? 'Hermes' : 'Qwen Code'
  const where = seen.path ? ` (${seen.path})` : ''
  if (seen.state === 'absent') return ''
  if (seen.state === 'unreadable' && (seen.noRecord || !knownForeign(id, seen, facts))) {
    const what = id === 'hermes' ? 'a server named mentat there' : 'an extension named mentat there'
    return `${tool}'s own record${where} cannot be read (${seen.reason ?? 'unknown reason'}), so Mentat cannot tell whether ${what} is its own, and left it as it is`
  }
  if (isOwn(id, seen, facts)) return ''
  const standing = id === 'qwen-code' ? qwenStanding(seen, facts) : null
  if (standing === 'unknown') return `the installed extension's ${seen.serverProblem}, so Mentat cannot tell whether the extension's server is its own, and left it as it is`
  if (standing === 'changed') return QWEN_SERVER_CHANGED
  if (id === 'qwen-code') return `an extension named mentat is already in Qwen Code${where} and is not Mentat's, ${LEFT}. Uninstall it in Qwen Code to have Mentat's plugin there`
  return `a server named mentat is already in Hermes' configuration${where} and is not Mentat's, ${LEFT}. Take it out in Hermes to have Mentat's review tools there`
}

/**
 * What is said of headless reviews in a tool that asks for no approval, from its own record: they
 * may start only while the server's entry is one Mentat can follow, complete and switched on.
 * Whatever it cannot follow is `unknown`, never allowed. Mentat writes no rule for such a tool.
 */
export function headlessWithoutRule(label: string, seen: ToolRecord): HeadlessReview {
  const where = seen.path ? ` (${seen.path})` : ''
  const cannot = (why: string): HeadlessReview => ({ allowed: false, detail: `Headless ${label} sessions cannot start a review: ${why}` })
  if (seen.state === 'unreadable') {
    return { allowed: 'unknown', detail: `Mentat cannot tell whether headless ${label} sessions may start a review: ${label}'s configuration${where} cannot be read (${seen.reason ?? 'unknown reason'}).` }
  }
  if (seen.state === 'absent') return cannot(`the server mentat is not in ${label}'s configuration${where}. Press Reinstall to set it again.`)
  const entry = seen.entry
  if (!entry?.plain) return { allowed: 'unknown', detail: `Mentat cannot tell whether headless ${label} sessions may start a review: the server mentat is in ${label}'s configuration${where} in a form Mentat does not follow.` }
  if (entry.off) return cannot(`the server mentat is switched off in ${label}'s configuration${where} (enabled: false).`)
  if (!entry.command || !entry.args?.length) return cannot(`the server mentat in ${label}'s configuration${where} has no ${entry.command ? 'arguments' : 'command'}. Press Reinstall to set it again.`)
  return { allowed: true, detail: '' }
}
