// Pure helpers for the ask-policy sections of the .mentat editor (no DOM access).
// Every dynamic value goes through `esc`: the .mentat file is untrusted.

/**
 * "Possibly answered already" section: earlier owner answers to other items
 * that name the same PR or ticket as a pending decision.
 * @param {Array<{ id: string, answeredProject?: string, answeredId?: string, at?: number, sharedRef?: string, detail?: string }> | undefined} items
 * @param {(value: unknown) => string} esc
 * @returns {string}
 */
export function priorAnswersHtml(items, esc) {
  if (!Array.isArray(items) || items.length === 0) return ''
  const rows = items
    .map((p) => {
      const when = Number(p.at) > 0 ? new Date(Number(p.at)).toLocaleString() : 'unknown time'
      return (
        `<li class="ed-recap-item"><span class="ed-recap-icon">↺</span><span>` +
        `<b>${esc(p.id)}</b> names ${esc(p.sharedRef)}, like ${esc(p.answeredProject)}/${esc(p.answeredId)} ` +
        `<span class="ed-muted">(answered ${esc(when)})</span>${p.detail ? `: ${esc(p.detail)}` : ''}</span></li>`
      )
    })
    .join('')
  return `
    <section class="ed-card ed-prior-answers">
      <div class="ed-card-head"><span class="ed-q">Possibly answered already (${items.length})</span></div>
      <p class="ed-muted">The supervisor checks these earlier answers before asking you again.</p>
      <ul class="ed-recap-list">${rows}</ul>
    </section>
  `
}

/**
 * "Standing defaults" section: the owner-written defaults Mentat accepted,
 * those it refused, and a read error, if any.
 * @param {{ path?: string, defaults?: Array<{ id: string, rule: string, since?: string, source?: string }>, refused?: Array<{ id: string, reason: string }>, error?: string } | undefined} sd
 * @param {(value: unknown) => string} esc
 * @returns {string}
 */
export function standingDefaultsHtml(sd, esc) {
  if (!sd || typeof sd !== 'object') return ''
  const defaults = Array.isArray(sd.defaults) ? sd.defaults : []
  const refused = Array.isArray(sd.refused) ? sd.refused : []
  const where = sd.path ? `<code>${esc(sd.path)}</code>` : 'the defaults file'
  const accepted = defaults
    .map((d) => {
      const meta = [d.since, d.source].filter(Boolean).map((v) => esc(v)).join(' · ')
      return `<li class="ed-recap-item"><span class="ed-recap-icon">•</span><span><b>${esc(d.id)}</b>: ${esc(d.rule)}${meta ? ` <span class="ed-muted">(${meta})</span>` : ''}</span></li>`
    })
    .join('')
  const refusedRows = refused
    .map((r) => `<li class="ed-recap-item"><span class="ed-recap-icon">✕</span><span><b>${esc(r.id)}</b>: ${esc(r.reason)}</span></li>`)
    .join('')
  const body =
    (accepted ? `<ul class="ed-recap-list">${accepted}</ul>` : `<p class="ed-muted">None yet. Add routine choices you always answer the same way to ${where}.</p>`) +
    (refusedRows ? `<div class="ed-recap-label">Refused (they would grant reserved authority or are malformed)</div><ul class="ed-recap-list">${refusedRows}</ul>` : '') +
    (sd.error ? `<p class="ed-muted">Could not read the defaults: ${esc(sd.error)}</p>` : '')
  return `
    <section class="ed-card ed-standing-defaults">
      <details${refusedRows || sd.error ? ' open' : ''}>
        <summary class="ed-q">Standing defaults (${defaults.length})</summary>
        <p class="ed-muted">The supervisor settles routine choices these describe without asking. They never grant merges, deploys, spending, credentials, permissions or deletion. Edit ${where} to change them.</p>
        ${body}
      </details>
    </section>
  `
}
