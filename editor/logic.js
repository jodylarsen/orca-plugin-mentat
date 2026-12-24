// Pure helpers for the blocker/decision editor (no DOM; imported by editor.js and the node:test suite).

export const OPTION_ACTIONS = ['proceed', 'hold', 'close']
export const CONFIRM_TTL_MS = 8000
// A confirming press sooner than this after arming is a double-click or key auto-repeat, not a decision.
export const CONFIRM_MIN_GAP_MS = 700

/** Whitelist an option action; anything else is not an action. */
export function validOptionAction(action) {
  return OPTION_ACTIONS.includes(action) ? action : null
}

/** Answer action for a submit: the option's whitelisted action, else 'custom'. Never inferred. */
export function answerAction(selected, optionAction) {
  if (selected === '__other__') return 'custom'
  return validOptionAction(optionAction) || 'custom'
}

/**
 * Classify a link target. Only https:// URLs and relative or ~/ paths are clickable.
 * Returns { kind: 'url', value, host } | { kind: 'path', value } | null.
 */
export function classifyTarget(target) {
  const raw = String(target ?? '').trim()
  if (!raw || /[\u0000-\u001f\u007f\\]/.test(raw)) return null
  if (/^https:\/\//i.test(raw)) {
    try {
      const u = new URL(raw)
      if (u.protocol !== 'https:' || u.username || u.password || !u.host) return null
      return { kind: 'url', value: raw, host: u.host }
    } catch {
      // not an error: an unparseable URL is simply not a clickable target
      return null
    }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return null // any other scheme (http:, file:, javascript:, ...)
  if (raw.startsWith('/') || raw.startsWith('//')) return null // absolute paths and protocol-relative URLs
  const path = raw.startsWith('~/') ? raw.slice(2) : raw
  if (!path || path.split('/').includes('..')) return null
  return { kind: 'path', value: raw }
}

export function isSafeTarget(target) {
  return classifyTarget(target) !== null
}

/** All items (blockers then decisions) of a loaded document. */
export function findItem(doc, id) {
  const all = [...(doc?.blockers || []), ...(doc?.decisions || [])]
  return all.find((it) => it && it.id === id) || null
}

/** Option list of an item, normalising a record into an array. */
export function itemOptions(item) {
  if (Array.isArray(item?.options)) return item.options
  if (item?.options && typeof item.options === 'object') return Object.values(item.options)
  return []
}

/**
 * Build the supervisor.briefingAction request for an answer. Everything identifying
 * (project, id, scope) comes from the loaded document object, never from the DOM.
 */
export function buildAnswerRequest({ doc, item, selected, optionLabel, optionAction, otherText }) {
  const other = selected === '__other__'
  const detail = other ? String(otherText ?? '').trim() : String(optionLabel ?? selected ?? '')
  const req = {
    project: doc.project,
    cmd: 'answer',
    ids: [item.id],
    detail,
    action: answerAction(selected, optionAction)
  }
  if (typeof item.scope === 'string' && item.scope.trim()) req.scope = item.scope
  return req
}

export function needsConfirm(action) {
  return action === 'close' || action === 'proceed'
}

export function describeAnswerConfirm(id, action, detail) {
  const secs = Math.round(CONFIRM_TTL_MS / 1000)
  const consequence =
    action === 'close' ? `${id} will be CLOSED in the tracker.` : `${id} will be recorded as approved to proceed.`
  return {
    button: `Confirm: ${action} ${id}`,
    message: `${consequence} Answer: "${detail}". Press again within ${secs} s to confirm.`
  }
}

/** Two-step gate: first press arms, second press with the same key inside the ttl confirms. */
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

/**
 * What a submit press does: 'confirm' (second press in time), 'ignore' (too soon after arming:
 * a double-click or key repeat, leave the form as it is) or 'arm' (show the confirm prompt).
 */
export function confirmStep(gate, key) {
  const pressed = gate.press(key)
  return pressed === 'confirmed' ? 'confirm' : pressed === 'too-soon' ? 'ignore' : 'arm'
}
