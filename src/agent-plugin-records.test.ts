/**
 * Whether the Mentat plugin is still in an agent tool, from the tool's own record. The shapes are
 * the ones Claude Code 2.1.358, Codex 0.180.0 and Antigravity 1.6.5 wrote in throwaway configurations.
 */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { scanToml } from './agent-plugin-allow-rule-toml'
import { MAX_ENTRY_ARGS, blankEnds, hermesRecord } from './agent-plugin-hermes-record'
import { MAX_RECORD_BYTES, claudeRecordState, codexRecordState, hermesRecordState, qwenRecordState, readToolRecord, toolRecordPath } from './agent-plugin-records'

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

  it('reads past the trust Codex records for the plugin\'s hook, which says nothing of the plugin', () => {
    const trust = '[hooks.state."mentat@mentat:hooks/hooks.json:pre_tool_use:0:0"]\ntrusted_hash = "sha256:81ab"\ntrusted_content_hash = "sha256:85f9"\n'
    assert.equal(codexRecordState(`${trust}\n[plugins."mentat@mentat"]\nenabled = true\n`), 'present')
    assert.equal(codexRecordState(`[plugins."mentat@mentat"]\nenabled = false\n\n${trust}`), 'disabled')
    // Codex may keep the trust after the plugin is removed: it does not stand for the plugin.
    assert.equal(codexRecordState(trust), 'absent')
    // A hook switched off is not the plugin switched off.
    assert.equal(codexRecordState(`[plugins."mentat@mentat"]\nenabled = true\n\n[hooks.state."mentat@mentat:hooks/hooks.json:pre_tool_use:0:0"]\nenabled = false\n`), 'present')
    assert.equal(codexRecordState("[ hooks . state . 'mentat@mentat:hooks/hooks.json:pre_tool_use:0:0' ] # trusted\n"), 'absent')
    for (const odd of [
      '[hooks."mentat@mentat:hooks/hooks.json:pre_tool_use:0:0"]\n',
      '[[hooks.state."mentat@mentat:hooks/hooks.json:pre_tool_use:0:0"]]\n',
      '[hooks.state]\n"mentat@mentat:hooks/hooks.json:pre_tool_use:0:0" = { trusted_hash = "x" }\n',
      // Only the whole name of a hook: a file, an event and two numbers.
      '[hooks.state."mentat@mentat:"]\n',
      "[hooks.state.'mentat@mentat:']\n",
      '[hooks.state."mentat@mentat:hooks/hooks.json:pre_tool_use:0"]\n',
      '[hooks.state."mentat@mentat:hooks/hooks.json:pre_tool_use:a:0"]\n',
      "[hooks.state.'mentat@mentat::pre_tool_use:0:0']\n",
      '[hooks.state."mentat@mentat:hooks/hooks.json::0:0"]\n',
      // A colon ends a part, and TOML has no control character in a key.
      '[hooks.state."mentat@mentat:::pre_tool_use:0:0"]\n',
      "[hooks.state.'mentat@mentat:::pre_tool_use:0:0']\n",
      '[hooks.state."mentat@mentat:hooks/hooks.json:extra:pre_tool_use:0:0"]\n',
      '[hooks.state."mentat@mentat:hooks/\u0001hooks.json:pre_tool_use:0:0"]\n',
      "[hooks.state.'mentat@mentat:hooks/hooks.json:pre\u007f_use:0:0']\n"
    ]) assert.equal(codexRecordState(odd), 'unreadable', odd)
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

// The shapes Qwen Code 0.35.0 and Hermes Agent 0.22.5 wrote under a throwaway QWEN_HOME and HERMES_HOME.
const QWEN_INSTALLED = '{\n  "source": "/state/agent-plugin/mentat",\n  "type": "local",\n  "originSource": "Claude",\n  "externalContent": false\n}'
const QWEN_OFF = '{\n  "mentat": {\n    "overrides": [\n      "!/home/u/*"\n    ]\n  }\n}'
const QWEN_ON = '{\n  "mentat": {\n    "overrides": [\n      "/home/u/*"\n    ]\n  }\n}'
const HERMES_SET = 'mcp_servers:\n  mentat:\n    command: node\n    args:\n      - --use-system-ca\n      - /x/src/pr-review-mcp-cli.ts\n_config_version: 52\n\n# ── Security ──\n# security:\n#   redact_secrets: true\n'

describe('agent tool records: Qwen Code', () => {
  it('finds the extension by its install record, and whether it is switched off', () => {
    assert.equal(qwenRecordState(QWEN_INSTALLED, null), 'present')
    assert.equal(qwenRecordState(QWEN_INSTALLED, '{}'), 'present')
    assert.equal(qwenRecordState(QWEN_INSTALLED, QWEN_ON), 'present')
    assert.equal(qwenRecordState(QWEN_INSTALLED, QWEN_OFF), 'disabled')
    assert.equal(qwenRecordState(QWEN_INSTALLED, '{"other":{"overrides":["!/home/u/*"]}}'), 'present')
  })

  it('does not take a file of another shape for a record', () => {
    for (const bad of ['', 'not json', '[]', 'null', '"x"']) assert.throws(() => qwenRecordState(bad, null), Error, bad)
    for (const bad of ['', 'not json', '[]', '{"mentat":[]}', '{"mentat":{"overrides":"!x"}}']) assert.throws(() => qwenRecordState(QWEN_INSTALLED, bad), Error, bad)
  })

  it('lives in the extensions folder of QWEN_HOME, or of ~/.qwen', () => {
    const p = path.posix
    assert.equal(toolRecordPath('qwen-code', { env: {}, home: '/home/u', pathApi: p }), '/home/u/.qwen/extensions/mentat/.qwen-extension-install.json')
    assert.equal(toolRecordPath('qwen-code', { env: { QWEN_HOME: '/acct/qwen' }, home: '/home/u', pathApi: p }), '/acct/qwen/extensions/mentat/.qwen-extension-install.json')
    assert.equal(toolRecordPath('qwen-code', { env: { QWEN_HOME: 'relative' }, home: '/home/u', pathApi: p }), '')
  })

  it('reads the files: absent without the record, disabled by the enablement file, unreadable for what it cannot follow', () => {
    const home = tempDir()
    const place = { env: {}, home }
    const record = path.join(home, '.qwen', 'extensions', 'mentat', '.qwen-extension-install.json')
    const enablement = path.join(home, '.qwen', 'extensions', 'extension-enablement.json')
    assert.deepEqual(readToolRecord('qwen-code', place), { state: 'absent', path: record })
    put(enablement, '{}')
    assert.deepEqual(readToolRecord('qwen-code', place), { state: 'absent', path: record }, 'as after qwen extensions uninstall')
    put(record, QWEN_INSTALLED)
    assert.deepEqual(readToolRecord('qwen-code', place), { state: 'present', path: record, source: '/state/agent-plugin/mentat', kind: 'local' })
    put(enablement, QWEN_OFF)
    assert.deepEqual(readToolRecord('qwen-code', place), { state: 'disabled', path: record, source: '/state/agent-plugin/mentat', kind: 'local' })
    put(enablement, '{ cut off')
    assert.equal(readToolRecord('qwen-code', place).state, 'unreadable')
    fs.rmSync(enablement)
    put(record, 'not json')
    const bad = readToolRecord('qwen-code', place)
    assert.deepEqual([bad.state, bad.path], ['unreadable', record])
    fs.rmSync(record)
    fs.mkdirSync(record)
    assert.equal(readToolRecord('qwen-code', place).state, 'unreadable', 'a folder is no record')
    assert.equal(readToolRecord('qwen-code', { env: { QWEN_HOME: 'relative' }, home }).state, 'unreadable')
    assert.match(readToolRecord('qwen-code', { env: { QWEN_HOME: 'relative' }, home }).reason ?? '', /QWEN_HOME is not an absolute path/)
  })
})

describe('agent tool records: Hermes', () => {
  it('finds the server under mcp_servers as hermes config set writes it, and its absence', () => {
    assert.equal(hermesRecordState(HERMES_SET), 'present')
    assert.equal(hermesRecordState('_config_version: 52\nmodel:\n  provider: custom\n'), 'absent', 'as after hermes mcp remove: the key is gone')
    assert.equal(hermesRecordState(''), 'absent')
    assert.equal(hermesRecordState('mcp_servers:\n  github:\n    command: npx\n  mentat-old:\n    command: node\nskills:\n  mentat:\n    x: 1\n'), 'absent')
    assert.equal(hermesRecordState('# mcp_servers:\n#   mentat:\n#     command: node\n'), 'absent')
    assert.equal(hermesRecordState('mcp_servers: {}\n'), 'absent')
    assert.equal(hermesRecordState('mcp_servers:\nmodel:\n  mentat:\n    a: 1\n'), 'absent', 'a mentat under another key')
  })

  it('reads the other plain ways YAML can say the same', () => {
    assert.equal(hermesRecordState('\uFEFFmcp_servers:   # mine\n    github:\n        command: npx\n    mentat:   # the review tools\n        command: node\n'), 'present')
    assert.equal(hermesRecordState('"mcp_servers":\r\n  "mentat":\r\n    command: node\r\n'), 'present')
    assert.equal(hermesRecordState("mcp_servers:\n  'mentat':\n    enabled: false\n"), 'present', 'switched off is still there: config set does not switch it on')
    assert.equal(hermesRecordState('mcp_servers:\n  github:\n    env:\n      mentat: x\n'), 'absent', 'deeper than a server name')
  })

  it('says unreadable, never absent, for a form it does not follow', () => {
    const forms = [
      'mcp_servers: {mentat: {command: node}}\n',
      'mcp_servers: {"mentat": {command: node}}\n',
      'mcp_servers: *servers\n',
      'mcp_servers: &servers\n  mentat:\n    command: node\n',
      'mcp_servers:\n  <<: *base\n  github:\n    command: npx\n',
      'mcp_servers:\n  ? mentat\n  : command: node\n',
      'mcp_servers:\n\tmentat:\n\t\tcommand: node\n',
      'mcp_servers.mentat.command: node\n',
      '{"mcp_servers": {"mentat": {"command": "node"}}}\n',
      'mcp_servers: !!map\n  mentat:\n    command: node\n'
    ]
    for (const text of forms) assert.equal(hermesRecordState(text), 'unreadable', text)
  })

  it('lives in config.yaml of HERMES_HOME, or of ~/.hermes', () => {
    const p = path.posix
    assert.equal(toolRecordPath('hermes', { env: {}, home: '/home/u', pathApi: p }), '/home/u/.hermes/config.yaml')
    assert.equal(toolRecordPath('hermes', { env: { HERMES_HOME: '/acct/hermes' }, home: '/home/u', pathApi: p }), '/acct/hermes/config.yaml')
    assert.equal(toolRecordPath('hermes', { env: { HERMES_HOME: 'relative' }, home: '/home/u', pathApi: p }), '')
  })

  it('reads the file: absent without it, unreadable for a folder, a huge file and an unknown form', () => {
    const home = tempDir()
    const place = { env: { HERMES_HOME: path.join(home, 'hh') }, home }
    const file = path.join(home, 'hh', 'config.yaml')
    assert.deepEqual(readToolRecord('hermes', place), { state: 'absent', path: file })
    put(file, HERMES_SET)
    assert.deepEqual(readToolRecord('hermes', place), { state: 'present', path: file, entry: { command: 'node', args: ['--use-system-ca', '/x/src/pr-review-mcp-cli.ts'], off: false, plain: true } })
    put(file, 'mcp_servers: {mentat: {command: node}}\n')
    const odd = readToolRecord('hermes', place)
    assert.deepEqual([odd.state, odd.path], ['unreadable', file])
    assert.match(odd.reason ?? '', /form Mentat does not know/)
    put(file, `${HERMES_SET}#${'x'.repeat(MAX_RECORD_BYTES)}\n`)
    assert.equal(readToolRecord('hermes', place).state, 'unreadable')
    fs.rmSync(file)
    fs.mkdirSync(file)
    assert.equal(readToolRecord('hermes', place).state, 'unreadable')
    assert.match(readToolRecord('hermes', { env: { HERMES_HOME: 'relative' }, home }).reason ?? '', /HERMES_HOME is not an absolute path/)
  })
})

describe('agent tool records, review round 1', () => {
  it('Qwen Code: a record without its source fields is no record, and the source is told', () => {
    for (const bad of ['{}', '{"source":"/x"}', '{"type":"local"}', '{"source":7,"type":"local"}', '{"source":"","type":"local"}']) assert.throws(() => qwenRecordState(bad, null), Error, bad)
    const home = tempDir()
    const record = path.join(home, '.qwen', 'extensions', 'mentat', '.qwen-extension-install.json')
    put(record, '{"source":"/state/agent-plugin/mentat","type":"local"}')
    assert.deepEqual(readToolRecord('qwen-code', { env: {}, home }), { state: 'present', path: record, source: '/state/agent-plugin/mentat', kind: 'local' })
    put(record, '{}')
    assert.equal(readToolRecord('qwen-code', { env: {}, home }).state, 'unreadable')
  })

  it('Hermes: what may name the mapping or the server in a form the reader does not decode is unreadable', () => {
    const forms = [
      '"mcp\\u005fservers":\n  mentat:\n    command: node\n',
      "'mcp_servers''':\n  mentat:\n",
      'mcp_servers:\n  "mentat":{command: node}\n',
      "mcp_servers:\n  'mentat':x\n",
      'mcp_servers:\n  mentat:x\n',
      'mcp_servers:\n  "ment\\u0061t":\n    command: node\n',
      "mcp_servers:\n  'ment''at':\n",
      '? mcp_servers\n: {mentat: {command: node}}\n',
      '<<: *servers\n',
      'mcp_servers:\n  mentat:\n    command: node\n  mentat:\n    command: python\n',
      'model: x\n---\nmcp_servers:\n  mentat:\n    command: node\n'
    ]
    for (const text of forms) assert.equal(hermesRecordState(text), 'unreadable', text)
    // The mark that opens the one document is no such form.
    assert.equal(hermesRecordState('---\nmcp_servers:\n  mentat:\n    command: node\n'), 'present')
    assert.equal(hermesRecordState('---\nmodel: x\n'), 'absent')
  })

  it('Hermes: tells what the entry holds, as Hermes writes it', () => {
    const home = tempDir()
    const file = path.join(home, '.hermes', 'config.yaml')
    const entryOf = (text: string) => {
      put(file, text)
      return (readToolRecord('hermes', { env: {}, home }) as any).entry
    }
    // As written by Hermes Agent 0.22.5 for `config set … args` and then `… command`.
    assert.deepEqual(entryOf("mcp_servers:\n  mentat:\n    args:\n      - --use-system-ca\n      - '/x/a: b.ts'\n      - --config\n      - 'C:\\Users\\u\\pr #1.json'\n    command: node\n_config_version: 52\n"), {
      command: 'node',
      args: ['--use-system-ca', '/x/a: b.ts', '--config', 'C:\\Users\\u\\pr #1.json'],
      off: false,
      plain: true
    })
    assert.deepEqual(entryOf('mcp_servers:\n  mentat:\n    command: "node"   # mine\n    args:\n    - a b\n    - \'it\'\'s\'\n    enabled: false\n'), { command: 'node', args: ['a b', "it's"], off: true, enabled: false, plain: true })
    assert.deepEqual(entryOf('mcp_servers:\n  mentat:\n    args:\n      - x\n'), { args: ['x'], off: false, plain: true })
    // More than Mentat writes, or a value it does not decode: there, and not plain.
    for (const text of [
      'mcp_servers:\n  mentat:\n    command: node\n    env:\n      A: b\n',
      'mcp_servers:\n  mentat:\n    url: https://example.org/mcp\n',
      'mcp_servers:\n  mentat:\n    command: "no\\x64e"\n',
      'mcp_servers:\n  mentat:\n    command: node\n    args: [a, b]\n',
      'mcp_servers:\n  mentat:\n    command: node\n    args:\n      - {a: b}\n',
      'mcp_servers:\n  mentat: {command: node}\n',
      'mcp_servers:\n  mentat:\n    command: node\n    enabled: no\n'
    ]) {
      assert.equal(entryOf(text)?.plain, false, text)
    }
    assert.equal(entryOf('_config_version: 52\n'), undefined)
  })
})

describe('agent tool records, review round 2', () => {
  it('Hermes: a root that does not start at the left margin is unreadable, never absent', () => {
    for (const text of ['  mcp_servers:\n    mentat:\n      command: node\n', '  model: x\n  mcp_servers:\n    mentat:\n      command: node\n', '---\n  mcp_servers:\n    mentat:\n      command: node\n', '  model: x\n']) {
      assert.equal(hermesRecordState(text), 'unreadable', text)
    }
  })

  it('Hermes: lists at the left margin under a key, as PyYAML writes them, are followed', () => {
    assert.equal(hermesRecordState('toolsets:\n- web\n- terminal\n-\nmodel:\n  default: x\n'), 'absent')
    assert.equal(hermesRecordState('toolsets:   # mine\n- web\nmcp_servers:\n  mentat:\n    command: node\n"skills":\n- name: a\n  path: b\n'), 'present')
    // As Hermes Agent 0.22.5 itself writes a list: indented.
    assert.equal(hermesRecordState('mcp_servers:\n  mentat:\n    args:\n      - --use-system-ca\n      - /home/some user/a rather long folder name with spaces that goes on past eighty columns of the line/src/pr-review-mcp-cli.ts\n    command: node\ntoolsets:\n  - web\n  - terminal\nmodel:\n  default: some-model\n'), 'present')
    for (const text of ['mcp_servers:\n- mentat\n', '- web\n', 'model: x\n- web\n', 'toolsets:\n- web\n---\nmodel: x\n', 'toolsets:\n- web\n--- \n']) assert.equal(hermesRecordState(text), 'unreadable', text)
  })

  it('Qwen Code: tells the source and the kind of every install', () => {
    const home = tempDir()
    const record = path.join(home, '.qwen', 'extensions', 'mentat', '.qwen-extension-install.json')
    put(record, '{"source":"https://github.com/x/mentat","type":"git"}')
    assert.deepEqual(readToolRecord('qwen-code', { env: {}, home }), { state: 'present', path: record, source: 'https://github.com/x/mentat', kind: 'git' })
  })
})

describe('agent tool records, review round 3', () => {
  it('Hermes: a key with a tag, an anchor, an alias or the explicit-key form is unreadable at both levels, never absent', () => {
    const entry = '    command: python\n    args:\n      - my-server.py\n'
    const texts = [
      `!!str mcp_servers:\n  mentat:\n${entry}`,
      `&servers mcp_servers:\n  mentat:\n${entry}`,
      `? mcp_servers\n: mentat:\n${entry}`,
      `mcp_servers:\n  !!str mentat:\n${entry}`,
      `mcp_servers:\n  &a mentat:\n${entry}`,
      `mcp_servers:\n  *a :\n${entry}`,
      `mcp_servers:\n  ? mentat\n  :\n${entry}`,
      `mcp_servers:\n  ! mentat:\n${entry}`
    ]
    for (const text of texts) assert.equal(hermesRecordState(text), 'unreadable', text)
  })

  it('Qwen Code: an extension folder, link or file named mentat without the install record is unreadable, never absent', () => {
    const home = tempDir()
    const folder = path.join(home, '.qwen', 'extensions', 'mentat')
    const record = path.join(folder, '.qwen-extension-install.json')
    const place = { env: {}, home }
    assert.deepEqual(readToolRecord('qwen-code', place), { state: 'absent', path: record })
    put(path.join(folder, 'qwen-extension.json'), '{"name":"mentat"}')
    const byHand = readToolRecord('qwen-code', place)
    assert.equal(byHand.state, 'unreadable')
    assert.match(byHand.reason ?? '', /extensions.mentat is there without the install record Qwen Code writes/)
    assert.equal(byHand.noRecord, true)
    put(record, 'not json')
    assert.deepEqual([readToolRecord('qwen-code', place).state, readToolRecord('qwen-code', place).noRecord], ['unreadable', undefined])
    fs.rmSync(record)
    fs.rmSync(folder, { recursive: true })
    fs.symlinkSync(path.join(home, 'nowhere'), folder)
    assert.equal(readToolRecord('qwen-code', place).state, 'unreadable')
    fs.rmSync(folder)
    fs.writeFileSync(folder, 'x')
    assert.equal(readToolRecord('qwen-code', place).state, 'unreadable')
    fs.rmSync(folder)
    assert.equal(readToolRecord('qwen-code', place).state, 'absent')
  })
})

describe('agent tool records, review of the whole diff', () => {
  it('Hermes: more arguments than an ownership check reads make the entry unreadable', () => {
    const entry = (count: number): string => `mcp_servers:\n  mentat:\n    args:\n${Array.from({ length: count }, (_, n) => `      - a${n}\n`).join('')}    command: node\n`
    assert.equal(hermesRecordState(entry(MAX_ENTRY_ARGS)), 'present')
    assert.equal(hermesRecordState(entry(MAX_ENTRY_ARGS + 1)), 'unreadable')
  })

  it('Qwen Code: the record carries the server entry of the installed extension, as qwen-extension.json has it', () => {
    const home = tempDir()
    const folder = path.join(home, '.qwen', 'extensions', 'mentat')
    const record = path.join(folder, '.qwen-extension-install.json')
    const place = { env: {}, home }
    put(record, '{"source":"/s/mentat","type":"local"}')
    const read = () => readToolRecord('qwen-code', place)
    assert.deepEqual([read().state, read().server, read().serverProblem], ['present', undefined, undefined])
    put(path.join(folder, 'qwen-extension.json'), '{"name":"mentat","mcpServers":{"mentat":{"command":"node","env_vars":["X"],"args":["a","b"]}}}')
    assert.deepEqual([read().server, read().serverProblem], ['{"args":["a","b"],"command":"node","env_vars":["X"]}', undefined])
    put(path.join(folder, 'qwen-extension.json'), '{"name":"mentat"}')
    assert.deepEqual([read().server, read().serverProblem], [undefined, undefined])
    put(path.join(folder, 'qwen-extension.json'), 'not json')
    assert.equal(read().state, 'present')
    assert.match(read().serverProblem ?? '', /qwen-extension\.json cannot be read/)
  })
})

describe('agent tool records, review of the whole diff, round 2', () => {
  it('Hermes: the reader goes through the file once, and stops at the second server of the name', () => {
    const count = (text: string): { state: string; visits: number } => {
      let visits = 0
      const state = hermesRecord(text, () => {
        visits += 1
      }).state
      return { state, visits }
    }
    const LINES = 20000
    const twice = count(`mcp_servers:\n${'  mentat:\n'.repeat(LINES)}`)
    assert.equal(twice.state, 'unreadable')
    assert.ok(twice.visits <= 4, `visited ${twice.visits} lines`)
    // The lines behind the second one are not read at all, not even cut out of the text.
    const tail = count(`mcp_servers:\n  mentat:\n    command: node\n  mentat:\n${'    x: 1\nother: 2\n'.repeat(LINES)}`)
    assert.equal(tail.state, 'unreadable')
    assert.ok(tail.visits > 0 && tail.visits <= 6, `consumed ${tail.visits} lines`)
    const long = count(`mcp_servers:\n  mentat:\n    command: node\n${'    env_x: 1\n'.repeat(LINES)}${'  other:\n    command: x\n'.repeat(LINES)}`)
    assert.equal(long.state, 'present')
    assert.ok(long.visits > LINES && long.visits <= 3 * LINES * 3, `visited ${long.visits} lines`)
  })
})

describe('agent tool records, review of the whole diff, round 4', () => {
  const OWN = 'model: x\nmcp_servers:\n  mentat:\n    command: python\n'
  const state = (text: string): string => hermesRecord(text).state

  it('Hermes: LF, CRLF and a lone CR all end a line', () => {
    for (const end of ['\n', '\r\n', '\r']) {
      const reading = hermesRecord(OWN.replaceAll('\n', end))
      assert.deepEqual([reading.state, reading.entry?.command], ['present', 'python'], JSON.stringify(end))
      assert.equal(state(`model: x${end}toolsets:${end}- web${end}`), 'absent', JSON.stringify(end))
    }
    assert.equal(state('model: x\rmcp_servers:\r\n  mentat:\n    command: python\r'), 'present', 'mixed')
    assert.equal(state('# a comment\rmcp_servers:\r  mentat:\r    command: node\r'), 'present', 'a comment ends at a lone CR')
  })

  it('Hermes: a file with what PyYAML also takes as a line break, or does not read at all, is unreadable, with or without a server', () => {
    for (const odd of ['\u0085', '\u2028', '\u2029', '\u0000', '\u0007', '\uFFFD']) {
      assert.equal(state(OWN.replaceAll('\n', odd)), 'unreadable', JSON.stringify(odd))
      assert.equal(state(`model: x\n# note${odd}mcp_servers:\n  mentat:\n    command: python\n`), 'unreadable', `${JSON.stringify(odd)} in a comment`)
      assert.equal(state(`model: a${odd}b\n`), 'unreadable', `${JSON.stringify(odd)} with no server`)
    }
    assert.equal(state('model: x\n\uFEFFmcp_servers:\n  mentat:\n    command: python\n'), 'unreadable', 'a byte order mark past the start')
  })

  it('Hermes: every form of the file the reader does not follow is unreadable, never absent', () => {
    const cases: Array<[string, string, string]> = [
      ['a byte order mark at the start', '\uFEFF' + OWN, 'present'],
      ['a byte order mark and no server', '\uFEFFmodel: x\n', 'absent'],
      ['a tab indenting the server', 'mcp_servers:\n\tmentat:\n\t\tcommand: python\n', 'unreadable'],
      ['a tab indenting the first line', '\tmcp_servers:\n\t  mentat:\n', 'unreadable'],
      ['a tab after the indentation of the server', 'mcp_servers:\n  \tmentat:\n    command: python\n', 'unreadable'],
      ['a flow mapping', 'mcp_servers: {mentat: {command: python}}\n', 'unreadable'],
      ['a flow mapping on the next line', 'mcp_servers:\n  {mentat: {command: python}}\n', 'unreadable'],
      ['a flow mapping as the root', '{mcp_servers: {mentat: {command: python}}}\n', 'unreadable'],
      ['an alias at mcp_servers', 'base: &s\n  mentat:\n    command: python\nmcp_servers: *s\n', 'unreadable'],
      ['an anchor at mcp_servers', 'mcp_servers: &s\n  mentat:\n    command: python\n', 'unreadable'],
      ['a merge key under mcp_servers', 'base: &s\n  mentat:\n    command: python\nmcp_servers:\n  <<: *s\n', 'unreadable'],
      ['a merge key at the root', 'base: &s\n  mcp_servers:\n    mentat:\n      command: python\n<<: *s\n', 'unreadable'],
      ['a second document', 'model: x\n---\nmcp_servers:\n  mentat:\n    command: python\n', 'unreadable'],
      ['the end mark of a document', 'model: x\n...\nmcp_servers:\n  mentat:\n    command: python\n', 'unreadable'],
      ['a directive', '%YAML 1.1\n---\nmcp_servers:\n  mentat:\n    command: python\n', 'unreadable'],
      ['a double-quoted key', 'mcp_servers:\n  "mentat":\n    command: python\n', 'present'],
      ['a single-quoted key', "mcp_servers:\n  'mentat':\n    command: python\n", 'present'],
      ['a quoted key with an escape', 'mcp_servers:\n  "ment\\u0061t":\n    command: python\n', 'unreadable'],
      ['a quoted mcp_servers with an escape', '"mcp\\u005fservers":\n  mentat:\n    command: python\n', 'unreadable'],
      ['a complex key', 'mcp_servers:\n  ? mentat\n  : command: python\n', 'unreadable'],
      ['a complex key at the root', '? mcp_servers\n: mentat:\n    command: python\n', 'unreadable'],
      ['spaces before the colon', 'mcp_servers  :\n  mentat   :\n    command: python\n', 'present'],
      ['a tagged key', 'mcp_servers:\n  !!str mentat:\n    command: python\n', 'unreadable'],
      ['mcp_servers twice', 'mcp_servers:\n  github:\n    command: npx\nmodel: x\nmcp_servers:\n  mentat:\n    command: python\n', 'unreadable'],
      ['mcp_servers twice, the server in the first', 'mcp_servers:\n  mentat:\n    command: python\nmcp_servers:\n  github:\n    command: npx\n', 'unreadable'],
      ['a no-break space before the key', 'mcp_servers:\n  github:\n    command: npx\n  \u00A0mentat:\n    command: python\n', 'absent']
    ]
    for (const [name, text, reads] of cases) assert.equal(state(text), reads, name)
  })

  it('Codex: a config.toml with a lone CR, which TOML does not take as a line end, is unreadable', () => {
    assert.equal(codexRecordState('# note\r[plugins."mentat@mentat"]\renabled = true\r'), 'unreadable')
    assert.equal(codexRecordState('model = "x"\r'), 'unreadable')
    assert.equal(codexRecordState('[plugins."mentat@mentat"]\r\nenabled = true\r\n'), 'present')
    assert.match((scanToml('# note\r[mcp_servers.x]\rcommand = "y"\r') as { problem: string }).problem, /CR alone/)
    assert.ok('lines' in scanToml('model = "x"\r\n'))
  })
})

describe('agent tool records, review of the whole diff, round 5', () => {
  it('Hermes: only the space and the tab are white space, in a value, a key, an item and a comment', () => {
    const entry = (command: string, arg = '- a', key = 'command', name = 'mentat:'): string => `mcp_servers:\n  ${name}\n    args:\n      ${arg}\n    ${key}: ${command}\n`
    const plainNode = (text: string): boolean => {
      const read = hermesRecord(text)
      return read.state === 'present' && read.entry?.plain === true && read.entry.command === 'node' && read.entry.args?.join() === 'a'
    }
    assert.ok(plainNode(entry('node')))
    assert.ok(plainNode(entry('node \t # mine', '- a\t')))
    for (const sp of ['\u00A0', '\u2003', '\u3000', '\u1680', '\u202F', '\u000B', '\u000C', '\uFEFF']) {
      const texts = [entry(`node${sp}`), entry(`${sp}node`), entry(`'node'${sp}`), entry(`"node"${sp}`), entry('node', `- a${sp}`), entry('node', `-${sp}a`), entry('node', '- a', `command${sp}`), entry('node', '- a', 'command', `mentat:${sp}`), entry('node', '- a', 'command', `mentat${sp}:`), entry(`node${sp}# mine`)]
      for (const text of texts) assert.equal(plainNode(text), false, JSON.stringify(text))
    }
    assert.equal(hermesRecord('mcp_servers:\n  mentat:\n    command: node\u00A0\n').entry?.command, 'node\u00A0')
    assert.equal(hermesRecord('mcp_servers:\u00A0\n  mentat:\n    command: node\n').state, 'unreadable')
    assert.equal(hermesRecord('toolsets:\u00A0\n- web\n').state, 'unreadable', 'a key with a value that is no blank, then a list at the margin')
  })

  it('Codex: only the space and the tab are white space', () => {
    for (const sp of ['\u00A0', '\u2003', '\u3000']) {
      assert.equal(codexRecordState(`${sp}[plugins."mentat@mentat"]\nenabled = true\n`), 'unreadable', JSON.stringify(sp))
      assert.equal(codexRecordState(`[plugins${sp}."mentat@mentat"]\nenabled = true\n`), 'unreadable', JSON.stringify(sp))
      assert.equal(codexRecordState(`[plugins."mentat@mentat"]\nenabled${sp}= false\n`), 'unreadable', JSON.stringify(sp))
    }
    assert.equal(codexRecordState('\t[ plugins . "mentat@mentat" ]\t# mine\n enabled\t=  false\n'), 'disabled')
  })
})

describe('agent tool records, review of the whole diff, round 7', () => {
  it('blankEnds looks only at the blanks at the two ends, however long a run of blanks is inside', () => {
    const count = (raw: string): [string, number] => {
      let steps = 0
      return [blankEnds(raw, () => { steps += 1 }), steps]
    }
    assert.deepEqual(count('  a   b \t'), ['a   b', 4])
    assert.deepEqual(count(`a${' '.repeat(200_000)}b`), [`a${' '.repeat(200_000)}b`, 0])
    assert.deepEqual(count(`a${' \t'.repeat(1000)}`), ['a', 2000])
    assert.deepEqual(count(' \t '), ['', 3])
    assert.deepEqual(count(''), ['', 0])
    assert.deepEqual(count('\u00A0a\u00A0'), ['\u00A0a\u00A0', 0])
  })

  it('Hermes: a key with a long run of blanks before its colon, or inside its value, is read as before', () => {
    const run = ' '.repeat(100_000)
    assert.equal(hermesRecordState(`toolsets${run}: web\n- x\n`), 'unreadable', 'a key with a value, then a list at the margin')
    assert.equal(hermesRecordState(`toolsets${run}:\n- web\nmodel: a${run}b\n`), 'absent')
    assert.equal(hermesRecordState(`"toolsets"${run}:${run}# mine\n- web\n`), 'absent')
    assert.equal(hermesRecordState(`a${run}b${run}c: d\nmcp_servers${run}:\n  mentat${run}:\n    command: node${run}\n`), 'present')
  })

  it('Qwen Code: the origin, the server and the switch are told each by itself', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-records-'))
    try {
      const dir = path.join(home, 'extensions', 'mentat')
      fs.mkdirSync(dir, { recursive: true })
      const place = { env: { QWEN_HOME: home }, home }
      fs.writeFileSync(path.join(dir, '.qwen-extension-install.json'), '{"source":"https://github.com/someone/mentat","type":"git"}')
      fs.writeFileSync(path.join(dir, 'qwen-extension.json'), '{"name":"mentat","mcpServers":{"mentat":{"command":"python3"}}}')
      fs.writeFileSync(path.join(home, 'extensions', 'extension-enablement.json'), 'not json')
      const foreign = readToolRecord('qwen-code', place)
      assert.deepEqual([foreign.state, foreign.source, foreign.kind, foreign.server], ['unreadable', 'https://github.com/someone/mentat', 'git', '{"command":"python3"}'])
      fs.writeFileSync(path.join(dir, '.qwen-extension-install.json'), 'not json')
      const noOrigin = readToolRecord('qwen-code', place)
      assert.deepEqual([noOrigin.state, noOrigin.source, noOrigin.server], ['unreadable', undefined, '{"command":"python3"}'])
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('phase 2, round 1: Codex, a Unicode space in a line of the plugin\'s table', () => {
  const NBSP = '\u00a0'
  const table = (line: string): string => `[plugins."mentat@mentat"]\n${line}\n`

  it('is a character like any other in a comment and in a string', () => {
    assert.equal(codexRecordState(table(`enabled = true # a note${NBSP}of mine`)), 'present')
    assert.equal(codexRecordState(table(`enabled = false #${NBSP}off for now`)), 'disabled')
    assert.equal(codexRecordState(table(`enabled = true\nnote = "one${NBSP}two"`)), 'present')
    assert.equal(codexRecordState(table(`enabled = true\nnote = 'one${NBSP}two' # and${NBSP}here`)), 'present')
    assert.equal(codexRecordState(table(`enabled = false\nnote = "a \\" quote${NBSP}and # no comment"`)), 'disabled')
  })

  it('is not followed where TOML reads structure: before, between and after the key and the value', () => {
    for (const line of [`enabled${NBSP}= true`, `enabled =${NBSP}false`, `${NBSP}enabled = false`, `enabled = false${NBSP}# off`, `note = "x"${NBSP}`, `note = 'x'${NBSP}# c`]) {
      assert.equal(codexRecordState(table(line)), 'unreadable', JSON.stringify(line))
    }
  })
})

describe('phase 2, round 2: Codex, a Unicode space in the dotted and the inline form', () => {
  const NBSP = '\u00a0'

  it('is not followed where TOML reads structure, in every form the reader knows', () => {
    const lines = [
      `plugins."mentat@mentat".enabled${NBSP}= false`,
      `plugins."mentat@mentat".enabled =${NBSP}false`,
      `plugins."mentat@mentat"${NBSP}.enabled = false`,
      `plugins."mentat@mentat" = { enabled${NBSP}= false }`,
      `plugins."mentat@mentat" = {${NBSP}enabled = false }`,
      `[plugins]\n"mentat@mentat" = { enabled${NBSP}= false }`,
      `[plugins]\n"mentat@mentat".enabled =${NBSP}false`,
      `[plugins]\n"mentat@mentat"${NBSP}= { enabled = false }`
    ]
    for (const line of lines) assert.equal(codexRecordState(`${line}\n`), 'unreadable', JSON.stringify(line))
  })

  it('is a character like any other in a comment and in a string of those forms', () => {
    assert.equal(codexRecordState(`plugins."mentat@mentat".enabled = false # off${NBSP}now\n`), 'disabled')
    assert.equal(codexRecordState(`plugins."mentat@mentat" = { enabled = true, note = "a${NBSP}b" }\n`), 'present')
    assert.equal(codexRecordState(`[plugins]\n"mentat@mentat" = { enabled = false } #${NBSP}mine\n`), 'disabled')
  })
})
