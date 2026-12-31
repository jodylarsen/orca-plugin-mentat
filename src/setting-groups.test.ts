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

  it('gives the quiet hours of the review worktrees a number and the schedule a toggle', () => {
    assert.deepEqual(controlFor('retireReviewQuietHours'), { kind: 'number' })
    assert.deepEqual(controlFor('retireReviewEnabled'), { kind: 'toggle' })
  })

  it('offers the three driver modes as a choice', () => {
    assert.deepEqual(controlFor('driverMode'), { kind: 'select', options: ['off', 'observe', 'act'] })
  })

  it('asks for confirmation before a command, path, host or widening change, and for nothing else', () => {
    for (const key of ['prReviewCodexCommand', 'prReviewClaudeCommand', 'prReviewGoogleCommand', 'prReviewTokenFile', 'prReviewForgeApiUrl', 'supervisorPromptDir', 'driverPolicyFile', 'allowedLinkHosts', 'driverMode', 'driverActProjects', 'driverNudgeMerge', 'driverRunGates', 'driverDriveChats', 'driverPairedHosts', 'driverVerifyRetirement', 'driverAnswerNextStep', 'driverDisabledRules', 'driverDefaultCriteria', 'retireReviewEnabled', 'prOpenForgeUser', 'prOpenMaxOpenPrs']) {
      assert.ok(guardFor(key), key)
    }
    const guarded = new Set(['prReviewCodexCommand', 'prReviewClaudeCommand', 'prReviewGoogleCommand', 'prReviewTokenFile', 'prReviewForgeApiUrl', 'supervisorPromptDir', 'driverPolicyFile', 'allowedLinkHosts', 'driverMode', 'driverActProjects', 'driverNudgeMerge', 'driverRunGates', 'driverDriveChats', 'driverPairedHosts', 'driverVerifyRetirement', 'driverAnswerNextStep', 'driverDisabledRules', 'driverDefaultCriteria', 'retireReviewEnabled', 'prOpenForgeUser', 'prOpenMaxOpenPrs'])
    for (const key of declared.filter((k) => !guarded.has(k))) assert.equal(guardFor(key), null, key)
  })

  it('does not say a change widens what the driver may do, since the key alone cannot tell', () => {
    assert.doesNotMatch(guardFor('driverMode') ?? '', /more/)
  })

  it('gives each setting without a control of its own the control of its manifest type', () => {
    const explicit = new Set(SETTING_GROUPS.flatMap((group) => group.entries.filter((entry) => entry.control).map((entry) => entry.key)))
    const expected: Record<string, string> = { boolean: 'toggle', integer: 'number', string: 'text' }
    for (const s of manifest.contributes.settings as { key: string; type: string }[]) {
      if (explicit.has(s.key)) continue
      assert.equal(controlFor(s.key).kind, expected[s.type], s.key)
      assert.deepEqual(controlFor(s.key), controlFor(s.key, s.type as 'boolean' | 'integer' | 'string'), s.key)
    }
  })
})
