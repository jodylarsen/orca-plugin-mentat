// PreToolUse hook of Claude Code: inside an Orca session, refuses the task tools built into Claude Code
// and names the Mentat task tools that take their place (docs/tasks.md). It refuses nothing outside Orca,
// and nothing when the Mentat server could not be started from the plugin's MCP entry. A hook is not told
// which MCP servers are connected, so the entry proves no more than that. That is why the very same call,
// made again right after its refusal, goes on: a session whose Mentat tools are missing is never left
// without any task tool. TaskStop is not refused: it stops background processes, which no task list does.
import { createHash } from 'node:crypto'
import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ORCA_VARIABLES = ['ORCA_CLI_COMMAND', 'ORCA_USER_DATA_PATH']
const REPLACEMENT = {
  TaskCreate: 'task_create',
  TaskGet: 'task_get',
  TaskList: 'task_list',
  TaskUpdate: 'task_update',
  TodoWrite: 'task_plan'
}
const REFUSALS_FOLDER = 'builtin-task-refusals'
/** How long after its refusal the same call is taken for a deliberate repeat. */
const REPEAT_MS = 10 * 60 * 1000

/** Whether this process runs inside an Orca session: Orca sets these for terminals and chats alike. */
const inOrca = (env) => ORCA_VARIABLES.every((name) => typeof env[name] === 'string' && env[name] !== '')

function isProgram(file) {
  try {
    if (process.platform !== 'win32') accessSync(file, constants.X_OK)
    return statSync(file).isFile()
  } catch {
    return false
  }
}

/** Whether a program of this name can be started: by its path, or from the folders of PATH. */
function commandResolves(command, env) {
  if (typeof command !== 'string' || command === '') return false
  const endings = process.platform === 'win32' ? ['', ...(env.PATHEXT || '.EXE;.CMD;.BAT').split(';')] : ['']
  const folders = isAbsolute(command) ? [''] : (env.PATH ?? env.Path ?? '').split(delimiter).filter(isAbsolute)
  return folders.some((dir) => endings.some((ending) => isProgram(dir ? join(dir, command + ending) : command + ending)))
}

/** The state folder the plugin's MCP entry names, when that entry can start a server that has the task tools; else null. */
function stateDirOfServer(pluginRoot, env) {
  const entry = JSON.parse(readFileSync(join(pluginRoot, '.mcp.json'), 'utf8')).mcpServers?.mentat
  const args = Array.isArray(entry?.args) ? entry.args : []
  const cli = args.find((arg) => typeof arg === 'string' && arg.endsWith('pr-review-mcp-cli.ts'))
  const config = args[args.indexOf('--config') + 1]
  const canStart = commandResolves(entry?.command, env) && typeof cli === 'string' && existsSync(cli) && existsSync(join(dirname(cli), 'task-mcp.ts'))
  return canStart && args.includes('--config') && typeof config === 'string' && isAbsolute(config) ? dirname(config) : null
}

/** Whether this call was refused a moment ago. When it was, the note of that is used up; when not, one is written. */
function isRepeat(input, stateDir, now) {
  const dir = join(stateDir, REFUSALS_FOLDER)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const ageOf = (file) => now - (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? -Infinity)
  for (const name of readdirSync(dir)) if (ageOf(join(dir, name)) > REPEAT_MS) rmSync(join(dir, name), { force: true })
  const call = JSON.stringify([input.session_id ?? '', input.agent_id ?? '', input.tool_name, input.tool_input ?? {}])
  const note = join(dir, createHash('sha256').update(call).digest('hex'))
  if (existsSync(note)) {
    rmSync(note, { force: true })
    return true
  }
  writeFileSync(note, '', { mode: 0o600 })
  return false
}

/** The answer to give for one hook input, or null to let the call go on. */
function decide(input, env, pluginRoot, now) {
  const tool = input?.tool_name
  if (typeof tool !== 'string' || !Object.hasOwn(REPLACEMENT, tool) || !inOrca(env)) return null
  const stateDir = stateDirOfServer(pluginRoot, env)
  if (stateDir === null || isRepeat(input, stateDir, now)) return null
  const reason =
    `${tool} is switched off in Orca sessions: Mentat keeps your task list so that the project leader and the owner can see it. Use the Mentat tool ${REPLACEMENT[tool]} instead (listed as mcp__plugin_mentat_mentat__${REPLACEMENT[tool]}; the others are task_create, task_get, task_list, task_update and task_plan). ` +
    `Only if those tools are not listed in this session, and a search for them finds none: say in your answer that the Mentat task tools are missing, then make this same ${tool} call again with the same arguments. It is let through that once.`
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
}

async function main() {
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  const answer = decide(JSON.parse(text), process.env, dirname(dirname(fileURLToPath(import.meta.url))), Date.now())
  if (answer) process.stdout.write(`${JSON.stringify(answer)}\n`)
}

// The file is only ever run, never imported. A hook that fails must not stop the agent: the call goes on.
main().catch(() => process.exit(0))
