// The Review tab's Agent plugins card: the Mentat plugin in each agent tool on this machine.
// Pure: builds an HTML string from the snapshot's `agentPlugins` and the controller's state
// (agent-plugins-actions.js). Every text in it may come from an agent tool, so all of it is escaped.
import { esc } from './mindmap.js'

/** An agent tool's state in the owner's words. An unknown state reads as not checked. */
export function agentStateText(agent) {
  if (agent.recordLost) return 'Record lost'
  if (agent.status === 'installed') return agent.stale ? 'Installed, out of date' : 'Installed'
  if (agent.status === 'failed') return agent.removedByOwner ? 'Removal failed' : 'Install failed'
  if (agent.status === 'not-found') return 'Not found on this machine'
  if (agent.status === 'removed') return 'Removed by you'
  if (agent.status === 'off') return 'Not installed'
  return 'Not checked yet'
}

/**
 * Whether headless sessions of the tool may start a review: Mentat writes an allow rule for the
 * review tool into Codex's, Antigravity's and Qwen Code's settings. `unknown`: Mentat cannot tell
 * (a file or a record it cannot read). Hermes asks for no approval, so it gets no rule, and the row
 * says so while its server is there and switched on. Cursor and opencode get no rule and are
 * `unknown`: what their headless sessions do without one could not be established, and the row
 * says why below. Nothing for a tool that gets no rule otherwise, has no plugin or has it without the
 * review tools.
 */
export function headlessText(agent) {
  if (agent.status !== 'installed' || !agent.hasTools) return ''
  // A server that is switched off or cannot be read is said first: the tool's default allows nothing then.
  if (agent.headlessByDefault && agent.headless === 'allowed') return 'headless sessions may start a review: this tool asks for no approval, so Mentat writes no allow rule'
  if (agent.headless === 'allowed') return 'headless sessions may start a review'
  if (agent.headless === 'unknown') return 'Mentat cannot tell whether headless sessions may start a review'
  return agent.headless === 'not-allowed' ? 'headless sessions cannot start a review' : ''
}

const STATE_CLASS = { installed: 'c-done', failed: 'c-error' }

/** How the plugin gets into a tool Mentat runs no command of (`agent.placed`), and what Remove does there. */
const PLACED = {
  cursor: {
    how: 'Mentat runs no command of this tool: it keeps a copy of the plugin in the folder plugins/local/mentat of Cursor, without the plugin\'s hooks.',
    remove: 'Removing deletes the folder plugins/local/mentat of Cursor, as long as it is still what Mentat placed there.'
  },
  opencode: {
    how: "Mentat runs no command of this tool: it keeps its server and its skills folder in opencode's configuration file, and changes nothing else in it. It writes them in the form opencode 1.18.24 and later read, and cannot tell the version of yours, so it puts them into a file that has none of them only when you press Install.",
    remove: "Removing takes Mentat's two entries out of opencode's configuration file; a server named mentat that Mentat did not write stays."
  }
}

function agentRow(agent, ui, off, stateUnreadable) {
  const id = esc(agent.id)
  const installed = agent.status === 'installed'
  const busyInstall = ui.busy === `install:${agent.id}`
  const busyRemove = ui.busy === `remove:${agent.id}`
  const armed = ui.confirmRemove === agent.id
  // Remove is for what is, or may still be, in the agent tool: an install, or anything that failed half way.
  // Also for what Mentat no longer knows: a lost record, and every tool while the stored state cannot be read.
  const notKnown = agent.recordLost === true || (stateUnreadable && agent.status === 'unknown')
  const canRemove = installed || agent.status === 'failed' || notKnown
  const facts = installed
    ? [agent.pluginVersion ? `version ${esc(agent.pluginVersion)}` : '', agent.hasTools ? 'with the review tools' : 'skills only, without the review tools', headlessText(agent)].filter(Boolean)
    : []
  const hints = []
  const placed = agent.placed === true && Object.hasOwn(PLACED, agent.id) ? PLACED[agent.id] : null
  if (placed) hints.push(armed ? placed.remove : placed.how)
  // What to add by hand where Mentat could not edit the tool's file: the worker's text, with the paths of this machine.
  if (typeof agent.byHand === 'string' && agent.byHand) hints.push(agent.byHand)
  if (installed && agent.stale) hints.push('This Mentat has a newer plugin. Press Reinstall to bring it up to date.')
  if (!agent.found && ['installed', 'failed', 'removed'].includes(agent.status)) hints.push('Its command is not on PATH now, so nothing can be changed here.')
  if (agent.status === 'not-found') hints.push('Mentat looks for it on PATH when it starts, and when you press Install.')
  if (agent.recordLost) hints.push('Mentat leaves this tool as it is until you press Install or Remove.')
  else if (agent.status === 'removed') hints.push('Mentat leaves it out at every start until you press Install.')
  // Codex takes the plugin's whole table out of its config.toml, with what the owner set under it.
  if (armed && agent.id === 'codex') hints.push("Removing the plugin from Codex also removes any approval for its tools that you set in Codex's config.toml.")
  const spinner = '<span class="mm-spinner" aria-hidden="true"></span> '
  const installLabel = busyInstall ? `${spinner}Installing` : installed ? 'Reinstall' : 'Install'
  const removeLabel = busyRemove ? `${spinner}Removing` : armed ? 'Press again to remove' : 'Remove'
  return `
      <div class="agent-plugin-row" data-agent="${id}">
        <div class="agent-plugin-head">
          <b>${esc(agent.label)}</b>
          <span class="pill ${installed && agent.stale ? 'c-waiting' : Object.hasOwn(STATE_CLASS, agent.status) ? STATE_CLASS[agent.status] : ''}">${esc(agentStateText(agent))}</span>
          ${facts.map((f) => `<span class="ins-k">${f}</span>`).join('')}
          <span class="agent-plugin-buttons">
            <button type="button" class="mm-btn" data-agent-plugins-action="install" data-agent="${id}"${off ? ' disabled' : ''}>${installLabel}</button>
            <button type="button" class="mm-btn${armed ? ' is-armed' : ''}" data-agent-plugins-action="remove" data-agent="${id}"${off || !canRemove ? ' disabled' : ''}>${removeLabel}</button>
          </span>
        </div>
        ${agent.executable ? `<div class="ins-k agent-plugin-path">${esc(agent.executable)}</div>` : ''}
        ${hints.map((h) => `<div class="ins-k">${esc(h)}</div>`).join('')}
        ${agent.detail ? `<div class="ins-k c-error">${esc(agent.detail)}</div>` : ''}
        ${agent.headlessDetail ? `<div class="ins-k${placed ? '' : ' c-error'}">${esc(agent.headlessDetail)}</div>` : ''}
      </div>`
}

/**
 * The card. `view` is the snapshot's `agentPlugins`; `ui` is the controller's state: `busy`
 * ('install:<id>', 'remove:<id>', 'auto' or '') and `confirmRemove` (the id whose Remove waits for
 * its second press).
 */
export function agentPluginsHtml(view, ui = {}) {
  if (!view) return '<div class="card agent-plugins"><div class="card-title">Agent plugins</div><div class="ins-k">Not loaded yet.</div></div>'
  const off = Boolean(ui.busy) || !view.available
  return `
    <div class="card agent-plugins">
      <div class="card-title"><span>Agent plugins</span><span class="ins-k">${view.pluginVersion ? `plugin ${esc(view.pluginVersion)}` : ''}</span></div>
      <div class="ins-k">Mentat's plugin for coding agents: skills for working unattended, and the review tools. It goes into the user-level configuration of each agent tool found on this machine.</div>
      ${view.available ? '' : '<div class="ins-k c-error">The installer is not available in this Mentat, so nothing here can be changed.</div>'}
      ${view.problem ? `<div class="ins-k c-error">${esc(view.problem)}</div>` : ''}
      ${view.hasTools ? '' : '<div class="ins-k">This Mentat has no review tool server for agents, so the plugin is installed with its skills only.</div>'}
      ${view.agents.map((agent) => agentRow(agent, ui, off, view.stateUnreadable === true)).join('')}
      <label class="review-row agent-plugin-auto"><input type="checkbox" data-agent-plugins-field="auto"${view.autoInstall ? ' checked' : ''}${off ? ' disabled' : ''}> Install and keep current when Mentat starts</label>
      <div class="ins-k">The agent tools read the plugin from <span class="agent-plugin-path">${esc(view.stableDir)}</span>, a copy that stays in place when Mentat is updated.</div>
    </div>`
}
