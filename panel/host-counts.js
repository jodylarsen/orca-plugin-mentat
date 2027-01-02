import { esc } from './mindmap.js'

/**
 * Per-host numbers for the header, next to the totals: working / waiting / idle / errors for each host.
 * Empty unless a paired host has agents. A host whose subagent counts could not be read is marked, since
 * its working number may be too low. Pure: a string from the snapshot's `summary.byHost`.
 */
export function hostCountsHtml(byHost, missingSubagentHosts = []) {
  if (!Array.isArray(byHost) || byHost.length === 0) return ''
  const missing = new Set(missingSubagentHosts ?? [])
  const chips = byHost.map((h) => {
    const unsure = missing.has(h.host)
    const title = `${h.host}: ${h.totalAgents} agents, ${h.working} working, ${h.waiting} waiting, ${h.idle} idle, ${h.errors} errors${unsure ? '; subagent counts incomplete' : ''}`
    return `<span class="tab-n${unsure ? ' c-waiting' : ''}" title="${esc(title)}">${esc(h.host)} <b>${esc(h.working)}${unsure ? '+' : ''}</b>/<b>${esc(h.waiting)}</b>/<b>${esc(h.idle)}</b>/<b>${esc(h.errors)}</b></span>`
  })
  return `<span class="tab-sep">|</span>${chips.join('<span class="tab-sep">·</span>')} <span class="tab-n" title="working / waiting / idle / errors">(w/wt/i/e)</span>`
}
