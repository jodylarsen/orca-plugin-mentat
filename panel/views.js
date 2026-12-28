import { launchCard } from './launch.js'
import { esc } from './mindmap.js'
import { ownerBriefingHtml } from './owner-briefing.js'
import { activePromptCardHtml, applyReviewHtml, currentViewHtml, proposalViewHtml } from './prompt-proposals.js'
import { promptPickerModel } from './logic.js'
import { stateLabel } from './state-diagram.js'

function fmtTime(ms) {
  if (!ms) return '—'
  try {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  } catch {
    // not an error: an unformattable time shows as a dash
    return '—'
  }
}

const TARGET_LABEL_MAX = 60
const shortLabel = (text) => (text.length > TARGET_LABEL_MAX ? `${text.slice(0, TARGET_LABEL_MAX - 1)}…` : text)

/**
 * The one picker for the session the wakes use: the supervisor home, then every project in the
 * order the worker sent (alphabetical), each with "its mentat worktree" and its connected sessions.
 * A pick that is no longer on offer (a closed session, a removed project) stays shown, marked.
 */
export function supervisorTargetSelectHtml(c) {
  const selected = typeof c.supervisorTarget === 'string' ? c.supervisorTarget : ''
  const option = (value, label, title) =>
    `<option value="${esc(value)}" title="${esc(title || label)}" ${value === selected ? 'selected' : ''}>${esc(shortLabel(label))}</option>`
  const projects = Array.isArray(c.supervisorTargets) ? c.supervisorTargets : []
  const offered = new Set([''])
  const groups = projects
    .map((p) => {
      const rows = []
      if (p.canHostMentat) {
        offered.add(`project:${p.id}`)
        rows.push(option(`project:${p.id}`, `${p.name}: its "mentat" worktree`, `A session in the "mentat" worktree of ${p.name}; Mentat creates the worktree and the session when they are missing`))
      }
      for (const s of p.sessions || []) {
        offered.add(`session:${s.handle}`)
        rows.push(option(`session:${s.handle}`, s.label, `${s.label} — ${s.handle}`))
      }
      return rows.length ? `<optgroup label="${esc(p.name)}">${rows.join('')}</optgroup>` : ''
    })
    .join('')
  const missing = offered.has(selected)
    ? ''
    : option(selected, selected.startsWith('session:') ? `${selected.slice(8)} (not connected)` : `${selected.replace(/^project:/, '')} (not found)`)
  return `<select id="supervisor-target-select" class="theme-select proj-select" aria-label="Session the Mentat wakes use" title="Session the Mentat wakes use">${missing}${option('', 'Supervisor home (default)', 'A session in the supervisor home repository')}${groups}</select>`
}

/** `promptUi`: the opened proposal (`view`), current.txt review (`currentView`), prompt picker state (`selected`, `viewed`, `apply`, see promptPickerModel) and armed two-step action (`armedKey`), kept by app.js. */
export function renderSupervisorView(container, snap, promptUi = {}) {
  const c = snap.clock
  // The picker, the hint and whether Apply is on all come from this one model (see promptPickerModel).
  const promptModel = promptPickerModel(c, promptUi)

  const supNode = snap.nodes?.['supervisor:main']
  const canOpenSup = Boolean(supNode && (supNode.terminalHandle || supNode.workspaceId))

  const clockRunning = Boolean(c.builtInClockRunning)
  const clockIconSvg = !clockRunning
    ? '<svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><polygon points="2,1 9,5 2,9" fill="currentColor"/></svg>'
    : '<svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><rect x="1.5" y="1" width="2.5" height="8" fill="currentColor"/><rect x="6" y="1" width="2.5" height="8" fill="currentColor"/></svg>'
  const clockBtnHtml = `<button type="button" class="mm-pause-btn ${!clockRunning ? 'is-paused' : ''}" data-supervisor-clock="true" title="${clockRunning ? 'Pause Mentat clock' : 'Start Mentat clock'}">${clockIconSvg}</button>`

  const openSupHtml = canOpenSup
    ? ` <button type="button" class="ins-link" data-open-node="supervisor:main" title="Switch to the supervisor session's tab">open</button>`
    : ''

  const stateErrorHtml = c.stateError
    ? `<div class="avviso c-error" role="alert">Clock state files are unreadable: ${esc(c.stateError)}. Check and wake counts and precheck results may be wrong until this is fixed.</div>`
    : ''

  container.innerHTML = `
    ${stateErrorHtml}
    <div class="grid-2">
      <section class="card">
        <div class="card-title">
          <span>Mentat Clock &amp; Precheck</span>
          ${clockBtnHtml}
        </div>
        <div class="ins-kv">
          <span class="ins-k">Session</span>
          <span class="ins-v target-row">${supervisorTargetSelectHtml(c)}${openSupHtml}</span>
          <span class="ins-k">Check</span><span class="ins-v">${c.requested}</span>
          <span class="ins-k">Terminal</span><span class="ins-v">${c.terminalConnected ? 'connected' : 'offline'}${c.terminalWritable ? ', writable' : ''}, state=${esc(stateLabel(snap.sessionStateMachine, c.supervisorAgentState))}</span>
          <span class="ins-k">Self-review</span><span class="ins-v">${selfReviewHtml(c)}</span>
          <span class="ins-k">Last wake</span><span class="ins-v">${fmtTime(c.lastWakeAt)} — ${esc(c.lastWakeMessage)}</span>
        </div>
        <div class="ins-actions">
          <button type="button" class="mm-btn" data-wake="auto" title="Run one Mentat wake now: it sends a /compact, a self-review or the next check, whichever is due" ${c.checkRunning || (c.activeSupervisors && c.activeSupervisors.length > 0) ? 'disabled' : ''}>${c.checkRunning || (c.activeSupervisors && c.activeSupervisors.length > 0) ? '<span class="mm-spinner" aria-label="Running"></span>' : 'Wake now'}</button>
          <button type="button" class="mm-btn" data-wake="self-review" title="Send a self-review now; it does not count as a wake">Self-Review</button>
          <button type="button" class="mm-btn" data-action="refresh-op">Refresh Issues</button>
        </div>
      </section>

      ${activePromptCardHtml(c, promptModel, promptUi)}
    </div>

    ${applyReviewHtml(promptModel)}
    ${currentViewHtml(c, promptUi)}
    ${proposalViewHtml(c, promptUi)}

    <section class="card">
      <div class="card-title"><span>Latest Mentat Self-Review Log</span></div>
      <div class="pre-box pre-box--full">${esc(snap.latestReview)}</div>
    </section>
  `
  container.prepend(launchCard())
}

/** `briefingUi`: the owner briefing card's state (the briefing picked, what is busy), kept by owner-briefing-actions.js. */
export function renderBriefingsView(container, snap, briefingUi = {}) {
  const hs = snap.hourlySummary || {
    lastHour: { activeAgents: 0, completedAgents: 0, messageCount: 0, ledgerEvents: 0, highlights: [] },
    nextHour: { inFlightCount: 0, eligibleBriefings: 0, pendingDecisions: 0, activeBlockers: 0, uncoveredProjects: [], highlights: [] }
  }
  const lh = hs.lastHour
  const nh = hs.nextHour

  const rows = (snap.briefings || [])
    .filter((b) => b.pendingDrafts.length > 0 || b.activeBlockers.length > 0 || b.unreportedAudits.length > 0 || b.error || !b.eligible)
  const restCount = (snap.briefings || []).length - rows.length

  const cardsHtml = rows
    .map((b) => {
      const draftsHtml = b.pendingDrafts
        .map(
          (d) => `
          <div class="brief-draft">
            <div><b>[${esc(d.id)}]</b> ${esc(d.question)}</div>
            <div class="ins-k">Tasks: ${esc(Array.isArray(d.tasks) ? d.tasks.join(', ') : d.tasks)} · Recommendation: <b>${esc(d.recommendation)}</b></div>
          </div>`
        )
        .join('')

      return `
        <section class="card">
          <div class="card-title">
            <span>${esc(b.project)} ${b.hasPlan ? '' : '(no plan)'}</span>
            <span class="pill ${b.activeBlockers.length ? 'c-waiting' : b.eligible ? 'c-done' : 'c-unknown'}">
              ${b.eligible ? 'eligible' : `cooldown until ${fmtTime(b.cooldownUntil)}`}
            </span>
          </div>
          ${b.error ? `<div class="avviso">${esc(b.error)}</div>` : ''}
          ${b.activeBlockers.length ? `<div class="c-waiting">Active blockers: <b>${esc(b.activeBlockers.join(', '))}</b></div>` : ''}
          ${b.unreportedAudits.length ? `<div class="c-working">Unreported audits: <b>${esc(b.unreportedAudits.join(', '))}</b></div>` : ''}
          ${draftsHtml || '<div class="ins-k">No pending decision drafts.</div>'}
          <form class="ins-form brief-form" data-brief-project="${esc(b.project)}">
            <div class="ins-actions">
              <select name="cmd" class="theme-select">
                <option value="sent">Record Sent</option>
                <option value="answer">Record Answer</option>
                <option value="block">Log Blocker (+ Evaluator)</option>
                <option value="reported">Mark Audit Reported</option>
              </select>
              <input type="text" name="ids" class="ins-input" placeholder="ID(s), e.g. ${esc(b.pendingDrafts[0]?.id || 'INC-1')}" value="${esc(b.pendingDrafts.map((d) => d.id).join(','))}" required />
            </div>
            <span class="brief-action" hidden>
              <select name="action" class="theme-select" aria-label="Outcome of this answer">
                <option value="custom" selected>Other / note only</option>
                <option value="proceed">Proceed</option>
                <option value="hold">Keep on hold</option>
                <option value="close">Close the ticket(s)</option>
              </select>
            </span>
            <input type="text" name="detail" class="ins-input" placeholder="Evidence / decision / batch summary…" required />
            <button type="submit" class="mm-btn">Record in Ledger</button>
            <div class="confirm-msg" role="status" aria-live="polite"></div>
          </form>
        </section>
      `
    })
    .join('')

  container.innerHTML = `
    ${ownerBriefingHtml(snap.ownerBriefing, briefingUi)}
    <div class="grid-2">
      <section class="card">
        <div class="card-title">
          <span>Last Hour · Work Occurred</span>
          <span class="pill c-done">${lh.completedAgents} finished · ${lh.messageCount} messages</span>
        </div>
        <div class="ins-kv">
          <span class="ins-k">Agents</span><span class="ins-v">${lh.completedAgents} completed · ${lh.activeAgents} active in last 60 minutes</span>
          <span class="ins-k">Activity</span><span class="ins-v">${lh.messageCount} orchestration messages · ${lh.ledgerEvents} ledger events</span>
        </div>
        <div class="pre-box">${lh.highlights.length ? lh.highlights.map(esc).join('\n') : 'No recent handoffs or ledger events in the last hour.'}</div>
      </section>

      <section class="card">
        <div class="card-title">
          <span>Next Hour · Planned Work</span>
          <span class="pill ${nh.activeBlockers ? 'c-waiting' : 'c-working'}">${nh.inFlightCount} in-flight · ${nh.eligibleBriefings} ready</span>
        </div>
        <div class="ins-kv">
          <span class="ins-k">Queue</span><span class="ins-v">${nh.pendingDecisions} pending decision(s) · ${nh.activeBlockers} blocker(s)</span>
          <span class="ins-k">Uncovered</span><span class="ins-v">${nh.uncoveredProjects.length ? esc(nh.uncoveredProjects.join(', ')) : 'all active projects covered'}</span>
        </div>
        <div class="pre-box">${nh.highlights.length ? nh.highlights.map(esc).join('\n') : 'No queued briefings or in-flight tasks.'}</div>
      </section>
    </div>
    <div class="grid-2">${cardsHtml || '<p class="ins-k">All projects clear.</p>'}</div>
    ${restCount > 0 ? `<p class="ins-k">+ ${restCount} other projects with no pending drafts, blockers, or active cooldowns.</p>` : ''}
  `
}

export function renderCoverageView(container, snap) {
  const pc = snap.planCoverage || {}
  const unmappedEntries = Object.entries(pc.unmappedByScope || {}).filter(([, ids]) => ids.length > 0)

  const covRows = (snap.coverage || [])
    .map(
      (r) => `
      <tr class="${r.excluded ? 'row-excluded' : ''}">
        <td><b>${esc(r.project)}</b>${r.excluded ? ' <span class="mm-badge">excluded</span>' : ''}${r.duplicate ? ' <span class="mm-badge c-waiting">dup</span>' : ''}</td>
        <td>${esc(r.hosts.join(', '))}</td>
        <td><span class="mm-state-pill c-${r.status === 'working' ? 'working' : r.status === 'likely approval wait' ? 'waiting' : 'idle'}">${esc(r.status)}</span></td>
        <td>${r.working}</td>
        <td>${r.waiting}</td>
        <td>${r.idle}</td>
      </tr>`
    )
    .join('')

  container.innerHTML = `
    <div class="grid-2">
      <section class="card">
        <div class="card-title"><span>Issue Plan Coverage</span></div>
        <div class="ins-kv">
          <span class="ins-k">Mapped</span><span class="ins-v">${pc.mappedOpenProject ?? 0} of ${pc.totalOpenProject ?? 0}</span>
          <span class="ins-k">Awaiting Plans</span><span class="ins-v">${pc.awaitingPlans?.length ? esc(pc.awaitingPlans.join(', ')) : 'none'}</span>
          <span class="ins-k">Unmapped Agents</span><span class="ins-v">${snap.unmappedAgents?.length || 0} (folder ignored: ${snap.ignoredFolderAgents || 0})</span>
        </div>
        ${
          unmappedEntries.length
            ? `<div class="pre-box">${unmappedEntries.map(([scope, ids]) => `${esc(scope)}: ${esc(ids.join(', '))}`).join('\n')}</div>`
            : '<div class="ins-k">All issue IDs mapped.</div>'
        }
      </section>

      <section class="card">
        <div class="card-title"><span>Recent Orchestration Messages (${snap.messages?.length || 0})</span></div>
        <div class="pre-box">${(snap.messages || []).slice(0, 12).map((m) => `[${esc(m.type)}] ${esc(m.subject)}`).join('\n') || 'No messages.'}</div>
      </section>
    </div>

      <section class="card">
        <div class="card-title"><span>Multi-Host Project Coverage (${snap.hosts.map(esc).join(', ')})</span></div>
        <table class="tbl">
          <thead><tr><th>Project</th><th>Hosts</th><th>Status</th><th>Working</th><th>Waiting</th><th>Idle</th></tr></thead>
          <tbody>${covRows}</tbody>
        </table>
      </section>
    `
  }

export function renderTicketsView(container, snap) {
  const tickets = snap.tickets || []
  const byProject = new Map()
  for (const t of tickets) {
    const key = t.project || 'unassigned'
    if (!byProject.has(key)) byProject.set(key, [])
    byProject.get(key).push(t)
  }

  const projectGroups = Array.from(byProject.entries()).sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))

  const sectionsHtml = projectGroups
    .map(([proj, items]) => {
      const heldCount = items.filter((i) => /hold|block/i.test(i.status)).length
      const rows = items
        .map((t) => {
          const stLower = String(t.status || '').toLowerCase()
          const stClass = /hold|block/.test(stLower)
            ? 'c-waiting'
            : /progress|scheduled|active|working/.test(stLower)
              ? 'c-working'
              : 'c-done'
          const idHtml = t.url
            ? `<button type="button" class="ins-link" data-open-url="${esc(t.url)}">${esc(t.id)}</button>`
            : `<b>${esc(t.id)}</b>`
          const srcTag = t.source && t.source !== 'openproject' && t.source !== 'other' ? ` <span class="mm-badge">${esc(t.source)}</span>` : ''
          return `
            <tr>
              <td>${idHtml}${srcTag}</td>
              <td><span class="mm-state-pill ${stClass}">${esc(t.status)}</span></td>
              <td>${esc(t.title)}</td>
              <td class="ins-k">${esc(t.owner)}</td>
            </tr>`
        })
        .join('')
      return `
        <details class="card" open>
          <summary class="card-title" style="cursor:pointer">
            <span>${esc(proj)}</span>
            <span class="pill ${heldCount > 0 ? 'c-waiting' : 'c-working'}">${items.length} total${heldCount > 0 ? ` · ${heldCount} on hold` : ''}</span>
          </summary>
          <table class="tbl" style="margin-top:8px">
            <thead><tr><th>ID</th><th>Status</th><th>Title</th><th>Owner</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </details>`
    })
    .join('')

  container.innerHTML =
    sectionsHtml ||
    '<section class="card"><div class="card-title"><span>Tickets</span></div><p class="ins-k">No tickets indexed yet. Connect Jira/Linear in Orca or click Refresh Issues.</p></section>'
}

/** The clock card's self-review row: wakes left until the next one and the editable interval. */
export function selfReviewHtml(c) {
  const every = Number.isInteger(c.selfReviewEveryWakes) ? c.selfReviewEveryWakes : 50
  const left = Number.isInteger(c.wakesUntilSelfReview) ? c.wakesUntilSelfReview : every
  const due =
    left > 0 ? `in ${left} wake${left === 1 ? '' : 's'}` : c.selfReviewWaitsForCheck ? 'due once the next check completes' : 'due now'
  const compact = c.compactPending ? '; /compact owed on the next idle wake' : ''
  return `${esc(due)}${esc(compact)} · every <input id="self-review-every" type="number" min="1" max="10000" step="1" value="${esc(String(every))}" class="theme-input num-input" aria-label="Self-review every N wakes"> wakes <button type="button" class="mm-btn" data-action="save-self-review-every">Save</button>`
}
