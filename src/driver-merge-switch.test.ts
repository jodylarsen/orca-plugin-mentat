/** The driver asks for no merge unless the owner switched that on (docs/session-driver.md section 4.2, `driverNudgeMerge`). */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { DRIVER_SETTING_DEFAULTS, driverSettingsFrom } from './driver-settings'
import { runDriverPass } from './driver-runner'
import { driverPaths, readJournalTail } from './driver-store'
import type { DriverRecord, RuleId } from './driver-types'
import type { PluginSettings } from './protocol'
import { FakeWorld, HOUR, actSettings, pluginSettings, pullRequest, session as fakeSession, tree } from './fixtures/driver-fakes-world'
import { passDeps } from './fixtures/driver-fakes-pass'
import { DEFAULT_DRIVER_SETTINGS, needsDecision, sessionView } from './session-driver'
import { MIN, NOW, REVIEWED, decide, facts, session, settings, withKinds } from './session-driver-fixtures'
import { MERGE_NOT_ASKED } from './session-driver-guards'
import { MERGE_WAIT_LONG_MINUTES } from './work-states'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const byDefault = settings({ disabledRules: DEFAULT_DRIVER_SETTINGS.disabledRules })
const offOf = (over: Partial<PluginSettings> = {}): RuleId[] => [...(driverSettingsFrom(pluginSettings(over), '/home/example').disabledRules ?? [])]

describe('the switch for merge nudges', () => {
  it('is off unless the owner turns it on, whatever else is switched off', () => {
    assert.deepEqual(offOf(), ['merge'])
    assert.deepEqual(offOf({ driverDisabledRules: 'exit-routine' }), ['merge', 'exit-routine'])
    assert.deepEqual(offOf({ driverNudgeMerge: true }), [])
    assert.deepEqual(offOf({ driverNudgeMerge: true, driverDisabledRules: 'merge' }), ['merge'])
  })

  it('stays off when its value cannot be used, and says so', () => {
    const read = driverSettingsFrom(pluginSettings({ driverNudgeMerge: 'yes' as unknown as boolean }), '/home/example')
    assert.deepEqual([[...(read.disabledRules ?? [])], read.problems], [['merge'], ['driverNudgeMerge: not on or off; using off']])
  })

  it('is described in the manifest with the same default', () => {
    const manifest = fs.readFileSync(path.join(import.meta.dirname, '..', 'orca-plugin.json'), 'utf8')
    const entry = manifest.slice(manifest.indexOf('"driverNudgeMerge"')).split('}')[0]
    assert.match(entry, /"default": false/)
  })
})

describe('work that is ready to merge', () => {
  it('keeps its state and gets no message by default', () => {
    const { decision, record } = decide({ settings: byDefault })
    assert.deepEqual([decision.state, decision.rule, decision.actions, decision.held, decision.guards], ['merge_ready', 'merge', [], MERGE_NOT_ASKED, ['rule-off']])
    assert.equal(sessionView(record).waitsForMerge, true)
  })

  it('gets the message when the switch is on', () => {
    const { decision, record } = decide()
    assert.deepEqual(decision.actions.map((a) => a.kind === 'nudge' && a.rule), ['merge'])
    assert.equal(sessionView(record).waitsForMerge, undefined)
  })

  it('is no stall while it waits, and is listed once it has waited long', () => {
    const { record } = decide({ settings: byDefault })
    const at = (minutes: number, from: DriverRecord = record) => {
      const now = NOW + minutes * MIN
      const later = decide({ record: from, now, settings: byDefault })
      return { ...later, listed: needsDecision(sessionView(later.record), { now, stallMinutes: byDefault.stallMinutes }) }
    }
    const waiting = at(MERGE_WAIT_LONG_MINUTES - 1)
    assert.deepEqual([waiting.decision.alarms, waiting.decision.actions, waiting.listed], [[], [], false])
    const long = at(MERGE_WAIT_LONG_MINUTES)
    assert.deepEqual([long.decision.state, long.decision.actions.map((a) => a.kind), long.listed], ['merge_ready', ['escalate'], true])
    assert.match(long.decision.alarms[0].detail, /^waiting for a merge for 24 hours/)
    assert.deepEqual(at(MERGE_WAIT_LONG_MINUTES + 60, long.record).decision.alarms, [])
  })

  it('does not get a yes to an offer to merge by default: the question stays with the owner', () => {
    const offer = facts({ session: session({ lastMessage: 'CI is green. Want me to merge it?' }) })
    const { decision } = decide({ facts: offer, settings: byDefault })
    assert.deepEqual([decision.state, decision.rule, decision.actions], ['needs_owner', 'asked-owner', []])
    assert.equal(decide({ facts: offer }).decision.actions[0]?.kind, 'nudge')
  })

  it('is not asked for by a message to a cut-off turn either', () => {
    const cutOff = facts({ session: session({ lastTurnOutcome: 'failure' }) })
    assert.deepEqual(decide({ facts: cutOff, settings: byDefault }).decision.actions, [])
    const [action] = decide({ facts: cutOff }).decision.actions
    assert.match(action.kind === 'nudge' ? action.body : '', /merge PR #7|merge it under/)
  })

  it('says that no review was checked when its criteria ask for none', () => {
    const body = (over: Parameters<typeof decide>[0]) => {
      const { decision } = decide(over)
      const [action] = decision.actions
      assert.ok(action?.kind === 'nudge')
      assert.match(action.body, /under your standing merge rules/)
      assert.match(action.body, /answer BLOCKED: with that reason/)
      return [/The driver has not checked a review/.test(action.body), /No review was checked by the driver/.test(decision.reason)]
    }
    assert.deepEqual(body({}), [true, true])
    assert.deepEqual(body(withKinds(REVIEWED)), [false, false])
    assert.deepEqual(body(withKinds(['committed', 'merged-to-base'])), [true, true])
    assert.match(decide({ settings: byDefault }).decision.reason, /No review was checked by the driver/)
  })
})

describe('a pass over work that is ready to merge', () => {
  for (const mode of ['act', 'observe'] as const) {
    it(`sends nothing in ${mode} mode by default and writes no would line; the stop line names the step and the guard`, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-merge-'))
      dirs.push(dir)
      const world = new FakeWorld()
      world.pr = pullRequest({ ci: 'success' })
      world.add([fakeSession('s1'), tree()])
      const deps = passDeps(world, dir)
      const run = (over: Partial<PluginSettings> = {}) => {
        const now = actSettings({ driverMode: mode, driverNudgeMerge: DRIVER_SETTING_DEFAULTS.driverNudgeMerge, ...over })
        return runDriverPass({ ...deps, settings: now, settingsNow: () => now })
      }
      const { view } = await run()
      world.now += 3 * HOUR
      await run()
      const lines = readJournalTail(driverPaths(dir), 100)
      assert.deepEqual([world.sent, world.notes, lines.filter((e) => e.result === 'would')], [[], [], []])
      const [stop] = lines.filter((e) => e.event === 'stop')
      assert.deepEqual([stop.stop?.step, stop.stop?.guards], ['merge', ['rule-off']])
      assert.deepEqual([view.sessions[0].waitsForMerge, view.escalations], [true, []])
      await run({ driverNudgeMerge: true })
      if (mode === 'act') assert.match(world.sent[0].subject, /merge PR #7/)
      else assert.equal(readJournalTail(driverPaths(dir), 100).filter((e) => e.result === 'would' && !e.held).length, 1)
    })
  }
})
