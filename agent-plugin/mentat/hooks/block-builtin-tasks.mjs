// PreToolUse hook of Claude Code: inside an Orca session, refuses the task tools built into Claude Code
// and names the Mentat task tools that take their place (docs/tasks.md). It refuses nothing outside Orca,
// and nothing when the Mentat task tools are not there to be used, so that a session is never left
// without any task tool. TaskStop is not refused: it stops background processes, which no task list does.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const BLOCKED = ['TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'TodoWrite']

const ORCA_VARIABLES = ['ORCA_CLI_COMMAND', 'ORCA_USER_DATA_PATH']
const REPLACEMENT = {
  TaskCreate: 'task_create',
  TaskGet: 'task_get',
  TaskList: 'task_list',
  TaskUpdate: 'task_update',
  TodoWrite: 'task_plan'
}

/** Whether this process runs inside an Orca session: Orca sets these for terminals and chats alike. */
export const inOrca = (env) => ORCA_VARIABLES.every((name) => typeof env[name] === 'string' && env[name] !== '')

/** Whether the plugin's MCP entry starts a server that has the task tools: its entry file exists, and so does the module with the tools beside it. */
export function mentatTasksPresent(pluginRoot, exists = existsSync, read = (file) => readFileSync(file, 'utf8')) {
  try {
    const entry = JSON.parse(read(join(pluginRoot, '.mcp.json'))).mcpServers?.mentat
    const cli = (Array.isArray(entry?.args) ? entry.args : []).find((arg) => typeof arg === 'string' && arg.endsWith('pr-review-mcp-cli.ts'))
    return typeof cli === 'string' && exists(cli) && exists(join(dirname(cli), 'task-mcp.ts'))
  } catch {
    return false
  }
}

/** The answer to give for one hook input, or null to let the call go on. */
export function decide(input, env, pluginRoot, present = mentatTasksPresent) {
  const tool = input?.tool_name
  if (typeof tool !== 'string' || !BLOCKED.includes(tool)) return null
  if (!inOrca(env) || !present(pluginRoot)) return null
  const reason = `${tool} is switched off in Orca sessions: Mentat keeps your task list so that the project leader and the owner can see it. Use the Mentat tool ${REPLACEMENT[tool]} instead (listed as mcp__plugin_mentat_mentat__${REPLACEMENT[tool]}; the others are task_create, task_get, task_list, task_update and task_plan).`
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
}

async function main() {
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  let input = null
  try {
    input = JSON.parse(text)
  } catch {
    return // not a hook input: let the call go on
  }
  const answer = decide(input, process.env, dirname(dirname(fileURLToPath(import.meta.url))))
  if (answer) process.stdout.write(`${JSON.stringify(answer)}\n`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => process.exit(0)) // a hook that fails must not stop the agent
}
