/**
 * Whether Qwen Code's installed extension folder is, file for file, what an install of Mentat's
 * stable copy leaves: the test for a folder that a run of Mentat's put there and never read back
 * (the worker stopped behind the install command). Time has passed since, so where the folder
 * came from and what its server is are not enough: the owner may have added or changed anything.
 *
 * What Qwen Code 0.35.1 makes of a folder with a Claude manifest, seen by hand in a throwaway
 * `QWEN_HOME` (`docs/agent-plugins.md`): every file and folder of the source as it is, and
 *   `.qwen-extension-install.json`   `{ source, type: "local", originSource: "Claude", externalContent: false }`
 *   `qwen-extension.json`            name, version and description of `.claude-plugin/plugin.json`,
 *                                    and `mcpServers` of `.mcp.json` when the folder has one
 *   `.claude-plugin/plugin.json`     written again: the same object, with those `mcpServers` added
 * The three are compared as JSON values (how they are written is nothing of the owner's), every
 * other file byte for byte, and no name may be missing or more. Another version of Qwen Code that
 * writes them otherwise is not verified: fail closed, and the owner settles it in Qwen Code.
 * Permission bits are not compared: the copy is the owner's alone, the installed folder is not.
 */
import { treeEntries, treeFingerprint, type FingerprintFs } from './agent-plugin-fingerprint'
import { canonicalJson } from './agent-plugin-records'

const RECORD = 'f:.qwen-extension-install.json'
const MANIFEST = 'f:qwen-extension.json'
const CLAUDE = 'f:.claude-plugin/plugin.json'
const SERVERS = 'f:.mcp.json'
/** What Qwen Code takes from the Claude manifest into its own. */
const TAKEN = ['name', 'version', 'description'] as const

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const nameOf = (key: string): string => key.slice(2)

function objectOf(data: Buffer | undefined, what: string): Record<string, unknown> {
  if (!data) throw new Error(`${what} is missing`)
  const parsed: unknown = JSON.parse(data.toString('utf8'))
  if (!isObject(parsed)) throw new Error(`${what} is not an object`)
  return parsed
}

/** The three files Qwen Code writes itself, as the values an install of `copy` leaves. */
function written(copy: string, source: ReadonlyMap<string, Buffer>): Map<string, string> {
  const claude = objectOf(source.get(CLAUDE), 'the Claude manifest of the copy')
  const servers = source.has(SERVERS) ? objectOf(source.get(SERVERS), 'the MCP entry of the copy').mcpServers : undefined
  const more = servers === undefined ? {} : { mcpServers: servers }
  const taken = Object.fromEntries(TAKEN.filter((key) => claude[key] !== undefined).map((key) => [key, claude[key]]))
  return new Map([
    [RECORD, canonicalJson({ source: copy, type: 'local', originSource: 'Claude', externalContent: false })],
    [MANIFEST, canonicalJson({ ...taken, ...more })],
    [CLAUDE, canonicalJson({ ...claude, ...more })]
  ])
}

function differs(installed: ReadonlyMap<string, Buffer>, source: ReadonlyMap<string, Buffer>, copy: string): string {
  const expected = written(copy, source)
  for (const key of [...source.keys(), ...expected.keys()]) if (!installed.has(key)) return `${nameOf(key)} is missing`
  for (const [key, data] of installed) {
    const own = expected.get(key)
    if (own !== undefined) {
      let same = false
      try {
        same = canonicalJson(JSON.parse(data.toString('utf8'))) === own
      } catch {
        // not JSON: not what Qwen Code writes
      }
      if (!same) return `${nameOf(key)} is not what an install of Mentat's leaves`
      continue
    }
    const from = source.get(key)
    if (from === undefined) return `${nameOf(key)} is not in what Mentat installs`
    if (!from.equals(data)) return `${nameOf(key)} is not as Mentat installs it`
  }
  return ''
}

/**
 * '' when the folder `installed` is what an install of the plugin's folder `copy` leaves, read
 * between two fingerprints of it that both exist and agree; otherwise why not. Never throws.
 */
export function qwenLanded(installed: string, copy: string, tfs: FingerprintFs): string {
  try {
    const before = treeFingerprint(installed, tfs)
    if (before.hash === undefined) return before.problem
    const why = differs(treeEntries(installed, tfs), treeEntries(copy, tfs), copy)
    if (why) return why
    const after = treeFingerprint(installed, tfs)
    return after.hash === before.hash ? '' : (after.problem ?? 'it changed while Mentat compared it')
  } catch (err: unknown) {
    return `it cannot be compared with what Mentat installs (${err instanceof Error ? err.message : String(err)})`
  }
}
