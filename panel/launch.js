import { reportError } from './report-error.js'

// Keep the form (including unsaved edits) across periodic snapshot renders.
let card
let reloadFn = null
export function reloadLaunchCard() {
  return reloadFn ? reloadFn(true) : Promise.resolve()
}
export function launchCard() {
  if (card) return card
  card = document.createElement('section')
  card.className = 'card launch-card'
  card.innerHTML = `
    <div class="card-title">
      <span>Supervisor agent</span>
      <div class="ins-actions">
        <button class="mm-btn" type="button" data-save disabled>Save</button>
      </div>
    </div>
    <div class="launch-fields">
      <label>Agent tool<select class="theme-select" disabled></select></label>
      <label>Model<select class="theme-select" disabled></select></label>
      <label>Reasoning effort<select class="theme-select" disabled></select></label>
    </div>
    <div class="launch-help">The agent Mentat runs its own sessions as: the supervisor, question sessions, the briefing agent and blocker evaluators. The supervisor chooses agent, model and effort for each task session itself. Default follows Orca. Choose a model to set reasoning effort. Running sessions stay unchanged.</div>
    <div role="status"></div>`
  const [agent, model, effort] = card.querySelectorAll('select')
  const save = card.querySelector('[data-save]')
  const status = card.querySelector('[role=status]')
  const request = (name, data) => globalThis.orca.plugin.request('supervisor.' + name, data)
  let defaultTool, models = [], revision = 0

  function emitStatus(msg, isError = false) {
    status.textContent = msg
    if (msg) card.dispatchEvent(new CustomEvent('mentat:status', { bubbles: true, detail: { msg, isError } }))
  }
  function fill(select, options, value = '') {
    select.replaceChildren(new Option('Default', ''))
    for (const [id, label] of options) select.add(new Option(label, id))
    if (value && !options.some(([id]) => id === value)) {
      const missing = new Option(value + ' (unavailable)', value)
      missing.disabled = true
      select.add(missing)
    }
    select.value = value
    select.disabled = !options.length && !value
  }
  function update(message = 'Unsaved changes', notify = true) {
    const invalid = [agent, model, effort].some(el => el.selectedOptions[0]?.disabled)
    save.disabled = invalid
    const text = invalid ? 'Saved selection unavailable. Choose another option or Default.' : message
    if (notify) emitStatus(text, invalid)
    else status.textContent = text
  }
  function showEfforts(value) {
    const options = models.find(m => m.id === model.value)?.efforts || []
    fill(effort, options.map(e => [e.value, e.label]), value)
  }
  async function loadModels(selection = {}, notify = true) {
    const current = ++revision
    save.disabled = true
    fill(model, [])
    fill(effort, [])
    status.textContent = 'Loading models…'
    let results = []
    let message = selection.agent === undefined ? 'Unsaved changes' : ''
    let isError = false
    try {
      results = await request('models', { agent: agent.value || defaultTool })
    } catch (err) {
      reportError('launch:models', err)
      message = 'Model list unavailable. ' + err.message
      isError = true
    }
    if (revision !== current) return
    models = results
    if (!models.length && !message) message = 'This tool lists no model overrides.'
    fill(model, models.map(m => [m.id, m.label]), selection.model)
    showEfforts(selection.effort)
    update(message, notify || isError)
  }
  async function load(notify = false) {
    const current = ++revision
    save.disabled = true
    for (const field of [agent, model, effort]) fill(field, [])
    status.textContent = 'Loading Orca tools…'
    try {
      const { selection, agents } = await request('launchSettings')
      if (revision !== current) return
      defaultTool = agents.find(a => a.default)?.id
      fill(agent, agents.map(a => [a.id, a.name]), selection.agent)
      await loadModels(selection, notify)
    } catch (err) {
      if (revision !== current) return
      reportError('launch:tools', err)
      emitStatus('Could not load Orca tools. ' + err.message, true)
    }
  }
  reloadFn = load
  agent.onchange = () => loadModels({}, true)
  model.onchange = () => { showEfforts(); update('Unsaved changes', true) }
  effort.onchange = () => update('Unsaved changes', true)
  save.onclick = async () => {
    const controls = [agent, model, effort, save].filter(el => !el.disabled)
    controls.forEach(el => { el.disabled = true })
    emitStatus('Saving…')
    try {
      await request('saveLaunch', { agent: agent.value, model: model.value, effort: effort.value })
      emitStatus('Saved for Mentat sessions.')
    } catch (err) {
      reportError('launch:save', err)
      emitStatus('Could not save. ' + err.message, true)
    } finally {
      controls.forEach(el => { el.disabled = false })
    }
  }
  void load(false)
  return card
}
