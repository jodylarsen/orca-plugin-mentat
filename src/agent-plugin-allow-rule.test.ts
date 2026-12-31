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
  QWEN_RULE,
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
  isAllowRuleAgent,
  NOT_ASSESSED, keepHeadless,
  toldWrote,
  makeSettingsFiles,
  nodeSettingsFiles,
  removeAllowRule,
  settleAllowRule,
  MAX_OWNED_RULES,
  SettingsReplaceError,
  type AllowRuleIo,
  type HeadlessReview,
  type OwnedRule,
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
const HOME = '/home/u'
const CODEX_FILE = path.join(HOME, '.codex', 'config.toml')
const AGY_FILE = path.join(HOME, '.gemini', 'antigravity-cli', 'settings.json')
const MINE: HeadlessReview = { allowed: true, detail: '', wrote: [{ file: CODEX_FILE }] }
const MINE_AGY: HeadlessReview = { allowed: true, detail: '', wrote: [{ file: AGY_FILE, made: ['permissions', 'allow'] }] }
/** An entry of Mentat's in Antigravity's settings whose containers were there before. */
const MINE_AGY_ENTRY: HeadlessReview = { allowed: true, detail: '', wrote: [{ file: AGY_FILE }] }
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
    // A file that is not there now says nothing of the rule: what Mentat wrote stays on record.
    assert.deepEqual(removeAllowRule('antigravity', ioOf(f.view), MINE_AGY), { allowed: false, detail: '', wrote: MINE_AGY.wrote })
  })

  it('writes no rule for a plugin that is not in the tool', () => {
    const f = fakeFiles({ [CODEX_FILE]: '[marketplaces.mentat]\nsource_type = "local"\n', [AGY_FILE]: AGY_SETTINGS })
    assert.deepEqual(ensureAllowRule('codex', ioOf(f.view), PRESENT), { allowed: false, detail: '' })
    assert.deepEqual(ensureAllowRule('antigravity', ioOf(f.view), ABSENT), { allowed: false, detail: '' })
    // An inline table cannot be added to: the rule would make the file one Codex cannot read.
    f.set(CODEX_FILE, '[plugins]\n"mentat@mentat" = { enabled = true }\n')
    assert.equal(ensureAllowRule('codex', ioOf(f.view), PRESENT).allowed, 'unknown')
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
      assert.notEqual(out.allowed, true, text)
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
    assert.deepEqual(removeAllowRule('codex', ioOf(f.view), { allowed: false, detail: '' }), { allowed: false, detail: '' })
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
    assert.equal(out.headless?.allowed, 'unknown')
    assert.match(out.headless?.detail ?? '', /^Mentat cannot tell whether headless Antigravity sessions may start a review: ~\/\.gemini\/antigravity-cli\/settings\.json is not JSON/)
  })

  it('reads its own record back and nothing else', () => {
    assert.deepEqual(headlessFrom({ allowed: true, detail: '' }), { headless: { allowed: true, detail: '' } })
    assert.deepEqual(headlessFrom({ allowed: true, detail: '', wrote: [{ file: AGY_FILE, made: ['permissions', 'allow', 'other', 7] }] }), { headless: MINE_AGY })
    assert.deepEqual(headlessFrom({ allowed: 'unknown', detail: 'x', wrote: [{ file: CODEX_FILE, pending: true, made: 'allow' }, { file: 7 }, { file: '' }, 'x', null] }), { headless: { allowed: 'unknown', detail: 'x', wrote: [{ file: CODEX_FILE, pending: true }] } })
    assert.deepEqual(headlessFrom({ allowed: true, detail: '', wrote: 'all', mine: true }), { headless: { allowed: true, detail: '' } })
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
    assert.deepEqual(ensureAllowRule('codex', { files: nodeSettingsFiles, place: { env: { CODEX_HOME: dir }, home: dir } }, PRESENT), { allowed: true, detail: '', wrote: [{ file }] })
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
      assert.equal(out.allowed, 'unknown')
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
      assert.equal(out.allowed, 'unknown', bad)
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
      assert.deepEqual(wrote, { allowed: true, detail: '', wrote: [made.length ? { file: AGY_FILE, made } : { file: AGY_FILE }] }, text)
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
      const seen = ensureAllowRule('antigravity', ioOf(f.view), PRESENT, MINE_AGY_ENTRY)
      assert.equal(seen.allowed, false, key)
      assert.deepEqual(seen.wrote, MINE_AGY_ENTRY.wrote, key)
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
      assert.equal(ensureAllowRule('codex', ioOf(f.view), record).allowed, record.state === 'unreadable' ? 'unknown' : false, record.state)
      assert.equal(f.writes.length, 0)
    }
  })

  it("gives the reason when the tool's record cannot be read, and writes nothing", () => {
    const f = fakeFiles({ [CODEX_FILE]: CODEX_INSTALLED, [AGY_FILE]: AGY_SETTINGS })
    const out = ensureAllowRule('codex', ioOf(f.view), UNREADABLE, MINE)
    assert.equal(out.allowed, 'unknown')
    assert.deepEqual(out.wrote, MINE.wrote)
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
    assert.equal(said.headless?.allowed, 'unknown')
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

describe('allow rule, review round 2: what Mentat wrote is on record before the file changes', () => {
  /** A ledger that keeps what it was told, in order, beside the file view's writes. */
  const ledgerOn = (f: ReturnType<typeof fakeFiles>, events: string[]) => {
    const replace = f.view.replace
    f.view.replace = (file, data, how) => {
      events.push('replace')
      replace(file, data, how)
    }
    return {
      note: (wrote: OwnedRule[]): void => {
        events.push(`note:${wrote.map((entry) => `${path.basename(entry.file)}${entry.pending ? ':pending' : ''}`).join(',') || 'none'}`)
      }
    }
  }

  it('stores the intent, then replaces the file, then confirms', () => {
    const events: string[] = []
    const f = fakeFiles({ [AGY_FILE]: AGY_SETTINGS })
    const out = ensureAllowRule('antigravity', ioOf(f.view), PRESENT, undefined, ledgerOn(f, events))
    assert.deepEqual(events, ['note:settings.json:pending', 'replace', 'note:settings.json'])
    assert.deepEqual(out, MINE_AGY)
  })

  it('writes nothing when the intent cannot be stored', () => {
    const f = fakeFiles({ [CODEX_FILE]: CODEX_INSTALLED })
    const out = ensureAllowRule('codex', ioOf(f.view), PRESENT, undefined, {
      note: () => {
        throw new Error('ENOSPC: the state file could not be written')
      }
    })
    assert.equal(out.allowed, false)
    assert.match(out.detail, /ENOSPC/)
    assert.equal(out.wrote, undefined)
    assert.equal(f.text(CODEX_FILE), CODEX_INSTALLED)
    assert.equal(f.writes.length, 0)
  })

  it('tells the ledger when the rule is out', () => {
    const events: string[] = []
    const f = fakeFiles({ [CODEX_FILE]: CODEX_INSTALLED + CODEX_RULE })
    removeAllowRule('codex', ioOf(f.view), MINE, ledgerOn(f, events))
    assert.deepEqual(events, ['replace', 'note:none'])
  })
})

describe('allow rule, review round 2: what Mentat wrote is bound to its file', () => {
  const OTHER = path.join('/home/u/accounts/b', 'config.toml')
  const OTHER_MINE: HeadlessReview = { allowed: true, detail: '', wrote: [{ file: OTHER }] }

  it('never takes a rule in another file for Mentat\'s, and says where its own may remain', () => {
    // This account's own identical rule, in the file Codex uses now; Mentat wrote one in another account's file.
    const f = fakeFiles({ [CODEX_FILE]: CODEX_INSTALLED + CODEX_RULE })
    const seen = ensureAllowRule('codex', ioOf(f.view), PRESENT, OTHER_MINE)
    assert.deepEqual(seen, { allowed: true, detail: '', wrote: [{ file: OTHER }] })
    const out = removeAllowRule('codex', ioOf(f.view), seen)
    assert.equal(f.text(CODEX_FILE), CODEX_INSTALLED + CODEX_RULE)
    assert.equal(f.writes.length, 0)
    assert.deepEqual(out.wrote, [{ file: OTHER }])
    assert.match(out.detail, /A rule Mentat wrote may remain in/)
    assert.ok(out.detail.includes(OTHER), out.detail)
  })

  it('keeps both on record when it writes into a second file', () => {
    const f = fakeFiles({ [CODEX_FILE]: CODEX_INSTALLED })
    const out = ensureAllowRule('codex', ioOf(f.view), PRESENT, OTHER_MINE)
    assert.deepEqual(out, { allowed: true, detail: '', wrote: [{ file: OTHER }, { file: CODEX_FILE }] })
    const removed = removeAllowRule('codex', ioOf(f.view), out)
    assert.equal(f.text(CODEX_FILE), CODEX_INSTALLED)
    assert.deepEqual(removed.wrote, [{ file: OTHER }])
  })

  it('a look at a missing or unreadable file does not forget what Mentat wrote there', () => {
    const gone = fakeFiles({})
    assert.deepEqual(ensureAllowRule('codex', ioOf(gone.view), PRESENT, MINE).wrote, MINE.wrote)
    assert.deepEqual(ensureAllowRule('codex', ioOf(gone.view), ABSENT, MINE).wrote, MINE.wrote)
    const link = fakeFiles({ [CODEX_FILE]: { kind: 'other' } })
    assert.deepEqual(ensureAllowRule('codex', ioOf(link.view), PRESENT, MINE).wrote, MINE.wrote)
    const relative: AllowRuleIo = { files: gone.view, place: { env: { CODEX_HOME: 'rel' }, home: HOME } }
    assert.deepEqual(ensureAllowRule('codex', relative, PRESENT, MINE).wrote, MINE.wrote)
    assert.deepEqual(removeAllowRule('codex', relative, MINE).wrote, MINE.wrote)
  })

  it('forgets it only when the file was read and the rule is not in it', () => {
    const f = fakeFiles({ [CODEX_FILE]: CODEX_INSTALLED })
    assert.deepEqual(removeAllowRule('codex', ioOf(f.view), MINE), { allowed: false, detail: '' })
  })

  it('settles an intent only against a file it can read and follow, and only for that file', () => {
    const pending: HeadlessReview = { allowed: false, detail: '', wrote: [{ file: OTHER, pending: true }, { file: CODEX_FILE, pending: true }] }
    const io = (text?: string): AllowRuleIo => ioOf(fakeFiles(text === undefined ? {} : { [CODEX_FILE]: text }).view)
    assert.deepEqual(settleAllowRule('codex', io(CODEX_INSTALLED + CODEX_RULE), pending).wrote, [{ file: OTHER, pending: true }, { file: CODEX_FILE }])
    assert.deepEqual(settleAllowRule('codex', io(CODEX_INSTALLED), pending).wrote, [{ file: OTHER, pending: true }])
    for (const kept of [io(), io('[plugins\n'), io(`${CODEX_INSTALLED}${CODEX_RULE}x = 1\n`)]) assert.equal(settleAllowRule('codex', kept, pending), pending)
    assert.equal(settleAllowRule('codex', io(CODEX_INSTALLED), MINE), MINE)
  })

  it('writes into no further file once it has as many on record as it keeps', () => {
    const many: HeadlessReview = { allowed: false, detail: '', wrote: Array.from({ length: MAX_OWNED_RULES }, (_unused, n) => ({ file: `/accounts/${n}/config.toml` })) }
    const f = fakeFiles({ [CODEX_FILE]: CODEX_INSTALLED })
    const out = ensureAllowRule('codex', ioOf(f.view), PRESENT, many)
    assert.equal(out.allowed, false)
    assert.match(out.detail, /keeps track of no more/)
    assert.deepEqual(out.wrote, many.wrote)
    assert.equal(f.writes.length, 0)
    assert.deepEqual(headlessFrom(JSON.parse(JSON.stringify(many))).headless, many)
  })

  it('carries what Mentat wrote, and nothing else, into a record written without it', () => {
    type Records = Partial<Record<string, { status: string; headless?: HeadlessReview }>>
    const before: Records = { codex: { status: 'installed', headless: MINE }, antigravity: { status: 'installed', headless: { allowed: true, detail: '' } } }
    const next: Records = { codex: { status: 'failed' }, antigravity: { status: 'failed' }, claude: { status: 'installed' } }
    // A headless rebuilt only to carry the list says that the rule was not looked at, never that reviews cannot start.
    assert.deepEqual(keepHeadless(before, next), { codex: { status: 'failed', headless: { ...NOT_ASSESSED, wrote: MINE.wrote } }, antigravity: { status: 'failed' }, claude: { status: 'installed' } })
    // Only a result of the allow-rule code (`toldWrote`) changes what is on record; the mark itself is not stored.
    const set: Records = { codex: { status: 'removed', ...toldWrote({ headless: { allowed: false, detail: '' } }) } }
    assert.deepEqual(keepHeadless(before, set), { codex: { status: 'removed', headless: { allowed: false, detail: '' } } })
    // A list that only came along with an older record is not the allow-rule code's word: what is stored stands.
    const stale: Records = { codex: { status: 'failed', headless: { allowed: false, detail: '', wrote: [] } }, antigravity: { status: 'failed', headless: { allowed: false, detail: '', wrote: MINE.wrote } } }
    assert.deepEqual(keepHeadless(before, stale), { codex: { status: 'failed', headless: { allowed: false, detail: '', wrote: MINE.wrote } }, antigravity: { status: 'failed', headless: { allowed: false, detail: '' } } })
    const said: Records = { codex: { status: 'failed', headless: { allowed: 'unknown', detail: 'why' } } }
    assert.deepEqual(keepHeadless(before, said), { codex: { status: 'failed', headless: { allowed: 'unknown', detail: 'why', wrote: MINE.wrote } } })
  })
})

describe('allow rule, review round 2: a rule with the owner\'s notes, and a file Mentat cannot judge', () => {
  const NOTED = `\n${CODEX_RULE_TABLE} # for the nightly review\n# keep: needed in headless runs\n\n${CODEX_RULE_LINE} # needed\n# end of the plugin\n`

  it('reads its rule with comments on and between its lines, and takes those lines out', () => {
    assert.equal(codexRule(CODEX_INSTALLED + NOTED).state, 'present')
    assert.equal(codexRule(`${CODEX_INSTALLED}\n${CODEX_RULE_TABLE}\napproval_mode = 'approve'\n`).state, 'present')
    assert.equal(dropCodexRule(CODEX_INSTALLED + NOTED), `${CODEX_INSTALLED}# end of the plugin\n`)
    const f = fakeFiles({ [CODEX_FILE]: CODEX_INSTALLED + NOTED })
    assert.deepEqual(ensureAllowRule('codex', ioOf(f.view), PRESENT, MINE), MINE)
    assert.deepEqual(removeAllowRule('codex', ioOf(f.view), MINE), { allowed: false, detail: '' })
    assert.equal(f.text(CODEX_FILE), `${CODEX_INSTALLED}# end of the plugin\n`)
    // Another tool's approval in a table of its own is nothing of the rule's.
    assert.equal(codexRule(`${CODEX_INSTALLED}${CODEX_RULE}\n[plugins."mentat@mentat".mcp_servers.mentat.tools.review_result]\napproval_mode = "approve"\n`).state, 'present')
  })

  it('says it cannot tell, and keeps what it wrote on record, when its rule was changed into another form', () => {
    const changed = `${CODEX_INSTALLED}\n${CODEX_RULE_TABLE}\n${CODEX_RULE_LINE}\nnote = "x"\n`
    const f = fakeFiles({ [CODEX_FILE]: changed })
    const seen = ensureAllowRule('codex', ioOf(f.view), PRESENT, MINE)
    assert.equal(seen.allowed, 'unknown')
    assert.match(seen.detail, /^Mentat cannot tell whether headless Codex sessions may start a review/)
    assert.doesNotMatch(seen.detail, /cannot start a review/)
    assert.deepEqual(seen.wrote, MINE.wrote)
    const out = removeAllowRule('codex', ioOf(f.view), seen)
    assert.deepEqual(out.wrote, MINE.wrote)
    assert.match(out.detail, /A rule Mentat wrote may still be in/)
    assert.match(out.detail, /by hand/)
    assert.equal(f.text(CODEX_FILE), changed)
    assert.equal(f.writes.length, 0)
    // Without a record of Mentat's, the same file is the owner's own and Remove says nothing.
    assert.deepEqual(removeAllowRule('codex', ioOf(f.view), { allowed: false, detail: '' }), { allowed: false, detail: '' })
  })
})

describe('allow rule, review round 2: a server or a tool that is switched off', () => {
  const SERVER = '\n[plugins."mentat@mentat".mcp_servers.mentat]\n'
  const off: Array<[string, string, 'server' | 'tool']> = [
    ['the server', 'enabled = false # for now\n', 'server'],
    ['the tool, by the deny list', 'disabled_tools = ["review_work"]\n', 'tool'],
    ['the tool, by an allow list without it', 'enabled_tools = [\n  "review_result", # "review_work"\n]\n', 'tool'],
    ['the tool, by an empty allow list', 'enabled_tools = []\n', 'tool']
  ]
  for (const [name, lines, what] of off) {
    it(`${name}: no rule is written and nothing is called allowed`, () => {
      const text = CODEX_INSTALLED + SERVER + lines
      assert.equal(codexRule(text).off, what)
      const f = fakeFiles({ [CODEX_FILE]: text })
      const out = ensureAllowRule('codex', ioOf(f.view), PRESENT)
      assert.equal(out.allowed, false)
      assert.match(out.detail, /switched off|leaves review_work out/)
      assert.equal(f.writes.length, 0)
      // With the rule there too, the approval allows nothing.
      const both = fakeFiles({ [CODEX_FILE]: text + CODEX_RULE })
      const seen = ensureAllowRule('codex', ioOf(both.view), PRESENT, MINE)
      assert.equal(seen.allowed, false)
      assert.deepEqual(seen.wrote, MINE.wrote)
    })
  }

  it('is not read into a server that is on, a comment, or another server', () => {
    for (const lines of ['enabled = true\n', '# enabled = false\n', 'enabled_tools = ["review_work", "review_result"]\n', 'disabled_tools = ["pr_open"] # "review_work"\n', 'x = 1\n\n[plugins."mentat@mentat".mcp_servers.other]\nenabled = false\ndisabled_tools = ["review_work"]\n']) {
      assert.equal(codexRule(CODEX_INSTALLED + SERVER + lines).off, undefined, lines)
    }
  })
})

describe('allow rule, review round 2: a file that would grow past what Mentat reads', () => {
  const LIMIT = 4 * 1024 * 1024

  it('Codex: writes up to the limit and not a byte beyond', () => {
    const grows = Buffer.byteLength(CODEX_RULE)
    const pad = (bytes: number): string => `${CODEX_INSTALLED}x = "${'y'.repeat(bytes - Buffer.byteLength(CODEX_INSTALLED) - 7)}"\n`
    const fits = fakeFiles({ [CODEX_FILE]: pad(LIMIT - grows) })
    assert.equal(ensureAllowRule('codex', ioOf(fits.view), PRESENT).allowed, true)
    assert.equal(Buffer.byteLength(fits.text(CODEX_FILE)!), LIMIT)
    const over = fakeFiles({ [CODEX_FILE]: pad(LIMIT - grows + 1) })
    const out = ensureAllowRule('codex', ioOf(over.view), PRESENT)
    assert.equal(out.allowed, false)
    assert.match(out.detail, /too large/)
    assert.equal(out.wrote, undefined)
    assert.equal(over.writes.length, 0)
  })

  it('Antigravity: writes up to the limit and not a byte beyond', () => {
    const settings = (bytes: number): string => `{\n  "a": "${'y'.repeat(bytes - 14)}"\n}\n`
    const grows = Buffer.byteLength(addAntigravityRule(settings(100))) - 100
    const fits = fakeFiles({ [AGY_FILE]: settings(LIMIT - grows) })
    assert.equal(ensureAllowRule('antigravity', ioOf(fits.view), PRESENT).allowed, true)
    assert.equal(Buffer.byteLength(fits.text(AGY_FILE)!), LIMIT)
    const over = fakeFiles({ [AGY_FILE]: settings(LIMIT - grows + 1) })
    const out = ensureAllowRule('antigravity', ioOf(over.view), PRESENT)
    assert.equal(out.allowed, false)
    assert.match(out.detail, /too large/)
    assert.equal(over.writes.length, 0)
  })
})

describe('allow rule, review round 2: another program saving the file meanwhile', { skip: process.platform === 'win32' }, () => {
  const OURS = Buffer.from('{}\n')
  const THEIRS = '{\n  "model": "the other program\'s save"\n}\n'
  const start = (): { dir: string; file: string; was: Buffer } => {
    const dir = tempDir()
    const file = path.join(dir, 'settings.json')
    fs.writeFileSync(file, AGY_SETTINGS)
    return { dir, file, was: Buffer.from(AGY_SETTINGS) }
  }
  /** Saves as an editor does: a new file renamed over the old one. */
  const saveByRename = (file: string): void => {
    fs.writeFileSync(`${file}.editor`, THEIRS)
    fs.renameSync(`${file}.editor`, file)
  }

  it('a save in place after the file was compared is not written over', () => {
    const { dir, file, was } = start()
    let closes = 0
    const files = makeSettingsFiles({
      ...fs,
      closeSync: ((fd: number) => {
        fs.closeSync(fd)
        // The second close is the end of the read that compared the file with what was read before.
        if (++closes === 2) fs.writeFileSync(file, THEIRS)
      }) as typeof fs.closeSync
    })
    assert.throws(() => files.replace(file, OURS, { mode: 0o600, was }), /changed|saved by another program/)
    assert.equal(fs.readFileSync(file, 'utf8'), THEIRS)
    assert.deepEqual(fs.readdirSync(dir), ['settings.json'])
  })

  it('a save by rename after the file was compared is not written over', () => {
    const { dir, file, was } = start()
    const files = makeSettingsFiles({
      ...fs,
      linkSync: ((from: fs.PathLike, to: fs.PathLike) => {
        saveByRename(file)
        fs.linkSync(from, to)
      }) as typeof fs.linkSync
    })
    assert.throws(() => files.replace(file, OURS, { mode: 0o600, was }), /changed|saved by another program/)
    assert.equal(fs.readFileSync(file, 'utf8'), THEIRS)
    assert.deepEqual(fs.readdirSync(dir), ['settings.json'])
  })

  it('a save in place in the last moment before the rename is put back', () => {
    const { dir, file, was } = start()
    let looks = 0
    const files = makeSettingsFiles({
      ...fs,
      lstatSync: ((target: fs.PathLike, options?: fs.StatSyncOptions) => {
        const stat = fs.lstatSync(target, options)
        // After the last look at the file, before the rename.
        if (target === file && ++looks === 2) fs.writeFileSync(file, THEIRS)
        return stat
      }) as typeof fs.lstatSync
    })
    assert.throws(() => files.replace(file, OURS, { mode: 0o600, was }), /put back/)
    assert.equal(fs.readFileSync(file, 'utf8'), THEIRS)
    assert.deepEqual(fs.readdirSync(dir), ['settings.json'])
  })

  it('replaces the file and leaves nothing beside it when nobody else writes', () => {
    const { dir, file, was } = start()
    nodeSettingsFiles.replace(file, OURS, { mode: 0o600, was })
    assert.equal(fs.readFileSync(file, 'utf8'), '{}\n')
    assert.equal(fs.statSync(file).nlink, 1)
    assert.deepEqual(fs.readdirSync(dir), ['settings.json'])
  })

  it('still replaces the file where hard links cannot be made', () => {
    const { dir, file, was } = start()
    const files = makeSettingsFiles({
      ...fs,
      linkSync: (() => {
        throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' })
      }) as typeof fs.linkSync
    })
    files.replace(file, OURS, { mode: 0o600, was })
    assert.equal(fs.readFileSync(file, 'utf8'), '{}\n')
    assert.deepEqual(fs.readdirSync(dir), ['settings.json'])
  })
})

describe('allow rule, review round 3', () => {
  const DIED: HeadlessReview = { allowed: false, detail: '', wrote: [{ file: CODEX_FILE, pending: true }] }

  it('a write that failed and left the file without the rule leaves no intent: a rule the owner adds then is the owner\'s', () => {
    const notes: string[] = []
    const f = fakeFiles({ [CODEX_FILE]: CODEX_INSTALLED })
    f.fail.replace = 'EACCES: permission denied'
    const failed = ensureAllowRule('codex', ioOf(f.view), PRESENT, undefined, { note: (wrote) => void notes.push(wrote.map((entry) => (entry.pending ? 'pending' : 'confirmed')).join(',') || 'none') })
    assert.equal(failed.allowed, false)
    assert.match(failed.detail, /EACCES/)
    assert.equal(failed.wrote, undefined)
    assert.deepEqual(notes, ['pending', 'none'])
    // The owner does what the row says, by hand.
    f.fail.replace = ''
    f.set(CODEX_FILE, CODEX_INSTALLED + CODEX_RULE)
    const seen = ensureAllowRule('codex', ioOf(f.view), PRESENT, failed)
    assert.deepEqual(seen, { allowed: true, detail: '' })
    assert.deepEqual(removeAllowRule('codex', ioOf(f.view), seen), { allowed: false, detail: '' })
    assert.equal(f.text(CODEX_FILE), CODEX_INSTALLED + CODEX_RULE)
    assert.equal(f.writes.length, 0)
  })

  it('an intent of a worker that died is settled against the file: the rule there is Mentat\'s', () => {
    const f = fakeFiles({ [CODEX_FILE]: CODEX_INSTALLED })
    assert.deepEqual(ensureAllowRule('codex', ioOf(f.view), { state: 'disabled', path: '/tool/record' }, DIED), { allowed: false, detail: '' })
    f.set(CODEX_FILE, CODEX_INSTALLED + CODEX_RULE)
    assert.deepEqual(ensureAllowRule('codex', ioOf(f.view), PRESENT, DIED), MINE)
    assert.deepEqual(removeAllowRule('codex', ioOf(f.view), DIED), { allowed: false, detail: '' })
    assert.equal(f.text(CODEX_FILE), CODEX_INSTALLED)
  })

  it('a failed write whose outcome cannot be seen stays on record as unsure, and such a rule is never taken out', () => {
    const f = fakeFiles({ [CODEX_FILE]: CODEX_INSTALLED })
    f.view.replace = () => {
      f.fail.read = 'EIO'
      throw new Error('EIO: i/o error, rename')
    }
    const failed = ensureAllowRule('codex', ioOf(f.view), PRESENT)
    const unsure = [{ file: CODEX_FILE, pending: true, unsure: true }]
    assert.equal(failed.allowed, 'unknown')
    assert.deepEqual(failed.wrote, unsure)
    assert.doesNotMatch(failed.detail, /left the file as it is/)
    assert.deepEqual(headlessFrom(JSON.parse(JSON.stringify(failed))).headless?.wrote, unsure)
    // The rule is found there later: Mentat's write, or the owner's hand. Nothing confirms it and Remove leaves it.
    f.fail.read = ''
    f.set(CODEX_FILE, CODEX_INSTALLED + CODEX_RULE)
    assert.equal(settleAllowRule('codex', ioOf(f.view), failed), failed)
    const seen = ensureAllowRule('codex', ioOf(f.view), PRESENT, failed)
    assert.deepEqual(seen, { allowed: true, detail: '', wrote: unsure })
    const out = removeAllowRule('codex', ioOf(f.view), seen)
    assert.equal(f.text(CODEX_FILE), CODEX_INSTALLED + CODEX_RULE)
    assert.deepEqual(out.wrote, unsure)
    assert.match(out.detail, /may be yours/)
    assert.ok(out.detail.includes(CODEX_FILE), out.detail)
    // Once the file is read without the rule, the entry goes.
    f.set(CODEX_FILE, CODEX_INSTALLED)
    assert.equal(settleAllowRule('codex', ioOf(f.view), failed).wrote, undefined)
  })

  it('takes out one allow entry, the one Mentat wrote: an identical one beside it is the owner\'s', () => {
    const two = `{\n  "permissions": {\n    "allow": [\n      "${ANTIGRAVITY_RULE}",\n      "command(ls)",\n      "${ANTIGRAVITY_RULE}"\n    ]\n  }\n}\n`
    const one = `{\n  "permissions": {\n    "allow": [\n      "command(ls)",\n      "${ANTIGRAVITY_RULE}"\n    ]\n  }\n}\n`
    assert.equal(dropAntigravityRule(two, ['permissions', 'allow']), one)
    const twins = `{\n  "permissions": {\n    "allow": [\n      "${ANTIGRAVITY_RULE}",\n      "${ANTIGRAVITY_RULE}"\n    ]\n  }\n}\n`
    const f = fakeFiles({ [AGY_FILE]: twins })
    assert.deepEqual(removeAllowRule('antigravity', ioOf(f.view), MINE_AGY), { allowed: false, detail: '' })
    assert.equal(f.text(AGY_FILE), `{\n  "permissions": {\n    "allow": [\n      "${ANTIGRAVITY_RULE}"\n    ]\n  }\n}\n`)
  })

  describe('the lists of tools in Codex\'s file are read as Codex reads them', () => {
    const SERVER = '\n[plugins."mentat@mentat".mcp_servers.mentat]\n'
    const ESCAPED = '"review\\u005fwork"'

    it('an escaped spelling of the tool in the deny list switches it off', () => {
      const text = `${CODEX_INSTALLED}${SERVER}disabled_tools = ["pr_open", ${ESCAPED}]\n`
      assert.equal(codexRule(text).off, 'tool')
      const f = fakeFiles({ [CODEX_FILE]: text })
      assert.equal(ensureAllowRule('codex', ioOf(f.view), PRESENT).allowed, false)
      assert.equal(f.writes.length, 0)
    })

    it('an escaped or literal spelling of the tool in the allow list leaves it on', () => {
      for (const entry of [ESCAPED, "'review_work'"]) {
        const text = `${CODEX_INSTALLED}${SERVER}enabled_tools = [\n  "review_result",\n  ${entry}, # the review\n]\n`
        assert.equal(codexRule(text).off, undefined, entry)
        const f = fakeFiles({ [CODEX_FILE]: text })
        assert.equal(ensureAllowRule('codex', ioOf(f.view), PRESENT).allowed, true, entry)
      }
      // A name that only contains the tool's is another tool.
      assert.equal(codexRule(`${CODEX_INSTALLED}${SERVER}disabled_tools = ["not review_work", 'x"review_work"']\n`).off, undefined)
      assert.equal(codexRule(`${CODEX_INSTALLED}${SERVER}enabled_tools = ["x 'review_work'"]\n`).off, 'tool')
    })

    it('a list it cannot decode with certainty: Mentat cannot tell, and writes nothing', () => {
      for (const list of ['["""review_work"""]', '["review\\ework"]', '["review\\U0000005Fwork"]', "['''review_work''']", '"review_work"', '[["review_work"]]', '[review_work]', '["a" "b"]']) {
        for (const key of ['disabled_tools', 'enabled_tools']) {
          const text = `${CODEX_INSTALLED}${SERVER}${key} = ${list}\n`
          const read = codexRule(text)
          assert.equal(read.state, 'foreign', `${key} = ${list}`)
          assert.match(read.reason ?? '', /list of the plugin's tools/)
          const f = fakeFiles({ [CODEX_FILE]: text })
          const out = ensureAllowRule('codex', ioOf(f.view), PRESENT)
          assert.equal(out.allowed, 'unknown', `${key} = ${list}`)
          assert.equal(f.writes.length, 0)
          assert.notEqual(codexEditProblem(text, addCodexRule(text), 'present'), '')
        }
      }
    })
  })

  it('a save that cannot be put back stays in the backup, and the error says where', { skip: process.platform === 'win32' }, () => {
    const dir = tempDir()
    const file = path.join(dir, 'settings.json')
    const theirs = '{\n  "model": "the other program\'s save"\n}\n'
    fs.writeFileSync(file, AGY_SETTINGS)
    let looks = 0
    let backupLooks = 0
    const files = makeSettingsFiles({
      ...fs,
      lstatSync: ((target: fs.PathLike, options?: fs.StatSyncOptions) => {
        const stat = fs.lstatSync(target, options)
        // Saved in place after the last look, before the rename.
        if (target === file && ++looks === 2) fs.writeFileSync(file, theirs)
        // After the rename, at the look at what was replaced: the name can no longer be renamed over.
        if (String(target).endsWith('.bak') && ++backupLooks === 2) {
          fs.rmSync(file)
          fs.mkdirSync(file)
        }
        return stat
      }) as typeof fs.lstatSync
    })
    let message = ''
    let kept = ''
    try {
      files.replace(file, Buffer.from('{}\n'), { mode: 0o600, was: Buffer.from(AGY_SETTINGS) })
    } catch (err: unknown) {
      message = (err as Error).message
      kept = err instanceof SettingsReplaceError ? err.kept : ''
    }
    const backup = fs.readdirSync(dir).find((name) => name.endsWith('.bak'))
    assert.ok(backup, 'the backup is kept')
    assert.equal(fs.readFileSync(path.join(dir, backup), 'utf8'), theirs)
    assert.match(message, /could not be put back/)
    assert.match(message, /Mentat's content is in place/)
    assert.equal(kept, path.join(dir, backup))
  })
})

describe('allow rule, delta review 1: the backup after the rename', { skip: process.platform === 'win32' }, () => {
  const OURS = '{}\n'
  const start = (): { dir: string; file: string; was: Buffer } => {
    const dir = tempDir()
    const file = path.join(dir, 'settings.json')
    fs.writeFileSync(file, AGY_SETTINGS)
    return { dir, file, was: Buffer.from(AGY_SETTINGS) }
  }
  const isBackup = (target: unknown): boolean => String(target).endsWith('.bak')
  /** The error of a replace that renamed, and the one file left beside the settings. */
  const keptAfter = (files: SettingsFiles, at: { dir: string; file: string; was: Buffer }): { error: SettingsReplaceError; backup: string } => {
    let error: unknown
    try {
      files.replace(at.file, Buffer.from(OURS), { mode: 0o600, was: at.was })
    } catch (err: unknown) {
      error = err
    }
    assert.ok(error instanceof SettingsReplaceError, String(error))
    const beside = fs.readdirSync(at.dir).filter((name) => name !== 'settings.json')
    assert.equal(beside.length, 1, beside.join(' '))
    assert.equal(error.kept, path.join(at.dir, beside[0]))
    assert.equal(fs.readFileSync(at.file, 'utf8'), OURS)
    return { error, backup: error.kept }
  }

  it('keeps the backup when the look at it fails', () => {
    const at = start()
    let looks = 0
    const { backup } = keptAfter(makeSettingsFiles({
      ...fs,
      lstatSync: ((target: fs.PathLike, options?: fs.StatSyncOptions) => {
        if (isBackup(target) && ++looks === 2) throw new Error('EIO: i/o error, lstat')
        return fs.lstatSync(target, options)
      }) as typeof fs.lstatSync
    }), at)
    assert.equal(fs.readFileSync(backup, 'utf8'), AGY_SETTINGS)
  })

  it('keeps the backup when it cannot be read', () => {
    const at = start()
    const { backup } = keptAfter(makeSettingsFiles({
      ...fs,
      openSync: ((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
        if (isBackup(target)) throw new Error('EIO: i/o error, open')
        return fs.openSync(target, flags, mode)
      }) as typeof fs.openSync
    }), at)
    assert.equal(fs.readFileSync(backup, 'utf8'), AGY_SETTINGS)
  })

  it('says that the rename happened when only the backup could not be removed', () => {
    const at = start()
    const { error } = keptAfter(makeSettingsFiles({
      ...fs,
      rmSync: ((target: fs.PathLike, options?: fs.RmOptions) => {
        if (isBackup(target)) throw new Error('EPERM: operation not permitted, unlink')
        fs.rmSync(target, options)
      }) as typeof fs.rmSync
    }), at)
    assert.match(error.message, /EPERM/)
  })

  it('a write that went in with a kept file is Mentat\'s rule, and the row names the kept file within its length', () => {
    const kept = path.join(path.dirname(CODEX_FILE), '.config.toml.mentat-0b1c2d3e-0000-4000-8000-123456789abc.bak')
    const f = fakeFiles({ [CODEX_FILE]: CODEX_INSTALLED })
    const replace = f.view.replace
    f.view.replace = (file, data, how) => {
      replace(file, data, how)
      throw new SettingsReplaceError(`the look at what was replaced failed (${'EIO '.repeat(200)})`, kept)
    }
    const out = ensureAllowRule('codex', ioOf(f.view), PRESENT)
    assert.equal(out.allowed, true)
    assert.deepEqual(out.wrote, MINE.wrote)
    assert.ok(out.detail.includes(kept), out.detail)
    assert.ok(out.detail.length <= 400, String(out.detail.length))
    assert.match(out.detail, /EIO/)
    assert.equal(f.text(CODEX_FILE), CODEX_INSTALLED + CODEX_RULE)
    const gone = removeAllowRule('codex', ioOf(f.view), out)
    assert.equal(gone.wrote, undefined)
    assert.ok(gone.detail.includes(kept), gone.detail)
    assert.ok(gone.detail.length <= 400, String(gone.detail.length))
    assert.equal(f.text(CODEX_FILE), CODEX_INSTALLED)
  })
})

describe('allow rule, delta review 1: an intent that could not be taken back', () => {
  it('says so without advice to add the rule by hand, and is never confirmed', () => {
    const f = fakeFiles({ [CODEX_FILE]: CODEX_INSTALLED })
    f.fail.replace = 'EACCES: permission denied'
    let notes = 0
    const io = ioOf(f.view)
    const out = ensureAllowRule('codex', io, PRESENT, undefined, {
      note: () => {
        if (++notes === 2) throw new Error('ENOSPC: no space left on device')
      }
    })
    const unsure = [{ file: CODEX_FILE, pending: true, unsure: true }]
    assert.equal(out.allowed, false)
    assert.match(out.detail, /EACCES/)
    assert.match(out.detail, /ENOSPC/)
    assert.doesNotMatch(out.detail, /To allow it yourself/)
    assert.deepEqual(out.wrote, unsure)
    // What is stored is still the plain intent. The owner adds the rule; this worker does not take it for its own.
    f.fail.replace = ''
    f.set(CODEX_FILE, CODEX_INSTALLED + CODEX_RULE)
    const stale: HeadlessReview = { allowed: false, detail: '', wrote: [{ file: CODEX_FILE, pending: true }] }
    assert.deepEqual(settleAllowRule('codex', io, stale).wrote, unsure)
    assert.deepEqual(ensureAllowRule('codex', io, PRESENT, stale).wrote, unsure)
    assert.deepEqual(removeAllowRule('codex', io, stale).wrote, unsure)
    assert.equal(f.text(CODEX_FILE), CODEX_INSTALLED + CODEX_RULE)
    assert.equal(f.writes.length, 0)
  })
})

describe('allow rule, delta review 2', () => {
  const PLAIN: HeadlessReview = { allowed: false, detail: '', wrote: [{ file: CODEX_FILE, pending: true }] }
  const UNSURE = [{ file: CODEX_FILE, pending: true, unsure: true }]
  /** A worker whose write failed and whose take-back of the intent could not be stored. */
  const afterFailedTakeBack = (): { f: ReturnType<typeof fakeFiles>; io: AllowRuleIo } => {
    const f = fakeFiles({ [CODEX_FILE]: CODEX_INSTALLED })
    const io = ioOf(f.view)
    f.fail.replace = 'EACCES: permission denied'
    let notes = 0
    ensureAllowRule('codex', io, PRESENT, undefined, {
      note: () => {
        if (++notes === 2) throw new Error('ENOSPC')
      }
    })
    f.fail.replace = ''
    return { f, io }
  }

  it('a settle hands the unsure entry back to be stored, once, when the stored intent was not taken back', () => {
    const { f, io } = afterFailedTakeBack()
    f.set(CODEX_FILE, CODEX_INSTALLED + CODEX_RULE)
    const settled = settleAllowRule('codex', io, PLAIN)
    assert.deepEqual(settled, { allowed: false, detail: '', wrote: UNSURE })
    // Stored so, it is the same after a restart, and is handed back as it is.
    const restarted = ioOf(f.view)
    assert.equal(settleAllowRule('codex', restarted, settled), settled)
    assert.deepEqual(removeAllowRule('codex', restarted, settled).wrote, UNSURE)
    assert.equal(f.text(CODEX_FILE), CODEX_INSTALLED + CODEX_RULE)
  })

  it('a later write that goes in is Mentat\'s again, also when its confirming note fails', () => {
    for (const keptFile of [false, true]) {
      const { f, io } = afterFailedTakeBack()
      if (keptFile) {
        const replace = f.view.replace
        f.view.replace = (file, data, how) => {
          replace(file, data, how)
          throw new SettingsReplaceError('the look failed', '/home/u/.codex/.config.toml.mentat-x.bak')
        }
      }
      let notes = 0
      const retried = ensureAllowRule('codex', io, PRESENT, PLAIN, {
        note: () => {
          if (++notes === 2) throw new Error('ENOSPC')
        }
      })
      assert.equal(retried.allowed, true)
      assert.equal(f.text(CODEX_FILE), CODEX_INSTALLED + CODEX_RULE)
      // What is stored is the new plain intent: the rule is there, and it is Mentat's.
      assert.deepEqual(ensureAllowRule('codex', io, PRESENT, PLAIN).wrote, MINE.wrote, `kept file: ${keptFile}`)
    }
  })

  it('a cleanup that fails never hides the error of the replace', { skip: process.platform === 'win32' }, () => {
    const noRemove = makeSettingsFiles({
      ...fs,
      rmSync: (() => {
        throw new Error('EIO: i/o error, unlink')
      }) as typeof fs.rmSync
    })
    // After the rename: the kept file is still named.
    const dir = tempDir()
    const file = path.join(dir, 'settings.json')
    fs.writeFileSync(file, AGY_SETTINGS)
    let error: unknown
    try {
      noRemove.replace(file, Buffer.from('{}\n'), { mode: 0o600, was: Buffer.from(AGY_SETTINGS) })
    } catch (err: unknown) {
      error = err
    }
    assert.ok(error instanceof SettingsReplaceError, String(error))
    assert.equal(fs.readFileSync(error.kept, 'utf8'), AGY_SETTINGS)
    assert.equal(fs.readFileSync(file, 'utf8'), '{}\n')
    // Before the rename: the reason the file was not replaced is the one told.
    const other = path.join(tempDir(), 'settings.json')
    fs.writeFileSync(other, AGY_SETTINGS)
    assert.throws(() => noRemove.replace(other, Buffer.from('{}\n'), { mode: 0o600, was: Buffer.from('{ "another": 1 }\n') }), /changed while Mentat was writing it/)
    assert.equal(fs.readFileSync(other, 'utf8'), AGY_SETTINGS)
  })
})

// Qwen Code 0.35.0 writes its settings with two spaces and no final newline (`docs/agent-plugins.md`).
const QWEN_FILE = path.join(HOME, '.qwen', 'settings.json')
const QWEN_SETTINGS = '{\n  "security": {\n    "auth": {\n      "selectedType": "openai"\n    }\n  },\n  "$version": 3\n}'
const QWEN_WITH_RULE = '{\n  "security": {\n    "auth": {\n      "selectedType": "openai"\n    }\n  },\n  "$version": 3,\n  "permissions": {\n    "allow": [\n      "mcp__mentat__review_work"\n    ]\n  }\n}'
const MINE_QWEN: HeadlessReview = { allowed: true, detail: '', wrote: [{ file: QWEN_FILE, made: ['permissions', 'allow'] }] }
const qwenWith = (permissions: unknown): string => JSON.stringify({ $version: 3, permissions }, null, 2)

describe('allow rule: Qwen Code settings.json', () => {
  it('is the one tool review_work of the server, and Hermes gets none', () => {
    assert.equal(QWEN_RULE, 'mcp__mentat__review_work')
    assert.equal(isAllowRuleAgent('qwen-code'), true)
    for (const id of ['hermes', 'claude', 'qwen']) assert.equal(isAllowRuleAgent(id), false, id)
  })

  it('lives in settings.json of QWEN_HOME, or of ~/.qwen', () => {
    const p = path.posix
    assert.equal(allowRulePath('qwen-code', { env: {}, home: '/home/u', pathApi: p }), '/home/u/.qwen/settings.json')
    assert.equal(allowRulePath('qwen-code', { env: { QWEN_HOME: '/acct/qwen' }, home: '/home/u', pathApi: p }), '/acct/qwen/settings.json')
    assert.equal(allowRulePath('qwen-code', { env: { QWEN_HOME: 'relative' }, home: '/home/u', pathApi: p }), '')
  })

  it('writes the one entry, as Qwen Code writes its file, once, and takes exactly that out again', () => {
    const f = fakeFiles({ [QWEN_FILE]: { text: QWEN_SETTINGS, mode: 0o600 } })
    assert.deepEqual(ensureAllowRule('qwen-code', ioOf(f.view), PRESENT), MINE_QWEN)
    assert.equal(f.text(QWEN_FILE), QWEN_WITH_RULE)
    assert.deepEqual(f.writes, [{ file: QWEN_FILE, mode: 0o600 }])
    assert.deepEqual(ensureAllowRule('qwen-code', ioOf(f.view), PRESENT, MINE_QWEN), MINE_QWEN)
    assert.equal(f.writes.length, 1)
    assert.deepEqual(removeAllowRule('qwen-code', ioOf(f.view), MINE_QWEN), { allowed: false, detail: '' })
    assert.equal(f.text(QWEN_FILE), QWEN_SETTINGS)
  })

  it('takes out one entry and leaves the owner\'s entries and containers', () => {
    const owners = qwenWith({ allow: ['run_shell_command(git status)', 'mcp__github'], deny: ['run_shell_command(rm)'] })
    const f = fakeFiles({ [QWEN_FILE]: owners })
    const mine = ensureAllowRule('qwen-code', ioOf(f.view), PRESENT)
    assert.deepEqual(mine, { allowed: true, detail: '', wrote: [{ file: QWEN_FILE }] })
    assert.deepEqual(JSON.parse(f.text(QWEN_FILE)!).permissions.allow, ['run_shell_command(git status)', 'mcp__github', QWEN_RULE])
    removeAllowRule('qwen-code', ioOf(f.view), mine)
    assert.equal(f.text(QWEN_FILE), owners)
  })

  it('leaves a rule that is there with no record of Mentat\'s, and says so on Remove', () => {
    const f = fakeFiles({ [QWEN_FILE]: QWEN_WITH_RULE })
    assert.deepEqual(ensureAllowRule('qwen-code', ioOf(f.view), PRESENT), { allowed: true, detail: '' })
    const left = removeAllowRule('qwen-code', ioOf(f.view), undefined)
    assert.match(left.detail, /Mentat has no record that it wrote it/)
    assert.equal(f.text(QWEN_FILE), QWEN_WITH_RULE)
    assert.equal(f.writes.length, 0)
  })

  it('writes no rule against the owner\'s deny or ask entry, for the tool, the server or a pattern over them', () => {
    for (const key of ['deny', 'ask'] as const) {
      for (const entry of ['mcp__mentat__review_work', 'mcp__mentat', 'mcp__mentat__*', 'mcp__*', '*']) {
        const text = qwenWith({ [key]: [entry] })
        const f = fakeFiles({ [QWEN_FILE]: text })
        const got = ensureAllowRule('qwen-code', ioOf(f.view), PRESENT)
        assert.equal(got.allowed, false, `${key} ${entry}`)
        assert.ok(got.detail.includes(`has ${entry} under permissions.${key}`), got.detail)
        assert.doesNotMatch(got.detail, /To allow it yourself/)
        assert.equal(f.text(QWEN_FILE), text)
      }
    }
  })

  it('is not held back by an entry about another server or tool', () => {
    for (const entry of ['mcp__mentat__pr_open', 'mcp__mentat_old', 'mcp__github', 'mcp__github__*', 'run_shell_command']) {
      const f = fakeFiles({ [QWEN_FILE]: qwenWith({ deny: [entry, 7] }) })
      assert.equal(ensureAllowRule('qwen-code', ioOf(f.view), PRESENT).allowed, true, entry)
    }
  })

  it('leaves a file it cannot write back as it is: the empty object Qwen Code leaves after mcp remove', () => {
    const text = '{\n  "mcpServers": {\n  },\n  "$version": 3\n}'
    const f = fakeFiles({ [QWEN_FILE]: text })
    const got = ensureAllowRule('qwen-code', ioOf(f.view), PRESENT)
    assert.equal(got.allowed, false)
    assert.match(got.detail, /Headless Qwen Code sessions cannot start a review/)
    assert.match(got.detail, /"mcp__mentat__review_work" in permissions\.allow/)
    assert.equal(f.text(QWEN_FILE), text)
    assert.equal(f.writes.length, 0)
  })

  it('never creates the settings file, and reads nothing when QWEN_HOME is not absolute', () => {
    const f = fakeFiles({})
    const none = ensureAllowRule('qwen-code', ioOf(f.view), PRESENT)
    assert.match(none.detail, /Qwen Code has no settings file/)
    const moved = ensureAllowRule('qwen-code', { files: f.view, place: { env: { QWEN_HOME: 'relative' }, home: HOME } }, PRESENT)
    assert.equal(moved.allowed, 'unknown')
    assert.match(moved.detail, /QWEN_HOME is not an absolute path/)
    assert.equal(f.writes.length, 0)
  })

  it('writes nothing for an extension that is switched off or whose record cannot be read', () => {
    const f = fakeFiles({ [QWEN_FILE]: QWEN_SETTINGS })
    assert.equal(ensureAllowRule('qwen-code', ioOf(f.view), { state: 'disabled', path: '/r' }).allowed, false)
    assert.equal(ensureAllowRule('qwen-code', ioOf(f.view), { state: 'unreadable', path: '/r', reason: 'x' }).allowed, 'unknown')
    assert.equal(f.writes.length, 0)
  })

  it('does not hold Antigravity back by the entries that are Qwen Code\'s', () => {
    const f = fakeFiles({ [AGY_FILE]: JSON.stringify({ permissions: { deny: ['mcp__mentat', '*'] } }, null, 2) + '\n' })
    assert.equal(ensureAllowRule('antigravity', ioOf(f.view), PRESENT).allowed, true)
  })
})
