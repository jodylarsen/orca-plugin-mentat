// The Agent plugins card's state and what its controls send to the worker. The HTML is built in
// agent-plugins.js; app.js creates one controller. A request names an agent tool by the id the
// row was drawn with; the worker checks it against its own fixed list.
import { reportError } from './report-error.js'
import { agentStateText } from './agent-plugins.js'

const CONFIRM_MS = 5000
/** A press may wait behind the start-up run, and each command of an agent tool may take a minute. */
const REQUEST_TIMEOUT_MS = 300000

/** `deps`: `api`, `getSnapshot`/`setSnapshot`, `render(force)` (app.js's renderAll) and `showToast(msg, isError)`. */
export function createAgentPluginsController(deps) {
  const { api, getSnapshot, setSnapshot, render, showToast } = deps
  /** `busy`: 'install:<id>', 'remove:<id>' or 'auto' during a request; `confirmRemove`: the id whose Remove was pressed once. */
  const ui = { busy: '', confirmRemove: '' }
  let confirmTimer = null

  const agentOf = (snap, id) => snap?.agentPlugins?.agents?.find((a) => a.id === id)

  function disarm() {
    if (confirmTimer) clearTimeout(confirmTimer)
    confirmTimer = null
    ui.confirmRemove = ''
  }

  async function send(busy, handler, input, onDone) {
    if (ui.busy) return
    ui.busy = busy
    disarm()
    render(true)
    try {
      const snap = await api.plugin.request(handler, input, { timeoutMs: REQUEST_TIMEOUT_MS })
      if (snap) setSnapshot(snap)
      onDone(snap)
    } catch (err) {
      reportError(`panel:${handler}`, err)
      showToast(`Agent plugins: ${err?.message || err}`, true)
    } finally {
      ui.busy = ''
      render(true)
    }
  }

  /** Says how it went from the agent tool's row in the new snapshot: the worker records a failure there and does not throw. */
  function report(snap, id, wanted, done) {
    const agent = agentOf(snap, id)
    if (!agent) return
    if (agent.status === wanted) showToast(`${agent.label}: ${done}`)
    else showToast(`${agent.label}: ${agentStateText(agent)}${agent.detail ? `. ${agent.detail}` : ''}`, true)
  }

  function install(id) {
    void send(`install:${id}`, 'agentPlugins.install', { agent: id }, (snap) => report(snap, id, 'installed', 'plugin installed'))
  }

  function remove(id) {
    if (ui.busy) return
    if (ui.confirmRemove !== id) {
      disarm()
      ui.confirmRemove = id
      confirmTimer = setTimeout(() => {
        disarm()
        render(true)
      }, CONFIRM_MS)
      render(true)
      return
    }
    void send(`remove:${id}`, 'agentPlugins.remove', { agent: id }, (snap) => report(snap, id, 'removed', 'plugin removed'))
  }

  function onClick(ev) {
    const button = ev.target?.closest?.('[data-agent-plugins-action]')
    if (!button || button.disabled) return
    const id = button.dataset.agent
    if (!agentOf(getSnapshot(), id)) return
    if (button.dataset.agentPluginsAction === 'install') install(id)
    else if (button.dataset.agentPluginsAction === 'remove') remove(id)
  }

  function onChange(ev) {
    const box = ev.target
    if (box?.dataset?.agentPluginsField !== 'auto') return
    const enabled = Boolean(box.checked)
    void send('auto', 'agentPlugins.setAutoInstall', { enabled }, () =>
      showToast(enabled ? 'Mentat installs its plugin into the agent tools when it starts' : 'Mentat no longer installs its plugin when it starts')
    )
  }

  function init(doc) {
    doc.addEventListener('click', onClick)
    doc.addEventListener('change', onChange)
  }

  return { ui, init }
}
