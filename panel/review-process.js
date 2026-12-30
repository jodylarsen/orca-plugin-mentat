// The Review tab: the owner's review process as a form. Pure: builds HTML strings and new
// process objects, never touches the DOM. review-process-actions.js holds the draft and sends it.
import { esc } from './mindmap.js'

export const SEVERITIES = ['critical', 'high', 'medium', 'low']
const SEVERITY_LABEL = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' }
const STAGES = [
  { key: 'beforeCap', label: 'Whole-PR rounds before the last', hint: 'A finding of a ticked severity must be fixed before the next round.' },
  { key: 'atCap', label: 'The last whole-PR round', hint: 'The rest are filed as follow-up issues linked from the pull request.' },
  { key: 'delta', label: 'Delta reviews', hint: 'Only for findings in the changed lines. Everything else is filed as a follow-up.' }
]

const clone = (process) => ({
  ...process,
  lenses: process.lenses.map((l) => ({ ...l })),
  reviewers: { ...process.reviewers },
  ...(process.fastModels ? { fastModels: { ...process.fastModels } } : {}),
  blocking: { beforeCap: [...process.blocking.beforeCap], atCap: [...process.blocking.atCap], delta: [...process.blocking.delta] }
})

/** An id no lens of `lenses` has yet. */
export function newLensId(lenses) {
  const used = new Set(lenses.map((l) => l.id))
  for (let n = lenses.length + 1; ; n++) if (!used.has(`lens-${n}`)) return `lens-${n}`
}

/**
 * A copy of `process` with one form field changed. `change`: `{ field, index?, key?, value }`.
 * An unknown field, an index with no lens, or Critical being unticked returns the process unchanged.
 */
export function applyField(process, change) {
  const next = clone(process)
  const { field, value } = change
  const lens = Number.isInteger(change.index) ? next.lenses[change.index] : undefined
  if (field === 'lens-enabled' && lens) lens.enabled = Boolean(value)
  else if (field === 'lens-title' && lens) lens.title = String(value)
  else if (field === 'lens-instructions' && lens) lens.instructions = String(value)
  else if (field === 'lens-remove' && lens) next.lenses.splice(change.index, 1)
  else if (field === 'lens-add') next.lenses.push({ id: newLensId(next.lenses), title: '', instructions: '', enabled: true })
  else if (field === 'reviewer' && Object.hasOwn(next.reviewers, change.key ?? '')) next.reviewers[change.key] = Boolean(value)
  else if (field === 'min-reviewers') next.minReviewers = Number(value)
  else if (field === 'fast-rounds') next.fastRounds = Number(value)
  else if (field === 'fast-model' && next.fastModels && Object.hasOwn(next.fastModels, change.key ?? '')) next.fastModels[change.key] = String(value)
  else if (field === 'phase-two-claude') next.phaseTwoClaude = String(value)
  else if (field === 'round-cap') next.wholeRoundCap = Number(value)
  else if (field === 'delta-cap') next.deltaReviewCap = Number(value)
  else if (field === 'extra') next.extraInstructions = String(value)
  else if (field === 'blocking' && Object.hasOwn(next.blocking, change.key ?? '') && SEVERITIES.includes(change.severity) && change.severity !== 'critical') {
    const set = new Set(next.blocking[change.key])
    if (value) set.add(change.severity)
    else set.delete(change.severity)
    next.blocking[change.key] = SEVERITIES.filter((s) => set.has(s))
  } else return process
  return next
}

/** What the form cannot save as it stands, in the owner's words. The worker checks again. */
export function draftProblems(process, limits) {
  const problems = []
  if (process.fastModels) {
    if (!Number.isInteger(process.fastRounds) || process.fastRounds < 0 || process.fastRounds > 10) problems.push('Phase 1 rounds must be a whole number from 0 to 10.')
    if ([...Object.values(process.fastModels), process.phaseTwoClaude].some(m => typeof m !== 'string' || m.startsWith('-') || !/^[A-Za-z0-9_.:@+\-/]{1,100}$/.test(m))) problems.push('Enter a model for each phase.')
  }
  process.lenses.forEach((l, i) => {
    const n = `Stance ${i + 1}`
    if (!l.title.trim()) problems.push(`${n} needs a name.`)
    else if (l.title.length > limits.lensTitleChars) problems.push(`${n}: the name is longer than ${limits.lensTitleChars} characters.`)
    if (!l.instructions.trim()) problems.push(`${n} needs instructions.`)
    else if (l.instructions.length > limits.lensInstructionChars) problems.push(`${n}: the instructions are longer than ${limits.lensInstructionChars} characters.`)
  })
  if (process.extraInstructions.length > limits.extraInstructionChars) problems.push(`The extra instructions are longer than ${limits.extraInstructionChars} characters.`)
  if (!Number.isInteger(process.wholeRoundCap) || process.wholeRoundCap < 1 || process.wholeRoundCap > limits.wholeRoundCap) problems.push(`Whole-PR rounds must be a whole number from 1 to ${limits.wholeRoundCap}.`)
  if (!Number.isInteger(process.deltaReviewCap) || process.deltaReviewCap < 1 || process.deltaReviewCap > limits.deltaReviewCap) problems.push(`Delta reviews must be a whole number from 1 to ${limits.deltaReviewCap}.`)
  if (!Number.isInteger(process.minReviewers) || process.minReviewers < 1 || process.minReviewers > limits.reviewers) problems.push(`Reviewers needed must be a whole number from 1 to ${limits.reviewers}.`)
  return problems
}

/** What a reviewer's row says beside its name. */
export function reviewerState(process, reviewer) {
  return !reviewer.configured ? 'no command set in the plugin settings' : process.reviewers[reviewer.name] ? 'takes part' : 'switched off'
}

function reviewerRows(process, reviewers, disabled) {
  return reviewers
    .map(
      (r) =>
        `<label class="review-row"><input type="checkbox" data-review-field="reviewer" data-key="${esc(r.name)}" ${process.reviewers[r.name] ? 'checked' : ''}${disabled}> <b>${esc(r.label)}</b> <span class="ins-k${r.configured ? '' : ' c-waiting'}" data-review-reviewer="${esc(r.name)}">${esc(reviewerState(process, r))}</span></label>`
    )
    .join('')
}

function lensCards(process, limits, disabled) {
  if (!process.lenses.length) return '<div class="ins-k">No stances: the reviewers get the plain review prompt.</div>'
  return process.lenses
    .map(
      (l, i) => `
      <div class="review-lens" data-lens-id="${esc(l.id)}">
        <div class="review-row">
          <label><input type="checkbox" data-review-field="lens-enabled" data-index="${i}" ${l.enabled ? 'checked' : ''}${disabled}> On</label>
          <input type="text" class="theme-input review-lens-title" data-review-field="lens-title" data-index="${i}" maxlength="${limits.lensTitleChars}" value="${esc(l.title)}" placeholder="Name of the stance" aria-label="Name of stance ${i + 1}"${disabled}>
          <button type="button" class="mm-btn" data-review-action="remove-lens" data-index="${i}" title="Remove this stance"${disabled}>Remove</button>
        </div>
        <textarea class="theme-input review-text" rows="3" data-review-field="lens-instructions" data-index="${i}" maxlength="${limits.lensInstructionChars}" placeholder="What the reviewers look for from this stance" aria-label="Instructions of stance ${i + 1}"${disabled}>${esc(l.instructions)}</textarea>
      </div>`
    )
    .join('')
}

function blockingRows(process, disabled) {
  return STAGES.map((stage) => {
    const boxes = SEVERITIES.map((s) => {
      const locked = s === 'critical'
      return `<label><input type="checkbox" data-review-field="blocking" data-key="${stage.key}" data-severity="${s}" ${process.blocking[stage.key].includes(s) ? 'checked' : ''}${locked ? ' disabled title="A Critical finding always blocks"' : disabled}> ${SEVERITY_LABEL[s]}</label>`
    }).join(' ')
    return `<div class="review-stage"><div><b>${esc(stage.label)}</b></div><div class="review-row">${boxes}</div><div class="ins-k">${esc(stage.hint)}</div></div>`
  }).join('')
}

/**
 * The parts of the form that depend on the whole draft: the state label, the reviewer count,
 * the problems and whether Save and Discard are on. The controller redraws only these after an
 * edit, so the control in use is never replaced under the owner's hand.
 */
export function statusParts(view, ui = {}) {
  const process = ui.draft || view.process
  const edited = Boolean(ui.draft)
  const problems = edited ? draftProblems(process, view.limits) : []
  const on = view.reviewers.filter((r) => r.configured && process.reviewers[r.name]).length
  const short = on < process.minReviewers
  return {
    state: edited ? 'Edited, not saved' : view.stored ? 'Saved' : 'Defaults',
    reviewerCount: `<span class="ins-k${short ? ' c-error' : ''}">${on} configured and on${short ? ': a review will not run' : ''}</span>`,
    problems: problems.map((p) => `<div class="ins-k c-error">${esc(p)}</div>`).join(''),
    reviewerStates: view.reviewers.map((r) => ({ name: r.name, text: reviewerState(process, r) })),
    // A stored file with problems is repaired by saving the form as it is shown, so Save is on without an edit.
    canSave: (edited || Boolean(view.errors?.length)) && !problems.length && !ui.busy,
    canDiscard: edited && !ui.busy,
    canAddLens: process.lenses.length < view.limits.lenses && !ui.busy
  }
}

/**
 * The Review tab. `view` is the snapshot's `review` (stored process, its problems, the reviewers
 * and limits); `ui` is the controller's state: `draft` (the edited process, or null), `busy`, and
 * `confirmDefaults` while Restore defaults waits for its second press.
 */
export function reviewProcessHtml(view, ui = {}) {
  if (!view) return '<div class="card"><div class="card-title">Review process</div><div class="ins-k">Not loaded yet.</div></div>'
  const process = ui.draft || view.process
  const { limits } = view
  const disabled = ui.busy ? ' disabled' : ''
  const parts = statusParts(view, ui)
  const stored = (view.errors || []).map((e) => `<div class="ins-k c-error">${esc(e)}</div>`).join('')
  const broken = stored ? '<div class="ins-k c-error">The stored process has the problems above, so no review runs. The form shows a default for each bad part: check it and press Save.</div>' : ''
  return `
    <div class="card review-process" data-revision="${esc(view.revision)}">
      <div class="card-title"><span>Review process</span><span class="ins-k" data-review-part="state">${parts.state}</span></div>
      <div class="ins-k">How an adversarial review is run and what its result means. The review tool reads this at every run and tells the session what to do next, so the rules need not be in any agent's instructions.</div>
      ${stored}${broken}
      <div class="review-section">
        <div class="review-h">Reviewers</div>
        ${reviewerRows(process, view.reviewers, disabled)}
        <label class="review-row">Reviewers needed <input type="number" class="theme-input num-input" data-review-field="min-reviewers" min="1" max="${limits.reviewers}" step="1" value="${esc(String(process.minReviewers))}"${disabled}> <span data-review-part="reviewerCount">${parts.reviewerCount}</span></label>
      </div>
      <div class="review-section">
        <div class="review-h">Stances</div>
        <div class="ins-k">Each stance that is on is put in front of the reviewers' prompt as an instruction.</div>
        ${lensCards(process, limits, disabled)}
        <div class="review-row"><button type="button" class="mm-btn" data-review-action="add-lens"${parts.canAddLens ? '' : ' disabled'}>Add a stance</button></div>
        <label class="review-col">Extra instructions for every reviewer
          <textarea class="theme-input review-text" rows="2" data-review-field="extra" maxlength="${limits.extraInstructionChars}"${disabled}>${esc(process.extraInstructions)}</textarea>
        </label>
      </div>
      <div class="review-section">
        <div class="review-h">Phase 1 · Fast whole reviews</div>
        <label class="review-row">Maximum rounds <input type="number" class="theme-input num-input" data-review-field="fast-rounds" min="0" max="10" step="1" value="${esc(String(process.fastRounds ?? 0))}"${disabled}> <span class="ins-k">0 turns off phase 1</span></label>
        ${view.reviewers.map(r => `<label class="review-row">${esc(r.label)} <input class="theme-input" type="text" maxlength="100" data-review-field="fast-model" data-key="${esc(r.name)}" value="${esc(process.fastModels?.[r.name] ?? '')}"${disabled}></label>`).join('')}
        <div class="ins-k">A model sits out the rest of phase 1 after two consecutive rounds without a new Critical or High. Phase 2 restores all enabled reviewers.</div>
        <div class="ins-k">Fix Critical and High findings. Medium findings go to repository issues linked from the PR. After the last fix or a round without blockers, phase 2 starts with a fresh count.</div>
      </div>
      <div class="review-section">
        <div class="review-h">Phase 2 · Whole and delta reviews</div>
        <label class="review-row">Claude <input class="theme-input" type="text" maxlength="100" data-review-field="phase-two-claude" value="${esc(process.phaseTwoClaude ?? '')}"${disabled}> <span class="ins-k">With phase 1 enabled. Other models come from plugin settings.</span></label>
        <label class="review-row">Whole-PR rounds <input type="number" class="theme-input num-input" data-review-field="round-cap" min="1" max="${limits.wholeRoundCap}" step="1" value="${esc(String(process.wholeRoundCap))}"${disabled}> <span class="ins-k">then every new head gets a delta review of only the changes</span></label>
        <label class="review-row">Delta reviews <input type="number" class="theme-input num-input" data-review-field="delta-cap" min="1" max="${limits.deltaReviewCap}" step="1" value="${esc(String(process.deltaReviewCap))}"${disabled}> <span class="ins-k">when the last one still has findings the owner decides: merge, fix and review once more, or hold; no later head is reviewed before that</span></label>
      </div>
      <div class="review-section">
        <div class="review-h">What blocks in phase 2</div>
        ${blockingRows(process, disabled)}
      </div>
      <div data-review-part="problems">${parts.problems}</div>
      <div class="review-row">
        <button type="button" class="mm-btn" data-review-action="save"${parts.canSave ? '' : ' disabled'}>${ui.busy === 'save' ? '<span class="mm-spinner" aria-hidden="true"></span> Saving' : 'Save'}</button>
        <button type="button" class="mm-btn" data-review-action="discard"${parts.canDiscard ? '' : ' disabled'}>Discard changes</button>
        <button type="button" class="mm-btn" data-review-action="defaults"${disabled}>${ui.confirmDefaults ? 'Press again to restore the defaults' : 'Restore defaults'}</button>
      </div>
    </div>`
}
