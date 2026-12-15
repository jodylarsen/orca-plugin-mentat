// Keep the form (including unsaved edits) across periodic snapshot renders.
let card
export function launchCard() {
  if (card) return card
  card = document.createElement('section')
  card.className = 'card launch-card'
  card.innerHTML = `
    <div class="card-title">
      <span>New agents</span>
      <div class="ins-actions">
        <button class="mm-btn" type="button" data-refresh>Reload</button>
        <button class="mm-btn" type="button" data-save disabled>Save</button>
      </div>
    </div>
    <div class="launch-fields">
      <label>Agent tool<select class="theme-select" disabled></select></label>
      <label>Model<select class="theme-select" disabled></select></label>
      <label>Reasoning effort<select class="theme-select" disabled></select></label>
    </div>
    <div class="launch-help">Default follows Orca. Choose a model to set reasoning effort. Running sessions stay unchanged.</div>
    <div role="status"></div>`
  const [agent, model, effort] = card.querySelectorAll('select')
  const save = card.querySelector('[data-save]')
  const reload = card.querySelector('[data-refresh]')
  const status = card.querySelector('[role=status]')
  const request = (name, data) => globalThis.orca.plugin.request('supervisor.' + name, data)
  let defaultTool, models = [], revision = 0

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
  function update(message = 'Unsaved changes') {
    const invalid = [agent, model, effort].some(el => el.selectedOptions[0]?.disabled)
    save.disabled = invalid
    status.textContent = invalid ? 'Saved selection unavailable. Choose another option or Default.' : message
  }
  function showEfforts(value) {
    const options = models.find(m => m.id === model.value)?.efforts || []
    fill(effort, options.map(e => [e.value, e.label]), value)
  }
  async function loadModels(selection = {}) {
    const current = ++revision
    save.disabled = true
    fill(model, [])
    fill(effort, [])
    status.textContent = 'Loading models…'
    let results = []
    let message = selection.agent === undefined ? 'Unsaved changes' : ''
    try {
      results = await request('models', { agent: agent.value || defaultTool })
    } catch (err) {
      message = 'Model list unavailable. ' + err.message
    }
    if (revision !== current) return
    models = results
    if (!models.length && !message) message = 'This tool lists no model overrides.'
    fill(model, models.map(m => [m.id, m.label]), selection.model)
    showEfforts(selection.effort)
    update(message)
  }
  async function load() {
    ++revision
    reload.disabled = save.disabled = true
    for (const field of [agent, model, effort]) fill(field, [])
    status.textContent = 'Loading Orca tools…'
    try {
      const { selection, agents } = await request('launchSettings')
      defaultTool = agents.find(a => a.default)?.id
      fill(agent, agents.map(a => [a.id, a.name]), selection.agent)
      await loadModels(selection)
    } catch (err) {
      status.textContent = 'Could not load Orca tools. ' + err.message
    } finally {
      reload.disabled = false
    }
  }
  agent.onchange = () => loadModels()
  model.onchange = () => { showEfforts(); update() }
  effort.onchange = () => update()
  reload.onclick = load
  save.onclick = async () => {
    const controls = [agent, model, effort, save, reload].filter(el => !el.disabled)
    controls.forEach(el => { el.disabled = true })
    status.textContent = 'Saving…'
    try {
      await request('saveLaunch', { agent: agent.value, model: model.value, effort: effort.value })
      status.textContent = 'Saved for new agents.'
    } catch (err) {
      status.textContent = 'Could not save. ' + err.message
    } finally {
      controls.forEach(el => { el.disabled = false })
    }
  }
  void load()
  return card
}
