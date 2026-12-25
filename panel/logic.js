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

export const CUSTOM_PROMPT_VERSION = '__custom__'

/**
 * Everything the prompt editor shows, derived from the snapshot's clock and one piece of state.
 * `editor` is null (nothing picked: the active prompt is shown), `{ version, loading: true }`,
 * `{ version, text, sha256, approvedDiff?, approvedDiffTruncated? }` for a stored version the
 * worker sent (the hash is of exactly that text), or `{ version: '__custom__', custom: true, text }`.
 *
 * The view is rendered from this model on every render, so the hash that Apply sends (`sha256`)
 * always belongs to the text in the editor (`text`): there is no separate "viewed" flag that
 * could outlive what is on screen.
 */
export function promptEditorModel(clock, editor) {
  const versions = Array.isArray(clock?.promptVersions) ? clock.promptVersions : []
  const usesEditor = Boolean(
    editor && (editor.custom ? editor.version === CUSTOM_PROMPT_VERSION : versions.some((v) => v.name === editor.version))
  )
  if (!usesEditor) {
    const active = versions.find((v) => v.label === clock?.activePromptVersion)
    return {
      usesEditor,
      selected: active ? active.name : '',
      text: clock?.activePromptText || '',
      readOnly: true,
      custom: false,
      sha256: '',
      canApply: false,
      canView: Boolean(active),
      versionDiff: null,
      hint: active ? 'Press View to load the selected version as it is on disk. Apply approves the text you are shown.' : ''
    }
  }
  if (editor.custom) {
    const text = String(editor.text ?? '')
    const problem = promptHint(text)
    return {
      usesEditor,
      selected: CUSTOM_PROMPT_VERSION,
      text,
      readOnly: false,
      custom: true,
      sha256: '',
      canApply: Boolean(text.trim()) && !problem,
      canView: false,
      versionDiff: null,
      hint: problem || promptSizeNote(text, clock?.promptMaxChars)
    }
  }
  if (editor.loading) {
    return {
      usesEditor,
      selected: editor.version,
      text: 'Loading…',
      readOnly: true,
      custom: false,
      sha256: '',
      canApply: false,
      canView: false,
      versionDiff: null,
      hint: ''
    }
  }
  const text = String(editor.text ?? '')
  const sha256 = typeof editor.sha256 === 'string' ? editor.sha256 : ''
  const versionDiff = Array.isArray(editor.approvedDiff)
    ? { version: editor.version, diff: editor.approvedDiff, truncated: Boolean(editor.approvedDiffTruncated) }
    : null
  return {
    usesEditor,
    selected: editor.version,
    text,
    readOnly: true,
    custom: false,
    sha256,
    canApply: Boolean(sha256) && Boolean(text.trim()),
    canView: true,
    versionDiff,
    hint: versionDiff
      ? 'This file was changed after it was approved. The editor shows what the file has now; the changes are listed below. Apply approves the text shown.'
      : 'This is the file as it is on disk. Apply approves exactly this text.'
  }
}

/**
 * What Apply sends, or null when it must not send. `shown` is what is on screen now (the
 * picker's value and the editor's text): it must be exactly the model's, so a hash is never sent
 * for text the owner is not looking at.
 */
export function promptApplyRequest(model, shown) {
  if (!model?.canApply || shown?.version !== model.selected || shown?.text !== model.text) return null
  return model.custom ? { version: model.selected, text: model.text } : { version: model.selected, sha256: model.sha256 }
}

/**
 * Whether a `supervisor.promptText` reply may be put into the editor: only the latest load, for
 * the version still being loaded, while the Supervisor tab is the one on screen.
 */
export function promptReplyAccepted({ seq, currentSeq, activeTab, editor, version }) {
  return seq === currentSeq && activeTab === 'supervisor' && Boolean(editor?.loading) && editor.version === version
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
