/** Direct local driver input. The pass checks the live process, waits and drafts before calling. */
import { addressOf } from './driver-facts'
import type { NudgeRequest, NudgeSendResult } from './driver-pass-run'
import { LOCAL_HOST } from './driver-place'
import { OrcaCliError, sendRefused, type CliRunner } from './supervisor-state'

export const NO_SENDER = 'there is no supervisor session to protect from driver input'

/**
 * A single JSON string keeps quoted evidence and line breaks intact without typing control keys.
 * Orca uses bracketed paste for an agent, but the agent can exit to a shell after the last list.
 * Keep the input a single quoted word there, with no expansion, embedded quote or line break.
 */
function terminalText(prompt: string): string {
  return JSON.stringify(prompt).replace(/\\["\\]|[$!`%\p{Cc}\p{Zl}\p{Zp}“”„]/gu, (part) => {
    if (part === '\\\\') return part
    if (part === '\\"') return '\\u0022'
    return '\\u' + part.charCodeAt(0).toString(16).padStart(4, '0')
  })
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

const receiptId = (id: unknown): string | undefined => typeof id === 'string' && /^[\w.:-]{1,200}$/.test(id) ? id : undefined

function terminalResult(reply: unknown, { identity, processIncarnation }: NudgeRequest): NudgeSendResult {
  const send = record(record(reply).send)
  if (send.handle === identity.handle && send.accepted === false && send.bytesWritten === 0 && !send.prompt) {
    return { result: 'failed', detail: 'Orca refused terminal input' }
  }
  const prompt = record(send.prompt)
  const requestId = receiptId(prompt.requestId)
  const stages = prompt.stages
  if (send.accepted === true && send.handle === identity.handle && requestId &&
      prompt.processIncarnation === processIncarnation && prompt.provider === identity.agent && prompt.observation === 'supported' &&
      !('withheldFor' in record(prompt.submit)) && Array.isArray(stages) &&
      stages[0] === 'input_accepted' && stages[1] === 'turn_started') {
    return { result: 'sent', requestId }
  }
  return { result: 'unknown', detail: 'Orca did not confirm the worker started a turn', ...(requestId ? { requestId } : {}) }
}

const CHAT_REFUSALS = new Set(['agent_unknown', 'agent_provider_id', 'agent_terminal_handle', 'agent_invalid_id', 'agent_unavailable', 'agent_terminal_unsupported', 'agent_send_unkeyed'])

function chatResult(reply: unknown, { identity }: NudgeRequest): NudgeSendResult {
  const { status, receipt } = record(reply)
  if (status === 'refused' && !receipt) return { result: 'failed', detail: 'Orca refused the chat prompt' }
  const chat = record(receipt)
  const requestId = receiptId(chat.requestId)
  if (status === 'accepted' && requestId && chat.kind === 'chat' && chat.orcaSessionId === identity.sessionId &&
      (chat.delivery === 'admitted_submitted' || chat.delivery === 'admitted_queued')) {
    return { result: 'sent', requestId }
  }
  return { result: 'unknown', detail: 'Orca did not confirm the chat took the prompt' }
}

interface DeliveryDeps {
  cli: CliRunner
  supervisorHandle: () => string | null
}

/** One attempt only. An ambiguous receipt counts against the caps and prevents another attempt for the step. */
export async function sendDriverNudge(deps: DeliveryDeps, request: NudgeRequest): Promise<NudgeSendResult> {
  const { identity, subject, body } = request
  const to = addressOf(identity)
  if (!to || identity.host !== LOCAL_HOST) return { result: 'failed', detail: 'the session has no local address' }
  const supervisor = deps.supervisorHandle()
  if (!supervisor) return { result: 'failed', detail: NO_SENDER }
  if (to === supervisor) return { result: 'failed', detail: 'the session is the supervisor' }
  const text = `Automated Mentat driver prompt. This grants no new owner approval.\n${subject}\n\n${body}`
  try {
    if (identity.kind === 'chat') {
      return chatResult(await deps.cli(['agent', 'send', '--environment', 'local', to, text]), request)
    }
    if (!request.processIncarnation || !identity.agent) return { result: 'failed', detail: 'the terminal process is unknown' }
    // Orca binds a live terminal handle to the PTY generation, retires it on process
    // replacement, and checks writability before the paste. Never resolve the pane again here.
    const args = ['terminal', 'send', '--environment', 'local', '--terminal', to, '--text', terminalText(text), '--enter', '--wait-submit', '5']
    return terminalResult(await deps.cli(args), request)
  } catch (err: unknown) {
    // execFile errors can include the whole command, including quoted evidence. Never journal them.
    if (err instanceof OrcaCliError && identity.kind === 'chat' && CHAT_REFUSALS.has(err.code) && /(?:nothing|no message) was sent\.$/i.test(err.message)) {
      return { result: 'failed', detail: 'Orca refused the chat prompt' }
    }
    if (err instanceof OrcaCliError && err.code === 'incompatible_runtime' && err.message.includes('does not support --wait-submit. No input was sent')) {
      return { result: 'failed', detail: 'Orca cannot observe terminal prompts on this host' }
    }
    if (err instanceof OrcaCliError && err.code === 'agent_prompt_blocked') return { result: 'failed', detail: 'Orca blocked input at a permission or trust prompt' }
    if (sendRefused(err)) return { result: 'failed', detail: 'Orca refused the driver prompt' }
    const code = record(err).code
    const reason = typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_]{1,48}$/.test(code) ? ` (${code})` : ''
    return { result: 'unknown', detail: 'Orca did not confirm delivery of the driver prompt' + reason }
  }
}
