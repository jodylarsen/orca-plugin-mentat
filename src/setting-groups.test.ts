import assert from 'node:assert/strict'
import fs from 'node:fs'
import { describe, it } from 'node:test'
import { SETTING_GROUPS, controlFor, guardFor, groupedKeys } from './setting-groups'

const manifest = JSON.parse(fs.readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
const declared: string[] = manifest.contributes.settings.map((s: { key: string }) => s.key)

describe('settings tab groups', () => {
  it('places every declared setting in exactly one group, so a new setting cannot be left out of the tab', () => {
    const grouped = groupedKeys()
    assert.deepEqual([...grouped].sort(), [...declared].sort())
    assert.equal(new Set(grouped).size, grouped.length)
  })

  it('names no setting the manifest does not declare', () => {
    for (const key of groupedKeys()) assert.ok(declared.includes(key), key)
  })

  it('gives every group a title and a reason, and no group is empty', () => {
    for (const group of SETTING_GROUPS) {
      assert.ok(group.title && group.about && group.entries.length > 0, group.id)
    }
  })

  it('shows settings Mentat manages itself as read-only, with where they are changed', () => {
    for (const key of ['supervisorTarget', 'supervisorTerminal', 'automationId']) {
      const control = controlFor(key)
      assert.equal(control.kind, 'managed')
      assert.ok('where' in control && control.where.length > 0, key)
    }
  })

  it('offers the three driver modes as a choice', () => {
    assert.deepEqual(controlFor('driverMode'), { kind: 'select', options: ['off', 'observe', 'act'] })
  })

  it('asks for confirmation before a command, path, host or widening change, and for nothing else', () => {
    for (const key of ['prReviewCodexCommand', 'prReviewClaudeCommand', 'prReviewGoogleCommand', 'prReviewTokenFile', 'prReviewForgeApiUrl', 'supervisorPromptDir', 'driverPolicyFile', 'allowedLinkHosts', 'driverMode', 'driverActProjects', 'driverNudgeMerge', 'driverRunGates', 'driverDriveChats']) {
      assert.ok(guardFor(key), key)
    }
    for (const key of ['refreshSeconds', 'intervalSeconds', 'askDigestEnabled', 'prReviewSlots']) assert.equal(guardFor(key), null, key)
  })

  it('has a control kind for every declared setting', () => {
    for (const key of declared) assert.ok(controlFor(key).kind, key)
  })
})
