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
  codexEditProblem,
  codexRule,
  dropAntigravityRule,
  dropCodexRule,
  ensureAllowRule,
  headlessAfterInstall,
  headlessAfterRemove,
  headlessFrom,
  makeSettingsFiles,
  nodeSettingsFiles,
  removeAllowRule,
  type AllowRuleIo,
  type HeadlessReview,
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
const PRESENT: ToolRecord = { state: 'present', path: '/tool/record' }
const ABSENT: ToolRecord = { state: 'absent', path: '/tool/record' }
/** What a rule Mentat wrote is recorded as. */
const MINE = { allowed: true, detail: '', mine: true } as const
const MINE_AGY: HeadlessReview = { ...MINE, made: ['permissions', 'allow'] }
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
    assert.equal(dropAntigravityRule(added, ['permissions', 'allow']), goStyle)
  })

  it('takes out exactly what it added', () => {
    assert.equal(dropAntigravityRule(addAntigravityRule(AGY_SETTINGS), ['permissions', 'allow']), AGY_SETTINGS)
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
    // The owner's rule against the tool and an allow entry are two things: each is read by itself.
    for (const key of ['deny', 'ask'] as const) {
      assert.deepEqual(antigravityRule(`{"permissions":{"${key}":["${ANTIGRAVITY_RULE}"]}}`), { state: 'absent', against: key })
      assert.deepEqual(antigravityRule(`{"permissions":{"allow":["${ANTIGRAVITY_RULE}"],"${key}":["${ANTIGRAVITY_RULE}"]}}`), { state: 'present', against: key })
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
    assert.deepEqual(ensureAllowRule('codex', ioOf(f.view), PRESENT), MINE)
    assert.deepEqual(ensureAllowRule('antigravity', ioOf(f.view), PRESENT), MINE_AGY)
    assert.deepEqual(f.writes, [{ file: CODEX_FILE, mode: 0o640 }, { file: AGY_FILE, mode: 0o644 }])
    assert.equal(f.text(CODEX_FILE), CODEX_INSTALLED + CODEX_RULE)
    assert.equal(antigravityRule(f.text(AGY_FILE)!).state, 'present')
    // What Mentat wrote stays known as Mentat's through every later look.
    assert.deepEqual(ensureAllowRule('codex', ioOf(f.view), PRESENT, MINE), MINE)
    assert.deepEqual(ensureAllowRule('antigravity', ioOf(f.view), PRESENT, MINE_AGY), MINE_AGY)
    assert.equal(f.writes.length, 2)
  })

  it('takes the rule out again and leaves the file as it was before', () => {
    const f = fakeFiles({ [CODEX_FILE]: CODEX_INSTALLED, [AGY_FILE]: AGY_SETTINGS })
    const codex = ensureAllowRule('codex', ioOf(f.view), PRESENT)
    const agy = ensureAllowRule('antigravity', ioOf(f.view), PRESENT)
    assert.deepEqual(removeAllowRule('codex', ioOf(f.view), codex), { allowed: false, detail: '' })
    assert.deepEqual(removeAllowRule('antigravity', ioOf(f.view), agy), { allowed: false, detail: '' })
    assert.equal(f.text(CODEX_FILE), CODEX_INSTALLED)
    assert.equal(f.text(AGY_FILE), AGY_SETTINGS)
    assert.equal(f.writes.length, 4)
    removeAllowRule('codex', ioOf(f.view), codex)
    removeAllowRule('antigravity', ioOf(f.view), agy)
    assert.equal(f.writes.length, 4)
  })

  it('never creates a settings file', () => {
    const f = fakeFiles({})
    const codex = ensureAllowRule('codex', ioOf(f.view), PRESENT)
    const agy = ensureAllowRule('antigravity', ioOf(f.view), PRESENT)
    assert.equal(codex.allowed, false)
    assert.equal(agy.allowed, false)
    assert.match(agy.detail, /has no settings file/)
    assert.match(agy.detail, /does not create/)
    assert.equal(f.writes.length, 0)
    assert.equal(f.text(AGY_FILE), undefined)
    assert.deepEqual(removeAllowRule('antigravity', ioOf(f.view), MINE_AGY), { allowed: false, detail: '' })
  })

  it('writes no rule for a plugin that is not in the tool', () => {
    const f = fakeFiles({ [CODEX_FILE]: '[marketplaces.mentat]\nsource_type = "local"\n', [AGY_FILE]: AGY_SETTINGS })
    assert.deepEqual(ensureAllowRule('codex', ioOf(f.view), PRESENT), { allowed: false, detail: '' })
    assert.deepEqual(ensureAllowRule('antigravity', ioOf(f.view), ABSENT), { allowed: false, detail: '' })
    // An inline table cannot be added to: the rule would make the file one Codex cannot read.
    f.set(CODEX_FILE, '[plugins]\n"mentat@mentat" = { enabled = true }\n')
    assert.equal(ensureAllowRule('codex', ioOf(f.view), PRESENT).allowed, false)
    assert.equal(f.writes.length, 0)
  })

  it('leaves a file it cannot read or understand untouched, and says why', () => {
    const cases: Array<[string, 'codex' | 'antigravity', RegExp]> = [
      ['{ not json', 'antigravity', /is not JSON/],
      ['{"permissions":{"allow":"all"}}', 'antigravity', /permissions\.allow/],
      [`{\n  "permissions": {\n    "deny": [\n      "${ANTIGRAVITY_RULE}"\n    ]\n  }\n}\n`, 'antigravity', /permissions\.deny/],
      ['{"a":1}', 'antigravity', /without changing/],
      [`${CODEX_INSTALLED}\n${CODEX_RULE_TABLE}\napproval_mode = "prompt"\n`, 'codex', /another setting/]
    ]
    for (const [text, id, why] of cases) {
      const file = id === 'codex' ? CODEX_FILE : AGY_FILE
      const f = fakeFiles({ [file]: text })
      const out = ensureAllowRule(id, ioOf(f.view), PRESENT)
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
    assert.match(ensureAllowRule('codex', ioOf(other.view), PRESENT).detail, /not a regular file of yours/)
    assert.match(removeAllowRule('codex', ioOf(other.view), MINE).detail, /not a regular file of yours/)
    const huge = fakeFiles({ [AGY_FILE]: `{"a":"${'x'.repeat(4 * 1024 * 1024)}"}` })
    assert.match(ensureAllowRule('antigravity', ioOf(huge.view), PRESENT).detail, /too large/)
    const binary = fakeFiles({})
    binary.view.look = () => ({ kind: 'file', mode: 0o600, size: 3 })
    binary.view.read = () => Buffer.from([0x5b, 0xff, 0x5d])
    assert.match(ensureAllowRule('codex', ioOf(binary.view), PRESENT).detail, /not UTF-8/)
    assert.equal(other.writes.length + huge.writes.length + binary.writes.length, 0)
  })

  it('never throws: a read or a write that fails is a problem on the answer', () => {
    const f = fakeFiles({ [CODEX_FILE]: CODEX_INSTALLED, [AGY_FILE]: AGY_SETTINGS })
    f.fail.replace = 'EACCES: permission denied'
    const out = ensureAllowRule('codex', ioOf(f.view), PRESENT)
    assert.equal(out.allowed, false)
    assert.match(out.detail, /EACCES/)
    assert.equal(f.text(CODEX_FILE), CODEX_INSTALLED)
    f.fail.read = 'EIO'
    assert.match(ensureAllowRule('antigravity', ioOf(f.view), PRESENT).detail, /EIO/)
    assert.match(removeAllowRule('antigravity', ioOf(f.view), MINE_AGY).detail, /EIO/)
    f.view.look = () => {
      throw new Error('boom')
    }
    assert.match(ensureAllowRule('codex', ioOf(f.view), PRESENT).detail, /boom/)
    assert.match(ensureAllowRule('codex', { files: f.view, place: { env: { CODEX_HOME: 'rel' }, home: HOME } }, PRESENT).detail, /CODEX_HOME is not an absolute path/)
  })

  it('on Remove leaves the owner\'s own setting alone without a complaint, and says when it cannot tell', () => {
    const own = `${CODEX_INSTALLED}\n${CODEX_RULE_TABLE}\napproval_mode = "prompt"\n`
    const f = fakeFiles({ [CODEX_FILE]: own, [AGY_FILE]: '{ not json' })
    assert.deepEqual(removeAllowRule('codex', ioOf(f.view), MINE), { allowed: false, detail: '' })
    assert.equal(f.text(CODEX_FILE), own)
    const agy = removeAllowRule('antigravity', ioOf(f.view), MINE_AGY)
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
    for (const record of [{ state: 'absent', path: '/x' }, { state: 'disabled', path: '/x' }] as ToolRecord[]) {
      assert.deepEqual(headlessAfterInstall(host(f.view, record), 'antigravity', scrub), { headless: { allowed: false, detail: '' } })
    }
    assert.equal(f.writes.length, 0)
    const wrote = headlessAfterInstall(host(f.view), 'antigravity', scrub)
    assert.deepEqual(wrote, { headless: MINE_AGY })
    assert.equal(f.writes.length, 1)
    assert.deepEqual(headlessAfterRemove(host(f.view), 'antigravity', scrub, wrote.headless), { headless: { allowed: false, detail: '' } })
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
    assert.deepEqual(headlessFrom({ allowed: true, detail: '', mine: true, made: ['permissions', 'allow', 'other', 7] }), { headless: MINE_AGY })
    assert.deepEqual(headlessFrom({ allowed: true, detail: '', mine: 'yes', made: 'allow' }), { headless: { allowed: true, detail: '' } })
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
    assert.deepEqual(ensureAllowRule('codex', { files: nodeSettingsFiles, place: { env: { CODEX_HOME: dir }, home: dir } }, PRESENT), MINE)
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
    const out = ensureAllowRule('codex', { files: nodeSettingsFiles, place: { env: { CODEX_HOME: path.join(dir, 'home') }, home: dir } }, PRESENT)
    assert.match(out.detail, /not a regular file of yours/)
    assert.equal(fs.readFileSync(real, 'utf8'), CODEX_INSTALLED)
    assert.equal(fs.lstatSync(path.join(dir, 'home', 'config.toml')).isSymbolicLink(), true)
  })
})

describe('allow rule, review round 1: Codex forms that a table at the end would break', () => {
  const PLUGIN = '[plugins."mentat@mentat"]\nenabled = true\n'
  // Codex 0.180.0 refuses the first two with the rule's table behind them: "cannot extend value of type inline table with a dotted key".
  const forms: Array<[string, string]> = [
    ['an inline table for the servers', `${PLUGIN}mcp_servers = { mentat = { enabled = true } }\n`],
    ['an inline table for the tools', `${PLUGIN}\n[plugins."mentat@mentat".mcp_servers.mentat]\ntools = { review_result = { approval_mode = "approve" } }\n`],
    ['a dotted key through the servers', `${PLUGIN}mcp_servers.mentat.enabled = true\n`],
    ['a dotted key to another tool', `${PLUGIN}\n[plugins."mentat@mentat".mcp_servers.mentat]\ntools.review_result.approval_mode = "approve"\n`],
    ['quoted keys on the way', `${PLUGIN}"mcp_servers"."mentat" = { enabled = true }\n`],
    ['the plugin as an inline table', '[plugins]\n"mentat@mentat" = { enabled = true }\n'],
    ['the plugin as a dotted key at the root', 'plugins."mentat@mentat".enabled = true\n'],
    ['an array of tables on the way', `${PLUGIN}\n[[plugins."mentat@mentat".mcp_servers]]\nname = "x"\n`],
    ['a table under the tool', `${PLUGIN}\n[plugins."mentat@mentat".mcp_servers.mentat.tools.review_work.more]\nx = 1\n`]
  ]
  for (const [name, text] of forms) {
    it(`${name}: nothing is written, and the owner is told what to set`, () => {
      assert.equal(codexRule(text).state, 'foreign')
      const f = fakeFiles({ [CODEX_FILE]: text })
      const out = ensureAllowRule('codex', ioOf(f.view), PRESENT)
      assert.equal(out.allowed, false)
      assert.match(out.detail, /To allow it yourself/)
      assert.equal(f.writes.length, 0)
      assert.equal(f.text(CODEX_FILE), text)
    })
  }

  it('a table of the server with keys of its own is no obstacle', () => {
    const text = `${PLUGIN}\n[plugins."mentat@mentat".mcp_servers.mentat]\nenabled = true\ndefault_tools_approval_mode = "prompt"\nenabled_tools = ["review_work", "review_result"]\n`
    assert.equal(codexRule(text).state, 'absent')
    const f = fakeFiles({ [CODEX_FILE]: text })
    assert.deepEqual(ensureAllowRule('codex', ioOf(f.view), PRESENT), MINE)
    assert.equal(f.text(CODEX_FILE), text + CODEX_RULE)
  })
})

describe('allow rule, review round 1: what a multi-line string holds is text', () => {
  const EXAMPLE = `Example of the rule:\n${CODEX_RULE_TABLE}\n${CODEX_RULE_LINE}\n[plugins."mentat@mentat"]\nenabled = false\n`
  for (const quote of ['"""', "'''"]) {
    const text = `developer_instructions = ${quote}\n${EXAMPLE}${quote}\n\n${CODEX_INSTALLED}`
    it(`a rule quoted in ${quote} is not the rule, and Remove takes no line of it`, () => {
      assert.equal(codexRule(text).state, 'absent')
      assert.equal(dropCodexRule(text), text)
      const f = fakeFiles({ [CODEX_FILE]: text })
      assert.deepEqual(removeAllowRule('codex', ioOf(f.view), MINE), { allowed: false, detail: '' })
      assert.equal(f.writes.length, 0)
      assert.deepEqual(ensureAllowRule('codex', ioOf(f.view), PRESENT), MINE)
      assert.equal(f.text(CODEX_FILE), text + CODEX_RULE)
      assert.deepEqual(removeAllowRule('codex', ioOf(f.view), MINE), { allowed: false, detail: '' })
      assert.equal(f.text(CODEX_FILE), text)
    })
  }

  it('reads strings, comments and lists that run over lines for what they are', () => {
    const tricky = [
      'a = "one # not a comment" # """ a comment, no string\n',
      "b = 'c:\\dir\\' # '''\n",
      'c = """one line""" # done\n',
      'd = """\nends with quotes""""\n',
      'e = """\nan escaped \\""" is not the end\n"""\n',
      'f = [\n  ["plugins"],\n  [ "x" ], # ]\n]\n',
      'g = { h = "}" }\n'
    ].join('')
    assert.equal(codexRule(tricky + CODEX_INSTALLED).state, 'absent')
    assert.equal(codexRule(tricky + CODEX_INSTALLED + CODEX_RULE).state, 'present')
    assert.equal(dropCodexRule(addCodexRule(tricky + CODEX_INSTALLED)), tricky + CODEX_INSTALLED)
  })

  it('a file whose strings or lists do not end, or whose keys it cannot read, is left alone', () => {
    for (const bad of ['x = """\nnever ends\n', "x = '''\nnever ends\n", 'x = "no end\n', 'x = [\n1,\n', 'x = ]\n', '[plugins\nenabled = true\n', '[a] b\n', '= 1\n', 'a b = 1\n']) {
      const text = CODEX_INSTALLED + bad
      assert.equal(codexRule(text).state, 'unreadable', bad)
      const f = fakeFiles({ [CODEX_FILE]: text })
      const out = ensureAllowRule('codex', ioOf(f.view), PRESENT)
      assert.equal(out.allowed, false, bad)
      assert.match(out.detail, /cannot read it line by line/, bad)
      assert.match(removeAllowRule('codex', ioOf(f.view), MINE).detail, /cannot read it line by line/, bad)
      assert.equal(f.writes.length, 0, bad)
    }
  })

  it('proves an edit before it is written: the rule there or gone, and every other line as it was', () => {
    const prove = codexEditProblem
    assert.equal(prove(CODEX_INSTALLED, CODEX_INSTALLED + CODEX_RULE, 'present'), '')
    assert.equal(prove(CODEX_INSTALLED + CODEX_RULE, CODEX_INSTALLED, 'absent'), '')
    // A file without a last line end gets one, and that is no change to its last line.
    assert.equal(prove('[plugins."mentat@mentat"]\nenabled = true', `[plugins."mentat@mentat"]\nenabled = true\n${CODEX_RULE}`, 'present'), '')
    // The rule is not there afterwards, or still there.
    assert.notEqual(prove(CODEX_INSTALLED, CODEX_INSTALLED, 'present'), '')
    assert.notEqual(prove(CODEX_INSTALLED + CODEX_RULE, CODEX_INSTALLED + CODEX_RULE, 'absent'), '')
    // Another line changed, went or came.
    assert.notEqual(prove(CODEX_INSTALLED, CODEX_INSTALLED.replace('enabled = true', 'enabled = false') + CODEX_RULE, 'present'), '')
    assert.notEqual(prove(CODEX_INSTALLED, `${CODEX_INSTALLED}x = 1\n${CODEX_RULE}`, 'present'), '')
    assert.notEqual(prove(CODEX_INSTALLED + CODEX_RULE, CODEX_INSTALLED.replace('[marketplaces.mentat]\n', ''), 'absent'), '')
    assert.notEqual(prove(`${CODEX_INSTALLED}${CODEX_RULE}x = 1\n`, CODEX_INSTALLED, 'absent'), '')
    // The result is a file the reader cannot follow, or one in which the table would stand behind an inline table.
    assert.notEqual(prove('x = """\n', `x = """\n${CODEX_RULE}`, 'present'), '')
    const inline = '[plugins."mentat@mentat"]\nmcp_servers = { mentat = { enabled = true } }\n'
    assert.notEqual(prove(inline, inline + CODEX_RULE, 'present'), '')
  })

  it('takes whole lines out, so a file with Windows line ends and no last one keeps no stray carriage return', () => {
    assert.equal(dropCodexRule(`a = 1\r\n\r\n${CODEX_RULE_TABLE}\r\n${CODEX_RULE_LINE}`), 'a = 1\r\n')
    assert.equal(dropCodexRule(`a = 1\r\n${CODEX_RULE_TABLE}\r\n${CODEX_RULE_LINE}`), 'a = 1\r\n')
    assert.equal(dropCodexRule(addCodexRule('a = 1\r\nb = 2')), 'a = 1\r\nb = 2\r\n')
  })
})

describe('allow rule, review round 1: only what Mentat wrote is taken out', () => {
  it("a rule that was there before Mentat is the owner's: recorded as not Mentat's, and Remove leaves it", () => {
    const codexOwn = CODEX_INSTALLED + CODEX_RULE
    const agyOwn = `{\n  "permissions": {\n    "allow": [\n      "${ANTIGRAVITY_RULE}"\n    ]\n  }\n}\n`
    const f = fakeFiles({ [CODEX_FILE]: codexOwn, [AGY_FILE]: agyOwn })
    const codex = ensureAllowRule('codex', ioOf(f.view), PRESENT)
    const agy = ensureAllowRule('antigravity', ioOf(f.view), PRESENT)
    assert.deepEqual(codex, { allowed: true, detail: '' })
    assert.deepEqual(agy, { allowed: true, detail: '' })
    assert.deepEqual(removeAllowRule('codex', ioOf(f.view), codex), { allowed: false, detail: '' })
    assert.deepEqual(removeAllowRule('antigravity', ioOf(f.view), agy), { allowed: false, detail: '' })
    assert.equal(f.text(CODEX_FILE), codexOwn)
    assert.equal(f.text(AGY_FILE), agyOwn)
    assert.equal(f.writes.length, 0)
  })

  it('a rule Mentat has no record of is left, and the owner is told it is still there', () => {
    const f = fakeFiles({ [CODEX_FILE]: CODEX_INSTALLED + CODEX_RULE })
    const out = removeAllowRule('codex', ioOf(f.view))
    assert.equal(out.allowed, false)
    assert.match(out.detail, /has no record that it wrote/)
    assert.equal(f.writes.length, 0)
  })

  it("takes out only the containers it made in Antigravity's settings", () => {
    const cases: Array<[string, string[]]> = [
      ['{\n  "model": "x"\n}\n', ['permissions', 'allow']],
      ['{\n  "permissions": {}\n}\n', ['allow']],
      ['{\n  "permissions": {\n    "allow": []\n  }\n}\n', []],
      ['{\n  "permissions": {\n    "deny": [\n      "command(rm)"\n    ]\n  }\n}\n', ['allow']]
    ]
    for (const [text, made] of cases) {
      const f = fakeFiles({ [AGY_FILE]: text })
      const wrote = ensureAllowRule('antigravity', ioOf(f.view), PRESENT)
      assert.deepEqual(wrote, made.length ? { ...MINE, made } : MINE, text)
      assert.equal(antigravityRule(f.text(AGY_FILE)!).state, 'present')
      removeAllowRule('antigravity', ioOf(f.view), wrote)
      assert.equal(f.text(AGY_FILE), text, text)
    }
  })

  it("judges the owner's rule against the tool and Mentat's allow entry each by itself", () => {
    const denied = (key: string, allow: string): string => `{\n  "permissions": {\n    "allow": [${allow}],\n    "${key}": [\n      "${ANTIGRAVITY_RULE}"\n    ]\n  }\n}\n`
    for (const key of ['deny', 'ask']) {
      const before = denied(key, `\n      "${ANTIGRAVITY_RULE}"\n    `)
      const f = fakeFiles({ [AGY_FILE]: before })
      // The entry is there, but the owner's rule decides: not reported as allowed.
      const seen = ensureAllowRule('antigravity', ioOf(f.view), PRESENT, MINE)
      assert.equal(seen.allowed, false, key)
      assert.equal(seen.mine, true, key)
      assert.match(seen.detail, new RegExp(`permissions\\.${key}`))
      assert.doesNotMatch(seen.detail, /To allow it yourself/)
      // Remove takes Mentat's entry out and keeps the owner's rule.
      assert.deepEqual(removeAllowRule('antigravity', ioOf(f.view), seen), { allowed: false, detail: '' })
      assert.equal(f.text(AGY_FILE), denied(key, ''))
      // And nothing is added beside the owner's rule.
      const again = ensureAllowRule('antigravity', ioOf(f.view), PRESENT)
      assert.equal(again.allowed, false)
      assert.equal(f.writes.length, 1)
    }
  })
})

describe('allow rule, review round 1: what is known of the plugin', () => {
  const UNREADABLE: ToolRecord = { state: 'unreadable', path: `${HOME}/.codex/config.toml`, reason: 'EACCES: permission denied' }
  const DISABLED: ToolRecord = { state: 'disabled', path: '/tool/record' }

  it('says may start a review only with the plugin seen in the tool', () => {
    for (const record of [ABSENT, DISABLED, UNREADABLE]) {
      const f = fakeFiles({ [CODEX_FILE]: CODEX_INSTALLED + CODEX_RULE })
      assert.equal(ensureAllowRule('codex', ioOf(f.view), record).allowed, false, record.state)
      assert.equal(f.writes.length, 0)
    }
  })

  it("gives the reason when the tool's record cannot be read, and writes nothing", () => {
    const f = fakeFiles({ [CODEX_FILE]: CODEX_INSTALLED, [AGY_FILE]: AGY_SETTINGS })
    const out = ensureAllowRule('codex', ioOf(f.view), UNREADABLE, MINE)
    assert.equal(out.allowed, false)
    assert.equal(out.mine, true)
    assert.match(out.detail, /Mentat cannot tell whether headless Codex sessions may start a review/)
    assert.match(out.detail, /EACCES: permission denied/)
    assert.equal(f.writes.length, 0)
    // The installer's reader throwing is the same case, scrubbed.
    const host = {
      allowRule: ioOf(f.view),
      home: HOME,
      pluginRecord: (): ToolRecord => {
        throw new Error(`EIO at ${HOME}/x`)
      }
    }
    const said = headlessAfterInstall(host, 'antigravity', (raw, home) => raw.replaceAll(home, '~'))
    assert.equal(said.headless?.allowed, false)
    assert.match(said.headless?.detail ?? '', /Mentat cannot tell .*EIO at ~\/x/)
    assert.equal(f.writes.length, 0)
  })

  it("takes its rule out when the plugin is gone from the tool, and leaves the owner's", () => {
    const f = fakeFiles({ [AGY_FILE]: AGY_SETTINGS })
    const wrote = ensureAllowRule('antigravity', ioOf(f.view), PRESENT)
    assert.deepEqual(ensureAllowRule('antigravity', ioOf(f.view), ABSENT, wrote), { allowed: false, detail: '' })
    assert.equal(f.text(AGY_FILE), AGY_SETTINGS)
    const own = fakeFiles({ [CODEX_FILE]: `[marketplaces.mentat]\nsource_type = "local"\n${CODEX_RULE}` })
    assert.deepEqual(ensureAllowRule('codex', ioOf(own.view), ABSENT), { allowed: false, detail: '' })
    assert.equal(own.writes.length, 0)
    // Switched off or unreadable says nothing of a removal: the rule stays.
    const off = fakeFiles({ [CODEX_FILE]: CODEX_INSTALLED + CODEX_RULE })
    ensureAllowRule('codex', ioOf(off.view), DISABLED, MINE)
    ensureAllowRule('codex', ioOf(off.view), UNREADABLE, MINE)
    assert.equal(off.writes.length, 0)
  })
})

describe('allow rule, review round 1: the temporary file', () => {
  it('leaves no temporary copy of the settings when the write fails', { skip: process.platform === 'win32' }, () => {
    const dir = tempDir()
    const file = path.join(dir, 'settings.json')
    fs.writeFileSync(file, AGY_SETTINGS)
    const failing = makeSettingsFiles({
      ...fs,
      writeSync: (() => {
        throw new Error('ENOSPC: no space left on device')
      }) as unknown as typeof fs.writeSync
    })
    assert.throws(() => failing.replace(file, Buffer.from('{}\n'), { mode: 0o600, was: Buffer.from(AGY_SETTINGS) }), /ENOSPC/)
    assert.deepEqual(fs.readdirSync(dir), ['settings.json'])
    assert.equal(fs.readFileSync(file, 'utf8'), AGY_SETTINGS)
  })

  it("has the file's mode before a byte of the settings is in it, whatever the umask", { skip: process.platform === 'win32' }, () => {
    const dir = tempDir()
    const file = path.join(dir, 'settings.json')
    fs.writeFileSync(file, AGY_SETTINGS)
    const modes: number[] = []
    const watching = makeSettingsFiles({
      ...fs,
      writeSync: ((fd: number, ...rest: unknown[]) => {
        modes.push(fs.fstatSync(fd).mode & 0o777)
        return (fs.writeSync as (...args: unknown[]) => number)(fd, ...rest)
      }) as typeof fs.writeSync
    })
    const before = process.umask(0o077)
    try {
      watching.replace(file, Buffer.from('{}\n'), { mode: 0o644, was: Buffer.from(AGY_SETTINGS) })
    } finally {
      process.umask(before)
    }
    assert.ok(modes.length > 0)
    assert.ok(modes.every((mode) => mode === 0o644), modes.map((m) => m.toString(8)).join(','))
    assert.equal(fs.statSync(file).mode & 0o777, 0o644)
    assert.equal(fs.readFileSync(file, 'utf8'), '{}\n')
    assert.deepEqual(fs.readdirSync(dir), ['settings.json'])
  })

  it('removes no file that was there under the temporary name', { skip: process.platform === 'win32' }, () => {
    const dir = tempDir()
    const file = path.join(dir, 'settings.json')
    fs.writeFileSync(file, AGY_SETTINGS)
    let planted = ''
    const plant = (target: unknown): void => {
      if (typeof target === 'string' && target.endsWith('.tmp') && !planted) {
        planted = target
        fs.writeFileSync(planted, 'not ours')
      }
    }
    const racing = makeSettingsFiles({
      ...fs,
      openSync: ((target: fs.PathLike, ...rest: unknown[]) => {
        plant(target)
        return (fs.openSync as (...args: unknown[]) => number)(target, ...rest)
      }) as typeof fs.openSync
    })
    assert.throws(() => racing.replace(file, Buffer.from('{}\n'), { mode: 0o600, was: Buffer.from(AGY_SETTINGS) }), /EEXIST/)
    assert.equal(fs.readFileSync(planted, 'utf8'), 'not ours')
    assert.equal(fs.readFileSync(file, 'utf8'), AGY_SETTINGS)
  })
})
