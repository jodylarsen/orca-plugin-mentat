import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { actsOnHost, hostList, hostNamesOf } from './driver-host-names'
import { heldGuards, observedBecause } from './session-driver-guards'
import { actSettings } from './fixtures/driver-fakes-world'

const ADMIN = ['d1bd0bf4', 'admin-01']

describe('a paired host in the observed test', () => {
  it('is observed until a setting names it, though the mode and the project allow acting', () => {
    const settings = actSettings()
    assert.deepEqual(observedBecause(settings, 'example', ADMIN).map((h) => h.guard), ['project'])
    assert.match(observedBecause(settings, 'example', ADMIN)[0].reason, /paired host "admin-01"/)
    assert.deepEqual(observedBecause(settings, 'example'), [], 'this machine needs no host setting')
  })
  it('is acted on once its name or its ID is in the list, and only then', () => {
    for (const names of ['admin-01', 'd1bd0bf4', 'x, admin-01']) assert.deepEqual(observedBecause({ ...actSettings(), actHosts: hostList(names) }, 'example', ADMIN), [], names)
    assert.equal(observedBecause({ ...actSettings(), actHosts: hostList('admin') }, 'example', ADMIN).length, 1)
  })
  it('stays observed in observe mode and in a project the driver does not act in, named host or not', () => {
    const named = { actHosts: hostList('admin-01') }
    assert.deepEqual(observedBecause({ ...actSettings({ driverMode: 'observe' }), ...named }, 'example', ADMIN).map((h) => h.guard), ['mode'])
    assert.deepEqual(observedBecause({ ...actSettings(), ...named }, 'other', ADMIN).map((h) => h.guard), ['project'])
  })
  it('knows a session by its host and its name', () => {
    assert.deepEqual(hostNamesOf({ host: 'd1bd0bf4', hostLabel: 'admin-01' }), ADMIN)
    assert.equal(actsOnHost(undefined, undefined), true)
  })

  it('holds back every nudge and gate run for a session of a host, also one named in driverActHosts, until a prompt path to hosts exists', () => {
    const host = { host: 'd1bd0bf4', hostLabel: 'admin-01', project: 'example' }
    const input = (identity: object) => ({ settings: { ...actSettings(), actHosts: hostList('admin-01') }, identity, facts: { holds: { ownerQuestionOpen: false }, session: { reachable: true, permissionWait: false, kind: 'terminal', status: 'idle', statusSince: 0 }, git: null }, record: undefined, now: 10 ** 9 }) as unknown as Parameters<typeof heldGuards>[0]
    const due = { kind: 'nudge' } as unknown as Parameters<typeof heldGuards>[1]
    assert.deepEqual(heldGuards(input(host), due).map((h) => h.guard), ['project'])
    assert.match(heldGuards(input(host), due)[0].reason, /prompt.*another host/)
    assert.deepEqual(heldGuards(input({ host: 'local', project: 'example' }), due), [])
  })
})
