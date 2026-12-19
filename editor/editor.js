import { reconcileBanner, resolvedSinceHtml } from './reconcile-view.js'
import { reportError } from './report-error.js'

const api = globalThis.orca
const $ = (id) => document.getElementById(id)

function esc(val) {
  return String(val ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

let docPayload = null
const resolvedThisSession = new Map() // id -> { detail, title }
let sessionOrderProject = null
let sessionBlockerOrder = []

let reconcileSeq = 0

function setReconcileBanner(banner) {
  const el = $('ed-reconcile')
  el.hidden = !banner
  el.textContent = banner ? banner.text : ''
  el.classList.toggle('pending', banner?.kind === 'pending')
}

/** Show the document, then replace it with the ledger-reconciled briefing (or flag why not). */
async function renderReconciled(parsed) {
  const seq = ++reconcileSeq
  render(parsed)
  setReconcileBanner({ kind: 'pending', text: 'Reconciling with the ledger… showing the last saved briefing.' })
  let result = null
  let error = null
  try {
    result = await api.plugin.request('supervisor.reconcileBriefing', { project: parsed.project, payload: parsed })
  } catch (err) {
    reportError('editor:reconcile', err)
    error = err
  }
  if (seq !== reconcileSeq) return
  const banner = reconcileBanner(result, error)
  if (!banner && result?.data) render(result.data)
  setReconcileBanner(banner)
}

function showToast(msg, ok = true) {
  const el = $('ed-toast')
  el.textContent = msg
  el.classList.toggle('ok', ok)
  el.hidden = false
}

function findGlossaryForText(text, descriptions) {
  if (!text || !descriptions) return []
  const matches = []
  const seen = new Set()
  for (const [key, desc] of Object.entries(descriptions)) {
    if (seen.has(key)) continue
    const opNum = key.match(/^OP(\d+)$/i)?.[1]
    const found =
      text.includes(key) ||
      (opNum && new RegExp(`\\b(?:OP|WP)?[ #:-]*${opNum}\\b|/${opNum}\\b`, 'i').test(text))
    if (found) {
      seen.add(key)
      matches.push(`${key}: ${desc}`)
    }
  }
  return matches
}

function highlightRefs(text, descriptions) {
  const raw = String(text ?? '')
  const tokenRe =
    /https?:\/\/[^\s<>)"']+|(?:~\/|\/home\/)[a-zA-Z0-9_./-]+|\b[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+\.[a-zA-Z0-9]{1,8}\b|\b(?:OP|WP)[ #:-]*\d+(?:\/\d+)*\b|\bPR[ #:-]*\d+\b|\b(?:G\d+|B\d+|T\d+|[A-Z]{2,}-[A-Z0-9-]+)\b|#\d+\b|§\s*\d+|\b[0-9a-f]{7,12}\b|\b(?:Omni|strix|nongpu|tier1|tier2|tier3|etcd|PXE|PBS|CRDB|ET|VM|QA|UI|DB|WIP|CI|NO-GO)\b/gi
  let out = ''
  let last = 0
  for (const m of raw.matchAll(tokenRe)) {
    const idx = m.index ?? 0
    const token = m[0]
    out += esc(raw.slice(last, idx))

    if (/^https?:\/\//i.test(token)) {
      out += `<a href="#" class="ed-link" data-open-target="${esc(token)}">${esc(token)}</a>`
      last = idx + token.length
      continue
    }

    if (/^(?:~\/|\/home\/)/.test(token) || /\.[a-zA-Z0-9]{1,8}$/.test(token)) {
      out += `<a href="#" class="ed-link" data-open-target="${esc(token)}">${esc(token)}</a>`
      last = idx + token.length
      continue
    }

    if (!descriptions || Object.keys(descriptions).length === 0) {
      out += esc(token)
      last = idx + token.length
      continue
    }
    // Resolve token (or slash-separated OP448/449)
    let desc = descriptions[token] || descriptions[token.toUpperCase()]
    if (!desc) {
      const opSlash = token.match(/^(?:OP|WP)[ #:-]*(\d+(?:\/\d+)+)$/i)
      if (opSlash) {
        const parts = opSlash[1]
          .split('/')
          .map((n) => descriptions[`OP${n}`] || descriptions[`#${n}`])
          .filter(Boolean)
        if (parts.length) desc = parts.join(' | ')
      }
    }
    const opNum = token.match(/^(?:OP|WP)[ #:-]*(\d+)$/i)?.[1]
    if (!desc && opNum) {
      desc = descriptions[`OP${opNum}`] || descriptions[`#${opNum}`]
    }
    const opUrl = opNum && docPayload?.openprojectUrl
      ? `${String(docPayload.openprojectUrl).replace(/\/+$/, '')}/work_packages/${opNum}`
      : ''
    if (opUrl && desc) {
      out += `<a href="#" class="ed-link ed-ref" data-open-target="${esc(opUrl)}" tabindex="0">${esc(token)}<span class="ed-ref-pop" role="tooltip"><b>${esc(token)}</b><br/>${esc(desc)}</span></a>`
    } else if (opUrl) {
      out += `<a href="#" class="ed-link" data-open-target="${esc(opUrl)}">${esc(token)}</a>`
    } else if (desc) {
      out += `<span class="ed-ref" tabindex="0">${esc(token)}<span class="ed-ref-pop" role="tooltip"><b>${esc(token)}</b><br/>${esc(desc)}</span></span>`
    } else {
      out += esc(token)
    }
    last = idx + token.length
  }
  out += esc(raw.slice(last))
  return out
}

function formatRefList(ids, descriptions) {
  const arr = Array.isArray(ids) ? ids : String(ids || '').split(',').map((s) => s.trim()).filter(Boolean)
  return arr
    .map((id) => {
      const desc = descriptions?.[id]
      return desc ? `${id} — ${desc}` : id
    })
    .join('\n  • ')
}

function kindIcon(kind) {
  switch (String(kind || '').toLowerCase()) {
    case 'answer':
      return '✓'
    case 'sent':
      return '↗'
    case 'block':
    case 'blocker':
      return '⚠'
    case 'reported':
      return '✔'
    case 'dispatch':
      return '▶'
    case 'handoff':
      return '⇄'
    case 'worker_done':
      return '★'
    default:
      return '•'
  }
}

const SOURCE_BADGE = { found: '✓ found', 'not-found': '✗ not found', unchecked: '– not checked' }

function fmtTime(ms) {
  return ms ? new Date(ms).toLocaleString() : ''
}

function textBlock(label, value, descs) {
  return value ? `<div class="ed-field"><div class="ed-field-label">${esc(label)}</div><div class="ed-ctx">${highlightRefs(value, descs)}</div></div>` : ''
}

/**
 * One blocker or decision card. Every sentence shown comes from the brief the
 * supervisor wrote, the ledger, or the original message: nothing is generated here.
 */
function renderBriefCard(b, project, descs, opLinkHtml) {
  const resolvedInfo = resolvedThisSession.get(b.id)
  const isSubmitted = Boolean(resolvedInfo)
  const disabledAttr = isSubmitted ? 'disabled' : ''
  const chosenVal = resolvedInfo?.selected
  // Entries the worker adds on reconcile, before the next full briefing, are raw: `detail` and plain-string options.
  const note = b.blockDetail || b.detail || ''
  const firstLine = String(note).split(/\r?\n/)[0]
  const isAgent = b.kind === 'agent' && b.agent
  const heading = b.title || b.question || (isAgent ? b.agent.label : '') || firstLine || b.id
  const kindLabel = b.kind === 'decision' ? 'DECISION' : isAgent && b.agent.state === 'waiting' ? 'WAITING' : 'BLOCKED'
  const hasBrief = b.briefStatus !== 'missing'
  const agentHtml = isAgent
    ? `<div class="ed-field"><div class="ed-field-label">Reported by agent · ${esc(b.agent.label)} · ${esc(b.agent.handle)}${b.agent.host && b.agent.host !== 'local' ? ` on ${esc(b.agent.host)}` : ''}</div>${
        hasBrief
          ? `<details><summary class="ed-muted">Agent's latest message</summary><div class="ed-ctx">${highlightRefs(b.agent.message, descs)}</div></details>`
          : `<div class="ed-ctx">${highlightRefs(b.agent.message || '(no message recorded)', descs)}</div>`
      }</div>`
    : ''
  const statusPill = isSubmitted
    ? '<span class="ed-pill">SUBMITTED</span>'
    : b.briefStatus === 'complete'
      ? `<span class="ed-pill warn">${kindLabel}</span>`
      : `<span class="ed-pill warn">${kindLabel} · ${b.briefStatus === 'missing' ? 'no brief yet' : 'brief incomplete'}</span>`

  const problemsHtml = (b.problems || []).length
    ? b.briefStatus === 'missing'
      ? '<div class="ed-warn"><b>No brief has been written for this item.</b> Mentat asks the supervisor to write one at its next check.</div>'
      : `<div class="ed-warn"><b>This brief is incomplete:</b> ${esc(b.problems.join('; '))}. Mentat asks the supervisor to fix this at its next check.</div>`
    : ''

  const factsHtml = (b.facts || []).length
    ? `<dl class="ed-facts">${b.facts.map((f) => `<dt>${esc(f.label)}</dt><dd>${highlightRefs(f.text, descs)}</dd>`).join('')}</dl>`
    : ''

  const optsHtml = (b.options || [])
    .map((o) => (typeof o === 'string' ? { label: o } : o))
    .map((o, i) => {
      const pc = o.pros || o.cons
        ? `<div class="ed-proscons">${o.pros ? `<span class="ed-pro">+ ${esc(o.pros)}</span>` : '<span></span>'}${o.cons ? `<span class="ed-con">− ${esc(o.cons)}</span>` : '<span></span>'}</div>`
        : ''
      return `
          <label class="ed-opt">
            <span class="ed-opt-top"><input type="radio" name="choice" value="${esc(o.label)}" data-action="${esc(o.action || 'proceed')}" ${chosenVal === o.label ? 'checked' : ''} ${disabledAttr} /> <span>${i + 1}. ${esc(o.label)}</span>${o.recommended ? '<span class="ed-pill">Recommended</span>' : ''}${o.action === 'close' ? '<span class="ed-pill warn">closes issue</span>' : ''}</span>
            ${pc}
          </label>`
    })
    .join('')

  const sourcesHtml = (b.sources || []).length
    ? `<div class="ed-field"><div class="ed-field-label">Sources${b.verifiedAt ? ` · verified by the supervisor at ${esc(b.verifiedAt)}` : ''}</div><ul class="ed-src-list">${b.sources
        .map((src) => (typeof src === 'string' ? { ref: src, status: 'unchecked' } : src))
        .map((src) => `<li class="ed-src ${esc(src.status)}"><span class="ed-src-badge">${esc(SOURCE_BADGE[src.status] || src.status)}</span> ${highlightRefs(src.ref, descs)}</li>`)
        .join('')}</ul></div>`
    : ''

  const noteHtml = note
    ? b.briefStatus === 'missing' || !b.briefStatus
      ? textBlock('Blocker note (as recorded in the ledger)', note, descs)
      : `<details><summary class="ed-muted">Blocker note as recorded</summary><div class="ed-ctx">${highlightRefs(note, descs)}</div></details>`
    : ''

  const messagesHtml = (b.sourceMessages || [])
    .map(
      (m) => `<details ${b.briefStatus === 'missing' ? 'open' : ''}><summary class="ed-muted">Original message ${esc(m.id)} · ${esc(m.subject)} · ${esc(fmtTime(m.at))}</summary><div class="ed-ctx">${highlightRefs(m.body, descs)}</div></details>`
    )
    .join('')

  const historyHtml = (b.history || []).length
    ? `<details><summary class="ed-muted">Ledger history (${b.history.length})</summary><ul class="ed-recap-list">${b.history
        .map((h) => `<li class="ed-recap-item"><span class="ed-recap-icon">${kindIcon(h.kind)}</span><span>${esc(fmtTime(h.at))} · ${highlightRefs(h.detail, descs)}</span></li>`)
        .join('')}</ul></details>`
    : ''

  return `
      <form class="ed-card ${b.kind === 'decision' ? '' : 'blocker'} ${isSubmitted ? 'ed-submitted' : ''}" data-item-id="${esc(b.id)}" data-project="${esc(project)}"${
        isAgent ? ` data-agent-handle="${esc(b.agent.handle)}" data-agent-host="${esc(b.agent.host || 'local')}" data-has-brief="${hasBrief ? '1' : ''}"` : ''
      }>
        <div class="ed-card-head">
          <span class="ed-q">${highlightRefs(heading, descs)} (${opLinkHtml(b.id, b.url)})</span>
          ${statusPill}
        </div>
        ${problemsHtml}
        ${agentHtml}
        ${textBlock('What the issue is', b.summary, descs)}
        ${textBlock('Context', b.context, descs)}
        ${textBlock('Question for you', b.question, descs)}
        ${factsHtml}
        ${textBlock('Requested by triage', b.triageComment, descs)}
        ${b.recommendation ? `<div class="ed-rec"><b>Supervisor recommendation:</b> ${highlightRefs(b.recommendation, descs)}</div>` : ''}
        ${sourcesHtml}
        ${noteHtml}
        ${messagesHtml}
        ${historyHtml}
        <div class="ed-opts">
          ${optsHtml}
          <label class="ed-opt">
            <span class="ed-opt-top"><input type="radio" name="choice" value="Not now: keep on hold" data-action="hold" ${chosenVal === 'Not now: keep on hold' ? 'checked' : ''} ${disabledAttr} /> Not now: keep on hold</span>
          </label>
          <label class="ed-opt">
            <span class="ed-opt-top"><input type="radio" name="choice" value="__other__" ${chosenVal === '__other__' ? 'checked' : ''} ${disabledAttr} /> ${b.options?.length ? 'Other answer' : 'Your answer'}${isAgent ? ' (sent to the agent)' : ''}</span>
            <input type="text" class="ed-other-input" name="otherText" value="${esc(resolvedInfo?.otherText || '')}" placeholder="Write your decision or the information requested…" ${disabledAttr} />
          </label>
        </div>
        <div><button type="submit" class="ed-btn primary" ${disabledAttr}>${isSubmitted ? 'Submitted' : 'Submit'}</button></div>
      </form>`
}

function render(data) {
  docPayload = data
  const descs = data.taskDescriptions || {}
  $('ed-title').textContent = `Mentat · ${data.project}`
  $('ed-sub').textContent = `${data.blockers?.length || 0} active blocker(s) · ${data.decisions?.length || 0} pending decision(s) · ${data.hasPlan ? 'implementation plan present' : 'planning in progress'}`

  const recapSections = []
  if (data.recentAgents?.length) {
    const items = data.recentAgents
      .slice(0, 6)
      .map(
        (a) =>
          `<li class="ed-recap-item"><span class="ed-recap-icon">•</span><span>${highlightRefs(a.label, descs)} [${esc(a.state)}]</span></li>`
      )
      .join('')
    recapSections.push(
      `<div class="ed-recap-group"><div class="ed-recap-label">Agents (${data.recentAgents.length})</div><ul class="ed-recap-list">${items}</ul></div>`
    )
  }
  if (data.recentMessages?.length) {
    const items = data.recentMessages
      .slice(0, 5)
      .map(
        (m) =>
          `<li class="ed-recap-item"><span class="ed-recap-icon">${kindIcon(m.type)}</span><span>${highlightRefs(m.subject, descs)}</span></li>`
      )
      .join('')
    recapSections.push(
      `<div class="ed-recap-group"><div class="ed-recap-label">Recent work &amp; messages</div><ul class="ed-recap-list">${items}</ul></div>`
    )
  }
  if (data.recentLedger?.length) {
    const items = data.recentLedger
      .slice(0, 4)
      .map(
        (e) =>
          `<li class="ed-recap-item"><span class="ed-recap-icon">${kindIcon(e.kind)}</span><span>${highlightRefs(e.ids.join(', '), descs)}: ${highlightRefs(e.detail, descs)}</span></li>`
      )
      .join('')
    recapSections.push(
      `<div class="ed-recap-group"><div class="ed-recap-label">Recent supervisor decisions &amp; logs</div><ul class="ed-recap-list">${items}</ul></div>`
    )
  }

  const summaryHtml = Array.isArray(data.projectSummary) && data.projectSummary.length
    ? data.projectSummary.map((line) => `<p class="ed-summary-p">${esc(line)}</p>`).join('')
    : '<p class="ed-summary-p">No recent activity recorded.</p>'

  const techDetailsHtml = recapSections.length
    ? `<details style="margin-top:8px"><summary class="ed-muted">Technical activity log</summary>${recapSections.join('')}</details>`
    : ''

  const recapCard = `
    <section class="ed-card">
      <div class="ed-card-head">
        <span class="ed-q">Project Context &amp; Recent Work Recap</span>
        <span class="ed-pill">${esc(data.project)}</span>
      </div>
      <div class="ed-ctx">${summaryHtml}${techDetailsHtml}</div>
    </section>
  `

  const opLinkHtml = (id, explicitUrl) => {
    if (explicitUrl) {
      return `<a href="#" class="ed-link" data-open-target="${esc(explicitUrl)}">${esc(id)}</a>`
    }
    const m = String(id || '').match(/^(?:OP|WP)[ #:-]*(\d+)$/i)
    if (m && data.openprojectUrl) {
      const url = `${String(data.openprojectUrl).replace(/\/+$/, '')}/work_packages/${m[1]}`
      return `<a href="#" class="ed-link" data-open-target="${esc(url)}">${esc(id)}</a>`
    }
    return esc(id)
  }

  if (sessionOrderProject !== data.project) {
    sessionOrderProject = data.project
    sessionBlockerOrder = []
  }
  const blockerById = new Map()
  for (const b of data.blockers || []) {
    if (!b?.id) continue
    blockerById.set(b.id, b)
    if (!sessionBlockerOrder.includes(b.id)) sessionBlockerOrder.push(b.id)
  }
  for (const [id, info] of resolvedThisSession.entries()) {
    if (info?.blocker && !blockerById.has(id)) {
      blockerById.set(id, info.blocker)
      if (!sessionBlockerOrder.includes(id)) sessionBlockerOrder.push(id)
    }
  }
  const allBlockersToShow = sessionBlockerOrder.map((id) => blockerById.get(id)).filter(Boolean)

  const blockerCards = allBlockersToShow.map((b) => renderBriefCard(b, data.project, descs, opLinkHtml)).join('')
  const decisionCards = (data.decisions || []).map((d) => renderBriefCard(d, data.project, descs, opLinkHtml)).join('')

  const resolvedCards = Array.from(resolvedThisSession.entries())
    .filter(([, info]) => !info.blocker)
    .map(
      ([id, info]) => `
      <details class="ed-card ed-resolved">
        <summary class="ed-resolved-summary">
          <span>✓ ${esc(info.title || id)}</span>
          <span class="ed-pill">Resolved: ${esc(info.detail.slice(0, 60))}${info.detail.length > 60 ? '…' : ''}</span>
        </summary>
        <div class="ed-resolved-body">
          <div class="ed-q">${esc(info.title || id)}</div>
          ${info.context ? `<div class="ed-ctx">${esc(info.context)}</div>` : ''}
          ${info.recommendation ? `<div class="ed-rec">${esc(info.recommendation)}</div>` : ''}
          <div class="ed-rec"><b>Submitted decision:</b> ${esc(info.detail)}</div>
        </div>
      </details>`
    )
    .join('')

  const roadmap = data.roadmap || { inFlight: [], backlog: [] }
  const renderRoadmapRows = (items) =>
    items
      .map(
        (it) => `
        <li class="ed-rm-item">
          <span class="ed-pill ${/working|progress|active|scheduled/i.test(it.status) ? '' : 'warn'}">${esc(it.status)}</span>
          <span class="ed-rm-title">${/^(?:OP\d+|[A-Z][A-Z0-9]+-\d+)$/i.test(it.id) ? `${opLinkHtml(it.id, it.url)} · ` : ''}${highlightRefs(it.title, descs)}</span>
          <span class="ed-muted">${esc(it.owner)}</span>
        </li>`
      )
      .join('')

  const roadmapCard = `
    <section class="ed-card">
      <div class="ed-card-head">
        <span class="ed-q">Project Roadmap · In-Flight &amp; Backlog</span>
        <span class="ed-pill">${roadmap.inFlight.length} in-flight · ${roadmap.backlog.length} backlog</span>
      </div>
      ${
        roadmap.inFlight.length
          ? `<div class="ed-recap-group"><div class="ed-recap-label">In-Flight (${roadmap.inFlight.length})</div><ul class="ed-rm-list">${renderRoadmapRows(roadmap.inFlight)}</ul></div>`
          : '<div class="ed-muted">No items currently in-flight.</div>'
      }
      ${
        roadmap.backlog.length
          ? `<div class="ed-recap-group"><div class="ed-recap-label">Backlog (${roadmap.backlog.length})</div><ul class="ed-rm-list">${renderRoadmapRows(roadmap.backlog)}</ul></div>`
          : '<div class="ed-muted">No open backlog items indexed for this project.</div>'
      }
    </section>
  `

  $('ed-main').innerHTML =
    recapCard +
    (blockerCards || '') +
    (decisionCards || '') +
    (resolvedCards || '') +
    (!blockerCards && !decisionCards && !resolvedCards
      ? '<section class="ed-card"><p class="ed-muted">All blockers and decisions for this project are resolved.</p></section>'
      : '') +
    resolvedSinceHtml(data.resolvedSinceLastBriefing, esc) +
    roadmapCard
}

async function load() {
  const handleDoc = (doc) => {
    const text = doc?.content?.kind === 'text' ? doc.content.text : ''
    if (text && text.trim()) {
      try {
        const parsed = JSON.parse(text)
        if (!parsed || typeof parsed !== 'object' || typeof parsed.project !== 'string' || !Array.isArray(parsed.blockers)) {
          throw new Error('Unexpected .mentat document structure')
        }
        void renderReconciled(parsed)
        return true
      } catch (err) {
        reportError('editor:parse', err)
        showToast(`Invalid blocker file: ${err?.message || err}`, false)
        return true
      }
    }
    return false
  }

  api?.document?.onDidChange?.((doc) => {
    handleDoc(doc)
  })

  try {
    const doc = await api?.document?.get?.()
    if (handleDoc(doc)) return
  } catch (err) {
    // fall through to waiting for the document
    reportError('editor:get-document', err)
  }
  showToast('Waiting for blocker document…', false)
}

document.addEventListener('click', async (ev) => {
  const link = ev.target.closest('a.ed-link[data-open-target]')
  if (link) {
    ev.preventDefault()
    const target = link.dataset.openTarget
    try {
      await api.plugin.request('supervisor.openFile', { target, project: docPayload?.project || '' })
    } catch (err) {
      reportError('editor:open-file', err)
      showToast(`Could not open ${target}: ${err?.message || err}`, false)
    }
    return
  }
  if (ev.target.closest('#ed-refresh') && docPayload?.project) {
    try {
      resolvedThisSession.clear()
      sessionBlockerOrder = []
      const res = await api.plugin.request('supervisor.openBlockerEditor', { project: docPayload.project, open: false })
      if (res?.data) {
        reconcileSeq += 1
        render(res.data)
        setReconcileBanner(null)
      }
      showToast('Refreshed from live supervisor state', true)
    } catch (err) {
      reportError('editor:refresh', err)
      showToast(`Refresh failed: ${err?.message || err}`, false)
    }
  }
})

document.addEventListener('input', (ev) => {
  const input = ev.target
  if (!input.matches('input.ed-other-input')) return
  const radio = input.closest('label.ed-opt')?.querySelector('input[type="radio"][value="__other__"]')
  if (radio && input.value.length > 0) {
    radio.checked = true
  }
})

document.addEventListener('submit', async (ev) => {
  const form = ev.target
  if (!form.matches('form[data-item-id]')) return
  ev.preventDefault()
  const project = form.dataset.project
  const id = form.dataset.itemId
  if (resolvedThisSession.has(id)) {
    showToast(`Decision for ${id} was already submitted.`, false)
    return
  }
  const checkedRadio = form.querySelector('input[name="choice"]:checked')
  const selected = checkedRadio?.value
  if (!selected) {
    showToast('Please select a decision option before submitting.', false)
    return
  }
  const otherText = form.querySelector('input[name="otherText"]')?.value?.trim()
  const detail = selected === '__other__' ? otherText : selected
  if (!detail) {
    showToast('Please enter a custom response for Other.', false)
    return
  }
  const action = selected === '__other__' ? 'custom' : checkedRadio?.dataset?.action || 'proceed'
  const submitBtn = form.querySelector('button[type="submit"]')
  const origBtnHtml = submitBtn ? submitBtn.innerHTML : 'Submit'
  if (submitBtn) {
    submitBtn.disabled = true
    submitBtn.innerHTML = '<span class="ed-spinner" aria-label="Submitting"></span>'
  }
  try {
    const title = form.querySelector('.ed-q')?.textContent || id
    const context = form.querySelector('.ed-ctx')?.textContent || ''
    const recommendation = form.querySelector('.ed-rec')?.textContent || ''
    const blockerObj = [...(docPayload?.blockers || []), ...(docPayload?.decisions || [])].find((b) => b.id === id) || null
    const agentHandle = form.dataset.agentHandle
    const ledgerTracked = !agentHandle || form.dataset.hasBrief === '1'
    if (agentHandle && action !== 'hold') {
      await api.plugin.request('supervisor.sendMail', {
        to: agentHandle,
        host: form.dataset.agentHost || 'local',
        type: 'dispatch',
        subject: ledgerTracked ? `Owner answer: ${id}` : 'Owner answer to your blocker',
        body: detail
      })
    }
    if (ledgerTracked) {
      await api.plugin.request('supervisor.briefingAction', { project, cmd: 'answer', ids: [id], detail, action })
    }
    resolvedThisSession.set(id, { title, context, recommendation, detail, blocker: blockerObj, selected, otherText })
    form.classList.add('ed-submitted')
    for (const el of form.querySelectorAll('input, select, textarea, button')) {
      el.disabled = true
    }
    if (submitBtn) {
      submitBtn.disabled = true
      submitBtn.setAttribute('disabled', 'disabled')
      submitBtn.innerHTML = 'Submitted'
    }
    const pill = form.querySelector('.ed-card-head .ed-pill')
    if (pill) {
      pill.classList.remove('warn')
      pill.textContent = 'SUBMITTED'
    }
    showToast(
      agentHandle
        ? action === 'hold'
          ? `Left ${id} on hold${ledgerTracked ? ' (recorded)' : '; nothing sent'}`
          : `Answer sent to the agent${ledgerTracked ? ` and recorded for ${id}` : ''}`
        : `Recorded decision for ${id}`,
      true
    )
    try {
      await api.plugin.request('supervisor.openBlockerEditor', { project, open: false })
    } catch (refreshErr) {
      reportError('editor:refresh-after-submit', refreshErr)
      showToast(`Decision recorded for ${id}, but editor refresh failed: ${refreshErr?.message || refreshErr}`, false)
    }
  } catch (err) {
    reportError('editor:submit', err)
    if (submitBtn) {
      submitBtn.disabled = false
      submitBtn.innerHTML = origBtnHtml
    }
    showToast(`Failed to record decision: ${err?.message || err}`, false)
  }
})

void load()
