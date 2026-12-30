// The Settings tab: every setting of the plugin, in the groups of src/setting-groups.ts. Pure: builds an HTML
// string from the worker's `settings.view` answer and the controller's state (settings-tab-actions.js). The
// text of a setting comes from the manifest and its value from the owner's settings, so all of it is escaped.
import { esc } from './mindmap.js'

/** What a row shows when the owner has changed nothing: the stored value, else the default. */
export const currentOf = (row) => (row.value === null || row.value === undefined ? row.default : row.value)

/** What a row shows now: the owner's edit when there is one. */
export const shownOf = (ui, row) => (Object.hasOwn(ui.drafts, row.key) ? ui.drafts[row.key] : currentOf(row))

/** An edit counts when it differs from what is shown. For a stored value that breaks the rules the form shows the default, and saving that default is the repair, so any edit counts. */
export const isDirty = (ui, row) => Object.hasOwn(ui.drafts, row.key) && (!row.valid || String(ui.drafts[row.key]) !== String(currentOf(row)))

/** The value to send for an edit, or why it cannot be sent. The worker judges it again by the manifest and the setting's own rules. */
export function parseDraft(row, draft) {
  if (row.type === 'boolean') return typeof draft === 'boolean' ? { ok: true, value: draft } : { ok: false, error: 'Choose on or off.' }
  if (row.type === 'integer') {
    const text = String(draft).trim()
    const value = Number(text)
    if (text === '' || !Number.isInteger(value)) return { ok: false, error: 'Enter a whole number.' }
    return { ok: true, value }
  }
  return { ok: true, value: String(draft) }
}

function control(ui, row, disabled) {
  const key = esc(row.key)
  const off = disabled ? ' disabled' : ''
  const value = shownOf(ui, row)
  const kind = row.control.kind
  const base = `id="setting-${key}" data-setting-field="${key}"${off}`
  if (kind === 'toggle') return `<label class="review-row"><input type="checkbox" ${base}${value === true ? ' checked' : ''}> <span data-setting-part="toggle-label">${value === true ? 'On' : 'Off'}</span></label>`
  if (kind === 'select') {
    const options = row.control.options.map((o) => `<option value="${esc(o)}"${String(value) === o ? ' selected' : ''}>${esc(o)}</option>`)
    if (!row.control.options.includes(String(value))) options.unshift(`<option value="${esc(value)}" selected>${esc(value)}</option>`)
    return `<select ${base}>${options.join('')}</select>`
  }
  if (kind === 'number') {
    const limits = `${row.minimum !== undefined ? ` min="${esc(row.minimum)}"` : ''}${row.maximum !== undefined ? ` max="${esc(row.maximum)}"` : ''}`
    return `<input type="number" step="1" ${base}${limits} value="${esc(value)}">`
  }
  const length = row.maxLength !== undefined ? ` maxlength="${esc(row.maxLength)}"` : ''
  const hint = kind === 'time' ? ' placeholder="HH:MM"' : ''
  return `<input type="text" spellcheck="false" ${base}${length}${hint} value="${esc(value)}">`
}

function row(ui, r) {
  const key = esc(r.key)
  const busy = Boolean(ui.busy)
  if (r.control.kind === 'managed') {
    return `
      <div class="setting-row" data-setting="${key}">
        <div class="setting-head"><b>${esc(r.title)}</b> <span class="ins-k">${key}</span></div>
        <div class="ins-k setting-desc">${esc(r.description)}</div>
        <div class="ins-k">Now: <span class="agent-plugin-path">${esc(currentOf(r) === '' ? '(none)' : currentOf(r))}</span>. Mentat sets this; change it in ${esc(r.control.where)}.</div>
      </div>`
  }
  const dirty = isDirty(ui, r)
  const armed = ui.armed === r.key
  const saveLabel = ui.busy === r.key ? '<span class="mm-spinner" aria-hidden="true"></span> Saving' : armed ? 'Press again to save' : 'Save'
  return `
      <div class="setting-row" data-setting="${key}">
        <div class="setting-head"><label for="setting-${key}"><b>${esc(r.title)}</b></label> <span class="ins-k">${key}</span>${r.isStored ? '' : ' <span class="ins-k">default</span>'}</div>
        <div class="ins-k setting-desc">${esc(r.description)}</div>
        ${r.valid ? '' : '<div class="ins-k c-error">The stored value breaks this setting\'s rules, so Mentat uses the default. Save a valid value to fix it.</div>'}
        <div class="setting-control">
          ${control(ui, r, busy)}
          <button type="button" class="mm-btn${armed ? ' is-armed' : ''}" data-setting-action="save" data-key="${key}"${dirty && !busy ? '' : ' disabled'}>${saveLabel}</button>
          <button type="button" class="mm-btn" data-setting-action="discard" data-key="${key}"${dirty && !busy ? '' : ' disabled'}>Discard</button>
        </div>
        ${armed && r.guard ? `<div class="ins-k c-waiting" data-setting-part="guard">${esc(r.guard)} Press Save again to confirm.</div>` : ''}
      </div>`
}

function group(ui, g) {
  return `
    <div class="card settings-group" data-settings-group="${esc(g.id)}">
      <div class="card-title"><span>${esc(g.title)}</span></div>
      <div class="ins-k">${esc(g.about)}</div>
      ${g.rows.map((r) => row(ui, r)).join('')}
    </div>`
}

/** The tab. `ui`: `view` (the answer of settings.view, or null), `loadError`, `drafts` (key to edited value), `armed` (the key whose Save waits for its second press) and `busy` (the key being saved). */
export function settingsTabHtml(ui) {
  if (ui.loadError) return `<div class="card"><div class="card-title">Settings</div><div class="ins-k c-error">${esc(ui.loadError)}</div></div>`
  if (!ui.view) return '<div class="card"><div class="card-title">Settings</div><div class="ins-k">Loading.</div></div>'
  const problems = ui.view.problems.length
    ? `<div class="card"><div class="card-title">Stored values that are not valid</div>${ui.view.problems.map((p) => `<div class="ins-k c-error">${esc(p)}</div>`).join('')}</div>`
    : ''
  return `<div class="settings-tab">${problems}${ui.view.groups.map((g) => group(ui, g)).join('')}</div>`
}
