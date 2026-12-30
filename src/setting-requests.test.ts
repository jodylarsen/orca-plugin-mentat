import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it, mock } from 'node:test'
import type { OrcaWorkerApi } from 'orca/worker'
import { mockHost, mountWorker } from 'orca/testing'
import { driverPaths } from './driver-store'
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
  const handlers = new Map<string, (input: any, context: any) => unknown>()
  const w = await mountWorker(
    {
      default: (orca) => {
        api = orca
        const handle = (name: string, handler: (input: any, context: any) => unknown) => {
          handlers.set(name, handler)
          return orca.panels.handle(name, handler)
        }
        activate({ ...orca, panels: { ...orca.panels, handle: handle as typeof orca.panels.handle } }, {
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
  /**
   * A request as `orca plugin dev request` makes it. The test kit always calls as its own panel
   * (`test-panel`) and cannot send this caller, so the handler is called with the context Orca's CLI
   * sends. The tests of a refused caller use the kit's own path, `w.request`.
   */
  const fromCli = async (name: string, input: unknown = null): Promise<any> =>
    handlers.get(name)!(input, { panel: { id: 'orca-cli', surface: 'panel', contributionId: manifest.contributes.panels[0].id }, signal: new AbortController().signal })
  /** A request as Mentat's open panel makes it: Orca gives the panel its own id, which is not the command line's. */
  const fromPanel = async (name: string, input: unknown = null, caller: { id?: string; surface?: string } = {}): Promise<any> =>
    handlers.get(name)!(input, { panel: { id: 'panel-1', surface: 'panel', contributionId: manifest.contributes.panels[0].id, ...caller }, signal: new AbortController().signal })
  const set = (key: unknown, value: unknown): Promise<any> => fromCli('mentat.setSetting', { key, value })
  const errors = () => (fs.existsSync(path.join(paths.stateDir, ERROR_LOG_FILE)) ? fs.readFileSync(path.join(paths.stateDir, ERROR_LOG_FILE), 'utf8') : '')
  return { w, host, paths, lock, fromCli, fromPanel, set, changeInSettingsScreen, errors }
}

const flush = async (turns = 60) => {
  for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r))
}

describe('a panel that asks for the settings', () => {
  for (const [name, input] of [['mentat.getSettings', null], ['mentat.setSetting', { key: 'excludedProjects', value: 'alpha' }]] as const) {
    it(`${name} is refused, reads nothing and stores nothing`, async () => {
      const { w, host, errors } = await mount({ settings: { excludedProjects: 'secret-project' } })
      for (const caller of [undefined, { panel: manifest.contributes.panels[0].id }, { panel: 'orca-cli' }]) {
        const res: any = await w.request(name, input as any, caller)
        assert.deepEqual(Object.keys(res).sort(), ['error', 'ok'])
        assert.equal(res.ok, false)
        assert.match(res.error, /orca plugin dev request/)
        assert.doesNotMatch(JSON.stringify(res), /secret-project|alpha/)
      }
      assert.deepEqual(host.callsOf('settings.get'), [])
      assert.deepEqual(host.callsOf('settings.set'), [])
      assert.deepEqual(host.data().settings, { excludedProjects: 'secret-project' })
      assert.match(errors(), /orca plugin dev request/)
      // The worker still uses the old value: `alpha` is not excluded.
      await w.request('supervisor.togglePause', { kind: 'project', id: 'alpha' })
      await assert.rejects(w.request('supervisor.togglePause', { kind: 'project', id: 'secret-project' }), /excluded project/)
    })
  }
})

describe('mentat.getSettings', () => {
  it('lists exactly the settings of orca-plugin.json and marks a bad stored value', async () => {
    const { fromCli } = await mount({ settings: { driverMode: 'bad', prReviewForgeApiUrl: URL_WITH_PASSWORD } })
    const res = await fromCli('mentat.getSettings')
    assert.equal(res.ok, true)
    assert.deepEqual(res.settings.map((s: any) => s.key), manifest.contributes.settings.map((s: any) => s.key))
    assert.equal(res.settings.length, 49)
    const bad = res.settings.filter((s: any) => !s.valid).map((s: any) => s.key)
    assert.deepEqual(bad.sort(), ['driverMode', 'prReviewForgeApiUrl'])
    assert.equal(res.problems.length, 2)
    assert.doesNotMatch(JSON.stringify(res), /hunter2/)
    assert.match(res.settings.find((s: any) => s.key === 'prReviewForgeApiUrl').stored, /forge\.example/)
  })

  it('changes nothing', async () => {
    const { fromCli, host } = await mount()
    await fromCli('mentat.getSettings')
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
    const { fromCli, host, set, errors } = await mount({ settings: { refreshSeconds: 20 } })
    for (const [key, value] of [['refreshSeconds', 4], ['refreshSeconds', '30'], ['__proto__', { a: 1 }], ['driverMode', 'ACT'], ['supervisorPromptDir', '~/.ssh']] as const) {
      const res = await set(key, value)
      assert.equal(res.ok, false)
      assert.equal(typeof res.error, 'string')
      assert.deepEqual(Object.keys(res).sort(), ['error', 'ok'])
    }
    for (const input of [null, 'x', [], {}]) assert.equal((await fromCli('mentat.setSetting', input)).ok, false)
    assert.deepEqual(host.callsOf('settings.set'), [])
    assert.deepEqual(host.data().settings, { refreshSeconds: 20 })
    assert.match(errors(), /refreshSeconds/)
  })

  it('ignores anything else in the input', async () => {
    const { fromCli, host } = await mount()
    await fromCli('mentat.setSetting', { key: 'refreshSeconds', value: 30, clockEnabled: true, settings: { driverMode: 'act' } })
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
    await heard.set('refreshSeconds', 30)
    await flush()
    const viaScreen = await mount()
    await viaScreen.changeInSettingsScreen('refreshSeconds', 30)
    await flush()
    // One read to judge the change and one to see what is stored after it; the rest is one take-up and its snapshot, as from the screen.
    assert.equal(heard.host.callsOf('settings.get').length, viaScreen.host.callsOf('settings.get').length + 2)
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
      const { fromCli, host, set } = await mount({ deps: { settingsManifest } })
      for (const res of [await set('refreshSeconds', 30), await fromCli('mentat.getSettings')]) {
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

/** A CLI with one connected session, `term_live`. */
const liveCli = async (): Promise<unknown> => ({ ...((await quietCli()) as object), terminals: [{ handle: 'term_live', tabId: 't1', leafId: 'l1', connected: true, writable: true }, { handle: 'term_gone', connected: false }] })

describe('mentat.setSetting does what the dedicated handler does', () => {
  const clockOf = async (w: any) => ((await w.request('supervisor.refresh')) as any).clock
  /** Changes a setting through its own panel handler, in the place of `set`. */
  const dedicated = (w: any) => ({
    supervisorTarget: (target: string) => w.request('supervisor.setSupervisorTarget', { target }),
    driverMode: (mode: string) => w.request('driver.setMode', { mode }),
    clockEnabled: (enabled: boolean) => w.request('supervisor.toggleClock', { enabled })
  })

  it('supervisorTarget: a session, a project and the default end in the same state', async () => {
    for (const target of ['session:term_live', ' session:term_live ', 'project:one', '']) {
      const ends: unknown[] = []
      for (const how of ['set', 'dedicated'] as const) {
        const m = await mount({ settings: { supervisorTerminal: 'term_old', supervisorTarget: 'project:two' }, storage: { 'supervisor.target': 'project:two' }, deps: { cli: liveCli } })
        await clockOf(m.w)
        if (how === 'set') {
          const res = await m.set('supervisorTarget', target)
          assert.deepEqual(res, { ok: true, key: 'supervisorTarget', previous: 'project:two', value: target.trim() })
        } else await dedicated(m.w).supervisorTarget(target)
        await flush()
        const { supervisorTarget, supervisorTerminal } = await clockOf(m.w)
        assert.equal(supervisorTarget, target.trim())
        ends.push({ supervisorTarget, supervisorTerminal, stored: m.host.data().settings, storage: m.host.data().storage['supervisor.target'] })
      }
      assert.deepEqual(ends[0], ends[1], target)
    }
  })

  it('supervisorTarget: refuses a session that is not connected and stores nothing', async () => {
    const m = await mount({ settings: { supervisorTarget: '' }, deps: { cli: liveCli } })
    for (const handle of ['term_typo', 'term_gone']) {
      const res = await m.set('supervisorTarget', `session:${handle}`)
      assert.equal(res.ok, false)
      assert.match(res.error, new RegExp(`${handle} is not connected`))
    }
    assert.deepEqual(m.host.callsOf('settings.set'), [])
    assert.equal(m.host.data().storage['supervisor.target'], undefined)
    assert.equal((await clockOf(m.w)).supervisorTarget, '')
  })

  it('driverMode: leaves the same line in the driver journal and the same view', async () => {
    const ends: unknown[] = []
    for (const how of ['set', 'dedicated'] as const) {
      const m = await mount()
      // The driver has a view only after a pass, and makes one only after a snapshot looked for the supervisor.
      await m.w.request('supervisor.refresh')
      const passed: any = await m.w.request('driver.passNow', {})
      assert.equal(passed.snapshot.driver.mode, 'observe')
      if (how === 'set') assert.deepEqual(await m.set('driverMode', 'off'), { ok: true, key: 'driverMode', previous: null, value: 'off' })
      else await dedicated(m.w).driverMode('off')
      await flush()
      const { driver }: any = await m.w.request('supervisor.refresh')
      const { dir } = driverPaths(m.paths.stateDir)
      const journal = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('')
      const lines = journal.split('\n').filter((line) => line.includes('set the driver mode to off'))
      assert.equal(lines.length, 1, how)
      const withoutTime = (entry: object) => ({ ...entry, at: 0 })
      ends.push({ mode: driver.mode, line: withoutTime(JSON.parse(lines[0])), recent: driver.recent.map(withoutTime), stored: m.host.data().settings })
    }
    assert.deepEqual(ends[0], ends[1])
  })

  it('driverMode: a refused one leaves no line', async () => {
    const m = await mount({ results: { 'settings.set': () => { throw new Error('settings unavailable') } } })
    assert.equal((await m.set('driverMode', 'act')).ok, false)
    const { dir } = driverPaths(m.paths.stateDir)
    assert.equal(fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f.endsWith('.jsonl')), false)
  })

  it('clockEnabled: starts and stops the clock before it answers', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 })
    const { w, lock, set } = await mount({ settings: { clockEnabled: false }, deps: { disableTimers: false } })
    await flush()
    assert.equal(lock.held, 0)
    assert.deepEqual(await set('clockEnabled', true), { ok: true, key: 'clockEnabled', previous: false, value: true })
    assert.equal(lock.held, 1)
    assert.equal((await clockOf(w)).builtInClockRunning, true)
    await set('clockEnabled', false)
    assert.equal(lock.held, 0)
    await dedicated(w).clockEnabled(true)
    assert.equal(lock.held, 1)
    assert.equal((await clockOf(w)).builtInClockRunning, true)
    await w.deactivate()
  })

  const heldElsewhere = { disableTimers: false, acquireLock: async () => { throw new Error('held elsewhere') } }

  it('clockEnabled: is refused when another clock holds the lock, because Mentat sets it back', async () => {
    const ends: unknown[] = []
    for (const how of ['set', 'dedicated'] as const) {
      const m = await mount({ settings: { clockEnabled: false }, deps: heldElsewhere })
      await flush()
      if (how === 'set') {
        const res = await m.set('clockEnabled', true)
        assert.equal(res.ok, false)
        assert.match(res.error, /set it back to false/)
        assert.match(res.error, /held elsewhere/)
        assert.deepEqual(m.w.logs.filter((l) => l.startsWith('Setting clockEnabled')), [], 'no line says that it was set')
        assert.match(m.errors(), /set it back to false/)
      } else await dedicated(m.w).clockEnabled(true)
      await flush()
      ends.push([m.host.data().settings.clockEnabled, (await clockOf(m.w)).builtInClockRunning])
      await m.w.deactivate()
    }
    assert.deepEqual(ends, [[false, false], [false, false]])
  })
})

describe('the note of mentat.setSetting', () => {
  /** A host whose settings live in `stored`, and whose reads and writes can be made to fail. */
  const faultyHost = (stored: Record<string, unknown>, fault: { get?: () => void; set?: (key: string, value: unknown) => void }) => ({
    'settings.get': () => {
      fault.get?.()
      return { settings: { ...stored } }
    },
    'settings.set': ({ key, value }: { key: string; value: unknown }) => {
      fault.set?.(key, value)
      stored[key] = value
      return { ok: true }
    }
  })

  it('names what Mentat uses instead of a value that is stored', async () => {
    const { host, set } = await mount({ settings: { supervisorTarget: 'session:term_live' }, deps: { cli: liveCli } })
    const res = await set('supervisorTerminal', 'term_other')
    assert.equal(res.ok, true)
    assert.equal(res.note, 'Stored, but not in force: Mentat uses "term_live".')
    assert.equal(host.data().settings.supervisorTerminal, 'term_other')
  })

  it('is there when the clock is refused and could not be set back', async () => {
    const stored: Record<string, unknown> = { clockEnabled: false }
    const results = faultyHost(stored, { set: (_key, value) => { if (value === false) throw new Error('settings unavailable') } })
    const { set } = await mount({ results, deps: { disableTimers: false, acquireLock: async () => { throw new Error('held elsewhere') } } })
    await flush()
    const res = await set('clockEnabled', true)
    assert.equal(res.ok, true)
    assert.match(res.note, /^Stored, but not in force: Mentat uses false/)
    assert.equal(stored.clockEnabled, true)
  })

  it('says that the settings could not be read back', async () => {
    const stored: Record<string, unknown> = {}
    let broken = false
    const results = faultyHost(stored, {
      get: () => { if (broken) throw new Error('settings unavailable') },
      set: () => { broken = true }
    })
    const { set } = await mount({ results })
    for (const [key, value] of [['refreshSeconds', 30], ['prReviewSlots', 2], ['driverMode', 'off'], ['supervisorTarget', '']] as const) {
      broken = false
      const res = await set(key, value)
      assert.equal(res.ok, true, key)
      assert.match(res.note, /^Stored, but Mentat could not take it up: .*settings unavailable/, key)
      assert.equal(stored[key], value)
    }
  })

  it('says that the PR review configuration could not be written, for its own settings only', async () => {
    const { paths, set } = await mount()
    fs.mkdirSync(path.join(paths.stateDir, 'pr-review.json'), { recursive: true })
    const res = await set('prReviewSlots', 2)
    assert.equal(res.ok, true)
    assert.match(res.note, /^Stored, but Mentat could not take it up: PR review config write failed/)
    assert.equal((await set('refreshSeconds', 30)).note, undefined)
  })

  it('is an error when somebody else changed the setting meanwhile', async () => {
    const stored: Record<string, unknown> = {}
    const results = faultyHost(stored, {})
    const { w, set } = await mount({ results: { ...results, 'settings.set': ({ key }: { key: string }) => { stored[key] = 99; return { ok: true } } } })
    const res = await set('refreshSeconds', 30)
    assert.equal(res.ok, false)
    assert.match(res.error, /refreshSeconds.*99/)
    assert.deepEqual(w.logs.filter((l) => l.startsWith('Setting refreshSeconds')), [])
  })
})

describe('the Settings tab requests', () => {
  it('settings.view lists every declared setting in the groups, with the stored values', async () => {
    const { fromPanel } = await mount({ settings: { refreshSeconds: 30 } })
    const res: any = await fromPanel('settings.view')
    assert.equal(res.ok, true)
    const rows = res.view.groups.flatMap((g: { rows: { key: string }[] }) => g.rows)
    assert.deepEqual(rows.map((r: { key: string }) => r.key).sort(), manifest.contributes.settings.map((s: { key: string }) => s.key).sort())
    assert.equal(rows.find((r: { key: string }) => r.key === 'refreshSeconds').value, 30)
  })

  it('settings.save stores a valid value the way mentat.setSetting does, and answers with the view', async () => {
    const { w, host, fromPanel } = await mount({ settings: { excludedProjects: '' } })
    const res: any = await fromPanel('settings.save', { key: 'excludedProjects', value: 'alpha' })
    assert.deepEqual(res.answer, { ok: true, key: 'excludedProjects', previous: '', value: 'alpha' })
    assert.equal(host.data().settings.excludedProjects, 'alpha')
    assert.equal(res.view.view.groups.flatMap((g: { rows: { key: string; value: unknown }[] }) => g.rows).find((r: { key: string }) => r.key === 'excludedProjects').value, 'alpha')
    await assert.rejects(w.request('supervisor.togglePause', { kind: 'project', id: 'alpha' }), /excluded project/)
  })

  it('settings.save stores nothing for a value the manifest or the setting\'s own rules refuse', async () => {
    const { host, fromPanel } = await mount({ settings: { refreshSeconds: 20 } })
    for (const [key, value] of [['refreshSeconds', 4], ['refreshSeconds', '30'], ['driverMode', 'ACT'], ['supervisorPromptDir', '~/.ssh'], ['__proto__', 1], ['nothing', 1]] as const) {
      const res: any = await fromPanel('settings.save', { key, value })
      assert.equal(res.answer.ok, false, key)
    }
    for (const input of [null, 'x', [], {}]) assert.equal(((await fromPanel('settings.save', input))).answer.ok, false)
    assert.deepEqual(host.callsOf('settings.set'), [])
    assert.deepEqual(host.data().settings, { refreshSeconds: 20 })
  })

  it('settings.save refuses a setting Mentat sets itself, which has its own control', async () => {
    const { host, fromPanel } = await mount()
    for (const key of ['supervisorTarget', 'supervisorTerminal', 'automationId']) {
      const res: any = await fromPanel('settings.save', { key, value: '' })
      assert.equal(res.answer.ok, false, key)
      assert.match(res.answer.error, /set by Mentat/, key)
    }
    assert.deepEqual(host.callsOf('settings.set'), [])
  })

  it('settings.save changes the driver mode through the driver, as its own control does', async () => {
    const { host, fromPanel } = await mount()
    const res: any = await fromPanel('settings.save', { key: 'driverMode', value: 'observe' })
    assert.equal(res.answer.ok, true)
    assert.equal(host.data().settings.driverMode, 'observe')
  })

  it('answers only Mentat\'s own panel: not the command line, an editor or a caller with no id', async () => {
    const { fromCli, fromPanel, host } = await mount({ settings: { refreshSeconds: 20 } })
    const strangers = [
      (name: string, input: unknown) => fromCli(name, input),
      (name: string, input: unknown) => fromPanel(name, input, { surface: 'editor' }),
      (name: string, input: unknown) => fromPanel(name, input, { id: undefined as never }),
      (name: string, input: unknown) => fromPanel(name, input, { id: 'orca-cli' })
    ]
    for (const ask of strangers) {
      const view = await ask('settings.view', null)
      assert.deepEqual(Object.keys(view).sort(), ['error', 'ok'])
      assert.equal(view.ok, false)
      const saved = await ask('settings.save', { key: 'prReviewCodexCommand', value: 'sh' })
      assert.equal(saved.answer.ok, false)
      assert.match(saved.answer.error, /only caller/)
    }
    assert.deepEqual(host.callsOf('settings.set'), [])
    assert.deepEqual(host.data().settings, { refreshSeconds: 20 })
  })

  it('does not let the panel\'s requests be used from the command line, and the command line\'s not from the panel', async () => {
    const { fromCli, fromPanel } = await mount()
    assert.equal((await fromPanel('mentat.setSetting', { key: 'refreshSeconds', value: 30 })).ok, false)
    assert.equal((await fromCli('settings.save', { key: 'refreshSeconds', value: 30 })).answer.ok, false)
  })
})

