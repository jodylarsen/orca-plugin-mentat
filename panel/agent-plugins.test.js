import test from 'node:test'
import assert from 'node:assert/strict'
import { agentPluginsHtml, agentStateText } from './agent-plugins.js'

const XSS = '<img src=x onerror="alert(1)">'
const agent = (over = {}) => ({
  id: 'claude',
  label: 'Claude Code',
  status: 'installed',
  found: true,
  executable: '/usr/bin/claude',
  pluginVersion: '0.1.0',
  hasTools: true,
  stale: false,
  removedByOwner: false,
  detail: '',
  at: '2026-12-29T12:00:00.000Z',
  ...over
})
const view = (over = {}) => ({
  autoInstall: true,
  stableDir: '/home/u/.local/state/mentat/agent-plugin',
  pluginVersion: '0.1.0',
  hasTools: true,
  problem: '',
  available: true,
  agents: [agent(), agent({ id: 'codex', label: 'Codex', executable: '/usr/bin/codex' }), agent({ id: 'antigravity', label: 'Antigravity', executable: '/usr/bin/agy' })],
  ...over
})
/** The HTML of one agent tool's row. */
const row = (html, id) => new RegExp(`<div class="agent-plugin-row" data-agent="${id}">[\\s\\S]*?</div>\\s*</div>`).exec(html)?.[0] ?? ''

test('agent plugins: one row for each agent tool, with its state, version and tools', () => {
  const html = agentPluginsHtml(view(), {})
  assert.match(html, /Agent plugins/)
  for (const id of ['claude', 'codex', 'antigravity']) assert.match(row(html, id), /Installed/, id)
  assert.match(row(html, 'claude'), /Claude Code/)
  assert.match(row(html, 'claude'), /version 0\.1\.0/)
  assert.match(row(html, 'claude'), /with the review tools/)
  assert.match(row(html, 'claude'), /data-agent-plugins-action="install" data-agent="claude"[^>]*>Reinstall</)
  assert.match(row(html, 'claude'), /data-agent-plugins-action="remove" data-agent="claude"[^>]*>Remove</)
  assert.doesNotMatch(row(html, 'claude'), /disabled/)
})

test('agent plugins: says where the stable copy is and shows the setting ticked', () => {
  const html = agentPluginsHtml(view(), {})
  assert.match(html, /\/home\/u\/\.local\/state\/mentat\/agent-plugin/)
  assert.match(html, /data-agent-plugins-field="auto" checked/)
  assert.doesNotMatch(agentPluginsHtml(view({ autoInstall: false }), {}), /data-agent-plugins-field="auto" checked/)
})

test('agent plugins: every state in words', () => {
  assert.equal(agentStateText(agent()), 'Installed')
  assert.equal(agentStateText(agent({ stale: true })), 'Installed, out of date')
  assert.equal(agentStateText(agent({ status: 'failed' })), 'Install failed')
  assert.equal(agentStateText(agent({ status: 'failed', removedByOwner: true })), 'Removal failed')
  assert.equal(agentStateText(agent({ status: 'not-found', found: false })), 'Not found on this machine')
  assert.equal(agentStateText(agent({ status: 'removed', removedByOwner: true })), 'Removed by you')
  assert.equal(agentStateText(agent({ status: 'off' })), 'Not installed')
  assert.equal(agentStateText(agent({ status: 'unknown' })), 'Not checked yet')
  assert.equal(agentStateText(agent({ status: 'something-new' })), 'Not checked yet')
})

test('agent plugins: an agent tool that is not installed offers Install and no Remove', () => {
  for (const status of ['off', 'removed', 'unknown']) {
    const html = row(agentPluginsHtml(view({ agents: [agent({ status, pluginVersion: '', hasTools: false })] }), {}), 'claude')
    assert.match(html, /data-agent-plugins-action="install" data-agent="claude">Install</, status)
    assert.doesNotMatch(html, /version/, status)
    assert.doesNotMatch(html, /review tools/, status)
  }
  const off = row(agentPluginsHtml(view({ agents: [agent({ status: 'off' })] }), {}), 'claude')
  assert.match(off, /data-agent-plugins-action="remove" data-agent="claude" disabled/)
  for (const status of ['removed', 'unknown']) {
    assert.match(row(agentPluginsHtml(view({ agents: [agent({ status })] }), {}), 'claude'), /data-agent-plugins-action="remove" data-agent="claude" disabled/, status)
  }
})

test('agent plugins: after any failure both Install and Remove are offered, since part of the plugin may be in the agent tool', () => {
  for (const removedByOwner of [false, true]) {
    const html = row(agentPluginsHtml(view({ agents: [agent({ status: 'failed', removedByOwner, pluginVersion: '', detail: 'x failed' })] }), {}), 'claude')
    assert.match(html, /data-agent-plugins-action="install" data-agent="claude">Install</)
    assert.match(html, /data-agent-plugins-action="remove" data-agent="claude">Remove</)
    assert.doesNotMatch(html, /version/)
  }
})

test('agent plugins: says when a known agent tool is not on PATH now', () => {
  const html = row(agentPluginsHtml(view({ agents: [agent({ found: false, executable: '' })] }), {}), 'claude')
  assert.match(html, /Installed/)
  assert.match(html, /Its command is not on PATH now/)
  assert.doesNotMatch(row(agentPluginsHtml(view(), {}), 'claude'), /not on PATH now/)
})

test('agent plugins: an agent tool that was not found can be looked for again with Install, and has no Remove', () => {
  const html = row(agentPluginsHtml(view({ agents: [agent({ status: 'not-found', found: false, executable: '' })] }), {}), 'claude')
  assert.match(html, /Not found on this machine/)
  assert.match(html, /looks for it on PATH when it starts, and when you press Install/)
  assert.match(html, /data-agent-plugins-action="install" data-agent="claude">Install</)
  assert.match(html, /data-agent-plugins-action="remove" data-agent="claude" disabled/)
})

test('agent plugins: says when the plugin came without the review tools', () => {
  assert.match(row(agentPluginsHtml(view({ agents: [agent({ hasTools: false })] }), {}), 'claude'), /skills only, without the review tools/)
  assert.match(agentPluginsHtml(view({ hasTools: false }), {}), /This Mentat has no review tool server for agents/)
  assert.doesNotMatch(agentPluginsHtml(view(), {}), /This Mentat has no review tool server for agents/)
})

test('agent plugins: shows the last problem of an agent tool and the problem of the whole', () => {
  const html = agentPluginsHtml(view({ problem: 'The agent plugin cannot be read', agents: [agent({ status: 'failed', detail: 'claude plugin install failed (exit 1): no' })] }), {})
  assert.match(row(html, 'claude'), /<div class="ins-k c-error">claude plugin install failed \(exit 1\): no<\/div>/)
  assert.match(html, /<div class="ins-k c-error">The agent plugin cannot be read<\/div>/)
})

test('agent plugins: an out-of-date install says what to press', () => {
  const html = row(agentPluginsHtml(view({ agents: [agent({ stale: true })] }), {}), 'claude')
  assert.match(html, /Installed, out of date/)
  assert.match(html, /Press Reinstall/)
})

test('agent plugins: Remove asks for a second press, for that agent tool only', () => {
  const html = agentPluginsHtml(view(), { confirmRemove: 'codex' })
  assert.match(row(html, 'codex'), /class="mm-btn is-armed" data-agent-plugins-action="remove" data-agent="codex">Press again to remove</)
  assert.match(row(html, 'claude'), /data-agent-plugins-action="remove" data-agent="claude">Remove</)
})

test('agent plugins: while a request runs, every control is off and the pressed button says so', () => {
  const html = agentPluginsHtml(view(), { busy: 'install:codex' })
  assert.match(row(html, 'codex'), /data-agent-plugins-action="install" data-agent="codex" disabled><span class="mm-spinner" aria-hidden="true"><\/span> Installing/)
  assert.match(row(html, 'claude'), /data-agent-plugins-action="install" data-agent="claude" disabled>Reinstall</)
  assert.match(html, /data-agent-plugins-field="auto" checked disabled/)
  assert.match(row(agentPluginsHtml(view(), { busy: 'remove:claude' }), 'claude'), /Removing/)
})

test('agent plugins: with the installer not available, says so and turns every control off', () => {
  const html = agentPluginsHtml(view({ available: false }), {})
  assert.match(html, /not available/)
  assert.equal((html.match(/<button[^>]*>/g) || []).every((b) => / disabled/.test(b)), true)
  assert.match(html, /data-agent-plugins-field="auto" checked disabled/)
})

test('agent plugins: not loaded yet', () => {
  assert.match(agentPluginsHtml(undefined, {}), /Not loaded yet/)
})

test('agent plugins: every text that came from an agent tool or the machine is escaped', () => {
  const html = agentPluginsHtml(
    view({
      stableDir: `/state/${XSS}`,
      pluginVersion: XSS,
      problem: XSS,
      agents: [agent({ id: XSS, label: XSS, executable: XSS, pluginVersion: XSS, detail: XSS, at: XSS, status: XSS }), agent({ id: 'codex', detail: XSS, status: 'failed' }), agent({ id: 'antigravity', pluginVersion: XSS })]
    }),
    { busy: XSS, confirmRemove: XSS }
  )
  assert.equal(html.includes('<img'), false)
  assert.equal(html.includes('onerror="'), false)
  assert.equal(html.split('&lt;img').length - 1, 11, 'the texts are there, escaped')
})

test('agent plugins: with the stored state lost, a tool nothing is known of offers Remove as the problem text says', () => {
  const unknown = (id, label) => agent({ id, label, status: 'unknown', found: false, executable: '', pluginVersion: '', hasTools: false, at: '' })
  const agents = [unknown('claude', 'Claude Code'), unknown('codex', 'Codex'), unknown('antigravity', 'Antigravity')]
  const lost = agentPluginsHtml(view({ agents, stateUnreadable: true, problem: 'Press Install or Remove for an agent tool to start the record again.' }), {})
  for (const id of ['claude', 'codex', 'antigravity']) {
    assert.match(row(lost, id), /data-agent-plugins-action="remove"[^>]*>Remove</, id)
    assert.doesNotMatch(row(lost, id), /disabled/, id)
    assert.match(row(lost, id), /Not checked yet/, id)
  }
  // Without that problem, a tool nothing is known of has nothing to remove.
  const first = agentPluginsHtml(view({ agents, stateUnreadable: false }), {})
  assert.match(row(first, 'codex'), /data-agent-plugins-action="remove" data-agent="codex" disabled>Remove</)
})

test('agent plugins: a tool whose record was lost says so, not that the owner removed it, and offers both buttons', () => {
  const lostRecord = agent({ id: 'codex', label: 'Codex', status: 'removed', removedByOwner: true, recordLost: true, pluginVersion: '', hasTools: false, detail: "Mentat's record of this plugin was lost." })
  assert.equal(agentStateText(lostRecord), 'Record lost')
  const html = agentPluginsHtml(view({ agents: [agent(), lostRecord, agent({ id: 'antigravity', label: 'Antigravity', status: 'removed', removedByOwner: true })] }), {})
  assert.match(row(html, 'codex'), /Record lost/)
  assert.doesNotMatch(row(html, 'codex'), /Removed by you/)
  assert.match(row(html, 'codex'), /data-agent-plugins-action="install" data-agent="codex">Install</)
  assert.match(row(html, 'codex'), /data-agent-plugins-action="remove" data-agent="codex">Remove</)
  assert.match(row(html, 'codex'), /Mentat leaves this tool as it is until you press Install or Remove\./)
  // A tool the owner did remove is worded as before and has no Remove.
  assert.match(row(html, 'antigravity'), /Removed by you/)
  assert.match(row(html, 'antigravity'), /data-agent-plugins-action="remove" data-agent="antigravity" disabled>Remove</)
})

test('agent plugins: says for Codex and Antigravity whether headless sessions may start a review', () => {
  const agents = [
    agent(),
    agent({ id: 'codex', label: 'Codex', headless: 'allowed', headlessDetail: '' }),
    agent({ id: 'antigravity', label: 'Antigravity', headless: 'not-allowed', headlessDetail: `Headless Antigravity sessions cannot start a review: ${XSS}` })
  ]
  const html = agentPluginsHtml(view({ agents }), {})
  assert.match(row(html, 'codex'), /headless sessions may start a review/)
  assert.doesNotMatch(row(html, 'codex'), /cannot start a review/)
  assert.match(row(html, 'antigravity'), /headless sessions cannot start a review/)
  assert.match(row(html, 'antigravity'), /c-error">Headless Antigravity sessions cannot start a review: &lt;img/)
  assert.doesNotMatch(html, /<img/)
  // Claude Code gets no rule, so its row says nothing of it.
  assert.doesNotMatch(row(html, 'claude'), /headless/i)
})

test('agent plugins: says nothing of headless reviews for a tool without the plugin or without the review tools', () => {
  const agents = [
    agent({ id: 'codex', label: 'Codex', status: 'removed', removedByOwner: true, headless: 'not-allowed', headlessDetail: '' }),
    agent({ id: 'antigravity', label: 'Antigravity', hasTools: false, headless: 'allowed', headlessDetail: '' })
  ]
  const html = agentPluginsHtml(view({ agents }), {})
  assert.doesNotMatch(html, /headless sessions/)
  // A problem with taking the rule out is still shown after a Remove.
  const left = agentPluginsHtml(view({ agents: [agent({ id: 'codex', label: 'Codex', status: 'removed', removedByOwner: true, headless: 'not-allowed', headlessDetail: 'Mentat could not look for its allow rule' })] }), {})
  assert.match(row(left, 'codex'), /c-error">Mentat could not look for its allow rule/)
})

test('agent plugins: says so when Mentat cannot tell whether headless sessions may start a review', () => {
  const html = agentPluginsHtml(view({ agents: [agent({ id: 'codex', label: 'Codex', headless: 'unknown', headlessDetail: 'Mentat cannot tell whether headless Codex sessions may start a review: x' })] }), {})
  assert.match(row(html, 'codex'), /Mentat cannot tell whether headless sessions may start a review/)
  assert.doesNotMatch(row(html, 'codex'), />headless sessions (may|cannot) start a review</)
})

test('agent plugins: before the second press of Remove for Codex, says that its own approvals for the plugin go too', () => {
  const agents = [agent({ id: 'codex', label: 'Codex' }), agent({ id: 'antigravity', label: 'Antigravity' })]
  const armed = agentPluginsHtml(view({ agents }), { confirmRemove: 'codex' })
  assert.match(row(armed, 'codex'), /also removes any approval for its tools that you set in Codex/)
  assert.doesNotMatch(row(armed, 'antigravity'), /also removes any approval/)
  assert.doesNotMatch(agentPluginsHtml(view({ agents }), {}), /also removes any approval/)
  assert.doesNotMatch(agentPluginsHtml(view({ agents }), { confirmRemove: 'antigravity' }), /also removes any approval/)
})

test('agent plugins: rows for Qwen Code and Hermes like the others, and Hermes needs no allow rule', () => {
  const agents = [
    agent({ id: 'qwen-code', label: 'Qwen Code', executable: '/usr/bin/qwen', headless: 'allowed', headlessDetail: '', headlessByDefault: false }),
    agent({ id: 'hermes', label: 'Hermes', executable: '/usr/bin/hermes', headless: 'allowed', headlessDetail: '', headlessByDefault: true })
  ]
  const html = agentPluginsHtml(view({ agents }), {})
  for (const id of ['qwen-code', 'hermes']) {
    assert.match(row(html, id), /Installed/, id)
    assert.match(row(html, id), new RegExp(`data-agent-plugins-action="install" data-agent="${id}"[^>]*>Reinstall<`))
  }
  assert.match(row(html, 'qwen-code'), /headless sessions may start a review/)
  assert.doesNotMatch(row(html, 'qwen-code'), /asks for no approval/)
  assert.match(row(html, 'hermes'), /headless sessions may start a review: this tool asks for no approval, so Mentat writes no allow rule/)
  const skillsOnly = agentPluginsHtml(view({ agents: [agent({ id: 'hermes', label: 'Hermes', hasTools: false, headless: '', headlessByDefault: true })] }), {})
  assert.doesNotMatch(row(skillsOnly, 'hermes'), /headless/i)
})

test('agent plugins: a Hermes whose server is switched off or cannot be read is not said to allow headless reviews', () => {
  const hermes = (over) => agent({ id: 'hermes', label: 'Hermes', executable: '/usr/bin/hermes', headlessByDefault: true, ...over })
  const off = agentPluginsHtml(view({ agents: [hermes({ headless: 'not-allowed', headlessDetail: 'Headless Hermes sessions cannot start a review: the server mentat is switched off.' })] }), {})
  assert.match(row(off, 'hermes'), /headless sessions cannot start a review/)
  assert.match(row(off, 'hermes'), /the server mentat is switched off/)
  assert.doesNotMatch(row(off, 'hermes'), /asks for no approval/)
  const blind = agentPluginsHtml(view({ agents: [hermes({ headless: 'unknown', headlessDetail: 'x' })] }), {})
  assert.match(row(blind, 'hermes'), /Mentat cannot tell whether headless sessions may start a review/)
  assert.doesNotMatch(row(blind, 'hermes'), /asks for no approval/)
})

test('agent plugins: rows for Cursor and opencode say how the plugin gets there, and that headless reviews are not known', () => {
  const agents = [
    agent({ id: 'cursor', label: 'Cursor', executable: '/usr/bin/cursor-agent', placed: true, headless: 'unknown', headlessDetail: 'Mentat writes no allow rule for Cursor: why.', headlessByDefault: false }),
    agent({ id: 'opencode', label: 'opencode', executable: '/usr/bin/opencode', placed: true, headless: 'unknown', headlessDetail: `Mentat writes no allow rule for opencode: ${XSS}`, headlessByDefault: false })
  ]
  const html = agentPluginsHtml(view({ agents }), {})
  for (const id of ['cursor', 'opencode']) {
    assert.match(row(html, id), /Installed/, id)
    assert.match(row(html, id), new RegExp(`data-agent-plugins-action="install" data-agent="${id}"[^>]*>Reinstall<`))
    assert.match(row(html, id), new RegExp(`data-agent-plugins-action="remove" data-agent="${id}"`))
    assert.match(row(html, id), /Mentat cannot tell whether headless sessions may start a review/, id)
    assert.match(row(html, id), /Mentat runs no command of this tool/, id)
  }
  assert.match(row(html, 'cursor'), /a copy of the plugin in the folder plugins\/local\/mentat of Cursor/)
  assert.match(row(html, 'opencode'), /its server and its skills folder in opencode&#39;s configuration file/)
  // Which opencode reads what Mentat writes, and that the first entries wait for the owner's press.
  assert.match(row(html, 'opencode'), /opencode 1\.18\.24 and later/)
  assert.match(row(html, 'opencode'), /only when you press Install/)
  assert.doesNotMatch(row(html, 'cursor'), /1\.18\.24/)
  // Why no rule is written is an explanation, not a failure.
  assert.match(row(html, 'cursor'), /<div class="ins-k">Mentat writes no allow rule for Cursor: why\.<\/div>/)
  assert.doesNotMatch(row(html, 'cursor'), /c-error/)
  assert.doesNotMatch(html, /<img/)
  // A row of another tool has neither line, and its headless problem is still one.
  const other = agentPluginsHtml(view({ agents: [agent({ id: 'codex', label: 'Codex', headless: 'unknown', headlessDetail: 'The rule could not be written.' })] }), {})
  assert.doesNotMatch(row(other, 'codex'), /runs no command/)
  assert.match(row(other, 'codex'), /<div class="ins-k c-error">The rule could not be written\.<\/div>/)
  // Not installed: only how it would get there.
  const off = agentPluginsHtml(view({ agents: [agent({ id: 'cursor', label: 'Cursor', status: 'off', placed: true, headless: '' })] }), {})
  assert.match(row(off, 'cursor'), /Mentat runs no command of this tool/)
  assert.doesNotMatch(row(off, 'cursor'), /headless/)
  // What to add by hand is shown as it is, escaped.
  const failed = agentPluginsHtml(view({ agents: [agent({ id: 'opencode', label: 'opencode', status: 'failed', placed: true, headless: '', detail: 'It is too large.', byHand: 'Merge { "mcp": { "servers": { "mentat": ["<args>"] } } } into it.' })] }), {})
  assert.match(row(failed, 'opencode'), /<div class="ins-k">Merge \{ &quot;mcp&quot;: \{ &quot;servers&quot;: \{ &quot;mentat&quot;: \[&quot;&lt;args&gt;&quot;\] \} \} \} into it\.<\/div>/)
  assert.doesNotMatch(row(html, 'opencode'), /Merge/)
  // Removing the folder is said before the second press.
  assert.match(row(agentPluginsHtml(view({ agents }), { confirmRemove: 'cursor' }), 'cursor'), /deletes the folder/)
  assert.match(row(agentPluginsHtml(view({ agents }), { confirmRemove: 'opencode' }), 'opencode'), /takes Mentat&#39;s two entries out/)
})
