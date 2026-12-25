// Pure helpers shared by app.js / views.js / mindmap.js and the node:test suite.

export const TABS = ['supervisor', 'mindmap', 'tickets', 'briefings', 'coverage']
export const LAYOUT_MODES = ['auto', 'graph', 'outline']
export const ZOOM_MIN = 0.5
export const ZOOM_MAX = 1.5
export const ANSWER_ACTIONS = ['proceed', 'hold', 'close', 'custom']
export const REQUIRED_PROMPT_PLACEHOLDERS = ['{cycle}', '{completed_path}']

/** Return only the valid fields of a restored UI state object. */
export function sanitizeUiState(saved) {
  const out = {}
  if (!saved || typeof saved !== 'object') return out
  if (TABS.includes(saved.activeTab)) out.activeTab = saved.activeTab
  if (typeof saved.showActive === 'boolean') out.showActive = saved.showActive
  if (typeof saved.showRelationships === 'boolean') out.showRelationships = saved.showRelationships
  if (LAYOUT_MODES.includes(saved.layoutMode)) out.layoutMode = saved.layoutMode
  if (typeof saved.zoom === 'number' && Number.isFinite(saved.zoom)) {
    out.zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, saved.zoom))
  }
  if (Array.isArray(saved.expanded)) out.expanded = saved.expanded.filter((id) => typeof id === 'string').slice(0, 5000)
  return out
}

/** Which required placeholders are missing from a custom prompt. */
export function missingPromptPlaceholders(text) {
  // Same escaping rule as the worker (formatPromptTemplate): {{ and }} are literal braces, not placeholders.
  const masked = String(text ?? '').replaceAll('{{', '\x00').replaceAll('}}', '\x00')
  return REQUIRED_PROMPT_PLACEHOLDERS.filter((p) => !masked.includes(p))
}

export function promptHint(text) {
  const missing = missingPromptPlaceholders(text)
  return missing.length ? `Prompt must contain ${missing.join(' and ')}.` : ''
}

/** Note for a pasted prompt over the size budget. It can still be applied: the owner is the approver. */
export function promptSizeNote(text, maxChars) {
  const length = String(text ?? '').trim().length
  if (typeof maxChars !== 'number' || !Number.isFinite(maxChars) || length <= maxChars) return ''
  return `Prompt is ${length} characters; the size budget is ${maxChars}. You can still apply it.`
}

/**
 * Whether Apply may be pressed. A pasted prompt needs text and no problem. A stored version needs
 * to have been viewed: `viewed` holds the version and the sha256 the worker sent with its text,
 * and Apply sends that hash back so the approval is for exactly the text shown.
 */
export function canApplyPrompt({ custom, text, problem, version, viewed }) {
  if (!String(text ?? '').trim() || problem) return false
  if (custom) return true
  return Boolean(version) && viewed?.version === version && Boolean(viewed?.sha256)
}

/** The editor state to put back after a re-render: only while its version is still in the list. */
export function keepPromptEditor(prev, versions) {
  return prev && versions.includes(prev.version) ? prev : null
}

export function normalizeAnswerAction(action) {
  return ANSWER_ACTIONS.includes(action) ? action : 'custom'
}

/** Build the briefingAction input. `action` is only sent for `answer`; never inferred. */
export function buildBriefingRequest({ project, cmd, ids, detail, action, scope }) {
  const req = { project, cmd, ids, detail }
  if (cmd === 'answer') req.action = normalizeAnswerAction(action)
  if (typeof scope === 'string' && scope.trim()) req.scope = scope
  return req
}

/** Option list (array of strings/objects, or a record) as plain-text lines (escape before inserting into HTML). */
export function formatOptionLines(options) {
  const one = (o) => {
    if (o === null || o === undefined) return ''
    if (typeof o === 'string') return o
    if (typeof o === 'number' || typeof o === 'boolean') return String(o)
    if (typeof o === 'object') {
      const label = o.label ?? o.title ?? o.key
      if (label !== undefined) return o.key && o.key !== label ? `${label} (${o.key})` : String(label)
      return JSON.stringify(o)
    }
    return String(o)
  }
  if (Array.isArray(options)) return options.map(one).filter(Boolean)
  if (options && typeof options === 'object') {
    return Object.entries(options).map(([k, v]) => {
      const text = one(v)
      return text && text !== k ? `${k}: ${text}` : k
    })
  }
  return options ? [String(options)] : []
}

/**
 * Editor state to restore when a prompt version fails to load: what the editor shows now, unless
 * an earlier load is still running (the editor then shows a placeholder), in which case the last
 * state that finished loading.
 */
export function promptRestoreState({ pending, current, settled }) {
  return pending ? { ...settled } : { ...current }
}
