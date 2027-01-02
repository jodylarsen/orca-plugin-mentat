/** Release a driver prompt only inside Orca's serialized agent input hook. */
import { randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { listSessions, ownStateOf, promptBinding, readOwnerDraft, readPermissionWaits, sessionIdentity, terminalOf } from './driver-facts'
import type { NudgeRequest } from './driver-pass-run'
import { busyAgents } from './driver-pass-facts'
import { canonicalPath, LOCAL_HOST } from './driver-place'
import type { CliRunner } from './supervisor-state'

const PREFIX = 'mentat-driver-input-'
const isMarker = (text: string) => text.startsWith(PREFIX) && /^[a-f0-9-]{36}$/.test(text.slice(PREFIX.length))
const denied = { deny: 'Mentat could not verify the idle worker for this prompt' }

/** Recheck the Orca session ID as well as the PTY. A new conversation can use the old shell. */
async function inputProblem(cli: CliRunner, pending: Pending, now: () => number): Promise<string | null> {
  const { identity, processIncarnation } = pending.request
  const { deadline } = pending
  if (now() >= deadline) return 'terminal verification timed out'
  const bounded: CliRunner = args => cli(args, { timeoutMs: Math.max(1, Math.floor(deadline - now())) })
  const list = await listSessions(bounded)
  if (!list.ok || list.ambiguous?.has(identity.sessionId) || !identity.handle) return 'the worker terminal changed or could not be verified'
  const terminal = list.terminals.find(t => (t as { handle?: unknown })?.handle === identity.handle)
  if (!terminal) return 'the worker terminal changed or could not be verified'
  const matches = list.agents.filter(a => terminalOf(a, list.terminals) === terminal)
  if (matches.length !== 1) return 'the worker terminal changed or could not be verified'
  const agent = matches[0]
  const current = sessionIdentity(agent, terminal, LOCAL_HOST)
  const place = canonicalPath(identity.worktreePath)
  // Only events positively matched to a different worktree are irrelevant. A new sibling
  // may start after the list returns, with a pane we have never seen before.
  const elsewhere = new Set<string>()
  for (const a of list.agents) {
    const other = sessionIdentity(a, terminalOf(a, list.terminals), LOCAL_HOST)
    if (!other || canonicalPath(other.worktreePath) === place || list.ambiguous?.has(other.sessionId)) continue
    if (other.paneKey) elsewhere.add(other.paneKey)
    if (other.handle) elsewhere.add(other.handle)
  }
  const waits = await readPermissionWaits(bounded, list.terminals)
  if (!waits || waits.get(identity.handle) !== false || busyAgents(list, waits).some(b => b.place === place)) return 'the worktree is busy or its permission waits are unknown'
  // Read the draft last. Orca also refuses a person's draft at paste time and checks for typing
  // since the paste just before Enter (agent-prompt-permission-guards and agent-prompt-submit-holds).
  if (await readOwnerDraft(bounded, identity.handle) !== false) return 'there is unsent text or the draft could not be read'
  pending.elsewhere = elsewhere
  const binding = promptBinding(agent, terminal)
  return current && current.sessionId === identity.sessionId && current.paneKey === identity.paneKey &&
    current.agent === identity.agent && current.handle === identity.handle && current.worktreePath === identity.worktreePath &&
    current.project === identity.project && binding && binding.ptyId === pending.request.ptyId && binding.incarnation === processIncarnation &&
    ['idle', 'done', 'error'].includes(ownStateOf(agent)) ? null : 'the worker conversation or process changed'
}

interface Pending {
  request: NudgeRequest
  prompt: string
  protectedHandle: () => string | null
  deadline: number
  hold?: string
  changed: Set<string>
  elsewhere?: Set<string>
  claimed: boolean
  released: boolean
}

export type TerminalPrompts = ReturnType<typeof createTerminalPrompts>

/**
 * The CLI receives only a one-use reference. A raw shell write is refused. A missed or timed-out
 * hook has no instruction to deliver. Other input always passes through unchanged.
 */
export function createTerminalPrompts(hooks: OrcaWorkerApi['hooks'], cli: CliRunner, now = () => performance.now()) {
  const pending = new Map<string, Pending>()
  hooks.on('terminal.send', (event, next) => isMarker(event.text) ? denied : next())
  hooks.on('agent.prompt.before', async (event, next) => {
    if (!isMarker(event.prompt)) return next()
    const current = pending.get(event.prompt)
    if (!current || current.claimed || event.inputKind !== 'driving') return denied
    const { identity } = current.request
    if (event.terminalId !== identity.handle || event.agent !== identity.agent) return denied
    current.claimed = true
    // Budget starts before the CLI call. A delayed hook must not confirm a bare reference.
    try {
      const problem = await inputProblem(cli, current, now)
      const supervisor = current.protectedHandle()
      const reason = problem ?? (!supervisor || supervisor === event.terminalId ? 'the supervisor is protected' : current.request.authorizationProblem())
      if (now() >= current.deadline) current.hold = 'terminal verification timed out'
      else if (reason !== null) current.hold = reason
      // No await between checking these events and handing the prompt to the host.
      if (current.hold === undefined && [...current.changed].some(key => !current.elsewhere?.has(key))) current.hold = 'a session changed during terminal verification'
      if (current.hold !== undefined || pending.get(event.prompt) !== current) return denied
    } catch {
      current.hold = 'terminal authorization could not be checked'
      return denied
    }
    current.released = true
    return next({ ...event, prompt: current.prompt })
  })
  return {
    // An event can overtake the list response. Remember it until the worktree is known.
    onStatus(payload: unknown) {
      const { paneKey, terminalId } = (payload ?? {}) as { paneKey?: unknown; terminalId?: unknown }
      const keys = [paneKey, terminalId].filter((key): key is string => typeof key === 'string' && key.trim().length > 0)
      for (const entry of pending.values()) {
        if (!keys.length) entry.hold = 'an unidentified session changed during terminal verification'
        for (const key of keys) entry.changed.add(key)
      }
    },
    stage(request: NudgeRequest, prompt: string, protectedHandle: () => string | null) {
      const marker = PREFIX + randomUUID()
      const entry: Pending = { request, prompt, protectedHandle, deadline: now() + 1500, changed: new Set(), claimed: false, released: false }
      pending.set(marker, entry)
      return { marker, hold: () => entry.hold, released: () => entry.released, close: () => pending.delete(marker) }
    }
  }
}
