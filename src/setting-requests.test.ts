import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it, mock } from 'node:test'
import type { OrcaWorkerApi } from 'orca/worker'
import { mockHost, mountWorker } from 'orca/testing'
import { ERROR_LOG_FILE } from './error-log'
import { manifestFile } from './setting-requests'
import { defaultPaths, type SupervisorPaths } from './supervisor-state'
import activate, { deactivate, type WorkerDeps } from './worker'

const tempDirs: string[] = []
afterEach(() => {
  mock.timers.reset()
  deactivate()
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const manifest = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'orca-plugin.json'), 'utf8'))
const URL_WITH_PASSWORD = 'https://user:hunter2hunter2@forge.example/api/v1'

function tempPaths(): SupervisorPaths {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-settings-'))
  tempDirs.push(dir)
  const paths = defaultPaths(dir)
  for (const folder of [paths.briefingsDir, paths.plansDir, paths.promptDir]) fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(path.join(paths.plansDir, 'projects'), 'alpha\n', 'utf8')
  fs.writeFileSync(paths.promptFile, 'Check {cycle} write to {completed_path}', 'utf8')
  return paths
}

const quietCli = async (): Promise<unknown> => ({ projects: [], terminals: [], agents: [], worktrees: [], messages: [], runs: [], workers: [], gates: [], automations: [], ok: true })

interface Mounted {
  settings?: Record<string, any>
  deps?: Partial<WorkerDeps>
  results?: Record<string, unknown>
  storage?: Record<string, any>
}

async function mount({ settings = {}, deps = {}, results = {}, storage = {} }: Mounted = {}) {
  const paths = tempPaths()
  const host = mockHost({ settings, results, storage })
  let api: OrcaWorkerApi | null = null
  const lock = { held: 0 }
  const w = await mountWorker(
    {
      default: (orca) => {
        api = orca
        activate(orca, {
          paths,
          cli: quietCli,
          probeLock: async () => false,
          acquireLock: async () => {
            lock.held += 1
            return { pid: 1 } as any
          },
          releaseLock: (holder) => {
            if (holder) lock.held -= 1
          },
          disableTimers: true,
          supervisorHome: false,
          ...deps
        })
      },
      deactivate
    },
    { host }
  )
  /** What Orca's settings screen does: the value is stored and the worker's listener hears it. */
  const changeInSettingsScreen = (key: string, value: any) => api!.settings.set(key, value)
  const set = (key: unknown, value: unknown): Promise<any> => w.request('mentat.setSetting', { key, value } as any) as Promise<any>
  const errors = () => (fs.existsSync(path.join(paths.stateDir, ERROR_LOG_FILE)) ? fs.readFileSync(path.join(paths.stateDir, ERROR_LOG_FILE), 'utf8') : '')
  return { w, host, paths, lock, set, changeInSettingsScreen, errors }
}

const flush = async (turns = 60) => {
  for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r))
}

describe('mentat.getSettings', () => {
  it('lists exactly the settings of orca-plugin.json and marks a bad stored value', async () => {
    const { w } = await mount({ settings: { driverMode: 'bad', prReviewForgeApiUrl: URL_WITH_PASSWORD } })
    const res: any = await w.request('mentat.getSettings')
    assert.equal(res.ok, true)
    assert.deepEqual(res.settings.map((s: any) => s.key), manifest.contributes.settings.map((s: any) => s.key))
    assert.equal(res.settings.length, 46)
    const bad = res.settings.filter((s: any) => !s.valid).map((s: any) => s.key)
    assert.deepEqual(bad.sort(), ['driverMode', 'prReviewForgeApiUrl'])
    assert.equal(res.problems.length, 2)
    assert.doesNotMatch(JSON.stringify(res), /hunter2/)
    assert.match(res.settings.find((s: any) => s.key === 'prReviewForgeApiUrl').stored, /forge\.example/)
  })

  it('changes nothing', async () => {
    const { w, host } = await mount()
    await w.request('mentat.getSettings')
    assert.deepEqual(host.callsOf('settings.set'), [])
  })
})

describe('mentat.setSetting', () => {
  it('stores the value, and the worker uses it', async () => {
    const { w, host, set } = await mount({ settings: { excludedProjects: '' } })
    assert.deepEqual(await set('excludedProjects', 'alpha'), { ok: true, key: 'excludedProjects', previous: '', value: 'alpha' })
    assert.equal(host.data().settings.excludedProjects, 'alpha')
    await assert.rejects(w.request('supervisor.togglePause', { kind: 'project', id: 'alpha' }), /excluded project/)
    assert.equal(w.logs.filter((l) => l.startsWith('Setting excludedProjects')).length, 1)
  })

  it('says that nothing was stored before', async () => {
    const { set } = await mount()
    assert.deepEqual(await set('refreshSeconds', 30), { ok: true, key: 'refreshSeconds', previous: null, value: 30 })
  })

  it('stores nothing when it refuses, and logs the refusal', async () => {
    const { w, host, set, errors } = await mount({ settings: { refreshSeconds: 20 } })
    for (const [key, value] of [['refreshSeconds', 4], ['refreshSeconds', '30'], ['__proto__', { a: 1 }], ['driverMode', 'ACT'], ['supervisorPromptDir', '~/.ssh']] as const) {
      const res = await set(key, value)
      assert.equal(res.ok, false)
      assert.equal(typeof res.error, 'string')
      assert.deepEqual(Object.keys(res).sort(), ['error', 'ok'])
    }
    for (const input of [null, 'x', [], {}]) assert.equal(((await w.request('mentat.setSetting', input as any)) as any).ok, false)
    assert.deepEqual(host.callsOf('settings.set'), [])
    assert.deepEqual(host.data().settings, { refreshSeconds: 20 })
    assert.match(errors(), /refreshSeconds/)
  })

  it('ignores anything else in the input', async () => {
    const { w, host } = await mount()
    await w.request('mentat.setSetting', { key: 'refreshSeconds', value: 30, clockEnabled: true, settings: { driverMode: 'act' } } as any)
    assert.deepEqual(host.data().settings, { refreshSeconds: 30 })
  })

  it('refuses a prompt folder that leads to a refused one through a link', async () => {
    const { host, paths, set } = await mount()
    fs.mkdirSync(path.join(paths.home, '.ssh'))
    fs.symlinkSync(path.join(paths.home, '.ssh'), path.join(paths.home, 'prompts-link'))
    const res = await set('supervisorPromptDir', '~/prompts-link')
    assert.equal(res.ok, false)
    assert.match(res.error, /through a link/)
    assert.deepEqual(host.callsOf('settings.set'), [])
  })

  it('takes the value up once, whether or not the listener hears the own change', async () => {
    const heard = await mount()
    const before = heard.w.logs.length
    await heard.set('driverMode', 'off')
    await flush()
    const viaScreen = await mount()
    await viaScreen.changeInSettingsScreen('driverMode', 'off')
    await flush()
    // One read to judge the change; then the reads of one take-up and its snapshot, as from the screen.
    assert.equal(heard.host.callsOf('settings.get').length, viaScreen.host.callsOf('settings.get').length + 1)
    assert.ok(heard.w.logs.length > before)

    const stored: Record<string, unknown> = {}
    const deaf = await mount({
      results: {
        'settings.get': () => ({ settings: { ...stored } }),
        'settings.set': ({ key, value }: { key: string; value: unknown }) => {
          stored[key] = value
          return { ok: true }
        }
      }
    })
    assert.equal((await deaf.set('excludedProjects', 'alpha')).ok, true)
    await flush()
    assert.equal(deaf.host.callsOf('settings.get').length, heard.host.callsOf('settings.get').length)
  })

  it('returns an error and no stack when Orca cannot read or store', async () => {
    const boom = () => {
      throw new Error('settings unavailable')
    }
    for (const method of ['settings.get', 'settings.set']) {
      const { set, errors } = await mount({ results: { [method]: boom } })
      const res = await set('refreshSeconds', 30)
      assert.equal(res.ok, false)
      assert.match(res.error, /settings unavailable/)
      assert.doesNotMatch(res.error, /\n\s+at /)
      assert.match(errors(), /settings unavailable/)
    }
  })

  it('returns and logs a password in a stored URL redacted', async () => {
    const { w, set, errors } = await mount({ settings: { prReviewForgeApiUrl: URL_WITH_PASSWORD } })
    const refused = await set('prReviewForgeApiUrl', URL_WITH_PASSWORD.replace('hunter2hunter2', 'hunter2hunter3'))
    assert.equal(refused.ok, false)
    const res = await set('prReviewForgeApiUrl', 'https://forge.example/api/v1')
    assert.equal(res.ok, true)
    assert.match(res.previous, /forge\.example/)
    assert.equal(w.logs.filter((l) => l.startsWith('Setting prReviewForgeApiUrl')).length, 1)
    assert.doesNotMatch(JSON.stringify([res, refused, w.logs]) + errors(), /hunter2/)
  })

  it('refuses everything when the manifest cannot be read', async () => {
    const broken = path.join(tempPaths().home, 'broken.json')
    fs.writeFileSync(broken, '{', 'utf8')
    for (const settingsManifest of [path.join(path.dirname(broken), 'none.json'), broken, null]) {
      const { w, host, set } = await mount({ deps: { settingsManifest } })
      for (const res of [await set('refreshSeconds', 30), (await w.request('mentat.getSettings')) as any]) {
        assert.equal(res.ok, false)
        assert.match(res.error, /orca-plugin\.json/)
      }
      assert.deepEqual(host.callsOf('settings.set'), [])
    }
  })

  it('finds the manifest next to src', () => {
    assert.equal(manifestFile(), path.join(import.meta.dirname, '..', 'orca-plugin.json'))
  })
})

describe('mentat.setSetting ends where a change in the settings screen does', () => {
  const clockOf = async (w: any) => ((await w.request('supervisor.refresh')) as any).clock

  it('supervisorTarget', async () => {
    const start = { supervisorTerminal: 'term_old', supervisorTarget: '' }
    const results: any[] = []
    for (const how of ['set', 'changeInSettingsScreen'] as const) {
      const m = await mount({ settings: start })
      await clockOf(m.w)
      await m[how]('supervisorTarget', 'session:term_new')
      await flush()
      const { supervisorTarget, supervisorTerminal } = await clockOf(m.w)
      results.push({ supervisorTarget, supervisorTerminal, stored: m.host.data().settings, storage: m.host.data().storage['supervisor.target'] })
    }
    assert.equal(results[0].supervisorTarget, 'session:term_new')
    assert.deepEqual(results[0], results[1])
  })

  it('says so when an earlier pick in the panel stays in force', async () => {
    const { w, set } = await mount({ settings: { supervisorTarget: 'project:one' }, storage: { 'supervisor.target': 'project:two' } })
    const res = await set('supervisorTarget', '')
    assert.equal(res.ok, true)
    assert.match(res.note, /project:two/)
    assert.equal((await clockOf(w)).supervisorTarget, 'project:two')
  })

  it('driverMode', async () => {
    const modes: string[] = []
    for (const how of ['set', 'changeInSettingsScreen'] as const) {
      const m = await mount()
      // The driver has a view only after a pass, and makes one only after a snapshot looked for the supervisor.
      await m.w.request('supervisor.refresh')
      const passed: any = await m.w.request('driver.passNow', {})
      assert.equal(passed.snapshot.driver.mode, 'observe')
      await m[how]('driverMode', 'off')
      await flush()
      const snap: any = await m.w.request('supervisor.refresh')
      assert.equal(snap.driver?.mode, 'off', how)
      modes.push(JSON.stringify([snap.driver.mode, m.host.data().settings]))
    }
    assert.equal(modes[0], modes[1])
  })

  it('clockEnabled starts and stops the clock before it answers', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 })
    const { w, lock, set, changeInSettingsScreen } = await mount({ settings: { clockEnabled: false }, deps: { disableTimers: false } })
    await flush()
    assert.equal(lock.held, 0)
    assert.equal((await set('clockEnabled', true)).ok, true)
    assert.equal(lock.held, 1)
    assert.equal((await clockOf(w)).builtInClockRunning, true)
    await set('clockEnabled', false)
    assert.equal(lock.held, 0)
    await changeInSettingsScreen('clockEnabled', true)
    await flush()
    assert.equal(lock.held, 1)
    assert.equal((await clockOf(w)).builtInClockRunning, true)
    await w.deactivate()
  })

  it('says so when the clock could not start because another one holds the lock', async () => {
    const { host, set } = await mount({
      settings: { clockEnabled: false },
      deps: {
        disableTimers: false,
        acquireLock: async () => {
          throw new Error('held elsewhere')
        }
      }
    })
    const res = await set('clockEnabled', true)
    assert.equal(res.ok, true)
    assert.match(res.note, /false/)
    await flush()
    assert.equal(host.data().settings.clockEnabled, false)
  })
})
