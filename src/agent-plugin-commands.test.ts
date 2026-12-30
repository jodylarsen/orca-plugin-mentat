/**
 * The command plans of Qwen Code and Hermes, and what counts as a good answer of each command.
 * The words are the ones Qwen Code 0.35.0 and Hermes Agent 0.22.5 printed in throwaway
 * configurations (`QWEN_HOME`, `HERMES_HOME`; `docs/agent-plugins.md`). No test here starts an
 * agent tool.
 */
import assert from 'node:assert/strict'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { AGENT_PLUGIN_AGENTS, installSteps, isAgentPluginAgentId, refreshSteps, removeSteps, stepLine, stepProblem, tookOut, type CommandStep, type RunResult } from './agent-plugin-commands'

const stable = '/state/agent-plugin'
const MCP = { command: 'node', args: ['--use-system-ca', '/plugin/src/pr-review-mcp-cli.ts', '--config', '/state/pr-review.json'] }
const said = (stdout: string, code = 0, stderr = ''): RunResult => ({ code, stdout, stderr, timedOut: false })
const plain = (steps: CommandStep[]) => steps.map((s) => (s.link ? `link:${s.link}` : s.args))

describe('agent plugin commands: the list', () => {
  it('knows Qwen Code and Hermes by the ids Orca gives them, and their commands', () => {
    assert.deepEqual(AGENT_PLUGIN_AGENTS.map((a) => [a.id, a.label, a.command]), [
      ['claude', 'Claude Code', 'claude'],
      ['codex', 'Codex', 'codex'],
      ['antigravity', 'Antigravity', 'agy'],
      ['qwen-code', 'Qwen Code', 'qwen'],
      ['hermes', 'Hermes', 'hermes']
    ])
    for (const id of ['qwen-code', 'hermes']) assert.equal(isAgentPluginAgentId(id), true, id)
    for (const bad of ['qwen', 'qwen_code', 'Hermes', 'hermes ', 'cursor', 'opencode', 'opencode2']) assert.equal(isAgentPluginAgentId(bad), false, bad)
  })
})

describe('agent plugin commands: Qwen Code', () => {
  it('installs the copy as an extension with consent, after taking out the one that is there', () => {
    // An install over an install is refused ("already installed. Please uninstall it first.").
    assert.deepEqual(plain(installSteps('qwen-code', stable, path.posix)), [
      ['extensions', 'uninstall', 'mentat'],
      ['extensions', 'install', '/state/agent-plugin/mentat', '--consent']
    ])
  })

  it('refreshes by the same two commands: update does not refresh a local install', () => {
    assert.deepEqual(refreshSteps('qwen-code', stable, path.posix), installSteps('qwen-code', stable, path.posix))
    for (const step of refreshSteps('qwen-code', stable, path.posix)) assert.notEqual(step.args[1], 'update')
  })

  it('removes with one uninstall', () => {
    assert.deepEqual(plain(removeSteps('qwen-code')), [['extensions', 'uninstall', 'mentat']])
  })

  it('takes an uninstall of what is not there for done, and nothing else that fails', () => {
    const [uninstall, install] = installSteps('qwen-code', stable, path.posix)
    assert.equal(stepProblem(uninstall, said('', 1, 'Extension not found. Use uninstall --slot to target another installed version.\n')), '')
    assert.equal(stepProblem(uninstall, said('Extension "mentat" successfully uninstalled.\n')), '')
    assert.match(stepProblem(uninstall, said('', 1, 'node: not found')), /^failed \(exit 1\)/)
    assert.match(stepProblem(install, said('', 1, 'Extension "mentat" is already installed. Please uninstall it first.')), /^failed \(exit 1\)/)
  })

  it('takes an install for done only when Qwen Code says so: without consent it asks, installs nothing and exits 0', () => {
    const install = installSteps('qwen-code', stable, path.posix)[1]
    assert.equal(stepProblem(install, said('You are installing an extension from Claude.\nExtension "mentat" installed successfully and enabled.\n')), '')
    assert.match(stepProblem(install, said('This extension will install the following skills:\nDo you want to continue? [Y/n]: \n')), /^gave an answer Mentat cannot read/)
    assert.match(stepProblem(install, said('')), /^gave an answer Mentat cannot read/)
  })
})

describe('agent plugin commands: Hermes', () => {
  it('links the skills first, then sets the MCP server with config set: the arguments of the MCP entry, then the command', () => {
    // The link needs the skills folder Hermes makes when it first runs: a Hermes that never ran gets no command.
    // The command comes last: a server with a command and no arguments is one Hermes would start.
    assert.deepEqual(plain(installSteps('hermes', stable, path.posix, MCP)), [
      'link:make',
      ['config', 'set', 'mcp_servers.mentat.args', '["--use-system-ca","/plugin/src/pr-review-mcp-cli.ts","--config","/state/pr-review.json"]'],
      ['config', 'set', 'mcp_servers.mentat.command', 'node']
    ])
    assert.deepEqual(refreshSteps('hermes', stable, path.posix, MCP), installSteps('hermes', stable, path.posix, MCP))
  })

  it('never runs mcp add, which asks and cancels without a terminal', () => {
    const all = [...installSteps('hermes', stable, path.posix, MCP), ...installSteps('hermes', stable, path.posix, null), ...refreshSteps('hermes', stable, path.posix, MCP), ...removeSteps('hermes')]
    for (const step of all) assert.notDeepEqual(step.args.slice(0, 2), ['mcp', 'add'])
  })

  it('without the review tools links the skills and takes the server out', () => {
    assert.deepEqual(plain(installSteps('hermes', stable, path.posix, null)), ['link:make', ['mcp', 'remove', 'mentat']])
    assert.deepEqual(plain(installSteps('hermes', stable, path.posix)), ['link:make', ['mcp', 'remove', 'mentat']])
  })

  it('removes the server with mcp remove, then the link', () => {
    assert.deepEqual(plain(removeSteps('hermes')), [['mcp', 'remove', 'mentat'], 'link:remove'])
  })

  it('takes config set for done only when Hermes says it set that key: an unknown key exits 0 too', () => {
    const [, args, command] = installSteps('hermes', stable, path.posix, MCP)
    assert.equal(stepProblem(command, said('✓ Set mcp_servers.mentat.command = node in /home/u/.hermes/config.yaml\n')), '')
    assert.equal(stepProblem(args, said("✓ Set mcp_servers.mentat.args = ['--use-system-ca'] in /home/u/.hermes/config.yaml\n")), '')
    assert.match(stepProblem(command, said('  Did you mean: mcp_servers.mentat.command\n  (Use --force to skip this notice.)\n')), /^gave an answer Mentat cannot read/)
    assert.match(stepProblem(args, said('✓ Set mcp_servers.mentat.command = node in /x\n')), /^gave an answer Mentat cannot read/, 'the other key')
    assert.match(stepProblem(command, said('', 2, 'boom')), /^failed \(exit 2\)/)
  })

  it('takes mcp remove for done when the server was removed or was not there, and not when it was cancelled', () => {
    const remove = removeSteps('hermes')[0]
    assert.equal(stepProblem(remove, said("  Remove server 'mentat'? [Y/n]: \n  ✓ Removed 'mentat' from config\n  ✓ Cleaned up OAuth tokens\n")), '')
    assert.equal(stepProblem(remove, said("  ✗ Server 'mentat' not found in config.\n")), '')
    assert.match(stepProblem(remove, said("  Remove server 'mentat'? [Y/n]: \n  Cancelled.\n")), /^gave an answer Mentat cannot read/)
  })

  it('tells a removal that took something out from one that found nothing', () => {
    const remove = removeSteps('hermes')[0]
    assert.equal(tookOut(remove, said("  ✓ Removed 'mentat' from config\n")), true)
    assert.equal(tookOut(remove, said("  ✗ Server 'mentat' not found in config.\n")), false)
    const uninstall = removeSteps('qwen-code')[0]
    assert.equal(tookOut(uninstall, said('Extension "mentat" successfully uninstalled.\n')), true)
    assert.equal(tookOut(uninstall, said('', 1, 'Extension not found.')), false)
    assert.equal(tookOut(uninstall, { code: null, stdout: '', stderr: '', timedOut: false, error: 'ENOENT' }), false)
    assert.equal(tookOut(uninstall, { code: null, stdout: '', stderr: '', timedOut: true }), false)
    assert.equal(tookOut(installSteps('qwen-code', stable, path.posix)[1], said('Extension "mentat" installed successfully and enabled.\n')), false, 'no removal step')
  })

  it('names a link step in the log without a command line', () => {
    assert.equal(stepLine('hermes', { args: [], link: 'make' }), 'hermes: link skills/mentat to the copy')
    assert.equal(stepLine('hermes', { args: [], link: 'remove' }), 'hermes: remove the link skills/mentat')
    assert.equal(stepLine('hermes', { args: ['mcp', 'remove', 'mentat'] }), 'hermes mcp remove mentat')
  })
})
