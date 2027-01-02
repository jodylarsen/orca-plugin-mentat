/** Release a driver prompt only inside Orca's serialized agent input hook. */
import { randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { listSessions, ownStateOf, promptBinding, readOwnerDraft, sessionIdentity, terminalOf } from './driver-facts'
import type { NudgeRequest } from './driver-pass-run'
import { LOCAL_HOST } from './driver-place'
import type { CliRunner } from './supervisor-state'

const PREFIX = 'mentat-driver-input-'
const isMarker = (text: string) => text.startsWith(PREFIX) && /^[a-f0-9-]{36}$/.test(text.slice(PREFIX.length))
const denied = { deny: 'Mentat could not verify the idle worker for this prompt' }

/** Recheck the Orca session ID as well as the PTY. A new conversation can use the old shell. */
async function stillHere(cli: CliRunner, { identity, processIncarnation }: NudgeRequest): Promise<boolean> {
  const bounded: CliRunner = args => cli(args, { timeoutMs: 1200 })
  const [list, draft] = await Promise.all([listSessions(bounded), readOwnerDraft(bounded, identity.handle ?? '')])
  if (!list.ok || draft !== false || list.ambiguous?.has(identity.sessionId)) return false
  const terminal = list.terminals.find(t => (t as { handle?: unknown })?.handle === identity.handle)
  if (!terminal) return false
  const matches = list.agents.filter(a => terminalOf(a, list.terminals) === terminal)
  if (matches.length !== 1) return false
  const agent = matches[0]
  const current = sessionIdentity(agent, terminal, LOCAL_HOST)
  return Boolean(current && current.sessionId === identity.sessionId && current.paneKey === identity.paneKey &&
    current.agent === identity.agent && current.handle === identity.handle && current.worktreePath === identity.worktreePath &&
    current.project === identity.project && promptBinding(agent, terminal)?.incarnation === processIncarnation &&
    ['idle', 'done', 'error'].includes(ownStateOf(agent)))
}

interface Pending {
  request: NudgeRequest
  prompt: string
  protectedHandle: () => string | null
  claimed: boolean
  released: boolean
}

export type TerminalPrompts = ReturnType<typeof createTerminalPrompts>

/**
 * The CLI receives only a one-use reference. A raw shell write is refused. A missed or timed-out
 * hook has no instruction to deliver. Other input always passes through unchanged.
 */
export function createTerminalPrompts(hooks: OrcaWorkerApi['hooks'], cli: CliRunner) {
  const pending = new Map<string, Pending>()
  hooks.on('terminal.send', (event, next) => isMarker(event.text) ? denied : next())
  hooks.on('agent.prompt.before', async (event, next) => {
    if (!isMarker(event.prompt)) return next()
    const current = pending.get(event.prompt)
    if (!current || current.claimed || event.inputKind !== 'driving') return denied
    const { identity } = current.request
    if (event.terminalId !== identity.handle || event.agent !== identity.agent) return denied
    current.claimed = true
    // Leave time for the host to receive a denial within its two-second hook deadline.
    const started = performance.now()
    if (!(await stillHere(cli, current.request)) || performance.now() - started > 1500) return denied
    const supervisor = current.protectedHandle()
    if (!supervisor || supervisor === event.terminalId || pending.get(event.prompt) !== current) return denied
    current.released = true
    return next({ ...event, prompt: current.prompt })
  })
  return {
    // A status event can overtake the list response. Invalidate only that pane's outstanding references.
    onStatus(payload: unknown) {
      if (!payload || typeof payload !== 'object') return
      const { paneKey, terminalId } = payload as { paneKey?: unknown; terminalId?: unknown }
      for (const [marker, { request: { identity } }] of pending) {
        if ((paneKey && paneKey === identity.paneKey) || (terminalId && terminalId === identity.handle)) pending.delete(marker)
      }
    },
    stage(request: NudgeRequest, prompt: string, protectedHandle: () => string | null) {
      const marker = PREFIX + randomUUID()
      const entry: Pending = { request, prompt, protectedHandle, claimed: false, released: false }
      pending.set(marker, entry)
      return { marker, released: () => entry.released, close: () => pending.delete(marker) }
    }
  }
}
