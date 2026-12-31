/**
 * The stable copy of the agent plugin. Orca keeps an installed plugin in a folder whose name
 * changes with every version, so the agent tools are pointed at a copy of `agent-plugin/` under the
 * state folder instead. The copy is made by content: only a file that differs is written (to a
 * temporary file outside the tree, then renamed into place, so a tool that reads the tree never
 * sees half a file), and what is gone from the source is removed. The MCP entry of the review tool
 * is generated into the copy, never shipped in the source.
 *
 * Everything here goes through a `TreeFs`, so the tests can count the writes.
 */
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { readRegularFile } from './agent-plugin-bounded-read'
import { renameWithRetry } from './driver-store'

/** The plugin's folder inside the tree, and its name in every agent tool. */
export const AGENT_PLUGIN_NAME = 'mentat'
/** The name of the MCP server in the plugin. */
export const MCP_SERVER_NAME = 'mentat'
/**
 * The variables the server needs to see that it runs in an Orca session and where (docs/tasks.md). Claude
 * Code and Antigravity pass the whole environment; Codex passes only what `env_vars` names (checked with
 * Codex 0.180 and Antigravity 1.6.5; Claude Code 2.1 accepts and ignores the key).
 */
export const MCP_ENV_VARS = ['ORCA_CLI_COMMAND', 'ORCA_USER_DATA_PATH', 'ORCA_WORKTREE_ID'] as const

/** Where the MCP entry goes: `.mcp.json` is read by Claude Code and Codex, `mcp_config.json` by Antigravity. */
export const MCP_FILES = [`${AGENT_PLUGIN_NAME}/.mcp.json`, `${AGENT_PLUGIN_NAME}/mcp_config.json`] as const
/** The manifest the plugin's version is read from. */
const VERSION_MANIFEST = `${AGENT_PLUGIN_NAME}/plugin.json`
/** Every manifest that carries the version; the copy gets the same stamped version in each. */
const MANIFESTS = [VERSION_MANIFEST, `${AGENT_PLUGIN_NAME}/.claude-plugin/plugin.json`, `${AGENT_PLUGIN_NAME}/.codex-plugin/plugin.json`] as const
/** How many hex digits of the tree hash go into the stamped version. */
const STAMP_DIGITS = 12
/** The review tool's config in the state folder (`PR_REVIEW_CONFIG_FILE` of the review tool). */
const REVIEW_CONFIG_FILE = 'pr-review.json'

/** A tree larger than this is not a plugin: the copy stops instead of filling the state folder. */
export const MAX_FILES = 2000
export const MAX_TREE_BYTES = 20 * 1024 * 1024
export const MAX_DEPTH = 12
/** The copy is the owner's alone: whoever may write there decides what the agent tools load. */
const FILE_MODE = 0o600
const DIR_MODE = 0o700
/** A temporary folder older than this belongs to a run that is over. */
const STALE_TMP_MS = 60 * 60 * 1000

export type TreeEntryKind = 'file' | 'dir' | 'other'
export interface TreeEntry {
  name: string
  kind: TreeEntryKind
}

/** The file access the copy needs. Links are never followed: a link is `other`. */
export interface TreeFs {
  /** What `target` is, or `missing`. */
  kind(target: string): TreeEntryKind | 'missing'
  /** The entries of a folder, sorted by name. */
  list(dir: string): TreeEntry[]
  read(file: string): Buffer
  /** The bytes of a regular file of at most `limit` bytes, read through one descriptor and never through a link. Throws for anything else. */
  readBounded?(file: string, limit: number): Buffer
  /** The mode of a file or folder, a link not followed. */
  mode?(target: string): number
  /** Writes through a new temporary file in `how.tmpDir` and a rename; creates the folders, for the owner only. Never writes through a file or link that is already there. */
  write(file: string, data: Buffer, how: { tmpDir: string; mode: number }): void
  /** Makes a folder, and those above it, for the owner only; nothing where it is there. `write` makes the folders of a file itself: this is for a folder that holds no file. */
  makeFolder?(dir: string): void
  /** Removes a file, a link, or a folder with all it holds. */
  remove(target: string): void
  /** Moves a file, link or folder to a name that is free. Throws when it is not, or when the move fails. */
  rename(from: string, to: string): void
  /** Gives a file or folder this mode when it has another. Nothing where modes do not exist. */
  protect(target: string, mode: number): void
  /**
   * Makes sure only the owner may write in this folder: takes group and other write off a folder of
   * the user's own. Returns '' when it is safe now, when it is missing, and where there are no such
   * rules; otherwise the whole refusal (`folderRefusal`).
   */
  secureFolder(dir: string): string
  /** Milliseconds since it was last changed; null when it is missing. */
  ageMs(target: string): number | null
}

export type FolderVerdict = 'ok' | 'repair' | 'other-owner' | 'link'
/** The write bits of group and others: with either, someone else decides what the agent tools load. */
const OTHERS_WRITE = 0o022

/**
 * The rule behind `secureFolder`: the folder is a real folder of this user's and no one else may
 * write to it; others may read it. `repair`: it is the user's own and others may write, which is
 * what a umask of 0002 leaves behind every `mkdir`, so the bits are taken off and the work goes on.
 */
export function folderVerdict(stat: { mode: number; uid: number; isLink: boolean }, uid: number | undefined): FolderVerdict {
  if (uid === undefined) return 'ok'
  if (stat.isLink) return 'link'
  if (stat.uid !== uid) return 'other-owner'
  return stat.mode & OTHERS_WRITE ? 'repair' : 'ok'
}

const shellWord = (word: string): string => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`)

/** What the owner is told when the copy is not made, with the command where one helps. */
export function folderRefusal(dir: string, why: { verdict: Exclude<FolderVerdict, 'ok'>; error?: string }): string {
  const end = 'so the plugin is not copied there'
  if (why.verdict === 'other-owner') return `${dir} belongs to another user, ${end}. Only a folder of your own is used.`
  if (why.verdict === 'link') return `${dir} is a link, ${end}. Mentat uses a real folder only.`
  return `${dir} can be written by other users and Mentat could not change that (${why.error ?? 'unknown reason'}), ${end}. Run: chmod go-w ${shellWord(dir)}`
}

/** How an agent tool starts the review tool's MCP server. */
export interface McpEntry {
  command: string
  args: string[]
}

export interface WantedTree {
  /** Relative path with `/` to content, for every file the copy must hold. */
  files: Map<string, Buffer>
  /** sha256 over the sorted paths and their contents. */
  treeHash: string
  /** The plugin's version from its manifest, with the stamp of this tree (`0.1.6-t0123456789ab`); '' when it has none. */
  version: string
  /** The tree carries the MCP entry of the review tool. */
  hasTools: boolean
}

export interface StableCopy extends Omit<WantedTree, 'files'> {
  /** Relative paths written by this run. */
  written: string[]
  /** Relative paths removed by this run (a folder is named once, not its files). */
  removed: string[]
}

/** `node --use-system-ca <entry file> --config <stateDir>/pr-review.json`. */
export function mcpServerEntry(cliPath: string, stateDir: string, pathApi: Pick<typeof path, 'join'> = path): McpEntry {
  return { command: 'node', args: ['--use-system-ca', cliPath, '--config', pathApi.join(stateDir, REVIEW_CONFIG_FILE)] }
}

/** The server's entry as the copy's MCP files have it, and as an agent tool that copies it at its install has it afterwards. */
export const mcpFileEntry = (mcp: McpEntry): Record<string, unknown> => ({ command: mcp.command, args: mcp.args, env_vars: [...MCP_ENV_VARS] })

/** sha256 over the sorted relative paths and their contents; a length before each part keeps two trees from colliding. */
export function hashTree(files: ReadonlyMap<string, Buffer>): string {
  const hash = createHash('sha256')
  for (const rel of [...files.keys()].sort()) {
    const data = files.get(rel)!
    hash.update(`${Buffer.byteLength(rel)}:${rel}\n${data.length}:`)
    hash.update(data)
    hash.update('\n')
  }
  return hash.digest('hex')
}

const onDisk = (root: string, rel: string): string => path.join(root, ...rel.split('/'))

/** Every regular file under `dir`, as relative path to content. Links and special files are left out. */
function readSource(dir: string, tfs: TreeFs): Map<string, Buffer> {
  const files = new Map<string, Buffer>()
  let bytes = 0
  const walk = (rel: string, depth: number): void => {
    if (depth > MAX_DEPTH) throw new Error(`the plugin tree ${dir} is nested deeper than ${MAX_DEPTH} folders`)
    for (const entry of tfs.list(rel ? onDisk(dir, rel) : dir)) {
      const child = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.kind === 'dir') walk(child, depth + 1)
      else if (entry.kind === 'file') {
        const data = tfs.read(onDisk(dir, child))
        bytes += data.length
        if (files.size >= MAX_FILES || bytes > MAX_TREE_BYTES) throw new Error(`the plugin tree ${dir} is larger than a plugin (${MAX_FILES} files, ${MAX_TREE_BYTES} bytes)`)
        files.set(child, data)
      }
    }
  }
  walk('', 0)
  return files
}

function manifestVersion(files: ReadonlyMap<string, Buffer>): string {
  try {
    const version = JSON.parse(files.get(VERSION_MANIFEST)?.toString('utf8') ?? '{}').version
    return typeof version === 'string' && /^[\w.+-]{1,40}$/.test(version) ? version : ''
  } catch {
    return '' // a manifest that is not JSON has no version; the agent tool will say what is wrong with it
  }
}

/**
 * What the copy must hold: the source tree, with the MCP entry generated when there is one. An MCP
 * file in the source is never copied: the entry names a path on this machine, so only the
 * installer writes it. Reads the source, writes nothing. Throws when the source has no plugin.
 */
export function wantedTree(sourceDir: string, mcp: McpEntry | null, tfs: TreeFs): WantedTree {
  if (tfs.kind(sourceDir) !== 'dir') throw new Error(`the plugin tree ${sourceDir} is missing: no plugin to install`)
  const files = readSource(sourceDir, tfs)
  if (!files.has(VERSION_MANIFEST)) throw new Error(`the plugin tree ${sourceDir} has no ${VERSION_MANIFEST}: no plugin to install`)
  for (const rel of MCP_FILES) files.delete(rel)
  if (mcp) {
    const text = Buffer.from(`${JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: mcpFileEntry(mcp) } }, null, 2)}\n`)
    for (const rel of MCP_FILES) files.set(rel, text)
  }
  stampVersions(files)
  return { files, treeHash: hashTree(files), version: manifestVersion(files), hasTools: Boolean(mcp) }
}

/**
 * Gives the copy a version that changes with its content: the source version and a suffix from the
 * hash of the tree as it is without the stamp (`0.1.6-t0123456789ab`, a letter first so that no all-digit identifier can have a leading zero). An agent tool that keeps a
 * versioned copy (Claude Code) takes a new one only for a new version, so a change that leaves the
 * source version alone (a moved entry file, an edit before a release) would otherwise never reach it.
 * A manifest that is not JSON or has no version is left as it is.
 */
/**
 * The manifest text with its version replaced in place, so that nothing else in it is touched (a
 * whole parse and write would round a number JavaScript cannot hold). The result is parsed again and
 * must carry the new version at the top level, else the tree is refused.
 */
function withVersion(text: string, from: string, to: string, rel: string): string {
  const pattern = new RegExp(`("version"\\s*:\\s*)"${from.replace(/[.+\\]/g, '\\$&')}"`, 'g')
  // A version of the same value can sit in a nested object first: the match that makes the top-level version the new one is the right one.
  for (const found of text.matchAll(pattern)) {
    const out = `${text.slice(0, found.index)}${found[1]}"${to}"${text.slice(found.index + found[0].length)}`
    if (JSON.parse(out).version === to) return out
  }
  throw new Error(`the plugin version in ${rel} could not be stamped`)
}

function stampVersions(files: Map<string, Buffer>): void {
  const suffix = `t${hashTree(files).slice(0, STAMP_DIGITS)}`
  for (const rel of MANIFESTS) {
    const raw = files.get(rel)
    if (!raw) continue
    try {
      const manifest = JSON.parse(raw.toString('utf8'))
      if (manifest === null || typeof manifest !== 'object' || !('version' in manifest)) continue // no version to stamp
      if (typeof manifest.version !== 'string') throw new Error(`the plugin version in ${rel} is not a string`)
      if (!/^[\w.+-]{1,24}$/.test(manifest.version)) throw new Error(`the plugin version ${JSON.stringify(manifest.version.slice(0, 40))} in ${rel} is not 1 to 24 characters of letters, digits, . + - _`)
      files.set(rel, Buffer.from(withVersion(raw.toString('utf8'), manifest.version, `${manifest.version}-${suffix}`, rel)))
    } catch (err: unknown) {
      if (err instanceof SyntaxError) continue // not JSON: the agent tool will say what is wrong with it
      throw err
    }
  }
}

/** The folders that hold a wanted file, as relative paths. */
function wantedFolders(files: ReadonlyMap<string, Buffer>): Set<string> {
  const folders = new Set<string>()
  for (const rel of files.keys()) {
    const parts = rel.split('/')
    for (let n = 1; n < parts.length; n++) folders.add(parts.slice(0, n).join('/'))
  }
  return folders
}

/** Makes `stableDir` hold exactly `files`. Removes first, so that a file may take the place of a folder. */
function syncTree(files: ReadonlyMap<string, Buffer>, stableDir: string, tfs: TreeFs): { written: string[]; removed: string[] } {
  // Whoever may write in the state folder can swap the copy for another: then nothing is put there for an agent tool to load.
  const unsafe = tfs.secureFolder(path.dirname(stableDir))
  if (unsafe) throw new Error(unsafe)
  const root = tfs.kind(stableDir)
  if (root !== 'missing' && root !== 'dir') throw new Error(`${stableDir} is not a folder, so the plugin is not copied there`)
  const folders = wantedFolders(files)
  const removed: string[] = []
  const prune = (rel: string): void => {
    for (const entry of tfs.list(rel ? onDisk(stableDir, rel) : stableDir)) {
      const child = rel ? `${rel}/${entry.name}` : entry.name
      const keep = entry.kind === 'dir' ? folders.has(child) : entry.kind === 'file' && files.has(child)
      if (!keep) {
        tfs.remove(onDisk(stableDir, child))
        removed.push(child)
      } else if (entry.kind === 'dir') prune(child)
    }
  }
  if (root === 'dir') prune('')
  const written: string[] = []
  clearOldTmp(stableDir, tfs)
  // A folder of this run's own: another run, of this worker or another, never has its files taken away.
  const tmpDir = `${stableDir}${TMP_SUFFIX}-${randomUUID()}`
  try {
    for (const rel of [...files.keys()].sort()) {
      const target = onDisk(stableDir, rel)
      const data = files.get(rel)!
      if (tfs.kind(target) === 'file' && tfs.read(target).equals(data)) tfs.protect(target, FILE_MODE)
      else {
        tfs.write(target, data, { tmpDir, mode: FILE_MODE })
        written.push(rel)
      }
    }
    for (const rel of ['', ...folders]) tfs.protect(rel ? onDisk(stableDir, rel) : stableDir, DIR_MODE)
  } finally {
    if (tfs.kind(tmpDir) !== 'missing') tfs.remove(tmpDir)
  }
  return { written, removed }
}

const TMP_SUFFIX = '.tmp'

/** Removes what earlier runs left beside the copy: the one folder older versions shared, and a run's own folder once it is old. */
function clearOldTmp(stableDir: string, tfs: TreeFs): void {
  const parent = path.dirname(stableDir)
  if (tfs.kind(parent) !== 'dir') return
  const shared = `${path.basename(stableDir)}${TMP_SUFFIX}`
  for (const entry of tfs.list(parent)) {
    const target = path.join(parent, entry.name)
    const isOld = entry.name.startsWith(`${shared}-`) && (tfs.ageMs(target) ?? 0) > STALE_TMP_MS
    if (entry.name === shared || isOld) tfs.remove(target)
  }
}

/** Brings the stable copy up to date with the source and the MCP entry. Throws with a message for the owner. */
export function prepareStableCopy(options: { sourceDir: string; stableDir: string; mcp: McpEntry | null }, tfs: TreeFs): StableCopy {
  const { files, ...wanted } = wantedTree(options.sourceDir, options.mcp, tfs)
  return { ...wanted, ...syncTree(files, options.stableDir, tfs) }
}

const kindOf = (stat: fs.Stats | fs.Dirent): TreeEntryKind => (stat.isSymbolicLink() ? 'other' : stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : 'other')

/** The real files. */
export const nodeTreeFs: TreeFs = {
  kind: (target) => {
    const stat = fs.lstatSync(target, { throwIfNoEntry: false })
    return stat ? kindOf(stat) : 'missing'
  },
  list: (dir) =>
    fs
      .readdirSync(dir, { withFileTypes: true })
      .map((entry) => ({ name: entry.name, kind: kindOf(entry) }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
  read: (file) => fs.readFileSync(file),
  readBounded: (file, limit) => readRegularFile(file, limit, { follow: false }),
  mode: (target) => fs.lstatSync(target).mode,
  makeFolder: (dir) => {
    fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE })
  },
  write: (file, data, how) => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE })
    fs.mkdirSync(how.tmpDir, { recursive: true, mode: DIR_MODE })
    // A name nobody can guess, created exclusively: a link planted under that name is an error, not a way out of the folder.
    const tmp = path.join(how.tmpDir, `${randomUUID()}.tmp`)
    fs.writeFileSync(tmp, data, { mode: how.mode, flag: 'wx' })
    try {
      renameWithRetry(tmp, file)
    } catch (err: unknown) {
      fs.rmSync(tmp, { force: true })
      throw err
    }
  },
  remove: (target) => fs.rmSync(target, { recursive: true, force: true }),
  rename: (from, to) => {
    if (fs.lstatSync(to, { throwIfNoEntry: false })) throw new Error(`${to} is already there`)
    renameWithRetry(from, to)
  },
  protect: (target, mode) => {
    if (process.platform === 'win32') return
    const stat = fs.lstatSync(target, { throwIfNoEntry: false })
    // Never through a link: its target is not ours to change.
    if (stat && !stat.isSymbolicLink() && (stat.mode & 0o777) !== mode) fs.chmodSync(target, mode)
  },
  secureFolder: (dir) => {
    if (process.platform === 'win32') return ''
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false })
    if (!stat) return ''
    const verdict = folderVerdict({ mode: stat.mode, uid: stat.uid, isLink: stat.isSymbolicLink() }, process.getuid?.())
    if (verdict === 'ok') return ''
    if (verdict !== 'repair') return folderRefusal(dir, { verdict })
    try {
      fs.chmodSync(dir, stat.mode & 0o7777 & ~OTHERS_WRITE)
      return ''
    } catch (err: unknown) {
      return folderRefusal(dir, { verdict, error: err instanceof Error ? err.message : String(err) })
    }
  },
  ageMs: (target) => {
    const stat = fs.lstatSync(target, { throwIfNoEntry: false })
    return stat ? Date.now() - stat.mtimeMs : null
  }
}
