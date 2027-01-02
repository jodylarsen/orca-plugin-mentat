/** The driver service over a fake Orca, for tests that run whole passes and look at what the owner and the supervisor get. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createDriverService, type DriverService, type DriverServiceDeps, type OwnerResult } from '../driver-service'
import { driverSettingsFrom } from '../driver-settings'
import { driverPaths, readJournalTail } from '../driver-store'
import type { DriverRecord, DriverSessionView, JournalEntry } from '../driver-types'
import type { PluginSettings } from '../protocol'
import { FakeWorld, pluginSettings, type FakeSession, type FakeTree } from './driver-fakes-world'
import { passDeps, recordOf } from './driver-fakes-pass'

export interface ServiceFake {
  dir: string
  world: FakeWorld
  deps: DriverServiceDeps
  /** The service in use; another one after `reload`. */
  service: () => DriverService
  /** Change the settings from now on. */
  set: (over: Partial<PluginSettings>) => void
  /** What the plugin does when it is loaded again: nothing in memory survives. */
  reload: () => void
  /** Let time pass, then run a pass. */
  pass: (after?: number) => Promise<void>
  record: (id: string) => DriverRecord
  row: (id: string) => DriverSessionView | undefined
  /** The sessions on the owner's list, by ID. */
  listed: () => string[]
  journal: (event: JournalEntry['event']) => JournalEntry[]
}

const idOf = (key: string): string => key.replace(/^local:/, '')

/** `dirs`: the caller removes the folders in it. The driver acts in the project `example`. */
export function serviceFake(dirs: string[], plugin: Partial<PluginSettings>, ...list: Array<[FakeSession, FakeTree]>): ServiceFake {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-driver-'))
  dirs.push(dir)
  const world = new FakeWorld()
  world.add(...list)
  let settings = pluginSettings({ driverMode: 'act', driverActProjects: 'example', driverNudgeMerge: true, ...plugin })
  const { cli, git, prLookup, forgeMeter, reviewLookup, roles, holds, retirementProblem, excluded, sendNudge, senderProblem, worktreeExists, notify, requestKey } = passDeps(world, dir)
  const deps: DriverServiceDeps = {
    paths: driverPaths(dir),
    settings: () => driverSettingsFrom(settings, dir),
    now: () => world.now,
    uptime: () => 30 * 24 * 3600,
    pid: process.pid,
    facts: { cli, git, prLookup, forgeMeter, reviewLookup, roles, holds, retirementProblem, excluded, worktreeExists },
    sendNudge,
    senderProblem,
    worktreeExists,
    notify,
    requestKey,
    runCommand: () => Promise.reject(new Error('no gate runs in this test')),
    logError: (_source, err) => {
      throw err instanceof Error ? err : new Error(String(err))
    },
    onView: () => {},
    // Passes run only when the test asks for one.
    setTimer: () => 0,
    clearTimer: () => {}
  }
  let service = createDriverService(deps)
  return {
    dir,
    world,
    deps,
    service: () => service,
    set: (over) => void (settings = { ...settings, ...over }),
    reload: () => {
      service.stop()
      service = createDriverService(deps)
    },
    pass: async (after = 0) => {
      world.now += after
      await service.passNow()
    },
    record: (id) => recordOf(dir, id),
    row: (id) => service.view()?.sessions.find((s) => s.key === `local:${id}`),
    listed: () => (service.view()?.escalations ?? []).map((s) => idOf(s.key)),
    journal: (event) => readJournalTail(driverPaths(dir), 500).reverse().filter((e) => e.event === event)
  }
}

/** The merge the row shows, as the panel sends it back. */
export async function acknowledge(fake: ServiceFake, id: string): Promise<OwnerResult> {
  const row = [...(fake.service().view()?.escalations ?? []), ...(fake.service().view()?.sessions ?? [])].find((s) => s.key === `local:${id}`)
  const [merge] = row?.openMerges ?? []
  return merge ? fake.service().acknowledgeMerge({ key: `local:${id}`, ...merge }) : { ok: false, error: 'the row shows no merge' }
}
