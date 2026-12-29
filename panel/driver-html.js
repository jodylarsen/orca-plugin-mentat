// Small HTML builders the sections of the Driver tab share (pure).
import { esc } from './mindmap.js'

export function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

/**
 * One button of the tab. `focus` is the name focus is given back to after a re-render; `data` become
 * `data-*` attributes (lower-case names only).
 */
export function driverButton({ action, label, focus, title = '', aria = '', pressed, expanded, disabled, data = {}, armed = false }) {
  const attrs = [
    ...Object.entries(data).map(([name, value]) => ` data-${name}="${esc(value)}"`),
    title ? ` title="${esc(title)}"` : '',
    aria ? ` aria-label="${esc(aria)}"` : '',
    pressed === undefined ? '' : ` aria-pressed="${pressed ? 'true' : 'false'}"`,
    expanded === undefined ? '' : ` aria-expanded="${expanded ? 'true' : 'false'}"`,
    disabled ? ' disabled' : ''
  ].join('')
  return `<button type="button" class="mm-btn${pressed ? ' active' : ''}${armed ? ' is-armed' : ''}" data-driver-action="${esc(action)}" data-driver-focus="${esc(focus)}"${attrs}>${esc(label)}</button>`
}

/** The question before something the driver does on the owner's word. Only one is open at a time. */
export function confirmHtml({ message, action, label, busy }) {
  return `
    <div class="avviso driver-note driver-confirm" role="group" aria-label="Confirm">
      <div>${esc(message)}</div>
      <div class="ins-actions">
        ${driverButton({ action, label, focus: 'confirm', disabled: busy, armed: true })}
        ${driverButton({ action: 'cancel-confirm', label: 'Cancel', focus: 'cancel-confirm', disabled: busy })}
      </div>
    </div>`
}

export function problemsHtml(title, problems) {
  if (!problems?.length) return ''
  return `<div class="avviso driver-note c-error" role="alert">${esc(title)}:<ul class="driver-list">${problems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul></div>`
}
