/**
 * The one definition of a session's status: its states, how each is derived from what Orca reports,
 * and which changes between them are possible. `normalizeAgentState` and `deriveSessionState` run the
 * rules below, and the panel draws its state diagram from `sessionStateMachineView()`.
 *
 * The status has no memory. It is derived again from Orca's agent status and the agent's last
 * message on every snapshot, so a session can move from any state to any other. That is why every
 * transition here starts at ANY_STATE. A machine with real edges (the planned PR lifecycle engine)
 * fits the same shape by naming a state in `from`.
 */
import type { AgentState, MindMapNode, StateMachineView } from './protocol'

/** `from` value of a transition that can start in every other state. */
export const ANY_STATE = '*'

const WAIT_RE = /\b(?:waiting for|awaiting|needs?|requires?|pending)\s+(?:your |user |manual )?(?:approval|permission|confirmation)\b/i
const EXPLICIT_BLOCKER_RE =
  /\b(?:blocked on|cannot proceed|unable to proceed|missing (?:credentials?|token|access|permission)|awaiting your decision)\b|\bblocker:(?!\s*(?:none|nothing|no|n\/a)\s*(?:[.,;!]|$))/im
const NO_BLOCKER_RE = /\b(?:nothing (?:was |is )?blocked|not blocked|no blockers?)\b/i

export function isExplicitAgentBlocker(lastMsg?: string | null): boolean {
  if (!lastMsg) return false
  return EXPLICIT_BLOCKER_RE.test(lastMsg) && !NO_BLOCKER_RE.test(lastMsg)
}

/** Signals read from the agent's last message. */
const MESSAGE_SIGNALS = {
  'approval-request': (lastMsg?: string | null): boolean => Boolean(lastMsg) && WAIT_RE.test(String(lastMsg)),
  'explicit-blocker': isExplicitAgentBlocker
}
type MessageSignal = keyof typeof MESSAGE_SIGNALS

export interface SessionStateDef {
  id: AgentState
  /** The word the session list shows for this state. */
  label: string
  /** One line, in plain language, for the owner. */
  meaning: string
  /** What Orca has to report for a session to be put in this state. */
  enterWhen: string
}

/** First matching rule wins. A rule with no condition is the fallback. */
export interface SessionStateRule {
  state: AgentState
  /** Orca agent statuses (lower case) that select this state. */
  raw?: readonly string[]
  /** A signal in the agent's last message that selects this state. */
  message?: MessageSignal
}

/** Applied to agent sessions after the rules: a message signal that replaces one state with another. */
export interface SessionStateOverride {
  from: readonly AgentState[]
  message: MessageSignal
  state: AgentState
}

export interface SessionStateTransition {
  from: AgentState | typeof ANY_STATE
  to: AgentState
  /** What happened, as written on the arrow. */
  label: string
}

export interface SessionStateMachine {
  id: string
  title: string
  note: string
  /** No initial state: a session is first seen in whatever state Orca reports. */
  initial: AgentState | null
  states: readonly SessionStateDef[]
  rules: readonly SessionStateRule[]
  overrides: readonly SessionStateOverride[]
  transitions: readonly SessionStateTransition[]
}

// Keyed by AgentState so the compiler rejects a missing or an invented state.
const STATES: Record<AgentState, Omit<SessionStateDef, 'id'>> = {
  working: {
    label: 'working',
    meaning: 'The agent is in the middle of a turn.',
    enterWhen: 'Orca reports the agent as working or running, and its last message does not ask for approval.'
  },
  waiting: {
    label: 'waiting',
    meaning: 'The agent has stopped to ask for approval, permission or confirmation.',
    enterWhen:
      'Orca reports the agent as waiting or in an approval state. Or Orca reports it as working, or gives no status Mentat recognises, and its last message says it is waiting for, or needs, approval, permission or confirmation.'
  },
  blocked: {
    label: 'blocked',
    meaning: 'The agent says it cannot continue until something is fixed or decided.',
    enterWhen:
      'Orca reports the agent as blocked. Or the agent is done or idle and its last message names a blocker (for example "blocked on", "cannot proceed" or "missing credentials") without saying that nothing is blocked.'
  },
  done: {
    label: 'idle',
    meaning: 'The agent finished its turn and is waiting for the next instruction. The session list shows this as idle.',
    enterWhen: 'Orca reports the agent as done, and its last message names no blocker.'
  },
  idle: {
    label: 'idle',
    meaning: 'The agent is not running a turn.',
    enterWhen: 'Orca reports the agent as idle or completed, and its last message names no blocker.'
  },
  error: {
    label: 'error',
    meaning: "The agent's run failed.",
    enterWhen: 'Orca reports the agent as error or failed.'
  },
  unknown: {
    label: 'unknown',
    meaning: 'Mentat cannot tell what this session is doing.',
    enterWhen:
      'Orca reports no status for the session, or one Mentat does not recognise, and the last message does not ask for approval. A supervisor terminal that is a plain shell or is offline is also shown as unknown.'
  }
}

export const SESSION_STATE_MACHINE: SessionStateMachine = {
  id: 'session-status',
  title: 'Session status',
  note: 'Mentat works the status out again from Orca on every refresh, so a session can move from any state to any other.',
  initial: null,
  states: (Object.keys(STATES) as AgentState[]).map((id) => ({ id, ...STATES[id] })),
  rules: [
    { state: 'done', raw: ['done'] },
    { state: 'idle', raw: ['idle', 'completed'] },
    { state: 'blocked', raw: ['blocked'] },
    { state: 'waiting', raw: ['waiting', 'approval', 'waiting_for_approval', 'awaiting_approval'] },
    { state: 'error', raw: ['error', 'failed'] },
    { state: 'waiting', message: 'approval-request' },
    { state: 'working', raw: ['working', 'running'] },
    { state: 'unknown' }
  ],
  overrides: [{ from: ['done', 'idle'], message: 'explicit-blocker', state: 'blocked' }],
  transitions: [
    { from: ANY_STATE, to: 'working', label: 'starts working' },
    { from: ANY_STATE, to: 'waiting', label: 'asks approval' },
    { from: ANY_STATE, to: 'blocked', label: 'reports blocker' },
    { from: ANY_STATE, to: 'done', label: 'turn finished' },
    { from: ANY_STATE, to: 'idle', label: 'goes idle' },
    { from: ANY_STATE, to: 'error', label: 'run fails' },
    { from: ANY_STATE, to: 'unknown', label: 'status unclear' }
  ]
}

function ruleMatches(rule: SessionStateRule, raw: string, lastMsg?: string | null): boolean {
  if (rule.raw) return rule.raw.includes(raw)
  if (rule.message) return MESSAGE_SIGNALS[rule.message](lastMsg)
  return true
}

/** The state the rules give for an Orca agent status and the agent's last message. */
export function normalizeAgentState(rawState: string | undefined, lastMsg?: string | null): AgentState {
  const raw = String(rawState || '').toLowerCase()
  for (const rule of SESSION_STATE_MACHINE.rules) {
    if (ruleMatches(rule, raw, lastMsg)) return rule.state
  }
  return 'unknown'
}

/** The state of an agent session: the rules, then the overrides. */
export function deriveSessionState(rawState: string | undefined, lastMsg?: string | null): AgentState {
  const state = normalizeAgentState(rawState, lastMsg)
  for (const override of SESSION_STATE_MACHINE.overrides) {
    if (override.from.includes(state) && MESSAGE_SIGNALS[override.message](lastMsg)) return override.state
  }
  return state
}

/** The part of the definition the panel needs, as plain JSON. */
export function sessionStateMachineView(): StateMachineView {
  const m = SESSION_STATE_MACHINE
  return {
    id: m.id,
    title: m.title,
    note: m.note,
    initial: m.initial,
    anyState: ANY_STATE,
    states: m.states.map((s) => ({ id: s.id, label: s.label, meaning: s.meaning, enterWhen: s.enterWhen })),
    transitions: m.transitions.map((t) => ({ from: t.from, to: t.to, label: t.label }))
  }
}

// --- When a session's state last changed ---

export interface SessionStateRecord {
  state: AgentState
  /** When Mentat first saw the session in this state. */
  since: number
  /** The state before this one, once Mentat has seen a change. */
  previous?: AgentState
  /** When the session was last in a snapshot. */
  seenAt: number
  /** Who held the node id, to notice another session or agent taking over the same pane. */
  sessionId?: string
  agentType?: string
}

/** How long a session missing from snapshots (a failed Orca call, a restart) keeps its record. */
export const SESSION_HISTORY_KEEP_MS = 3600_000

const SESSION_KINDS: ReadonlySet<MindMapNode['kind']> = new Set(['agent', 'supervisor'])

export function isSessionNode(node: Pick<MindMapNode, 'kind'>): boolean {
  return SESSION_KINDS.has(node.kind)
}

/**
 * Whether a node id follows one session from snapshot to snapshot. The collector builds an agent's
 * id from its pane or session; without either, or when two agents collide, it falls back to the
 * agent's place in the list, which another session can hold in the next snapshot.
 */
function hasStableId(node: MindMapNode): boolean {
  if (node.kind !== 'agent') return true
  const key = node.paneKey || node.sessionId
  return Boolean(key) && node.id === `agent:${node.host}:${key}`
}

/** True when both values are known and differ. */
function differs(a: string | undefined, b: string | undefined): boolean {
  return Boolean(a) && Boolean(b) && a !== b
}

/**
 * Compare the session nodes of a snapshot with the last one. Returns the nodes with `stateSince`
 * and `previousState` filled in, and the history to pass to the next call. Nothing is changed in place.
 */
export function trackSessionStates(
  history: ReadonlyMap<string, SessionStateRecord>,
  nodes: Record<string, MindMapNode>,
  now: number
): { history: Map<string, SessionStateRecord>; nodes: Record<string, MindMapNode> } {
  const nextHistory = new Map<string, SessionStateRecord>()
  const nextNodes: Record<string, MindMapNode> = {}
  for (const [id, node] of Object.entries(nodes)) {
    if (!isSessionNode(node) || !hasStableId(node)) {
      nextNodes[id] = node
      continue
    }
    const known = history.get(id)
    // Another session or agent in the same pane starts with no history of its own.
    const before = known && (differs(known.sessionId, node.sessionId) || differs(known.agentType, node.agentType)) ? undefined : known
    const who = {
      ...(node.sessionId || before?.sessionId ? { sessionId: node.sessionId || before?.sessionId } : {}),
      ...(node.agentType || before?.agentType ? { agentType: node.agentType || before?.agentType } : {})
    }
    const record: SessionStateRecord = !before
      ? { state: node.state, since: now, seenAt: now, ...who }
      : before.state === node.state
        ? { ...before, seenAt: now, ...who }
        : { state: node.state, since: now, previous: before.state, seenAt: now, ...who }
    nextHistory.set(id, record)
    nextNodes[id] = { ...node, stateSince: record.since, previousState: record.previous }
  }
  for (const [id, record] of history) {
    if (!nextHistory.has(id) && now - record.seenAt < SESSION_HISTORY_KEEP_MS) nextHistory.set(id, record)
  }
  return { history: nextHistory, nodes: nextNodes }
}
