/**
 * The allow rule that lets a headless Codex or Antigravity session start a review: what the rule is,
 * how it is found in, added to and taken out of each tool's settings file, and what is left alone.
 * The file shapes are the ones Codex 0.180.0 and Antigravity 1.6.6 wrote and read in throwaway
 * configurations (`docs/agent-plugins.md`). No test here starts an agent tool.
 */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  ANTIGRAVITY_RULE,
  CODEX_RULE_LINE,
  CODEX_RULE_TABLE,
  addAntigravityRule,
  addCodexRule,
  allowRulePath,
  antigravityRule,
  codexRule,
  dropAntigravityRule,
  dropCodexRule,
  ensureAllowRule,
  headlessAfterInstall,
  headlessAfterRemove,
  headlessFrom,
  nodeSettingsFiles,
  removeAllowRule,
  type AllowRuleIo,
  type SettingsFiles
} from './agent-plugin-allow-rule'
import { codexRecordState, type ToolRecord } from './agent-plugin-records'

const tempDirs: string[] = []
const tempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-allow-rule-'))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const CODEX_INSTALLED = '[marketplaces.mentat]\nsource_type = "local"\nsource = "/state/agent-plugin"\n\n[plugins."mentat@mentat"]\nenabled = true\n\n[projects."/home/u/work"]\ntrust_level = "trusted"\n'
const CODEX_RULE = `\n${CODEX_RULE_TABLE}\n${CODEX_RULE_LINE}\n`
const AGY_SETTINGS = '{\n  "altScreenMode": "always",\n  "model": "Gemini (Medium)",\n  "trustedWorkspaces": [\n    "/home/u/work"\n  ]\n}\n'

describe('allow rule: the rule itself', () => {
  it('is one tool of the plugin server in each agent tool, and nothing wider', () => {
    assert.equal(CODEX_RULE_TABLE, '[plugins."mentat@mentat".mcp_servers.mentat.tools.review_work]')
    assert.equal(CODEX_RULE_LINE, 'approval_mode = "approve"')
    assert.equal(ANTIGRAVITY_RULE, 'mcp(mentat_mentat/review_work)')
    for (const rule of [CODEX_RULE_TABLE, ANTIGRAVITY_RULE]) assert.doesNotMatch(rule, /\*|pr_open|tickets_publish|default_tools/)
  })

  it('lives in the Codex configuration and in the Antigravity CLI settings', () => {
    const p = path.posix
    assert.equal(allowRulePath('codex', { env: {}, home: '/home/u', pathApi: p }), '/home/u/.codex/config.toml')
    assert.equal(allowRulePath('codex', { env: { CODEX_HOME: '/acct/codex' }, home: '/home/u', pathApi: p }), '/acct/codex/config.toml')
    assert.equal(allowRulePath('codex', { env: { CODEX_HOME: 'relative' }, home: '/home/u', pathApi: p }), '')
    assert.equal(allowRulePath('antigravity', { env: {}, home: '/home/u', pathApi: p }), '/home/u/.gemini/antigravity-cli/settings.json')
  })
})

describe('allow rule: Codex config.toml, by line', () => {
  it('finds the rule as Mentat writes it, and its absence', () => {
    assert.equal(codexRule(CODEX_INSTALLED).state, 'absent')
    assert.equal(codexRule(CODEX_INSTALLED + CODEX_RULE).state, 'present')
    assert.equal(codexRule('').state, 'absent')
    assert.equal(codexRule(`# ${CODEX_RULE_TABLE}\n# ${CODEX_RULE_LINE}\n`).state, 'absent')
  })

  it('adds the rule at the end and leaves every other byte as it was', () => {
    const added = addCodexRule(CODEX_INSTALLED)
    assert.equal(added, CODEX_INSTALLED + CODEX_RULE)
    assert.equal(codexRule(added).state, 'present')
    // No final newline, and Windows line ends: the file's own line end is used.
    assert.equal(addCodexRule('[plugins."mentat@mentat"]\nenabled = true'), `[plugins."mentat@mentat"]\nenabled = true\n${CODEX_RULE}`)
    assert.equal(addCodexRule('[plugins."mentat@mentat"]\r\nenabled = true\r\n'), `[plugins."mentat@mentat"]\r\nenabled = true\r\n\r\n${CODEX_RULE_TABLE}\r\n${CODEX_RULE_LINE}\r\n`)
  })

  it('takes out exactly what it added', () => {
    assert.equal(dropCodexRule(addCodexRule(CODEX_INSTALLED)), CODEX_INSTALLED)
    const crlf = CODEX_INSTALLED.replaceAll('\n', '\r\n')
    assert.equal(dropCodexRule(addCodexRule(crlf)), crlf)
    // In the middle of the file, as after Codex wrote more tables behind it.
    const more = '\n[projects."/home/u/other"]\ntrust_level = "trusted"\n'
    assert.equal(dropCodexRule(CODEX_INSTALLED + CODEX_RULE + more), CODEX_INSTALLED + more)
    // At the very start.
    assert.equal(dropCodexRule(`${CODEX_RULE_TABLE}\n${CODEX_RULE_LINE}\n\n[a]\nb = 1\n`), '\n[a]\nb = 1\n')
  })

  it('leaves a file alone that says something else about the tool', () => {
    const table = `[plugins."mentat@mentat"]\nenabled = true\n\n${CODEX_RULE_TABLE}\n`
    const others = [
      `${table}approval_mode = "prompt"\n`,
      `${table}${CODEX_RULE_LINE}\nextra = 1\n`,
      `${table}# why\n${CODEX_RULE_LINE}\n`,
      table,
      `${table}${CODEX_RULE_LINE}\n${CODEX_RULE_TABLE}\n${CODEX_RULE_LINE}\n`,
      `[plugins."mentat@mentat"]\nenabled = true\n[plugins."mentat@mentat".mcp_servers.mentat.tools]\nreview_work = { approval_mode = "approve" }\n`,
      `[plugins."mentat@mentat"]\nenabled = true\n[plugins."mentat@mentat".mcp_servers.mentat]\ntools.review_work.approval_mode = "prompt"\n`,
      `[plugins."mentat@mentat"]\nenabled = true\n[ plugins."mentat@mentat".mcp_servers.mentat.tools.review_work ]\n${CODEX_RULE_LINE}\n`,
      `[plugins."mentat@mentat"]\nenabled = true\n[plugins."mentat@mentat".mcp_servers.mentat.tools."review_work"]\n${CODEX_RULE_LINE}\n`,
      `plugins."mentat@mentat".mcp_servers.mentat.tools.review_work.approval_mode = "approve"\n`
    ]
    for (const text of others) {
      const read = codexRule(text)
      assert.equal(read.state, 'foreign', text)
      assert.ok(read.reason, text)
    }
  })

  it('does not take another review_work for the plugin tool', () => {
    assert.equal(codexRule('[projects."/home/u/review_work"]\ntrust_level = "trusted"\n[mcp_servers.other.tools.review_work]\napproval_mode = "prompt"\n').state, 'absent')
  })

  it('a comment or another table after the rule does not make it another rule', () => {
    assert.equal(codexRule(`${CODEX_INSTALLED}${CODEX_RULE}\n# my projects\n[projects."/x"]\ntrust_level = "trusted"\n`).state, 'present')
  })

  it('the plugin record still reads a configuration that carries the rule', () => {
    assert.equal(codexRecordState(CODEX_INSTALLED + CODEX_RULE), 'present')
    assert.equal(codexRecordState(CODEX_INSTALLED.replace('enabled = true', 'enabled = false') + CODEX_RULE), 'disabled')
    // The rule's table alone does not switch the plugin on in Codex (tried with 0.180.0): the plugin is not there.
    assert.equal(codexRecordState(`[marketplaces.mentat]\nsource_type = "local"\n${CODEX_RULE}`), 'absent')
    // A server of the plugin switched off is not the plugin switched off.
    assert.equal(codexRecordState(`${CODEX_INSTALLED}\n[plugins."mentat@mentat".mcp_servers.mentat]\nenabled = false\n`), 'present')
    // Another table that merely names the plugin is still a form Mentat does not know.
    assert.equal(codexRecordState('[other."mentat@mentat"]\nenabled = true\n'), 'unreadable')
  })
})

describe('allow rule: Antigravity settings.json', () => {
  it('finds the rule under permissions.allow, and its absence', () => {
    assert.equal(antigravityRule(AGY_SETTINGS).state, 'absent')
    assert.equal(antigravityRule('{}').state, 'absent')
    assert.equal(antigravityRule('{\n  "permissions": {}\n}\n').state, 'absent')
    assert.equal(antigravityRule(`{\n  "permissions": {\n    "allow": [\n      "command(ls)",\n      "${ANTIGRAVITY_RULE}"\n    ]\n  }\n}\n`).state, 'present')
    assert.equal(antigravityRule('{"permissions":{"allow":["mcp(mentat/review_work)","mcp(mentat_mentat/review_result)"]}}').state, 'absent')
  })

  it('adds the rule as the last entry of permissions.allow, in the file\'s own indentation', () => {
    const added = addAntigravityRule(AGY_SETTINGS)
    assert.equal(added, `{\n  "altScreenMode": "always",\n  "model": "Gemini (Medium)",\n  "trustedWorkspaces": [\n    "/home/u/work"\n  ],\n  "permissions": {\n    "allow": [\n      "${ANTIGRAVITY_RULE}"\n    ]\n  }\n}\n`)
    const tabs = '{\n\t"permissions": {\n\t\t"allow": [\n\t\t\t"command(ls)"\n\t\t],\n\t\t"deny": []\n\t}\n}'
    assert.equal(addAntigravityRule(tabs), `{\n\t"permissions": {\n\t\t"allow": [\n\t\t\t"command(ls)",\n\t\t\t"${ANTIGRAVITY_RULE}"\n\t\t],\n\t\t"deny": []\n\t}\n}`)
    assert.equal(addAntigravityRule('{}\n'), `{\n  "permissions": {\n    "allow": [\n      "${ANTIGRAVITY_RULE}"\n    ]\n  }\n}\n`)
    const crlf = AGY_SETTINGS.replaceAll('\n', '\r\n')
    assert.equal(addAntigravityRule(crlf), added.replaceAll('\n', '\r\n'))
  })

  it('keeps the escapes of a file written with <, > and & escaped', () => {
    const goStyle = '{\n  "title": {\n    "command": "sh -c \'a \\u0026\\u0026 b \\u003e c\'"\n  }\n}\n'
    const added = addAntigravityRule(goStyle)
    assert.ok(added.startsWith('{\n  "title": {\n    "command": "sh -c \'a \\u0026\\u0026 b \\u003e c\'"\n  },\n  "permissions"'), added)
    assert.equal(dropAntigravityRule(added), goStyle)
  })

  it('takes out exactly what it added', () => {
    assert.equal(dropAntigravityRule(addAntigravityRule(AGY_SETTINGS)), AGY_SETTINGS)
    const own = `{\n  "permissions": {\n    "allow": [\n      "command(ls)",\n      "${ANTIGRAVITY_RULE}"\n    ]\n  }\n}\n`
    assert.equal(dropAntigravityRule(own), '{\n  "permissions": {\n    "allow": [\n      "command(ls)"\n    ]\n  }\n}\n')
  })

  it('refuses to rewrite a file it could not write back byte for byte', () => {
    for (const text of ['{"a":1}', '{\n  "a": [1, 2]\n}\n', '{\n  "a": 1.0\n}\n', '{\n  "a": 1,\n  "a": 2\n}\n', '{\n  "2": 1,\n  "1": 2\n}\n', '{\n    "a": 1,\n  "b": 2\n}\n']) {
      assert.equal(antigravityRule(text).state, 'absent', text)
      assert.throws(() => addAntigravityRule(text), /without changing/, text)
    }
  })

  it('leaves a file alone that is not the settings object, or where the owner said otherwise', () => {
    for (const text of ['', 'not json', '[]', 'null', '"x"', '{"permissions":[]}', '{"permissions":"x"}', '{"permissions":{"allow":"x"}}', '{"permissions":{"allow":{}}}', '// note\n{}']) {
      assert.equal(antigravityRule(text).state, 'unreadable', text)
    }
    for (const key of ['deny', 'ask']) {
      const read = antigravityRule(`{"permissions":{"${key}":["${ANTIGRAVITY_RULE}"]}}`)
      assert.equal(read.state, 'foreign', key)
      assert.match(read.reason ?? '', new RegExp(`permissions\\.${key}`))
    }
  })
})

/** A settings file view over a map: what the installer's tests and these inject. */
function fakeFiles(start: Record<string, string | { kind: 'other' } | { text: string; mode: number }>) {
  const files = new Map<string, { data: Buffer; mode: number } | 'other'>()
  for (const [file, value] of Object.entries(start)) {
    files.set(file, typeof value === 'string' ? { data: Buffer.from(value), mode: 0o600 } : 'kind' in value ? 'other' : { data: Buffer.from(value.text), mode: value.mode })
  }
  const writes: Array<{ file: string; mode: number }> = []
  const fail = { read: '', replace: '' }
  const view: SettingsFiles = {
    look: (file) => {
      const entry = files.get(file)
      return !entry ? { kind: 'missing' } : entry === 'other' ? { kind: 'other' } : { kind: 'file', mode: entry.mode, size: entry.data.length }
    },
    read: (file) => {
      if (fail.read) throw new Error(fail.read)
      const entry = files.get(file)
      if (!entry || entry === 'other') throw new Error('ENOENT')
      return entry.data
    },
    replace: (file, data, how) => {
      if (fail.replace) throw new Error(fail.replace)
      const entry = files.get(file)
      if (!entry || entry === 'other' || !entry.data.equals(how.was)) throw new Error('it changed meanwhile')
      files.set(file, { data, mode: how.mode })
      writes.push({ file, mode: how.mode })
    }
  }
  const text = (file: string): string | undefined => {
    const entry = files.get(file)
    return entry && entry !== 'other' ? entry.data.toString('utf8') : undefined
  }
  return { view, writes, fail, text, set: (file: string, value: string) => files.set(file, { data: Buffer.from(value), mode: 0o600 }) }
}

const HOME = '/home/u'
const CODEX_FILE = path.join(HOME, '.codex', 'config.toml')
const AGY_FILE = path.join(HOME, '.gemini', 'antigravity-cli', 'settings.json')
const ioOf = (files: SettingsFiles): AllowRuleIo => ({ files, place: { env: {}, home: HOME } })

describe('allow rule: the settings file', () => {
  it('writes the rule once, with the mode the file had, and nothing the second time', () => {
    const f = fakeFiles({ [CODEX_FILE]: { text: CODEX_INSTALLED, mode: 0o640 }, [AGY_FILE]: { text: AGY_SETTINGS, mode: 0o644 } })
    assert.deepEqual(ensureAllowRule('codex', ioOf(f.view), true), { allowed: true, detail: '' })
    assert.deepEqual(ensureAllowRule('antigravity', ioOf(f.view), true), { allowed: true, detail: '' })
    assert.deepEqual(f.writes, [{ file: CODEX_FILE, mode: 0o640 }, { file: AGY_FILE, mode: 0o644 }])
    assert.equal(f.text(CODEX_FILE), CODEX_INSTALLED + CODEX_RULE)
    assert.equal(antigravityRule(f.text(AGY_FILE)!).state, 'present')
    assert.deepEqual(ensureAllowRule('codex', ioOf(f.view), true), { allowed: true, detail: '' })
    assert.deepEqual(ensureAllowRule('antigravity', ioOf(f.view), true), { allowed: true, detail: '' })
    assert.equal(f.writes.length, 2)
  })

  it('takes the rule out again and leaves the file as it was before', () => {
    const f = fakeFiles({ [CODEX_FILE]: CODEX_INSTALLED, [AGY_FILE]: AGY_SETTINGS })
    ensureAllowRule('codex', ioOf(f.view), true)
    ensureAllowRule('antigravity', ioOf(f.view), true)
    assert.deepEqual(removeAllowRule('codex', ioOf(f.view)), { allowed: false, detail: '' })
    assert.deepEqual(removeAllowRule('antigravity', ioOf(f.view)), { allowed: false, detail: '' })
    assert.equal(f.text(CODEX_FILE), CODEX_INSTALLED)
    assert.equal(f.text(AGY_FILE), AGY_SETTINGS)
    assert.equal(f.writes.length, 4)
    removeAllowRule('codex', ioOf(f.view))
    removeAllowRule('antigravity', ioOf(f.view))
    assert.equal(f.writes.length, 4)
  })

  it('never creates a settings file', () => {
    const f = fakeFiles({})
    const codex = ensureAllowRule('codex', ioOf(f.view), true)
    const agy = ensureAllowRule('antigravity', ioOf(f.view), true)
    assert.equal(codex.allowed, false)
    assert.equal(agy.allowed, false)
    assert.match(agy.detail, /has no settings file/)
    assert.match(agy.detail, /does not create/)
    assert.equal(f.writes.length, 0)
    assert.equal(f.text(AGY_FILE), undefined)
    assert.deepEqual(removeAllowRule('antigravity', ioOf(f.view)), { allowed: false, detail: '' })
  })

  it('writes no rule for a plugin that is not in the tool', () => {
    const f = fakeFiles({ [CODEX_FILE]: '[marketplaces.mentat]\nsource_type = "local"\n', [AGY_FILE]: AGY_SETTINGS })
    assert.deepEqual(ensureAllowRule('codex', ioOf(f.view), true), { allowed: false, detail: '' })
    assert.deepEqual(ensureAllowRule('antigravity', ioOf(f.view), false), { allowed: false, detail: '' })
    // An inline table cannot be added to: the rule would make the file one Codex cannot read.
    f.set(CODEX_FILE, '[plugins]\n"mentat@mentat" = { enabled = true }\n')
    assert.equal(ensureAllowRule('codex', ioOf(f.view), true).allowed, false)
    assert.equal(f.writes.length, 0)
  })

  it('leaves a file it cannot read or understand untouched, and says why', () => {
    const cases: Array<[string, 'codex' | 'antigravity', RegExp]> = [
      ['{ not json', 'antigravity', /is not JSON/],
      ['{"permissions":{"allow":"all"}}', 'antigravity', /permissions\.allow/],
      [`{"permissions":{"deny":["${ANTIGRAVITY_RULE}"]}}`, 'antigravity', /permissions\.deny/],
      ['{"a":1}', 'antigravity', /without changing/],
      [`${CODEX_INSTALLED}\n${CODEX_RULE_TABLE}\napproval_mode = "prompt"\n`, 'codex', /another setting/]
    ]
    for (const [text, id, why] of cases) {
      const file = id === 'codex' ? CODEX_FILE : AGY_FILE
      const f = fakeFiles({ [file]: text })
      const out = ensureAllowRule(id, ioOf(f.view), true)
      assert.equal(out.allowed, false, text)
      assert.match(out.detail, why, text)
      assert.ok(out.detail.includes(file), out.detail)
      // The rule to add by hand is named, but not where the file already holds the owner's own setting.
      assert.equal(out.detail.includes('To allow it yourself'), !/another setting|permissions\.deny/.test(out.detail), out.detail)
      assert.equal(f.writes.length, 0, text)
      assert.equal(f.text(file), text)
    }
  })

  it('leaves a link, a folder, a huge file and bytes that are not UTF-8 untouched', () => {
    const other = fakeFiles({ [CODEX_FILE]: { kind: 'other' } })
    assert.match(ensureAllowRule('codex', ioOf(other.view), true).detail, /not a regular file of yours/)
    assert.match(removeAllowRule('codex', ioOf(other.view)).detail, /not a regular file of yours/)
    const huge = fakeFiles({ [AGY_FILE]: `{"a":"${'x'.repeat(4 * 1024 * 1024)}"}` })
    assert.match(ensureAllowRule('antigravity', ioOf(huge.view), true).detail, /too large/)
    const binary = fakeFiles({})
    binary.view.look = () => ({ kind: 'file', mode: 0o600, size: 3 })
    binary.view.read = () => Buffer.from([0x5b, 0xff, 0x5d])
    assert.match(ensureAllowRule('codex', ioOf(binary.view), true).detail, /not UTF-8/)
    assert.equal(other.writes.length + huge.writes.length + binary.writes.length, 0)
  })

  it('never throws: a read or a write that fails is a problem on the answer', () => {
    const f = fakeFiles({ [CODEX_FILE]: CODEX_INSTALLED, [AGY_FILE]: AGY_SETTINGS })
    f.fail.replace = 'EACCES: permission denied'
    const out = ensureAllowRule('codex', ioOf(f.view), true)
    assert.equal(out.allowed, false)
    assert.match(out.detail, /EACCES/)
    assert.equal(f.text(CODEX_FILE), CODEX_INSTALLED)
    f.fail.read = 'EIO'
    assert.match(ensureAllowRule('antigravity', ioOf(f.view), true).detail, /EIO/)
    assert.match(removeAllowRule('antigravity', ioOf(f.view)).detail, /EIO/)
    f.view.look = () => {
      throw new Error('boom')
    }
    assert.match(ensureAllowRule('codex', ioOf(f.view), true).detail, /boom/)
    assert.match(ensureAllowRule('codex', { files: f.view, place: { env: { CODEX_HOME: 'rel' }, home: HOME } }, true).detail, /CODEX_HOME is not an absolute path/)
  })

  it('on Remove leaves the owner\'s own setting alone without a complaint, and says when it cannot tell', () => {
    const own = `${CODEX_INSTALLED}\n${CODEX_RULE_TABLE}\napproval_mode = "prompt"\n`
    const f = fakeFiles({ [CODEX_FILE]: own, [AGY_FILE]: '{ not json' })
    assert.deepEqual(removeAllowRule('codex', ioOf(f.view)), { allowed: false, detail: '' })
    assert.equal(f.text(CODEX_FILE), own)
    const agy = removeAllowRule('antigravity', ioOf(f.view))
    assert.match(agy.detail, /is not JSON/)
    assert.match(agy.detail, new RegExp(ANTIGRAVITY_RULE.replace(/[()]/g, '\\$&')))
    assert.equal(f.writes.length, 0)
  })
})

describe('allow rule: what the installer records', () => {
  const host = (files: SettingsFiles | null, record: ToolRecord | Error = { state: 'present', path: '/x' }) => ({
    ...(files ? { allowRule: ioOf(files) } : {}),
    pluginRecord: () => {
      if (record instanceof Error) throw record
      return record
    },
    home: HOME
  })
  const scrub = (raw: string, home: string): string => raw.replaceAll(home, '~')

  it('is nothing for Claude Code, and nothing where no file view was given', () => {
    const f = fakeFiles({ [CODEX_FILE]: CODEX_INSTALLED })
    assert.deepEqual(headlessAfterInstall(host(f.view), 'claude', scrub), {})
    assert.deepEqual(headlessAfterRemove(host(f.view), 'claude', scrub), {})
    assert.deepEqual(headlessAfterInstall(host(null), 'codex', scrub), {})
    assert.deepEqual(headlessAfterRemove(host(null), 'codex', scrub), {})
    assert.equal(f.writes.length, 0)
  })

  it('writes the rule only when the tool\'s own record shows the plugin', () => {
    const f = fakeFiles({ [AGY_FILE]: AGY_SETTINGS })
    for (const record of [{ state: 'absent', path: '/x' }, { state: 'unreadable', path: '/x' }, new Error('no')] as Array<ToolRecord | Error>) {
      assert.deepEqual(headlessAfterInstall(host(f.view, record), 'antigravity', scrub), { headless: { allowed: false, detail: '' } })
    }
    assert.equal(f.writes.length, 0)
    assert.deepEqual(headlessAfterInstall(host(f.view), 'antigravity', scrub), { headless: { allowed: true, detail: '' } })
    assert.equal(f.writes.length, 1)
    assert.deepEqual(headlessAfterRemove(host(f.view), 'antigravity', scrub), { headless: { allowed: false, detail: '' } })
    assert.equal(f.text(AGY_FILE), AGY_SETTINGS)
  })

  it('passes a problem through the installer\'s scrubber', () => {
    const f = fakeFiles({ [AGY_FILE]: 'nope' })
    const out = headlessAfterInstall(host(f.view), 'antigravity', scrub)
    assert.equal(out.headless?.allowed, false)
    assert.match(out.headless?.detail ?? '', /^Headless Antigravity sessions cannot start a review: ~\/\.gemini\/antigravity-cli\/settings\.json is not JSON/)
  })

  it('reads its own record back and nothing else', () => {
    assert.deepEqual(headlessFrom({ allowed: true, detail: '' }), { headless: { allowed: true, detail: '' } })
    assert.deepEqual(headlessFrom({ allowed: false, detail: 'x'.repeat(900) }), { headless: { allowed: false, detail: 'x'.repeat(400) } })
    assert.deepEqual(headlessFrom({ allowed: 'yes', detail: 7 }), { headless: { allowed: false, detail: '' } })
    for (const bad of [undefined, null, 'allowed', true, []]) assert.deepEqual(headlessFrom(bad), {})
  })
})

describe('allow rule: the real file view', () => {
  it('replaces a file through a temporary file beside it and keeps its mode', { skip: process.platform === 'win32' }, () => {
    const dir = tempDir()
    const file = path.join(dir, 'config.toml')
    fs.writeFileSync(file, CODEX_INSTALLED, { mode: 0o640 })
    fs.chmodSync(file, 0o640)
    const seen = nodeSettingsFiles.look(file)
    assert.deepEqual(seen, { kind: 'file', mode: 0o640, size: Buffer.byteLength(CODEX_INSTALLED) })
    assert.deepEqual(ensureAllowRule('codex', { files: nodeSettingsFiles, place: { env: { CODEX_HOME: dir }, home: dir } }, true), { allowed: true, detail: '' })
    assert.equal(fs.readFileSync(file, 'utf8'), CODEX_INSTALLED + CODEX_RULE)
    assert.equal(fs.statSync(file).mode & 0o777, 0o640)
    assert.deepEqual(fs.readdirSync(dir), ['config.toml'])
  })

  it('does not replace a file that changed since it was read, and leaves no temporary file', () => {
    const dir = tempDir()
    const file = path.join(dir, 'settings.json')
    fs.writeFileSync(file, AGY_SETTINGS)
    const was = fs.readFileSync(file)
    fs.writeFileSync(file, '{}\n')
    assert.throws(() => nodeSettingsFiles.replace(file, Buffer.from('x'), { mode: 0o600, was }), /changed/)
    assert.equal(fs.readFileSync(file, 'utf8'), '{}\n')
    assert.deepEqual(fs.readdirSync(dir), ['settings.json'])
  })

  it('does not follow a link, and says missing for what is not there', { skip: process.platform === 'win32' }, () => {
    const dir = tempDir()
    const real = path.join(dir, 'real.toml')
    fs.writeFileSync(real, CODEX_INSTALLED)
    fs.mkdirSync(path.join(dir, 'home'))
    fs.symlinkSync(real, path.join(dir, 'home', 'config.toml'))
    assert.deepEqual(nodeSettingsFiles.look(path.join(dir, 'home', 'config.toml')), { kind: 'other' })
    assert.deepEqual(nodeSettingsFiles.look(path.join(dir, 'home', 'none.toml')), { kind: 'missing' })
    assert.deepEqual(nodeSettingsFiles.look(dir), { kind: 'other' })
    assert.throws(() => nodeSettingsFiles.read(path.join(dir, 'home', 'config.toml')))
    const out = ensureAllowRule('codex', { files: nodeSettingsFiles, place: { env: { CODEX_HOME: path.join(dir, 'home') }, home: dir } }, true)
    assert.match(out.detail, /not a regular file of yours/)
    assert.equal(fs.readFileSync(real, 'utf8'), CODEX_INSTALLED)
    assert.equal(fs.lstatSync(path.join(dir, 'home', 'config.toml')).isSymbolicLink(), true)
  })
})
