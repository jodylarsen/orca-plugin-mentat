// Pure helpers for showing reconciliation state in the .mentat editor (no DOM access).

const RESOLVED_BY_LABEL = {
  answer: 'answered in ledger',
  sent: 'sent for decision',
  'ticket-status': 'ticket status changed',
  'no-longer-reported': 'no longer reported'
}

/**
 * Banner to show after a reconcile request, or null when the document is reconciled.
 * @param {{ ok?: boolean, reason?: string } | null | undefined} result
 * @param {unknown} error
 * @returns {{ kind: 'error', text: string } | null}
 */
export function reconcileBanner(result, error) {
  if (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return { kind: 'error', text: `Not reconciled: ${msg}` }
  }
  if (result?.ok === true) return null
  if (result?.ok === false) return { kind: 'error', text: `Not reconciled: ${result.reason || 'unknown error'}` }
  return { kind: 'error', text: 'Not reconciled: no response from the Mentat worker' }
}

/**
 * Collapsed "Resolved since last briefing" section.
 * @param {Array<{ id: string, itemKind?: string, resolvedBy?: string, at?: number, detail?: string }>} items
 * @param {(value: unknown) => string} esc
 * @returns {string}
 */
export function resolvedSinceHtml(items, esc) {
  if (!Array.isArray(items) || items.length === 0) return ''
  const rows = items
    .map((r) => {
      const when = Number(r.at) > 0 ? new Date(Number(r.at)).toLocaleString() : 'unknown time'
      const how = RESOLVED_BY_LABEL[r.resolvedBy] || r.resolvedBy || 'resolved'
      return (
        `<li class="ed-recap-item"><span class="ed-recap-icon">✓</span><span>` +
        `<b>${esc(r.id)}</b> <span class="ed-muted">(${esc(r.itemKind || 'item')} · ${esc(how)} · ${esc(when)})</span>` +
        `${r.detail ? ` — ${esc(r.detail)}` : ''}</span></li>`
      )
    })
    .join('')
  return `
    <section class="ed-card ed-resolved-since">
      <details>
        <summary class="ed-muted">Resolved since last briefing (${items.length})</summary>
        <ul class="ed-recap-list">${rows}</ul>
      </details>
    </section>
  `
}
