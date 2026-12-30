import * as fs from 'node:fs'
import * as path from 'node:path'
import type { CliRunner, SupervisorPaths } from './supervisor-state'

type Selection = { agent: string; model: string; effort: string }
type Tool = { id: string; name: string; default: boolean }
type Model = { id: string; label: string; efforts: { value: string; label: string }[] }

const file = (paths: SupervisorPaths) => path.join(paths.stateDir, 'mentat-launch.json')
const valid = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,255}$/.test(id)

function parse(input: Selection): Selection {
  const { agent, model, effort } = input
  if (![agent, model, effort].every(id => id === '' || valid(id)) || (effort && !model))
    throw new Error('Invalid launch selection. Choose a model before selecting reasoning effort.')
  return { agent, model, effort }
}

const EMPTY_SELECTION: Selection = { agent: '', model: '', effort: '' }
let tmpCounter = 0

/** Strict read: throws on unreadable or invalid content. */
export function readSelectionStrict(paths: SupervisorPaths): Selection {
  if (!fs.existsSync(file(paths))) return { ...EMPTY_SELECTION }
  const raw: unknown = JSON.parse(fs.readFileSync(file(paths), 'utf8'))
  if (!raw || typeof raw !== 'object') throw new Error('Launch selection must be a JSON object')
  const { agent = '', model = '', effort = '' } = raw as Partial<Selection>
  return parse({ agent, model, effort })
}

/** Tolerant read used by wakes and launches: a corrupt file means "Orca defaults". */
export function readSelection(paths: SupervisorPaths): Selection {
  try {
    return readSelectionStrict(paths)
  } catch {
    return { ...EMPTY_SELECTION }
  }
}

export async function tools(cli: CliRunner): Promise<Tool[]> {
  const result = await cli(['agent', 'installed', '--environment', 'local'])
  const agents: Tool[] = Array.isArray(result?.agents) ? result.agents : []
  return agents.filter((a: Tool) => valid(a?.id))
    .map((a: Tool) => ({ id: a.id, name: a.name || a.id, default: a.default === true }))
}

export async function models(cli: CliRunner, agent: string): Promise<Model[]> {
  if (!valid(agent)) throw new Error('No Orca agent available')
  const result = await cli(['agent', 'models', '--agent', agent, '--environment', 'local'])
  const list: Model[] = Array.isArray(result?.models) ? result.models : []
  return list.filter((m: Model) => valid(m?.id)).map((m: Model) => ({
    id: m.id, label: m.label || m.id,
    efforts: (Array.isArray(m.efforts) ? m.efforts : []).filter(e => valid(e?.value)).map(e => ({ value: e.value, label: e.label || e.value }))
  }))
}

export async function launchArgs(cli: CliRunner, input: Selection): Promise<string[]> {
  const { agent, model, effort } = parse(input)
  const tool = (await tools(cli)).find(a => agent ? a.id === agent : a.default)
  if (!tool) throw new Error('Selected or default tool unavailable. Check Orca agent settings.')
  const args = ['--agent', tool.id]
  if (model) {
    const match = (await models(cli, tool.id)).find(m => m.id === model)
    if (!match || (effort && !match.efforts.some(e => e.value === effort)))
      throw new Error('Model or effort unavailable for this tool. Refresh the list and choose again.')
    args.push('--model', model)
    if (effort) args.push('--effort', effort)
  }
  return args
}

export async function saveSelection(paths: SupervisorPaths, cli: CliRunner, input: Selection) {
  const selection = parse(input)
  if (selection.agent || selection.model) await launchArgs(cli, selection)
  fs.mkdirSync(paths.stateDir, { recursive: true })
  tmpCounter += 1
  const tmp = `${file(paths)}.tmp.${process.pid}.${tmpCounter}.${Math.random().toString(36).slice(2, 8)}`
  fs.writeFileSync(tmp, JSON.stringify(selection) + '\n', 'utf8')
  fs.renameSync(tmp, file(paths))
  return selection
}

/**
 * What a check tells the supervisor about agent tools, models and reasoning effort. The saved selection is
 * for the sessions Mentat launches itself (the supervisor, question sessions, the briefing agent and blocker
 * evaluators). It is never a default for the tasks the supervisor starts: it picks those for each task.
 */
export function launchNote(): string {
  return [
    'Choose the agent tool, model and reasoning effort for each task yourself when you launch a session; the choice Mentat saved is for its own sessions and is not a default for task sessions.',
    'List what the target host offers with `orca agent installed` and `orca agent models --agent <id>`, and pass --agent, --model and --effort only for values it lists.',
    'Match the task: the strongest model at high effort for design, hard debugging and long multi-step work; a smaller, faster model at low effort for mechanical edits, formatting and triage; a different provider from the author for a review.',
    'Preserve project constraints and provider fallback rules. Leave existing sessions in place.'
  ].join(' ')
}
