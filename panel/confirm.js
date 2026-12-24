// Two-step in-DOM confirmation (Orca hosts these frames with dialogs disabled,
// so window.confirm() always returns false). Pure: no DOM access, testable in node.

export const CONFIRM_TTL_MS = 8000
// A confirming press sooner than this after arming is a double-click or key auto-repeat, not a decision.
export const CONFIRM_MIN_GAP_MS = 700

/**
 * First press() arms the gate for `key`; a second press() with the same key within
 * ttlMs returns 'confirmed' once at least minGapMs have passed; earlier it returns 'too-soon' (ignored, still armed). A different key, or an expired arm, re-arms instead.
 */
export function createConfirmGate({ ttlMs = CONFIRM_TTL_MS, minGapMs = CONFIRM_MIN_GAP_MS, now = Date.now } = {}) {
  let armedKey = null
  let armedAt = 0
  const isArmed = (key) => armedKey !== null && (key === undefined || key === armedKey) && now() - armedAt < ttlMs
  return {
    press(key) {
      if (isArmed(key)) {
        if (now() - armedAt < minGapMs) return 'too-soon'
        armedKey = null
        return 'confirmed'
      }
      armedKey = key
      armedAt = now()
      return 'armed'
    },
    reset() {
      armedKey = null
    },
    isArmed
  }
}

function idList(ids) {
  return Array.isArray(ids) ? ids.join(', ') : String(ids ?? '')
}

/** Button label and warning message for the armed state of a form. */
export function describeConfirm(kind, info, ttlMs = CONFIRM_TTL_MS) {
  const secs = Math.round(ttlMs / 1000)
  if (kind === 'mail') {
    return {
      button: `Confirm send to ${info.to}`,
      message: `Press again within ${secs} s to send this dispatch to ${info.to} (${info.host || 'local'}).`
    }
  }
  const ids = idList(info.ids)
  if (info.cmd === 'answer' && info.action === 'close') {
    return {
      button: `Confirm: close ${ids}`,
      message: `Ticket(s) ${ids} will be CLOSED in the tracker. Press again within ${secs} s to confirm.`
    }
  }
  return {
    button: `Confirm '${info.cmd}' for ${ids}`,
    message: `Press again within ${secs} s to record '${info.cmd}' for ${ids} in ${info.project}.`
  }
}

/**
 * What a submit press does: 'confirm' (second press in time), 'ignore' (too soon after arming:
 * a double-click or key repeat, leave the form as it is) or 'arm' (show the confirm prompt).
 */
export function confirmStep(gate, key) {
  const pressed = gate.press(key)
  return pressed === 'confirmed' ? 'confirm' : pressed === 'too-soon' ? 'ignore' : 'arm'
}
