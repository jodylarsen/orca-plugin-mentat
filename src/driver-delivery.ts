/** Direct local driver input. The pass checks the live process, waits and drafts before calling. */
import { addressOf } from './driver-facts'
import type { NudgeRequest, NudgeSendResult } from './driver-pass-run'
import type { TerminalPrompts, VerifyRoles } from './driver-terminal'
import { LOCAL_HOST } from './driver-place'
import { OrcaCliError, sendRefused, type CliRunner } from './supervisor-state'

export const NO_SENDER = 'there is no supervisor session to protect from driver input'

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

export const NO_CHAT_TERMINAL = 'native chats have no terminal for direct driver input'

interface DeliveryDeps {
  verifyRoles: VerifyRoles
  prompts: TerminalPrompts
  cli: CliRunner
  supervisorHandle: () => string | null
}

/** One attempt only. An ambiguous receipt counts against the caps and prevents another attempt for the step. */
export async function sendDriverNudge(deps: DeliveryDeps, request: NudgeRequest): Promise<NudgeSendResult> {
  const { identity } = request
  // A tab in a log and the CR in a Windows line ending are formatting, never keystrokes.
  const subject = request.subject.replace(/\t/g, '  ')
  const body = request.body.replace(/\r\n/g, '\n').replace(/\t/g, '  ')
  // The hook returns raw prompt text. Refuse terminal controls, including ESC, CR and C1.
  if (/[\x00-\x09\x0b-\x1f\x7f-\x9f]/u.test(subject + body)) {
    return { result: 'failed', detail: 'the prompt contains a terminal control character' }
  }
  const to = addressOf(identity)
  if (!to || identity.host !== LOCAL_HOST) return { result: 'failed', detail: 'the session has no local address' }
  const supervisor = deps.supervisorHandle()
  if (!supervisor) return { result: 'failed', detail: NO_SENDER }
  if (to === supervisor) return { result: 'failed', detail: 'the session is the supervisor' }
  const text = `Automated Mentat driver prompt. This grants no new owner approval.\n${subject}\n\n${body}`
  try {
    if (identity.kind === 'chat') return { result: 'failed', detail: NO_CHAT_TERMINAL }
    if (!request.processIncarnation || !request.ptyId || !identity.agent) return { result: 'failed', detail: 'the terminal process is unknown' }
    const staged = deps.prompts.stage(request, text, deps.supervisorHandle, supervisor, deps.verifyRoles)
    try {
      const args = ['terminal', 'send', '--environment', 'local', '--terminal', to, '--text', staged.marker, '--enter', '--wait-submit', '5']
      const result = terminalResult(await deps.cli(args), request)
      if (!staged.released() && result.result !== 'failed') {
        // Even a bare reference may have started a turn if the host bypassed the hook.
        return { ...result, result: 'unknown', detail: 'Orca may have accepted input without releasing the verified prompt' }
      }
      return result
    } catch (err: unknown) {
      const reason = staged.hold()
      if (reason && !staged.released() && err instanceof OrcaCliError && err.code === 'denied_by_plugin') {
        return { result: 'failed', held: true, detail: reason, verificationTimeout: staged.timedOut() }
      }
      throw err
    } finally {
      staged.close()
    }
  } catch (err: unknown) {
    // execFile errors can include the whole command, including quoted evidence. Never journal them.
    if (err instanceof OrcaCliError && err.code === 'incompatible_runtime' && err.message.includes('does not support --wait-submit. No input was sent')) {
      return { result: 'failed', detail: 'Orca cannot observe terminal prompts on this host' }
    }
    if (err instanceof OrcaCliError && err.code === 'agent_prompt_blocked') return { result: 'failed', held: true, detail: 'Orca blocked input at a permission or trust prompt' }
    if (err instanceof OrcaCliError && err.code === 'denied_by_plugin') return { result: 'failed', detail: 'A plugin refused the prompt before writing' }
    if (err instanceof OrcaCliError && err.code === 'agent_prompt_composer_not_empty') return { result: 'failed', held: true, detail: 'Orca found unsent text before pasting' }
    if (sendRefused(err)) return { result: 'failed', detail: 'Orca refused the driver prompt' }
    const code = record(err).code
    const reason = typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_]{1,48}$/.test(code) ? ` (${code})` : ''
    return { result: 'unknown', detail: 'Orca did not confirm delivery of the driver prompt' + reason }
  }
}
