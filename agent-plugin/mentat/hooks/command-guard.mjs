// PreToolUse hook of Claude Code for the Bash tool: inside an Orca session, refuses a short list of commands
// that skip a repository's hooks, replace a remote branch, throw away uncommitted work, use the stash stack
// that worktrees share, or remove folders outside the session's worktree (docs/agent-plugins.md, "The command
// guard"). The rules are in command-guard-rules.mjs. It refuses nothing outside Orca: the plugin is installed
// for the user, and the owner's own sessions are not restricted. It is a guard against an agent's mistakes
// and shortcuts, not a sandbox.
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { judgeCommand } from './command-guard-rules.mjs'

const ORCA_VARIABLES = ['ORCA_CLI_COMMAND', 'ORCA_USER_DATA_PATH']

/** Whether this process runs inside an Orca session: Orca sets these for terminals and chats alike. */
const inOrca = (env) => ORCA_VARIABLES.every((name) => typeof env[name] === 'string' && env[name] !== '')

/** The folder as the file system names it, links resolved; as given when it cannot be read. */
function realFolder(folder) {
  try {
    return realpathSync(folder)
  } catch {
    return folder
  }
}

/** The most of a `.git` file or a `commondir` file that is read: each holds one path. */
const MAX_POINTER_BYTES = 8192

/** The one line of a small file, or null when the file is not there, is large or cannot be read. */
function pointerIn(file) {
  try {
    return statSync(file).size <= MAX_POINTER_BYTES ? readFileSync(file, 'utf8').trim() : null
  } catch {
    return null
  }
}

/**
 * The worktree a folder is in and the repository it belongs to, read from files only: `root` is the nearest
 * folder at or above it that has a `.git` entry, `common` the git folder that all worktrees of the
 * repository share. Null when the folder is in no repository or its `.git` entry does not lead to a git
 * folder (one with a `HEAD`): an empty folder called `.git` makes nothing a worktree.
 */
function repositoryOf(folder) {
  for (let dir = folder; ; dir = dirname(dir)) {
    const entry = statSync(join(dir, '.git'), { throwIfNoEntry: false })
    const found = (common) => (common !== null && existsSync(join(common, 'HEAD')) ? { root: dir, common: realFolder(common) } : null)
    if (entry?.isDirectory()) return found(join(dir, '.git'))
    if (entry?.isFile()) {
      // A linked worktree: `.git` names its own git folder, and `commondir` in there the shared one.
      const named = /^gitdir: (.+)$/.exec(pointerIn(join(dir, '.git')) ?? '')
      const gitDir = named ? resolve(dir, named[1]) : null
      const shared = gitDir === null ? null : pointerIn(join(gitDir, 'commondir'))
      return found(shared === null || shared === '' ? null : resolve(gitDir, shared))
    }
    if (entry || dirname(dir) === dir) return null
  }
}

/** The most worktrees of one repository that are read from its git folder. */
const MAX_WORKTREES = 2000

/**
 * Every worktree of the repository with this shared git folder, from its files: the main one beside a
 * `.git` folder, and each linked one that `worktrees/<name>/gitdir` names. One whose file cannot be read
 * is left out.
 */
function worktreesOfRepository(common) {
  const main = basename(common) === '.git' ? [dirname(common)] : []
  try {
    const names = readdirSync(join(common, 'worktrees')).slice(0, MAX_WORKTREES)
    const linked = names.map((name) => [join(common, 'worktrees', name), pointerIn(join(common, 'worktrees', name, 'gitdir'))])
    return [...main, ...linked.filter(([, entry]) => entry).map(([gitDir, entry]) => realFolder(dirname(resolve(gitDir, entry))))]
  } catch {
    return main
  }
}

/**
 * Where the session may remove folders: `roots`, the worktree Claude Code was started in and the one its
 * shell is in when that is of the same repository (or when no start folder is known); `worktrees`, every
 * worktree of that repository; and `worktreeAt`, which names the worktree of that repository a path is in.
 * A folder in no repository gives nothing. Without any folder there is nothing to judge a removal by.
 */
function sessionPlace(cwd, project) {
  if (cwd === null && project === null) return {}
  const started = project === null ? null : repositoryOf(project)
  const shell = cwd === null ? null : repositoryOf(cwd)
  const session = project === null ? shell : started
  if (session === null) return { roots: [] }
  const roots = [...new Set([session.root, shell?.common === session.common ? shell.root : session.root])]
  const worktreeAt = (path) => {
    try {
      const found = repositoryOf(path)
      return found?.common === session.common ? found.root : null
    } catch {
      return null
    }
  }
  return { roots, worktrees: worktreesOfRepository(session.common), worktreeAt }
}

/** The answer to give for one hook input, or null to let the call go on. */
function decide(input, env) {
  const command = input?.tool_input?.command
  if (input?.tool_name !== 'Bash' || typeof command !== 'string' || !inOrca(env)) return null
  // The folder the session's shell is in, which the input names, and the one Claude Code was started in.
  const [cwd, project] = [input.cwd, env.CLAUDE_PROJECT_DIR].map((folder) => (typeof folder === 'string' && isAbsolute(folder) ? realFolder(folder) : null))
  const refusal = judgeCommand(command, { cwd, home: homedir(), ...sessionPlace(cwd, project) })
  if (!refusal) return null
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: refusal.reason } }
}

async function main() {
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  const answer = decide(JSON.parse(text), process.env)
  if (answer) process.stdout.write(`${JSON.stringify(answer)}\n`)
}

// The file is only ever run, never imported. A hook that fails must not stop the agent: the call goes on.
main().catch(() => process.exit(0))
