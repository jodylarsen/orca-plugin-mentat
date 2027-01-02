/**
 * Entry point of the `mentat` MCP server (pr-review-mcp.ts), which an agent CLI starts as
 *
 *   node --use-system-ca src/pr-review-mcp-cli.ts --config <stateDir>/pr-review.json
 *
 * It reads one JSON-RPC message per line from standard input and writes one per line to standard
 * output, and nothing else there: diagnostics go to standard error. Requests are handled side by
 * side, so a `review_result` that waits does not hold up a `ping`. It ends when its input ends;
 * the reviews it started go on without it.
 */
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCheckTools } from './check-mcp.ts'
import { forgeSettingsOf } from './forge-origin.ts'
import { createGhRunner } from './github-cli.ts'
import { createPrTools } from './pr-mcp.ts'
import { runGit } from './pr-review-git.ts'
import { PR_REVIEW_CONFIG_FILE } from './pr-review.ts'
import { forgeTokenOf } from './public-text.ts'
import { createTaskTools, inOrca, outwardProblem, pluginCopyFolders, scopeFor, sessionDir } from './task-mcp.ts'
import { createTicketTools } from './ticket-mcp.ts'
import { MAX_LINE_BYTES, createLineReader, createMcpServer, inspectRepo, isProcessAlive, randomRunId, startDetachedReview } from './pr-review-mcp.ts'

function configPathOf(argv: readonly string[]): string {
  const at = argv.indexOf('--config')
  const value = at >= 0 ? argv[at + 1] : undefined
  return path.resolve(value && !value.startsWith('--') ? value : path.join(os.homedir(), '.local/state/orca-supervisor', PR_REVIEW_CONFIG_FILE))
}

const log = (line: string): void => {
  process.stderr.write(`mentat-mcp: ${line}\n`)
}

const configPath = configPathOf(process.argv.slice(2))
const cliPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pr-review-cli.ts')
// The agent tool names itself at `initialize`; the task tools record it for the owner's audit.
let clientName = ''
const agentName = (): string => clientName.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 40) || 'agent'
const place = { env: process.env, cwd: process.cwd(), pluginFolders: pluginCopyFolders(path.dirname(configPath), os.homedir()) }
const scope = () => scopeFor(sessionDir(place), inspectRepo)
/** The forge in the settings, for the repository a review is made for. Without it a review over SSH counts for no forge. */
const forgeApiUrl = (): string => {
  try {
    return forgeSettingsOf(configPath).apiUrl
  } catch (err) {
    log((err as Error).message)
    return ''
  }
}
const knownSecrets = () => forgeTokenOf(configPath)
// These tools are offered only inside an Orca session (docs/tasks.md); elsewhere they are not listed.
const shared = { stateDir: path.dirname(configPath), scope, now: Date.now, git: runGit, gh: createGhRunner(), forge: { settings: () => forgeSettingsOf(configPath) }, knownSecrets, outwardProblem: () => outwardProblem(place, inspectRepo) }
const groups = inOrca(process.env)
  ? [createTaskTools({ stateDir: shared.stateDir, scope, now: Date.now, agent: agentName }), createTicketTools(shared), createPrTools(shared), createCheckTools({ stateDir: shared.stateDir, session: () => ({ handle: process.env.ORCA_TERMINAL_HANDLE ?? '', pane: process.env.ORCA_PANE_KEY ?? '' }) })]
  : []
const server = createMcpServer({
  groups,
  onClient: (name) => {
    clientName = name
  },
  stateDir: path.dirname(configPath),
  configPath,
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  newRunId: randomRunId,
  publishProblem: async root => {
    if (!inOrca(process.env)) return 'this session is not inside Orca'
    const own = (await scope()).worktreePath
    if (own !== root) return `repo_dir ${root} is not the session's own Orca worktree ${own}; a folder inside it, such as a plain git worktree, does not count`
    return (await shared.outwardProblem()) ?? null
  },
  startReview: (args, logFile, publishProblem) => startDetachedReview(cliPath, args, logFile, publishProblem),
  isProcessAlive,
  inspectRepo: (dir) => inspectRepo(dir, forgeApiUrl),
  log
})

// A client that goes away closes the pipe: writing to it must not end the process with an error.
process.stdout.on('error', () => process.exit(0))

// Lines are cut here, not by readline: a line without an end would grow in memory without limit.
const reader = createLineReader(
  MAX_LINE_BYTES,
  (line) => {
    if (!line.trim()) return
    server.handleLine(line).then(
      (answer) => {
        if (answer !== null) process.stdout.write(answer + '\n')
      },
      (err) => log(`a message could not be handled: ${err?.stack || err}`)
    )
  },
  () => {
    log(`a line of input longer than ${MAX_LINE_BYTES} bytes was dropped`)
    process.stdout.write(server.tooLongLine() + '\n')
  }
)
process.stdin.on('data', (chunk: Buffer) => reader.push(chunk))
process.stdin.on('end', () => {
  reader.end()
  process.exit(0)
})
process.stdin.on('error', () => process.exit(0))
