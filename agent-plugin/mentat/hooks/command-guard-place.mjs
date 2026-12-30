// Where a session of the command guard is (docs/agent-plugins.md, "The command guard"): its worktrees and
// its repository, read from files alone and never by running git, and the answer to one hook input. The
// file reads go through `io`, so that a test can make them fail.
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { judgeCommand, judgeUnread } from './command-guard-rules.mjs'

const ORCA_VARIABLES = ['ORCA_CLI_COMMAND', 'ORCA_USER_DATA_PATH']

/** Whether this process runs inside an Orca session: Orca sets these for terminals and chats alike. */
const inOrca = (env) => ORCA_VARIABLES.every((name) => typeof env[name] === 'string' && env[name] !== '')

/** The most of a `.git` file or a `commondir` file that is read: each holds one path. */
const MAX_POINTER_BYTES = 8192
/** The most entries of one folder that are looked at. */
const MAX_ENTRIES = 2000

/** The real file system. `kind` answers 'folder', 'file', 'other', or null for what is not there. */
const NODE_IO = {
  kind(path) {
    const entry = statSync(path, { throwIfNoEntry: false })
    return entry === undefined ? null : entry.isDirectory() ? 'folder' : entry.isFile() ? 'file' : 'other'
  },
  read: (file) => (statSync(file).size <= MAX_POINTER_BYTES ? readFileSync(file, 'utf8') : null),
  list: (folder) => readdirSync(folder),
  real: (path) => realpathSync(path),
  home: () => homedir()
}

/** The one line of a small file, or null when the file is not there or is large. */
const pointerIn = (file, io) => (io.kind(file) === 'file' ? (io.read(file)?.trim() ?? null) : null)

/** The folder as the file system names it, links resolved; as given when it is not there. */
const realFolder = (folder, io) => (io.kind(folder) === null ? folder : io.real(folder))

/**
 * The repository a `.git` entry of `dir` leads to, as `{ root, common }`: `common` is the git folder that
 * all worktrees of the repository share. Null when the entry does not lead to a git folder (one with a
 * `HEAD`): an empty folder called `.git` makes nothing a worktree.
 */
function repositoryAt(dir, kind, io) {
  const found = (common) => (common !== null && io.kind(join(common, 'HEAD')) === 'file' ? { root: dir, common: realFolder(common, io) } : null)
  if (kind === 'folder') return found(join(dir, '.git'))
  if (kind !== 'file') return null
  // `.git` names a git folder. That of a linked worktree names the shared one in `commondir`; that of a
  // submodule or of a checkout with its git folder elsewhere has none and is the shared one itself.
  const named = /^gitdir: (.+)$/.exec(pointerIn(join(dir, '.git'), io) ?? '')
  if (!named) return null
  const gitDir = resolve(dir, named[1])
  const shared = pointerIn(join(gitDir, 'commondir'), io)
  if (shared === null) return basename(dirname(gitDir)) === 'worktrees' ? null : found(gitDir)
  return shared === '' ? null : found(resolve(gitDir, shared))
}

/**
 * The worktree a path is in and its repository: that of the nearest `.git` entry at or above the path, which
 * may name a file or nothing yet. Null when the path is in no repository or that entry cannot be followed.
 */
export function repositoryOf(path, io = NODE_IO) {
  for (let dir = path; ; dir = dirname(dir)) {
    const kind = io.kind(join(dir, '.git'))
    if (kind !== null) return repositoryAt(dir, kind, io)
    if (dirname(dir) === dir) return null
  }
}

/**
 * Every worktree of the repository with this shared git folder, from its files: the main one beside a
 * `.git` folder, and each linked one that `worktrees/<name>/gitdir` names.
 */
function worktreesOfRepository(common, io) {
  const main = basename(common) === '.git' ? [dirname(common)] : []
  if (io.kind(join(common, 'worktrees')) !== 'folder') return main
  const linked = io.list(join(common, 'worktrees')).slice(0, MAX_ENTRIES).map((name) => [join(common, 'worktrees', name), pointerIn(join(common, 'worktrees', name, 'gitdir'), io)])
  return [...main, ...linked.filter(([, entry]) => entry).map(([gitDir, entry]) => realFolder(dirname(resolve(gitDir, entry)), io))]
}

/** The names in a folder that have a `.git` entry of their own; none for no folder, null for one too large to look at. */
function repositoriesIn(folder, io) {
  if (io.kind(folder) !== 'folder') return []
  const names = io.list(folder)
  return names.length > MAX_ENTRIES ? null : names.filter((name) => io.kind(join(folder, name, '.git')) !== null)
}

/** Whether the folder a path lies in leads, with its links resolved, into `root`: a link out of a worktree is not followed. */
function staysIn(path, root, io) {
  let folder = dirname(path)
  while (io.kind(folder) === null && dirname(folder) !== folder) folder = dirname(folder)
  const steps = relative(realFolder(root, io), io.real(folder))
  return steps !== '..' && !steps.startsWith(`..${sep}`) && !isAbsolute(steps)
}

/**
 * The real path of `path`: that of the deepest folder at or above its parent that exists, links resolved,
 * with the rest behind it; with `whole`, of the path itself when it exists. Fails when it cannot be resolved.
 */
function realPath(path, whole, io) {
  let existing = whole ? path : dirname(path)
  while (io.kind(existing) === null && dirname(existing) !== existing) existing = dirname(existing)
  return join(io.real(existing), relative(existing, path))
}

/**
 * Where the session may remove folders, for `judgeCommand`. The session's repository is that of the folder
 * Claude Code was started in, or of the folder its shell is in when no start folder is known. `roots` is its
 * worktree there; `worktrees`, every worktree of that repository; `worktreeAt`, the look-up that names the
 * worktree of that repository a path is in, and none when a link leads the path out of it; `nestedIn`, the
 * look-up of the repositories in a folder; `realOf`, the look-up of a path's real path; `gitFolder`, the real git folder its worktrees share. A folder in no
 * repository gives no worktree, and so does having no folder at all. May fail when a file cannot be read.
 */
export function sessionPlace(cwd, project, io = NODE_IO) {
  const started = project === null ? null : repositoryOf(project, io)
  const session = project === null ? (cwd === null ? null : repositoryOf(cwd, io)) : started
  if (session === null) return { roots: [] }
  const worktreeAt = (path) => {
    const found = repositoryOf(path, io)
    return found?.common === session.common && staysIn(path, found.root, io) ? found.root : null
  }
  const realOf = (path, whole) => realPath(path, whole, io)
  return { roots: [session.root], worktrees: worktreesOfRepository(session.common, io), worktreeAt, nestedIn: (folder) => repositoriesIn(folder, io), realOf, gitFolder: session.common }
}

/**
 * The answer to give for one hook input, or null to let the call go on. Only an input that is no Bash call
 * with a command, or a session outside Orca, goes on unjudged. The rules about git need no folder: when the
 * session's place cannot be worked out they still apply, and every `rm -rf` is refused. When the judging
 * itself fails, a command that names something a rule refuses is refused as not read.
 */
export function decide(input, env, io = {}, judge = judgeCommand) {
  const command = input?.tool_input?.command
  if (input?.tool_name !== 'Bash' || typeof command !== 'string' || !inOrca(env)) return null
  const files = { ...NODE_IO, ...io }
  const attempt = (work, otherwise) => {
    try {
      return work()
    } catch {
      return otherwise
    }
  }
  const folders = [input.cwd, env.CLAUDE_PROJECT_DIR].map((folder) => (typeof folder === 'string' && isAbsolute(folder) ? folder : null))
  const place = attempt(() => {
    const [cwd, project] = folders.map((folder) => (folder === null ? null : realFolder(folder, files)))
    return { cwd, ...sessionPlace(cwd, project, files) }
  }, { cwd: null, roots: [] })
  const refusal = attempt(() => judge(command, { ...place, home: attempt(() => files.home(), null) }), undefined)
  const answer = refusal === undefined ? judgeUnread(command) : refusal
  return answer ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: answer.reason } } : null
}
