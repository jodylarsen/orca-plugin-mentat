/**
 * Whether the Mentat plugin is still in an agent tool, from the tool's own record. The shapes are
 * the ones Claude Code 2.1.358, Codex 0.180.0 and Antigravity 1.6.5 wrote in throwaway configurations.
 */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { MAX_RECORD_BYTES, claudeRecordState, codexRecordState, readToolRecord, toolRecordPath } from './agent-plugin-records'

const tempDirs: string[] = []
const tempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-tool-records-'))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})
const put = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

const CLAUDE_INSTALLED = JSON.stringify({
  version: 2,
  plugins: { 'mentat@mentat': [{ scope: 'user', installPath: '/c/plugins/cache/mentat/mentat/0.1.0', version: '0.1.0', entryDeclarations: { strict: true, relativeSource: './mentat' } }] }
})
const CODEX_INSTALLED = '[marketplaces.mentat]\nlast_updated = "2026-12-29T10:00:00Z"\nsource_type = "local"\nsource = "/state/agent-plugin"\n\n[plugins."mentat@mentat"]\nenabled = true\n'

describe('agent tool records: Claude Code', () => {
  it('finds the plugin in installed_plugins.json, and its absence', () => {
    assert.equal(claudeRecordState(CLAUDE_INSTALLED), 'present')
    assert.equal(claudeRecordState('{"version":2,"plugins":{}}'), 'absent')
    assert.equal(claudeRecordState('{"version":2,"plugins":{"other@mentat":[{}],"mentat@other":[{}]}}'), 'absent')
    assert.equal(claudeRecordState('{"version":2,"plugins":{"mentat@mentat":[]}}'), 'absent')
  })

  it('does not take a file of another shape for one without the plugin', () => {
    for (const bad of ['', 'not json', '[]', '{}', '{"plugins":[]}', '{"plugins":"mentat@mentat"}', 'null']) assert.throws(() => claudeRecordState(bad), Error, bad)
  })
})

describe('agent tool records: Codex', () => {
  it('finds the plugin table as Codex writes it', () => {
    assert.equal(codexRecordState(CODEX_INSTALLED), 'present')
    assert.equal(codexRecordState(CODEX_INSTALLED.replace('enabled = true', 'enabled = false')), 'disabled')
  })

  it('says absent when only the marketplace is left, as after codex plugin remove', () => {
    assert.equal(codexRecordState('[marketplaces.mentat]\nsource_type = "local"\nsource = "/state/agent-plugin"\n'), 'absent')
    assert.equal(codexRecordState(''), 'absent')
    assert.equal(codexRecordState('# [plugins."mentat@mentat"]\nmodel = "x"\n'), 'absent')
    assert.equal(codexRecordState('[plugins."other@mentat"]\nenabled = true\n[plugins."mentat@mentat-old"]\nenabled = true\n'), 'absent')
  })

  it('reads the other ways TOML can say the same', () => {
    assert.equal(codexRecordState("[plugins.'mentat@mentat']\nenabled = true\n"), 'present')
    assert.equal(codexRecordState('[ plugins . "mentat@mentat" ] # mine\nenabled=false # off\n'), 'disabled')
    assert.equal(codexRecordState('[plugins]\n"mentat@mentat" = { enabled = true }\n'), 'present')
    assert.equal(codexRecordState('[plugins]\n"mentat@mentat" = { enabled = false }\n'), 'disabled')
    assert.equal(codexRecordState('plugins."mentat@mentat".enabled = false\n'), 'disabled')
    assert.equal(codexRecordState('[plugins]\n"mentat@mentat".enabled = true\n'), 'present')
  })

  it('reads a comment right after the header, quoted keys and a byte order mark', () => {
    assert.equal(codexRecordState('[plugins."mentat@mentat"]# mine\nenabled = true\n'), 'present')
    assert.equal(codexRecordState('[plugins."mentat@mentat"]#mine\nenabled = false#off\n'), 'disabled')
    assert.equal(codexRecordState('["plugins"."mentat@mentat"]\n"enabled" = false\n'), 'disabled')
    assert.equal(codexRecordState("['plugins'.'mentat@mentat']\n'enabled' = true\n"), 'present')
    assert.equal(codexRecordState('[plugins]\n"mentat@mentat" = { "enabled" = false }\n'), 'disabled')
    assert.equal(codexRecordState('"plugins"."mentat@mentat"."enabled" = false\n'), 'disabled')
    assert.equal(codexRecordState('\uFEFF[plugins."mentat@mentat"]\nenabled = true\n'), 'present')
    assert.equal(codexRecordState('\uFEFF[plugins."mentat@mentat"]\nenabled = false\n'), 'disabled')
  })

  it('says unreadable, never absent, when the plugin is named in a form it does not know', () => {
    for (const odd of [
      'plugins = { "mentat@mentat" = { enabled = true } }\n',
      '[[plugins."mentat@mentat"]]\nenabled = true\n',
      '[plugins]\nlist = [\n  "mentat@mentat",\n]\n',
      'model = "x" # ok\nnote = "mentat@mentat"\n',
      '[plugins.mentat@mentat]\nenabled = true\n'
    ]) assert.equal(codexRecordState(odd), 'unreadable', odd)
    // Only in a comment of its own line: that names nothing.
    assert.equal(codexRecordState('  # [plugins."mentat@mentat"]\nmodel = "x"\n'), 'absent')
  })

  it('reports that form as an unreadable record with the reason', () => {
    const home = tempDir()
    put(path.join(home, '.codex', 'config.toml'), 'plugins = { "mentat@mentat" = { enabled = true } }\n')
    assert.deepEqual(readToolRecord('codex', { env: {}, home }), { state: 'unreadable', path: path.join(home, '.codex', 'config.toml'), reason: 'it names mentat@mentat in a form Mentat does not know' })
  })

  it('reads enabled only from the plugin\'s own table', () => {
    assert.equal(codexRecordState('[plugins."other@x"]\nenabled = false\n\n[plugins."mentat@mentat"]\nenabled = true\n\n[features]\nenabled = false\n'), 'present')
  })
})

describe('agent tool records: where they are', () => {
  const home = path.join(path.sep, 'home', 'u')
  it('uses the default folders under home', () => {
    assert.equal(toolRecordPath('claude', { env: {}, home }), path.join(home, '.claude', 'plugins', 'installed_plugins.json'))
    assert.equal(toolRecordPath('codex', { env: {}, home }), path.join(home, '.codex', 'config.toml'))
    assert.equal(toolRecordPath('antigravity', { env: {}, home }), path.join(home, '.gemini', 'config', 'plugins', 'mentat'))
  })

  it('follows CLAUDE_CONFIG_DIR and CODEX_HOME, and refuses a relative one', () => {
    const env = { CLAUDE_CONFIG_DIR: path.join(path.sep, 'cfg', 'c'), CODEX_HOME: path.join(path.sep, 'cfg', 'x') }
    assert.equal(toolRecordPath('claude', { env, home }), path.join(path.sep, 'cfg', 'c', 'plugins', 'installed_plugins.json'))
    assert.equal(toolRecordPath('codex', { env, home }), path.join(path.sep, 'cfg', 'x', 'config.toml'))
    assert.equal(toolRecordPath('claude', { env: { CLAUDE_CONFIG_DIR: 'cfg' }, home }), '')
    assert.deepEqual(readToolRecord('codex', { env: { CODEX_HOME: 'cfg' }, home }), { state: 'unreadable', path: '', reason: 'CODEX_HOME is not an absolute path' })
  })
})

describe('agent tool records: reading them', () => {
  it('reads each tool\'s record from its place', () => {
    const home = tempDir()
    const place = { env: {}, home }
    for (const id of ['claude', 'codex', 'antigravity'] as const) assert.equal(readToolRecord(id, place).state, 'absent', `${id}: nothing there yet`)
    put(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), CLAUDE_INSTALLED)
    put(path.join(home, '.codex', 'config.toml'), CODEX_INSTALLED)
    fs.mkdirSync(path.join(home, '.gemini', 'config', 'plugins', 'mentat'), { recursive: true })
    for (const id of ['claude', 'codex', 'antigravity'] as const) {
      assert.deepEqual(readToolRecord(id, place), { state: 'present', path: toolRecordPath(id, place) }, id)
    }
    fs.rmSync(path.join(home, '.gemini', 'config', 'plugins', 'mentat'), { recursive: true })
    assert.equal(readToolRecord('antigravity', place).state, 'absent')
  })

  it('says unreadable, never absent, for a record it cannot read', () => {
    const home = tempDir()
    const place = { env: {}, home }
    put(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), '{"version":2,"plugins":')
    fs.mkdirSync(path.join(home, '.codex', 'config.toml'), { recursive: true })
    put(path.join(home, '.gemini', 'config', 'plugins', 'mentat'), 'a file where the folder should be')
    assert.equal(readToolRecord('claude', place).state, 'unreadable')
    assert.deepEqual(readToolRecord('codex', place), { state: 'unreadable', path: path.join(home, '.codex', 'config.toml'), reason: 'it is not a regular file' })
    assert.equal(readToolRecord('antigravity', place).reason, 'it is not a folder')
    fs.rmSync(path.join(home, '.codex', 'config.toml'), { recursive: true })
    put(path.join(home, '.codex', 'config.toml'), `${CODEX_INSTALLED}${'#'.repeat(MAX_RECORD_BYTES)}`)
    assert.equal(readToolRecord('codex', place).reason, 'it is too large')
  })

  it('says unreadable for a file it may not open', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
    const home = tempDir()
    const file = path.join(home, '.codex', 'config.toml')
    put(file, CODEX_INSTALLED)
    fs.chmodSync(file, 0o000)
    assert.equal(readToolRecord('codex', { env: {}, home }).state, 'unreadable')
  })
})
