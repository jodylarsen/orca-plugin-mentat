import assert from 'node:assert/strict'
import fs from 'node:fs'
import { describe, it } from 'node:test'
import { parseSettingDefinitions, settingReport } from './setting-change'
import { SETTING_GROUPS } from './setting-groups'
import { buildSettingsView } from './settings-view'

const manifest = JSON.parse(fs.readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
const definitions = parseSettingDefinitions(manifest)
const context = (stored: Record<string, unknown>) => ({ stored, settings: {} as never, home: '/home/u', promptDirProblem: () => undefined })
const viewOf = (stored: Record<string, unknown> = {}) => buildSettingsView(manifest, settingReport(definitions, context(stored)))
const rowOf = (view: ReturnType<typeof viewOf>, key: string) => view.groups.flatMap((group) => group.rows).find((row) => row.key === key)

describe('settings tab view', () => {
  it('has one row for every declared setting, in the groups of the tab', () => {
    const keys = viewOf().groups.flatMap((group) => group.rows.map((row) => row.key))
    assert.deepEqual([...keys].sort(), manifest.contributes.settings.map((s: { key: string }) => s.key).sort())
    assert.deepEqual(viewOf().groups.map((g) => g.id), SETTING_GROUPS.map((g) => g.id))
  })

  it('takes title, text and limits from the manifest and writes none of them a second time', () => {
    const row = rowOf(viewOf(), 'intervalSeconds')!
    const declared = manifest.contributes.settings.find((s: { key: string }) => s.key === 'intervalSeconds')
    assert.equal(row.title, declared.title)
    assert.equal(row.description, declared.description)
    assert.equal(row.minimum, declared.minimum)
    assert.equal(row.maximum, declared.maximum)
    assert.equal(row.type, 'integer')
    assert.equal(row.control.kind, 'number')
  })

  it('shows a stored value, and the default is what an unset setting falls back to', () => {
    const view = viewOf({ intervalSeconds: 600 })
    assert.equal(rowOf(view, 'intervalSeconds')!.value, 600)
    assert.equal(rowOf(view, 'intervalSeconds')!.isStored, true)
    const unset = rowOf(view, 'driverIdleMinutes')!
    assert.equal(unset.value, null)
    assert.equal(unset.isStored, false)
    assert.equal(unset.default, manifest.contributes.settings.find((s: { key: string }) => s.key === 'driverIdleMinutes').default)
  })

  it('shows no value for a stored value that breaks the setting\'s rules, and lists the problem', () => {
    const view = viewOf({ intervalSeconds: 1 })
    const row = rowOf(view, 'intervalSeconds')!
    assert.equal(row.valid, false)
    assert.equal(row.value, null)
    assert.ok(view.problems.length > 0)
  })

  it('carries each row\'s control and confirmation reason from the groups', () => {
    const view = viewOf()
    assert.deepEqual(rowOf(view, 'driverMode')!.control, { kind: 'select', options: ['off', 'observe', 'act'] })
    assert.ok(rowOf(view, 'driverMode')!.guard)
    assert.equal(rowOf(view, 'refreshSeconds')!.guard, null)
    assert.equal(rowOf(view, 'supervisorTarget')!.control.kind, 'managed')
  })

  it('leaves out a setting the manifest does not describe, and answers a manifest it cannot read with no rows', () => {
    const report = settingReport(definitions, context({}))
    assert.equal(buildSettingsView({ contributes: { settings: [] } }, report).groups.flatMap((g) => g.rows).length, 0)
    assert.equal(buildSettingsView(null, report).groups.flatMap((g) => g.rows).length, 0)
  })
})
