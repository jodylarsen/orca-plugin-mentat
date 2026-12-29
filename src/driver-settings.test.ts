import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { DRIVER_SETTING_DEFAULTS, driverSettingsFrom, storedDriverSettings } from './driver-settings'
import type { PluginSettings } from './protocol'
import { DEFAULT_DRIVER_SETTINGS } from './session-driver'
import { parseCriteriaList } from './work-item'

const HOME = '/home/example'
const WIN_HOME = 'C:\\Users\\example'
const DEFAULT_KINDS = ['committed', 'pushed', 'pr-open', 'ci-green', 'pr-merged']

const settings = (over: Partial<PluginSettings> = {}): PluginSettings => ({
  supervisorTerminal: '',
  automationId: '',
  clockEnabled: false,
  intervalSeconds: 600,
  includePairedHosts: false,
  refreshSeconds: 15,
  excludedProjects: '',
  ...DRIVER_SETTING_DEFAULTS,
  ...over
})
const from = (over: Partial<PluginSettings> = {}) => driverSettingsFrom(settings(over), HOME, path.posix)

describe('driver settings', () => {
  it('has the defaults of the manifest', () => {
    const manifest = JSON.parse(fs.readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
    const declared = new Map<string, unknown>(manifest.contributes.settings.map((s: { key: string; default: unknown }) => [s.key, s.default]))
    for (const [key, value] of Object.entries(DRIVER_SETTING_DEFAULTS)) assert.equal(declared.get(key), value, key)
  })

  it('turns the default settings into runtime settings without a problem', () => {
    const res = from()
    assert.deepEqual(res.problems, [])
    assert.equal(res.mode, 'observe')
    assert.equal(res.intervalSeconds, 120)
    assert.equal(res.policyFile, '/home/example/.mentat/driver-projects.json')
    assert.deepEqual([...res.actProjects], [])
    assert.deepEqual(res.defaultCriteria, DEFAULT_KINDS)
    assert.equal(res.answerNextStep, true)
    assert.equal(res.driveChats, false)
    for (const key of ['renudgeMinutes', 'maxNudgesPerFacts', 'maxGateRounds', 'maxCiRounds', 'maxReviewRounds', 'stuckMinutes', 'stallMinutes'] as const) {
      assert.equal(res[key], DEFAULT_DRIVER_SETTINGS[key], key)
    }
  })

  it('carries every setting the owner changed', () => {
    const res = from({ driverMode: 'act', driverIntervalSeconds: 60, driverIdleMinutes: 5, driverMaxNudgesPerDay: 3, driverRunGates: true, driverAnswerNextStep: false, driverDriveChats: true })
    assert.deepEqual(
      [res.mode, res.intervalSeconds, res.idleMinutes, res.maxNudgesPerDay, res.runGates, res.answerNextStep, res.driveChats, res.problems],
      ['act', 60, 5, 3, true, false, true, []]
    )
  })

  it('reads the kinds of nudge that are switched off, and reports what is none', () => {
    const res = from({ driverDisabledRules: ' Merge, push,,push ' })
    assert.deepEqual([[...(res.disabledRules ?? [])], res.problems], [['push', 'merge'], []])
    assert.deepEqual([...(from().disabledRules ?? [])], ['merge'], 'the merge has a switch of its own, which is off')
    // A rule that only tells or escalates, and the driver's own gate runs, have no such switch.
    const wrong = from({ driverDisabledRules: 'commit, facts-unknown, run-gates, mrege' })
    assert.deepEqual([...(wrong.disabledRules ?? [])], ['commit', 'merge'])
    assert.deepEqual(wrong.problems, ['facts-unknown', 'run-gates', 'mrege'].map((id) => `driverDisabledRules: "${id}" is not a kind of nudge; it is left out`))
    assert.match(from({ driverDisabledRules: 3 as unknown as string }).problems[0], /driverDisabledRules: not a text/)
  })

  it('uses the default, with a problem, for a mode or a number it cannot use', () => {
    const cases: Array<[Partial<PluginSettings>, RegExp]> = [
      [{ driverMode: 'ACT!' as PluginSettings['driverMode'] }, /driverMode/],
      [{ driverIntervalSeconds: 5 }, /driverIntervalSeconds/],
      [{ driverIdleMinutes: Number.NaN }, /driverIdleMinutes/],
      [{ driverMaxNudgesPerDay: 51 }, /driverMaxNudgesPerDay/]
    ]
    for (const [over, problem] of cases) {
      const res = from(over)
      assert.equal(res.problems.length, 1)
      assert.match(res.problems[0], problem)
      assert.deepEqual([res.mode, res.intervalSeconds, res.idleMinutes, res.maxNudgesPerDay], ['observe', 120, 10, 8])
    }
  })

  it('takes a setting nobody made as the default, and names one of another type', () => {
    assert.deepEqual(storedDriverSettings({ driverMode: undefined, driverRunGates: null, other: 1 }), DRIVER_SETTING_DEFAULTS)
    for (const key of Object.keys(DRIVER_SETTING_DEFAULTS)) {
      const res = driverSettingsFrom(settings(storedDriverSettings({ [key]: { not: 'usable' } })), HOME, path.posix)
      assert.deepEqual({ ...res, problems: [] }, from(), key)
      assert.equal(res.problems.length, 1, key)
      assert.ok(res.problems[0].startsWith(`${key}: `), key)
    }
  })

  it('reads the project list', () => {
    const cases: Array<[string, string[], number]> = [
      ['', [], 0],
      [' Alpha, beta\tgamma.x\nd_e-f,,alpha ', ['alpha', 'beta', 'gamma.x', 'd_e-f'], 0],
      ['alpha, ow/ner, <b>', ['alpha'], 2],
      ['a'.repeat(81), [], 1]
    ]
    for (const [text, projects, problems] of cases) {
      const res = from({ driverActProjects: text })
      assert.deepEqual([...res.actProjects], projects, text)
      assert.equal(res.problems.length, problems, text)
    }
  })

  it('reads the default criteria, or uses the default list when the owner wrote none', () => {
    assert.deepEqual(from({ driverDefaultCriteria: 'committed, merged-to-base' }).defaultCriteria, ['committed', 'merged-to-base'])
    for (const text of ['', ' , ']) {
      const res = from({ driverDefaultCriteria: text })
      assert.deepEqual(res.defaultCriteria, DEFAULT_KINDS, text)
      assert.equal(res.problems.length, 1, text)
      assert.match(res.problems[0], /driverDefaultCriteria/)
    }
  })

  it("keeps the owner's default criteria that lack one others need, adds it, and says so", () => {
    const res = from({ driverDefaultCriteria: 'committed,pr-open,review-clean' })
    assert.deepEqual(res.defaultCriteria, ['committed', 'pushed', 'pr-open', 'review-clean'])
    assert.equal(res.problems.length, 1)
    assert.match(res.problems[0], /^driverDefaultCriteria: "pushed" is missing: pr-open, review-clean need it; using committed, pushed, pr-open, review-clean$/)
  })

  it('uses no list in place of one it cannot read, because any other could ask for less', () => {
    for (const text of ['committed,nonsense', 'committed,file-exists', 'owner-accepted', 'committed,pr-open,review-claen']) {
      const res = from({ driverDefaultCriteria: text })
      assert.deepEqual(res.defaultCriteria, [], text)
      assert.equal(res.problems.length, 1, text)
      assert.match(res.problems[0], /^driverDefaultCriteria: .*not driven until/)
    }
  })

  it('resolves the project rules file', () => {
    const posixDefault = '/home/example/.mentat/driver-projects.json'
    const winDefault = 'C:\\Users\\example\\.mentat\\driver-projects.json'
    const cases: Array<[typeof path.posix, string, string, boolean]> = [
      [path.posix, '~/rules/a.json', '/home/example/rules/a.json', false],
      [path.posix, '/srv/rules.json', '/srv/rules.json', false],
      [path.posix, '  ', posixDefault, false],
      [path.posix, 'rules.json', posixDefault, true],
      [path.posix, './rules.json', posixDefault, true],
      [path.posix, '~\\rules.json', posixDefault, true],
      [path.posix, '~/', posixDefault, true],
      [path.posix, '~/../other/rules.json', posixDefault, true],
      [path.posix, '/srv/a\0b', posixDefault, true],
      [path.posix, '/srv/a\nb', posixDefault, true],
      [path.win32, '', winDefault, false],
      [path.win32, 'D:\\rules\\a.json', 'D:\\rules\\a.json', false],
      [path.win32, 'd:/rules/a.json', 'd:/rules/a.json', false],
      [path.win32, '\\\\server\\share\\a.json', '\\\\server\\share\\a.json', false],
      [path.win32, '~/rules/a.json', 'C:\\Users\\example\\rules\\a.json', false],
      [path.win32, '~\\rules\\a.json', 'C:\\Users\\example\\rules\\a.json', false],
      [path.win32, '\\\\.\\pipe\\rules', winDefault, true],
      [path.win32, '//?/C:/rules/a.json', winDefault, true],
      [path.win32, 'rules\\a.json', winDefault, true],
      [path.win32, 'C:a.json', winDefault, true],
      [path.win32, '/srv/a.json', winDefault, true]
    ]
    for (const [api, text, file, problem] of cases) {
      const res = driverSettingsFrom(settings({ driverPolicyFile: text }), api === path.win32 ? WIN_HOME : HOME, api)
      assert.equal(res.policyFile, file, JSON.stringify(text))
      assert.equal(res.problems.length, problem ? 1 : 0, JSON.stringify(text))
    }
  })
})

describe('the two lists of defaults', () => {
  it('say the same, so they cannot drift apart', () => {
    assert.deepEqual(parseCriteriaList(DRIVER_SETTING_DEFAULTS.driverDefaultCriteria), { kinds: [...DEFAULT_DRIVER_SETTINGS.defaultCriteria], problems: [] })
    assert.equal(DRIVER_SETTING_DEFAULTS.driverAnswerNextStep, DEFAULT_DRIVER_SETTINGS.answerNextStep)
  })
})
