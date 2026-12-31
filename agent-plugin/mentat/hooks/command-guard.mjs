// PreToolUse hook of Claude Code for the Bash tool: inside an Orca session, refuses a short list of commands
// that skip a repository's hooks, replace a remote branch, throw away uncommitted work, use the stash stack
// that worktrees share, or remove folders outside the worktrees of the session's repository
// (docs/agent-plugins.md, "The command guard"). The answer is worked out in command-guard-place.mjs, by the
// rules in command-guard-rules.mjs. It refuses nothing outside Orca: the plugin is installed for the user,
// and the owner's own sessions are not restricted. It is a guard against an agent's mistakes and shortcuts,
// not a sandbox.
import { decide } from './command-guard-place.mjs'

async function main() {
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  const answer = decide(JSON.parse(text), process.env)
  if (answer) process.stdout.write(`${JSON.stringify(answer)}\n`)
}

// The file is only ever run, never imported. Input that is no JSON is no call of a tool: nothing is said,
// and the agent goes on.
main().catch(() => process.exit(0))
