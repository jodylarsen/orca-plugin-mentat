// The Project Rules card of the Driver tab (pure): every gate command in full, and the approval that is
// bound to the hash of the file as it is shown here.
import { confirmHtml, driverButton, fmtWhen, plural, problemsHtml } from './driver-html.js'
import { esc } from './mindmap.js'

const SHA256_RE = /^[0-9a-f]{64}$/
const SHORT_HASH = 12
const SHORT_TIP = 7

/** The rules on screen may be approved: read, without problems, not approved yet, and with a hash to bind to. */
export function canApproveRules(gates) {
  return Boolean(gates?.found) && !gates.approved && !gates.problems?.length && SHA256_RE.test(String(gates.sha256))
}

/** "no lint gate", "no static check": one note per missing check. */
function missingText(kinds) {
  const notes = kinds.map((k) => (k === 'typecheck' || k === 'static-analysis' ? 'no static check' : `no ${k} gate`))
  return [...new Set(notes)].join(', ')
}

/** Whether the command can run here: `''` is runnable, any other text the reason; absent: not checked. */
function availabilityText(available) {
  if (available === undefined) return 'not checked'
  return available === '' ? 'can run' : `cannot run: ${available}`
}

function lastRunHtml(last) {
  if (!last) return ''
  const took = Number.isFinite(last.durationMs) ? ` · took ${(last.durationMs / 1000).toFixed(1)} s` : ''
  const note = last.note ? ` · ${last.note}` : ''
  const text = `${last.passed ? 'passed' : 'failed'} on ${String(last.tip).slice(0, SHORT_TIP)} · ${fmtWhen(last.at)}${took}${note}`
  return `<div><span class="ins-k">Last run:</span> ${esc(text)}</div>`
}

function gateHtml(g) {
  return `
    <li>
      <div><b>${esc(g.id)}</b> <span class="ins-k">${esc(g.kind)} · ${g.required ? 'required' : 'advisory'} · folder ${esc(g.cwd)} · stops after ${esc(plural(g.timeoutSeconds, 'second'))}</span></div>
      <code class="driver-command">${esc(g.command)}</code>
      <div><span class="ins-k">On this machine:</span> ${esc(availabilityText(g.available))}</div>
      ${lastRunHtml(g.last)}
    </li>`
}

/** Which repository the project's pull requests are looked up in. */
function pinText(p) {
  if (!p.repo && !p.host) return "the worktree's own remote"
  if (p.repo && p.host) return `${p.repo} on ${p.host} only`
  return p.repo ? `${p.repo} only` : `any repository on ${p.host}`
}

function projectHtml(p, criterionLabel) {
  const criteria = p.criteria ? p.criteria.map(criterionLabel).join(', ') || 'none' : 'the default'
  return `
    <div class="brief-draft driver-item">
      <div><b>${esc(p.project)}</b></div>
      <div><span class="ins-k">Base branch:</span> ${esc(p.base || 'taken from the repository')}</div>
      <div><span class="ins-k">Repository:</span> ${esc(pinText(p))}</div>
      <div><span class="ins-k">Finished when:</span> ${esc(criteria)}</div>
      ${p.files?.length ? `<div><span class="ins-k">Files it has to deliver:</span> ${p.files.map((f) => `<code>${esc(f)}</code>`).join(', ')}</div>` : ''}
      ${p.gatesWaived ? '<div class="ins-k">Its required gates are left out of "finished" on purpose: they are run and shown, and work can finish without them.</div>' : ''}
      ${p.gates.length ? `<ul class="driver-list">${p.gates.map(gateHtml).join('')}</ul>` : '<div class="ins-k">No quality gates.</div>'}
      ${p.missingKinds.length ? `<div class="ins-k">Note: ${esc(missingText(p.missingKinds))}</div>` : ''}
    </div>`
}

function approvalHtml(gates, ui) {
  const hash = `<code title="${esc(gates.sha256)}">${esc(String(gates.sha256).slice(0, SHORT_HASH))}</code>`
  if (gates.approved) return `<div><span class="pill c-done">Approved</span> ${hash}</div>`
  if (!canApproveRules(gates)) return ''
  const confirm =
    ui.confirm?.kind === 'approve'
      ? confirmHtml({
          message: 'The commands shown here will be run in the worktrees of that project\'s sessions. Approve them?',
          action: 'confirm',
          label: 'Approve and allow these commands',
          busy: ui.busy
        })
      : ''
  return `
    <div class="ins-actions">
      ${driverButton({ action: 'approve-rules', label: 'Approve these rules', focus: 'approve-rules', title: `Approve the file with the hash ${gates.sha256}`, disabled: ui.busy, data: { sha256: gates.sha256 } })}
      <span class="ins-k">Not approved yet. Hash ${hash}</span>
    </div>
    ${confirm}`
}

const projectsHtml = (projects, criterionLabel, none) =>
  projects.map((p) => projectHtml(p, criterionLabel)).join('') || `<div class="ins-k">${esc(none)}</div>`

/** The approved rules, shown when the file on disk says something else or when they have a problem of their own. */
function activeHtml({ active, activeProblems }, criterionLabel) {
  if (!active) return ''
  return `
    <div><b>Rules in force (approved)</b></div>
    ${problemsHtml('The approved rules leave out a criterion that others need. Work is judged as if it was listed. Approve a corrected file', activeProblems)}
    ${projectsHtml(active, criterionLabel, 'The approved rules list no projects.')}`
}

function bodyHtml(gates, ui, criterionLabel) {
  if (!gates.found) {
    return `
      ${activeHtml(gates, criterionLabel)}
      <div>There is no project rules file yet. It says, for each project, what finished means and which quality gates the driver may run. To use it, create the file at the path above.</div>
      ${problemsHtml('Problems', gates.problems)}`
  }
  return `
    ${problemsHtml('The file cannot be approved until these are fixed', gates.problems)}
    ${activeHtml(gates, criterionLabel)}
    ${gates.active ? '<div><b>Rules in the file, awaiting approval</b></div>' : ''}
    ${projectsHtml(gates.projects, criterionLabel, 'The file lists no projects.')}
    ${approvalHtml(gates, ui)}`
}

export function projectRulesHtml(gates, ui, criterionLabel) {
  return `
    <section class="card" aria-label="Project rules">
      <div class="card-title"><span>Project Rules</span></div>
      <div class="ins-k">File: <code>${esc(gates.file)}</code></div>
      ${bodyHtml(gates, ui, criterionLabel)}
    </section>`
}
