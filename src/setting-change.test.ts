import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { DRIVER_SETTING_DEFAULTS } from './driver-settings'
import type { PluginSettings } from './protocol'
import { PR_REVIEW_SETTING_KEYS } from './pr-review'
import { resolvePromptDirSetting } from './prompt-dir'
import { judgeSettingChange, loggedSetting, parseSettingDefinitions, settingReport, shownSetting, type SettingContext } from './setting-change'

const HOME = '/home/example'
const manifest = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'orca-plugin.json'), 'utf8')) as {
  contributes: { settings: Array<{ key: string; type: string; default: unknown; minimum?: number; maximum?: number; maxLength?: number }> }
}
const declared = manifest.contributes.settings
const definitions = parseSettingDefinitions(manifest)

const settings: PluginSettings = {
  supervisorTerminal: '',
  automationId: '',
  clockEnabled: false,
  intervalSeconds: 600,
  includePairedHosts: true,
  refreshSeconds: 15,
  excludedProjects: '',
  ...DRIVER_SETTING_DEFAULTS
}
const context = (stored: Record<string, unknown> = {}): SettingContext => ({
  stored,
  settings,
  home: HOME,
  pathApi: path.posix,
  platform: 'linux',
  promptDirProblem: (value) => resolvePromptDirSetting(value, HOME, path.posix, { stateDir: '/srv/state', platform: 'linux' }).error
})
const refusal = (key: unknown, value: unknown, stored: Record<string, unknown> = {}): string => {
  const res = judgeSettingChange(definitions, key, value, context(stored))
  assert.equal(res.ok, false, `${String(key)} = ${JSON.stringify(value)} was accepted`)
  return res.ok ? '' : res.error
}
const accepted = (key: string, value: unknown, stored: Record<string, unknown> = {}): void => {
  assert.deepEqual(judgeSettingChange(definitions, key, value, context(stored)), { ok: true, key, value })
}

describe('setting definitions', () => {
  it('has every setting of the manifest', () => {
    assert.deepEqual([...definitions.keys()], declared.map((d) => d.key))
    assert.equal(definitions.size, 46)
  })

  it('refuses a manifest it cannot judge by', () => {
    const text = { key: 'a', type: 'string', default: '', maxLength: 5 }
    const bad: unknown[] = [
      null,
      {},
      { contributes: { settings: {} } },
      { contributes: { settings: [] } },
      { contributes: { settings: [{ ...text, key: '' }] } },
      { contributes: { settings: [{ ...text, type: 'object' }] } },
      { contributes: { settings: [{ ...text, maxLength: undefined }] } },
      { contributes: { settings: [{ key: 'n', type: 'integer', default: 1, minimum: 1 }] } },
      { contributes: { settings: [text, text] } }
    ]
    for (const raw of bad) assert.throws(() => parseSettingDefinitions(raw), /orca-plugin\.json/, JSON.stringify(raw))
  })
})

describe('judgeSettingChange', () => {
  it('accepts every declared setting with its default', () => {
    for (const { key, default: value } of declared) accepted(key, value)
  })

  it('refuses a key the manifest does not declare', () => {
    for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'ClockEnabled', 'clockenabled', ' clockEnabled', 'clockEnabled\n', '', 'nope', 7, null, undefined, {}, ['clockEnabled']]) {
      assert.match(refusal(key, true), /setting/i)
    }
  })

  it('accepts and refuses by type, without converting anything', () => {
    accepted('clockEnabled', true)
    accepted('intervalSeconds', 60)
    accepted('intervalSeconds', 3600)
    accepted('excludedProjects', 'alpha,beta')
    for (const value of ['true', 1, 0, null, undefined, [], {}]) assert.match(refusal('clockEnabled', value), /true or false/)
    for (const value of ['600', 600.5, NaN, Infinity, null, true, [600], {}]) assert.match(refusal('intervalSeconds', value), /whole number from 60 to 3600/)
    for (const value of [59, 3601, -1, 1e21]) assert.match(refusal('intervalSeconds', value), /60 to 3600/)
    for (const value of [1, true, null, undefined, ['a'], { toString: 'a' }]) assert.match(refusal('excludedProjects', value), /text/)
  })

  it('holds every number setting to the range of the manifest', () => {
    for (const { key, minimum, maximum } of declared.filter((d) => d.type === 'integer')) {
      accepted(key, minimum)
      accepted(key, maximum)
      assert.match(refusal(key, minimum! - 1), new RegExp(`${minimum} to ${maximum}`))
      assert.match(refusal(key, maximum! + 1), new RegExp(`${minimum} to ${maximum}`))
    }
  })

  it('refuses text that is too long or has characters nobody sees', () => {
    accepted('excludedProjects', 'a'.repeat(300))
    assert.match(refusal('excludedProjects', 'a'.repeat(301)), /300/)
    assert.match(refusal('excludedProjects', '😀'.repeat(151)), /300/, 'counted in UTF-16 units')
    for (const char of ['\0', '\t', '\n', '\r', '\x1b', '\x1f', '\x7f', '\u2028', '\u2029']) {
      for (const { key } of declared.filter((d) => d.type === 'string')) {
        assert.match(refusal(key, `a${char}`), /control character|line break|characters/, `${key} ${JSON.stringify(char)}`)
      }
    }
  })

  it('uses the rules of the driver settings', () => {
    accepted('driverMode', 'act')
    accepted('driverActProjects', 'example, other')
    accepted('driverPolicyFile', '~/rules.json')
    assert.match(refusal('driverMode', 'ACT'), /not off, observe or act/)
    assert.doesNotMatch(refusal('driverMode', 'ACT'), /using observe/, 'nothing else is used: the old value stays')
    assert.match(refusal('driverActProjects', 'my service'), /not a project name/)
    assert.match(refusal('driverActProjects', 'my_service,my-service'), /same project/)
    assert.match(refusal('driverDefaultCriteria', 'committed,perfect'), /perfect/)
    assert.match(refusal('driverDefaultCriteria', ''), /empty/)
    assert.match(refusal('driverDisabledRules', 'nonsense'), /not a kind of nudge/)
    assert.match(refusal('driverPolicyFile', 'rules.json'), /absolute/)
  })

  it('is not stopped by a bad value stored for another setting', () => {
    accepted('driverIdleMinutes', 5, { driverMode: 'bad', driverPolicyFile: 7 })
  })

  it('uses the rules of the PR review settings', () => {
    accepted('prReviewForgeApiUrl', 'https://forge.example/api/v1')
    accepted('prReviewTokenFile', '~/.config/example/token')
    accepted('prReviewCodexCommand', 'codex')
    accepted('prReviewCodexModel', 'some-model')
    assert.match(refusal('prReviewForgeApiUrl', 'http://forge.example/api/v1'), /https/)
    assert.match(refusal('prReviewForgeApiUrl', 'nonsense'), /valid URL/)
    assert.match(refusal('prReviewTokenFile', 'token'), /absolute/)
    for (const name of ['Codex', 'Claude', 'Google']) {
      assert.match(refusal(`prReview${name}Command`, 'tool; rm x'), /executable/)
      assert.match(refusal(`prReview${name}Command`, 'bin/tool'), /executable/)
      // Judged also while no command is set, and while the stored one is bad.
      assert.match(refusal(`prReview${name}Model`, 'a b'), /unsupported/)
      assert.match(refusal(`prReview${name}Model`, 'a b', { [`prReview${name}Command`]: 'x y' }), /unsupported/)
    }
    for (const key of PR_REVIEW_SETTING_KEYS) assert.ok(definitions.has(key), key)
  })

  it('uses the rules of the supervisor settings', () => {
    accepted('supervisorTarget', 'project:example')
    accepted('supervisorTarget', 'session:term_1')
    assert.match(refusal('supervisorTarget', 'example'), /supervisor session/)
    assert.match(refusal('supervisorTarget', 'session:a b'), /supervisor session/)
    for (const key of ['supervisorTerminal', 'automationId']) {
      accepted(key, 'term_1')
      assert.match(refusal(key, 'term 1'), /handle|ID/)
      assert.match(refusal(key, ' '), /handle|ID/)
    }
    accepted('supervisorPromptDir', '~/prompts')
    assert.match(refusal('supervisorPromptDir', '~/.ssh/x'), /sensitive folder/)
    assert.match(refusal('supervisorPromptDir', 'prompts'), /absolute/)
  })

  it('refuses a question window that would fall back to the default one', () => {
    accepted('askDigestStart', '08:00')
    accepted('askDigestEnd', '09:00', { askDigestStart: '08:00' })
    for (const key of ['askDigestStart', 'askDigestEnd']) {
      for (const value of ['', '7:30', '24:00', 'noon']) assert.match(refusal(key, value), /HH:MM/)
    }
    assert.match(refusal('askDigestStart', '23:00'), /later than/)
    assert.match(refusal('askDigestStart', '07:30', { askDigestEnd: '06:00' }), /later than/, 'also when the start is the default')
    assert.match(refusal('askDigestEnd', '08:00', { askDigestStart: '08:00' }), /later than/)
  })

  it('never repeats a password in a refusal, not even one that is cut', () => {
    const secret = 'hunter2hunter2hunter2hunter2hunter2hunter2hunter2'
    const url = `https://user:${secret}@h.example/`
    for (const [key, value] of [['driverActProjects', url], ['driverDisabledRules', url], ['supervisorPromptDir', url], ['supervisorTarget', url], ['prReviewForgeApiUrl', url], ['prReviewTokenFile', url], [url, 1]] as const) {
      assert.doesNotMatch(refusal(key, value), /hunter2/, key)
    }
  })
})

describe('what is shown of a setting', () => {
  it('redacts a password in a URL and keeps the rest', () => {
    const shown = shownSetting('https://user:hunter2hunter2@forge.example/api/v1')
    assert.match(String(shown), /forge\.example/)
    assert.doesNotMatch(String(shown), /hunter2/)
    assert.equal(shownSetting(true), true)
    assert.equal(shownSetting(5), 5)
    assert.equal(shownSetting(undefined), null)
    assert.equal(shownSetting('~/.config/example/token'), '~/.config/example/token')
  })

  it('cuts a long value for the log only after it is redacted', () => {
    const line = loggedSetting(`${'a'.repeat(100)} https://user:${'hunter2'.repeat(20)}@forge.example/`)
    assert.ok(line.length <= 140, String(line.length))
    assert.doesNotMatch(line, /hunter2/)
  })

  it('reports each setting with its default, the stored value and what is wrong with it', () => {
    const report = settingReport(definitions, context({ driverMode: 'bad', intervalSeconds: 5, clockEnabled: true }))
    assert.deepEqual(report.settings.map((s) => s.key), declared.map((d) => d.key))
    const of = (key: string) => report.settings.find((s) => s.key === key)
    assert.deepEqual(of('clockEnabled'), { key: 'clockEnabled', type: 'boolean', default: false, isStored: true, stored: true, valid: true })
    assert.deepEqual(of('refreshSeconds'), { key: 'refreshSeconds', type: 'integer', default: 15, isStored: false, stored: null, valid: true })
    assert.equal(of('driverMode')?.valid, false)
    assert.equal(of('intervalSeconds')?.valid, false)
    assert.equal(report.problems.length, 2)
    assert.match(report.problems.join('\n'), /driverMode: "bad" is not off, observe or act; using observe/)
  })
})
