// PreToolUse hook of Claude Code for the Bash tool: inside an Orca session, refuses a short list of commands
// that skip a repository's hooks, replace a remote branch, throw away uncommitted work, use the stash stack
// that worktrees share, or remove folders outside the session's worktree (docs/agent-plugins.md, "The command
// guard"). The rules are in command-guard-rules.mjs. It refuses nothing outside Orca: the plugin is installed
// for the user, and the owner's own sessions are not restricted. It is a guard against an agent's mistakes
// and shortcuts, not a sandbox.
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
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

/** The worktree a folder is in: the nearest folder at or above it that has a `.git` entry, else the folder. */
function worktreeOf(folder) {
  for (let dir = folder; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir
    if (dirname(dir) === dir) return folder
  }
}

/** The answer to give for one hook input, or null to let the call go on. */
function decide(input, env) {
  const command = input?.tool_input?.command
  if (input?.tool_name !== 'Bash' || typeof command !== 'string' || !inOrca(env)) return null
  // The session's worktrees: that of the folder its shell is in, which the input names, and that of the
  // folder Claude Code was started in. Relative paths are read from the first folder.
  const [cwd, project] = [input.cwd, env.CLAUDE_PROJECT_DIR].map((folder) => (typeof folder === 'string' && isAbsolute(folder) ? realFolder(folder) : null))
  const roots = [cwd, project].filter((folder) => folder !== null).map(worktreeOf)
  const refusal = judgeCommand(command, { cwd, roots, home: homedir() })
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
