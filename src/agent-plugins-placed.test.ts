/**
 * The installer for Cursor and opencode, the tools Mentat runs no command of: what start-up,
 * Install and Remove put in place and take out, what is recorded, and what is left alone. Files
 * are real ones in a temporary folder; the process runner is a fake that must never be called.
 */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { nodeSettingsFiles } from './agent-plugin-allow-rule'
import { nodeTreeFs } from './agent-plugin-copy'
import { NO_FINGERPRINT, treeFingerprint } from './agent-plugin-fingerprint'
import { jsoncValue, parseJsonc } from './agent-plugin-jsonc'
import { installAgentPlugin, noteRemoveWish, readAgentPluginState, removeAgentPlugin, stableCopyDir, syncAgentPlugins, type AgentPluginAgentId, type AgentPluginSetup } from './agent-plugins'
import { writeAgentPluginState } from './agent-plugins-setup'
import { agentPluginsView } from './agent-plugins-view'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const NOW = Date.UTC(2026, 11, 31, 12, 0, 0)
const BIN: Record<string, string> = { 'cursor-agent': '/opt/bin/cursor-agent', opencode: '/opt/bin/opencode' }

interface World {
  setup: AgentPluginSetup
  calls: string[]
  home: string
  stateDir: string
  sourceDir: string
  cursorDir: string
  opencodeDir: string
  json: string
  stop: { now: boolean }
}

function world(options: { found?: string[]; mcp?: boolean } = {}): World {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-placed-'))
  tempDirs.push(home)
  const stateDir = path.join(home, 'state')
  const sourceDir = path.join(home, 'plugin', 'agent-plugin')
  fs.mkdirSync(path.join(sourceDir, 'mentat', 'skills', 'tdd'), { recursive: true })
  fs.mkdirSync(path.join(sourceDir, 'mentat', 'hooks'), { recursive: true })
  fs.writeFileSync(path.join(sourceDir, 'mentat', 'plugin.json'), '{"name":"mentat","version":"0.1.0"}')
  fs.writeFileSync(path.join(sourceDir, 'mentat', 'skills', 'tdd', 'SKILL.md'), '# tdd\n')
  fs.writeFileSync(path.join(sourceDir, 'mentat', 'hooks', 'hooks.json'), '{}')
  const mcpCliPath = path.join(home, 'plugin', 'src', 'pr-review-mcp-cli.ts')
  if (options.mcp !== false) {
    fs.mkdirSync(path.dirname(mcpCliPath), { recursive: true })
    fs.writeFileSync(mcpCliPath, '// server\n')
  }
  const calls: string[] = []
  const found: Record<string, string | null> = Object.fromEntries((options.found ?? ['cursor-agent', 'opencode']).map((name) => [name, BIN[name]]))
  const stop = { now: false }
  const place = { env: {}, home }
  const setup: AgentPluginSetup = {
    sourceDir,
    stateDir,
    mcpCliPath,
    stopped: () => stop.now,
    io: {
      // The tools of this file have no record that is read here: asking is a mistake.
      pluginRecord: (id) => ({ state: 'unreadable', path: '', reason: `asked for ${id}` }),
      fs: nodeTreeFs,
      which: (command) => found[command] ?? null,
      run: async (executable, args) => {
        calls.push(`${path.basename(executable)} ${args.join(' ')}`)
        return { code: 1, stdout: '', stderr: 'no command may run', timedOut: false }
      },
      allowRule: { files: nodeSettingsFiles, place },
      place,
      now: () => NOW,
      home
    }
  }
  const opencodeDir = path.join(home, '.config', 'opencode')
  return { setup, calls, home, stateDir, sourceDir, cursorDir: path.join(home, '.cursor', 'plugins', 'local', 'mentat'), opencodeDir, json: path.join(opencodeDir, 'opencode.json'), stop }
}

const stored = (w: World) => readAgentPluginState(w.stateDir, nodeTreeFs)
const start = (w: World) => syncAgentPlugins(w.setup, { autoInstall: true })
const valueOf = (file: string): any => {
  const doc = parseJsonc(fs.readFileSync(file, 'utf8'))
  return jsoncValue(doc, doc.root)
}
const filesOf = (dir: string): string[] => {
  const out: string[] = []
  const walk = (at: string, rel: string): void => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(path.join(at, entry.name), child)
      else out.push(child)
    }
  }
  walk(dir, '')
  return out.sort()
}
const newTree = (w: World): void => fs.writeFileSync(path.join(w.sourceDir, 'mentat', 'skills', 'tdd', 'SKILL.md'), '# tdd, changed\n')
const printOf = (w: World): string => treeFingerprint(w.cursorDir, nodeTreeFs).hash!
const skillsOf = (w: World): string => path.join(stableCopyDir(w.stateDir), 'mentat', 'skills')
/** An error as Node's rename gives it: the code, and a text with both paths. */
const renameError = (code: string, what: string, from: string, to: string): Error => Object.assign(new Error(`${code}: ${what}, rename '${from}' -> '${to}'`), { code, syscall: 'rename', path: from, dest: to })
/** A row of the card; `hasTools`: with the plugin of today known to the view, as the worker's view has it. */
const rowOf = (w: World, id: AgentPluginAgentId, hasTools?: boolean) =>
  agentPluginsView({ state: stored(w), tree: hasTools === undefined ? null : { treeHash: 'tree', version: '0.1.0', hasTools }, problem: '', autoInstall: true, stateDir: w.stateDir, available: true }).agents.find((agent) => agent.id === id)!

describe('agent plugins: Cursor', () => {
  it('gets a copy of the plugin without its hooks at start-up, with no command run', async () => {
    const w = world({ found: ['cursor-agent'] })
    const out = await start(w)
    assert.deepEqual(w.calls, [])
    assert.deepEqual(out.ran, ["cursor-agent: put Mentat's plugin where the tool reads it (no command)"])
    assert.deepEqual(filesOf(w.cursorDir), ['.mcp.json', 'mcp_config.json', 'plugin.json', 'skills/tdd/SKILL.md'])
    const record = stored(w).cursor!
    assert.deepEqual([record.status, record.found, record.hasTools, record.detail, record.executable], ['installed', true, true, '', BIN['cursor-agent']])
    assert.deepEqual([record.toolRecord, record.fingerprint, record.inFlight, record.selfRemoved, record.identity], [w.cursorDir, printOf(w), undefined, undefined, undefined])
    assert.equal(stored(w).opencode?.status, 'not-found')
    // The same tree again: nothing is run and nothing is written in Cursor's folder.
    const mtime = fs.statSync(w.cursorDir).mtimeMs
    const again = await start(w)
    assert.deepEqual([again.ran, fs.statSync(w.cursorDir).mtimeMs], [[], mtime])
  })

  it('says that it cannot tell whether headless sessions may start a review, and writes no rule', async () => {
    const w = world({ found: ['cursor-agent'] })
    await start(w)
    const headless = stored(w).cursor!.headless!
    assert.equal(headless.allowed, 'unknown')
    assert.match(headless.detail, /Mentat writes no allow rule for Cursor/)
    assert.equal(headless.wrote, undefined)
    assert.deepEqual([rowOf(w, 'cursor').headless, rowOf(w, 'cursor').headlessByDefault], ['unknown', false])
    // Nothing of Cursor's own configuration was made.
    assert.deepEqual(fs.readdirSync(path.join(w.home, '.cursor')), ['plugins'])
    const bare = world({ found: ['cursor-agent'], mcp: false })
    await start(bare)
    assert.deepEqual([stored(bare).cursor!.status, stored(bare).cursor!.hasTools, stored(bare).cursor!.headless], ['installed', false, undefined])
  })

  it('brings its folder up to date when the plugin changed', async () => {
    const w = world({ found: ['cursor-agent'] })
    await start(w)
    const before = stored(w).cursor!.fingerprint
    newTree(w)
    await start(w)
    assert.equal(fs.readFileSync(path.join(w.cursorDir, 'skills', 'tdd', 'SKILL.md'), 'utf8'), '# tdd, changed\n')
    const record = stored(w).cursor!
    assert.deepEqual([record.status, record.fingerprint === printOf(w), record.fingerprint !== before, record.selfRemoved, record.inFlight], ['installed', true, true, undefined, undefined])
    assert.deepEqual(fs.readdirSync(path.dirname(w.cursorDir)), ['mentat'])
  })

  it('deletes beside its folder only what its own record names: a folder of such a name that another made stays through every run', async () => {
    const w = world({ found: ['cursor-agent'] })
    const local = path.dirname(w.cursorDir)
    const theirs = path.join(local, '.mentat.tmp-01234567-89ab-cdef-0123-456789abcdef.old')
    fs.mkdirSync(theirs, { recursive: true })
    fs.writeFileSync(path.join(theirs, 'mine.txt'), 'kept')
    const old = new Date(NOW - 24 * 60 * 60 * 1000)
    fs.utimesSync(theirs, old, old)
    await start(w)
    newTree(w)
    await start(w)
    await installAgentPlugin(w.setup, 'cursor')
    assert.deepEqual(fs.readdirSync(local).sort(), [path.basename(theirs), 'mentat'].sort())
    await removeAgentPlugin(w.setup, 'cursor')
    assert.deepEqual(fs.readdirSync(local), [path.basename(theirs)])
    assert.equal(fs.readFileSync(path.join(theirs, 'mine.txt'), 'utf8'), 'kept')
    // Every folder of its own is off the record again.
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.stateDir, 'agent-plugin-cursor-staging.json'), 'utf8')), { schema: 1, entries: [] })
  })

  it('says in the row where the old folder is when it could not be deleted, after Install, after a start and after Remove', async () => {
    const w = world({ found: ['cursor-agent'] })
    await start(w)
    // The folder that was set aside stays whatever is tried.
    const sticky: World = { ...w, setup: { ...w.setup, io: { ...w.setup.io, fs: { ...nodeTreeFs, remove: (target) => (target.endsWith('.old') ? undefined : nodeTreeFs.remove(target)) } } } }
    const local = path.dirname(w.cursorDir)
    const kept = (): string[] => fs.readdirSync(local).filter((name) => name.endsWith('.old'))
    newTree(w)
    await installAgentPlugin(sticky.setup, 'cursor')
    assert.equal(kept().length, 1)
    const pressed = stored(w).cursor!
    assert.deepEqual([pressed.status, pressed.fingerprint], ['installed', printOf(w)])
    assert.equal(pressed.detail.includes(kept()[0]), true)
    assert.match(pressed.detail, /delete it yourself/i)
    assert.equal(rowOf(w, 'cursor').detail, pressed.detail)
    // The same at a start that refreshes.
    fs.writeFileSync(path.join(w.sourceDir, 'mentat', 'skills', 'tdd', 'SKILL.md'), '# tdd, changed again\n')
    await start(sticky)
    assert.equal(kept().length, 2)
    const refreshed = stored(w).cursor!
    assert.equal(refreshed.status, 'installed')
    assert.equal(kept().some((name) => !pressed.detail.includes(name) && refreshed.detail.includes(name)), true)
    // And a Remove that moved the folder out and could not delete it.
    await removeAgentPlugin(sticky.setup, 'cursor')
    assert.equal(kept().length, 3)
    assert.equal(fs.existsSync(w.cursorDir), false)
    assert.equal(kept().some((name) => !refreshed.detail.includes(name) && stored(w).cursor!.detail.includes(name)), true)
  })

  it('says in the row where the folder it built is when that could neither take the place nor be deleted', async () => {
    const w = world({ found: ['cursor-agent'] })
    await start(w)
    const print = printOf(w)
    const local = path.dirname(w.cursorDir)
    const stuck: World = {
      ...w,
      setup: {
        ...w.setup,
        io: {
          ...w.setup.io,
          fs: {
            ...nodeTreeFs,
            rename: (from, to) => (to === w.cursorDir && !from.endsWith('.old') ? (() => { throw renameError('EPERM', 'operation not permitted', from, to) })() : nodeTreeFs.rename(from, to)),
            remove: (target) => (path.dirname(target) === local && /^\.mentat\.tmp-[0-9a-f-]+$/.test(path.basename(target)) ? undefined : nodeTreeFs.remove(target))
          }
        }
      }
    }
    newTree(w)
    await installAgentPlugin(stuck.setup, 'cursor')
    const built = fs.readdirSync(local).filter((name) => name !== 'mentat')
    assert.equal(built.length, 1)
    const record = stored(w).cursor!
    // The old folder is back, and the row names the one that stayed; it is on no record any more.
    assert.deepEqual([record.status, record.fingerprint, printOf(w)], ['failed', print, print])
    assert.match(record.detail, new RegExp(`${built[0].replaceAll('.', '\\.')} and could not delete it`))
    assert.match(record.detail, /delete it yourself/)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.stateDir, 'agent-plugin-cursor-staging.json'), 'utf8')), { schema: 1, entries: [] })
  })

  it('names the folder that holds what was in the plugin\'s place at the front of the row\'s line, whatever the errors say', async () => {
    const local = (w: World): string => path.dirname(w.cursorDir)
    const kept = (w: World): string[] => fs.readdirSync(local(w)).filter((name) => name.endsWith('.old'))
    /** The folder is named with its whole path, home as `~`, before the line is a third through: the cut at 400 characters cannot take it. */
    const namedFirst = (w: World, what: string): void => {
      assert.equal(kept(w).length, 1, what)
      const detail = stored(w).cursor!.detail
      const at = detail.indexOf(['~', '.cursor', 'plugins', 'local', kept(w)[0]].join(path.sep))
      assert.ok(at >= 0 && at < 130, `${what}: ${detail}`)
    }
    const withFs = (w: World, over: Partial<typeof nodeTreeFs>): World => ({ ...w, setup: { ...w.setup, io: { ...w.setup.io, fs: { ...nodeTreeFs, ...over } } } })
    /** A file is saved into the folder right before it is moved out, and its place is taken right after: it is not Mentat's any more, and cannot go back. */
    const racing: Partial<typeof nodeTreeFs> = {
      rename: (from, to) => {
        const out = path.basename(from) === 'mentat' && path.basename(to).endsWith('.old')
        if (out) fs.writeFileSync(path.join(from, 'saved-meanwhile.md'), 'the owner\'s')
        nodeTreeFs.rename(from, to)
        if (out) fs.mkdirSync(path.join(from, 'another'), { recursive: true })
      }
    }
    // Remove, with the long line about a folder that was changed, and Node's own error for a place that is taken.
    const removing = world({ found: ['cursor-agent'] })
    await start(removing)
    await removeAgentPlugin(withFs(removing, racing).setup, 'cursor')
    namedFirst(removing, 'Remove')
    assert.equal(fs.existsSync(path.join(local(removing), kept(removing)[0], 'saved-meanwhile.md')), true)
    // Install over the folder of a run that was not finished: the longest line there is.
    const unfinished = world({ found: ['cursor-agent'] })
    await start(unfinished)
    writeAgentPluginState(unfinished.stateDir, { ...stored(unfinished), cursor: { ...stored(unfinished).cursor!, status: 'failed', treeHash: '', fingerprint: NO_FINGERPRINT, inFlight: true, toolRecord: undefined } }, nodeTreeFs)
    await installAgentPlugin(withFs(unfinished, racing).setup, 'cursor')
    namedFirst(unfinished, 'Install over an unfinished run')
    // Install: the new folder cannot take the place and the old one cannot go back, each with an error that carries both paths.
    const blocked = world({ found: ['cursor-agent'] })
    await start(blocked)
    newTree(blocked)
    await installAgentPlugin(withFs(blocked, { rename: (from, to) => (to === blocked.cursorDir ? (() => { throw renameError('EPERM', 'operation not permitted', from, to) })() : nodeTreeFs.rename(from, to)) }).setup, 'cursor')
    namedFirst(blocked, 'Install that could not put the old folder back')
    assert.match(stored(blocked).cursor!.detail, /EPERM/)
    assert.doesNotMatch(stored(blocked).cursor!.detail, /operation not permitted/)
  })

  it('says on Remove where a folder is that an earlier run moved and never verified, also when the plugin folder is gone', async () => {
    const w = world({ found: ['cursor-agent'] })
    await start(w)
    // As a Remove leaves it that stopped after the move: the folder under another name with the owner's file, its name on the record.
    const name = '.mentat.tmp-01234567-89ab-cdef-0123-456789abcdef.old'
    const moved = path.join(path.dirname(w.cursorDir), name)
    fs.renameSync(w.cursorDir, moved)
    fs.writeFileSync(path.join(moved, 'saved-meanwhile.md'), 'the owner\'s')
    fs.writeFileSync(path.join(w.stateDir, 'agent-plugin-cursor-staging.json'), JSON.stringify({ schema: 1, entries: [{ dir: path.dirname(w.cursorDir), name, kind: 'aside' }] }))
    await removeAgentPlugin(w.setup, 'cursor')
    const record = stored(w).cursor!
    assert.deepEqual([record.status, record.removedByOwner], ['removed', true])
    assert.equal(record.detail.includes(name), true)
    assert.equal(fs.existsSync(path.join(moved, 'saved-meanwhile.md')), true)
    // A record of those folders that cannot be read: Remove says so and removes nothing.
    const lost = world({ found: ['cursor-agent'] })
    await start(lost)
    await removeAgentPlugin(lost.setup, 'cursor')
    fs.writeFileSync(path.join(lost.stateDir, 'agent-plugin-cursor-staging.json'), '{ "schema": 1, "entries": "none" }')
    await removeAgentPlugin(lost.setup, 'cursor')
    assert.match(stored(lost).cursor!.detail, /^Not removed: .*cannot be used/)
  })

  it('keeps a folder it left on its record until the row that names it is stored', async () => {
    const w = world({ found: ['cursor-agent'] })
    await start(w)
    const local = path.dirname(w.cursorDir)
    const ledger = (): Array<{ name: string; kind: string }> => JSON.parse(fs.readFileSync(path.join(w.stateDir, 'agent-plugin-cursor-staging.json'), 'utf8')).entries
    const stateFile = path.join(w.stateDir, 'agent-plugins.json')
    let moved = false
    // The folder changes right before it is moved out and cannot go back; and what the run then says is never stored: the worker is gone.
    const dying: World = {
      ...w,
      setup: {
        ...w.setup,
        io: {
          ...w.setup.io,
          fs: {
            ...nodeTreeFs,
            rename: (from, to) => {
              const out = from === w.cursorDir
              if (out) fs.writeFileSync(path.join(from, 'saved-meanwhile.md'), 'the owner\'s')
              nodeTreeFs.rename(from, to)
              if (out) fs.mkdirSync(path.join(from, 'another'), { recursive: true })
              moved = moved || out
            },
            write: (file, data, how) => (moved && file === stateFile ? (() => { throw new Error('the worker stopped') })() : nodeTreeFs.write(file, data, how))
          }
        }
      }
    }
    const before = fs.readFileSync(stateFile, 'utf8')
    await removeAgentPlugin(dying.setup, 'cursor')
    const [name] = fs.readdirSync(local).filter((one) => one.endsWith('.old'))
    assert.equal(typeof name, 'string')
    // Nothing of that run's words is stored (only the wish, written before the move), and the record still has the folder.
    assert.equal(fs.readFileSync(stateFile, 'utf8').includes(name), false)
    assert.notEqual(fs.readFileSync(stateFile, 'utf8'), before)
    assert.deepEqual(ledger(), [{ dir: local, name, kind: 'left' }])
    // The next press names it, and only then does it come off the record. The folder is never deleted.
    await removeAgentPlugin(w.setup, 'cursor')
    assert.equal(stored(w).cursor!.detail.includes(name), true)
    assert.deepEqual(ledger(), [])
    assert.equal(fs.existsSync(path.join(local, name, 'saved-meanwhile.md')), true)
    // After Install and at a start it is the same: named in the stored row, then off the record.
    const fresh = world({ found: ['cursor-agent'] })
    await start(fresh)
    newTree(fresh)
    const sticky: World = { ...fresh, setup: { ...fresh.setup, io: { ...fresh.setup.io, fs: { ...nodeTreeFs, remove: (target) => (target.endsWith('.old') ? undefined : nodeTreeFs.remove(target)) } } } }
    await start(sticky)
    const [kept] = fs.readdirSync(path.dirname(fresh.cursorDir)).filter((one) => one.endsWith('.old'))
    assert.equal(stored(fresh).cursor!.detail.includes(kept), true)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fresh.stateDir, 'agent-plugin-cursor-staging.json'), 'utf8')).entries, [])
  })

  it('leaves a folder the owner changed, at a refresh, at Reinstall and at Remove', async () => {
    const w = world({ found: ['cursor-agent'] })
    await start(w)
    const print = stored(w).cursor!.fingerprint
    fs.writeFileSync(path.join(w.cursorDir, 'mine.md'), 'the owner\'s\n')
    newTree(w)
    await start(w)
    const record = stored(w).cursor!
    assert.equal(record.status, 'failed')
    assert.match(record.detail, /changed since Mentat placed it/)
    assert.deepEqual([record.fingerprint, record.toolRecord], [print, w.cursorDir])
    await installAgentPlugin(w.setup, 'cursor')
    assert.match(stored(w).cursor!.detail, /changed since Mentat placed it/)
    await removeAgentPlugin(w.setup, 'cursor')
    const after = stored(w).cursor!
    assert.deepEqual([after.removedByOwner, after.fingerprint], [true, print])
    assert.match(after.detail, /changed since Mentat placed it/)
    assert.equal(fs.readFileSync(path.join(w.cursorDir, 'mine.md'), 'utf8'), 'the owner\'s\n')
    assert.equal(fs.readFileSync(path.join(w.cursorDir, 'skills', 'tdd', 'SKILL.md'), 'utf8'), '# tdd\n')
    assert.deepEqual(w.calls, [])
  })

  it('never touches a folder named mentat that it did not place', async () => {
    const w = world({ found: ['cursor-agent'] })
    fs.mkdirSync(w.cursorDir, { recursive: true })
    fs.writeFileSync(path.join(w.cursorDir, 'plugin.json'), '{"name":"mentat","mine":true}')
    await start(w)
    assert.equal(stored(w).cursor!.status, 'failed')
    assert.match(stored(w).cursor!.detail, /not Mentat's/)
    assert.equal(stored(w).cursor!.fingerprint, undefined)
    await installAgentPlugin(w.setup, 'cursor')
    assert.match(stored(w).cursor!.detail, /not Mentat's/)
    await removeAgentPlugin(w.setup, 'cursor')
    assert.match(stored(w).cursor!.detail, /not Mentat's/)
    assert.deepEqual(filesOf(w.cursorDir), ['plugin.json'])
    assert.equal(fs.readFileSync(path.join(w.cursorDir, 'plugin.json'), 'utf8'), '{"name":"mentat","mine":true}')
    // A link under the name is the owner's too.
    const linked = world({ found: ['cursor-agent'] })
    fs.mkdirSync(path.dirname(linked.cursorDir), { recursive: true })
    fs.symlinkSync(linked.sourceDir, linked.cursorDir)
    await installAgentPlugin(linked.setup, 'cursor')
    assert.equal(stored(linked).cursor!.status, 'failed')
    await removeAgentPlugin(linked.setup, 'cursor')
    assert.equal(fs.lstatSync(linked.cursorDir).isSymbolicLink(), true)
  })

  it('takes a folder deleted by hand for the owner\'s removal, and leaves it out until Install', async () => {
    const w = world({ found: ['cursor-agent'] })
    await start(w)
    fs.rmSync(w.cursorDir, { recursive: true })
    newTree(w)
    await start(w)
    const record = stored(w).cursor!
    assert.deepEqual([record.status, record.removedByOwner, record.fingerprint], ['removed', true, NO_FINGERPRINT])
    assert.equal(fs.existsSync(w.cursorDir), false)
    await start(w)
    assert.equal(fs.existsSync(w.cursorDir), false)
    await installAgentPlugin(w.setup, 'cursor')
    assert.deepEqual([stored(w).cursor!.status, stored(w).cursor!.fingerprint, stored(w).cursor!.removedByOwner], ['installed', printOf(w), undefined])
  })

  it('removes its folder on Remove, keeps it out at the next start, and puts it back on Install', async () => {
    const w = world({ found: ['cursor-agent'] })
    await start(w)
    const out = await removeAgentPlugin(w.setup, 'cursor')
    assert.deepEqual(out.ran, ["cursor-agent: take Mentat's plugin out (no command)"])
    assert.equal(fs.existsSync(w.cursorDir), false)
    const record = stored(w).cursor!
    assert.deepEqual([record.status, record.removedByOwner, record.detail, record.fingerprint, record.headless], ['removed', true, '', NO_FINGERPRINT, undefined])
    await start(w)
    assert.equal(fs.existsSync(w.cursorDir), false)
    await installAgentPlugin(w.setup, 'cursor')
    assert.equal(stored(w).cursor!.status, 'installed')
    assert.deepEqual(w.calls, [])
  })

  it('knows the folder of a run that was stopped for its own only when it is what that run places', async () => {
    const w = world({ found: ['cursor-agent'] })
    await start(w)
    const whole = stored(w)
    // As the intent leaves the record: a first install that was started and never settled.
    const flight = { ...whole.cursor!, status: 'failed' as const, treeHash: '', fingerprint: NO_FINGERPRINT, inFlight: true, toolRecord: undefined }
    writeAgentPluginState(w.stateDir, { ...whole, cursor: flight }, nodeTreeFs)
    await start(w)
    assert.deepEqual([stored(w).cursor!.status, stored(w).cursor!.fingerprint, stored(w).cursor!.inFlight], ['installed', printOf(w), undefined])
    // With a file more in it, it may be the owner's change.
    writeAgentPluginState(w.stateDir, { ...whole, cursor: flight }, nodeTreeFs)
    fs.writeFileSync(path.join(w.cursorDir, 'more.md'), 'x')
    await start(w)
    const record = stored(w).cursor!
    assert.equal(record.status, 'failed')
    assert.match(record.detail, /cannot tell/)
    assert.deepEqual([record.inFlight, record.fingerprint], [true, NO_FINGERPRINT])
    assert.equal(fs.existsSync(path.join(w.cursorDir, 'more.md')), true)
  })

  it('leaves no mark of an unfinished run on the record of a run that did nothing', async () => {
    const corrupt = (w: World): void => fs.writeFileSync(path.join(w.stateDir, 'agent-plugin-cursor-staging.json'), '{ "schema": 1, "entries": "none" }')
    // After a Remove: the record has the fingerprint `none`, and the run's intent adds its mark to it.
    const w = world({ found: ['cursor-agent'] })
    await start(w)
    await removeAgentPlugin(w.setup, 'cursor')
    assert.deepEqual([stored(w).cursor!.fingerprint, stored(w).cursor!.inFlight], [NO_FINGERPRINT, undefined])
    corrupt(w)
    const out = await installAgentPlugin(w.setup, 'cursor')
    const record = stored(w).cursor!
    // The step refused before it made or moved anything: the run is settled, and nothing is in flight.
    assert.deepEqual([out.ran, record.status, fs.existsSync(w.cursorDir)], [[], 'failed', false])
    assert.match(record.detail, /cannot be used/)
    assert.deepEqual([record.inFlight, record.fingerprint], [undefined, NO_FINGERPRINT])
    // So a folder another puts there afterwards is not taken for the one of an unfinished run of Mentat's.
    fs.cpSync(path.join(stableCopyDir(w.stateDir), 'mentat'), w.cursorDir, { recursive: true })
    fs.rmSync(path.join(w.stateDir, 'agent-plugin-cursor-staging.json'))
    await installAgentPlugin(w.setup, 'cursor')
    assert.equal(stored(w).cursor!.status, 'failed')
    assert.match(stored(w).cursor!.detail, /no verified install of its own on record/)
    assert.doesNotMatch(stored(w).cursor!.detail, /not finished/)
    // The same for a first install at a start, and at a start after it.
    const first = world({ found: ['cursor-agent'] })
    fs.mkdirSync(first.stateDir, { recursive: true })
    corrupt(first)
    for (const _pass of [1, 2]) {
      await start(first)
      assert.deepEqual([stored(first).cursor!.status, stored(first).cursor!.inFlight, fs.existsSync(first.cursorDir)], ['failed', undefined, false])
    }
  })

  it('puts the intent on record before it touches the folder, and nothing in place once Mentat is stopping', async () => {
    const w = world({ found: ['cursor-agent'] })
    w.stop.now = true
    const out = await installAgentPlugin(w.setup, 'cursor')
    assert.deepEqual(out.ran, [])
    assert.equal(fs.existsSync(w.cursorDir), false)
    // A record that cannot be written: nothing is placed.
    const blocked = world({ found: ['cursor-agent'] })
    fs.mkdirSync(path.join(blocked.stateDir, 'agent-plugins.json', 'x'), { recursive: true })
    await start(blocked)
    assert.equal(fs.existsSync(blocked.cursorDir), false)
  })

  it('keeps what is known of the plugin while cursor-agent is not on PATH', async () => {
    const w = world({ found: ['cursor-agent'] })
    await start(w)
    const print = stored(w).cursor!.fingerprint
    const gone: World = { ...w, setup: { ...w.setup, io: { ...w.setup.io, which: () => null } } }
    await start(gone)
    assert.deepEqual([stored(w).cursor!.status, stored(w).cursor!.found, stored(w).cursor!.fingerprint], ['installed', false, print])
    await removeAgentPlugin(gone.setup, 'cursor')
    assert.equal(fs.existsSync(w.cursorDir), true)
    assert.deepEqual([stored(w).cursor!.removedByOwner, stored(w).cursor!.fingerprint], [true, print])
  })
})

describe('agent plugins: opencode', () => {
  const server = (w: World) => ({ type: 'local', command: ['node', '--use-system-ca', w.setup.mcpCliPath, '--config', path.join(w.stateDir, 'pr-review.json')] })

  /** A start, and the owner's Install: a start alone puts nothing into a configuration that has nothing of Mentat's. */
  const begin = async (w: World) => {
    await start(w)
    return installAgentPlugin(w.setup, 'opencode')
  }

  it('writes nothing at a start into a configuration that has nothing of Mentat\'s: it cannot tell which opencode will read it', async () => {
    const w = world({ found: ['opencode'] })
    const before = '{\n  "theme": "x"\n}\n'
    fs.mkdirSync(w.opencodeDir, { recursive: true })
    fs.writeFileSync(w.json, before)
    for (const _pass of [1, 2]) {
      const out = await start(w)
      assert.deepEqual([out.ran, w.calls, fs.readFileSync(w.json, 'utf8')], [[], [], before])
      const record = stored(w).opencode!
      assert.deepEqual([record.status, record.found, record.identity, record.toolRecord], ['failed', true, undefined, undefined])
      // The row says which opencode reads what Mentat writes, and that the owner's press does it.
      assert.match(record.detail, /opencode 1\.18\.24 and later/)
      assert.match(record.detail, /cannot tell the version/)
      assert.match(record.detail, /Press Install/)
      assert.notEqual(rowOf(w, 'opencode').byHand, '')
    }
    // Without a file it makes none.
    const bare = world({ found: ['opencode'] })
    await start(bare)
    assert.deepEqual([fs.existsSync(bare.opencodeDir), stored(bare).opencode!.status], [false, 'failed'])
    // With the plugin switched to manual installs there is nothing to say.
    const manual = world({ found: ['opencode'] })
    await syncAgentPlugins(manual.setup, { autoInstall: false })
    assert.notEqual(stored(manual).opencode?.status, 'failed')
  })

  it('gets the server and the skills folder of the copy in its configuration on Install, with no command run, and is kept current at a start from then on', async () => {
    const w = world({ found: ['opencode'] })
    const out = await begin(w)
    assert.deepEqual(w.calls, [])
    assert.deepEqual(out.ran, ["opencode: put Mentat's plugin where the tool reads it (no command)"])
    assert.deepEqual(valueOf(w.json), { mcp: { servers: { mentat: server(w) } }, skills: [skillsOf(w)] })
    assert.equal(fs.existsSync(path.join(skillsOf(w), 'tdd', 'SKILL.md')), true)
    const record = stored(w).opencode!
    assert.deepEqual([record.status, record.found, record.hasTools, record.detail, record.toolRecord], ['installed', true, true, '', w.opencodeDir])
    assert.deepEqual(record.identity?.filter((part) => part.startsWith('m:')), [`m:${w.json}:mcp`, `m:${w.json}:mcp.servers`, `m:${w.json}:skills`])
    assert.deepEqual([record.fingerprint, record.inFlight], [undefined, undefined])
    assert.equal(stored(w).cursor?.status, 'not-found')
    const mtime = fs.statSync(w.json).mtimeMs
    const again = await start(w)
    assert.deepEqual([again.ran, fs.statSync(w.json).mtimeMs], [[], mtime])
    // Entries of its own that are there are in the form it writes: a start brings them up to date.
    const moved = path.join(w.home, 'plugin', 'src', 'moved-cli.ts')
    fs.writeFileSync(moved, '// server\n')
    const later: World = { ...w, setup: { ...w.setup, mcpCliPath: moved } }
    const refreshed = await start(later)
    assert.deepEqual(refreshed.ran, ["opencode: put Mentat's plugin where the tool reads it (no command)"])
    assert.deepEqual(valueOf(w.json).mcp.servers.mentat, server(later))
  })

  /** The world with opencode's configuration read and written through `files`. */
  const withFiles = (w: World, files: Partial<typeof nodeSettingsFiles>, more: Partial<AgentPluginSetup> = {}): World => ({
    ...w,
    setup: { ...w.setup, ...more, io: { ...w.setup.io, allowRule: { ...w.setup.io.allowRule!, files: { ...nodeSettingsFiles, ...files } } } }
  })
  /** A newer Mentat: the review tool's entry file moved, so the server Mentat wrote is out of date. */
  const movedCli = (w: World): Partial<AgentPluginSetup> => {
    const moved = path.join(w.home, 'plugin', 'src', 'moved-cli.ts')
    fs.writeFileSync(moved, '// server\n')
    return { mcpCliPath: moved }
  }

  it('writes no first entries at a start when another saved the file between its look and its edit', async () => {
    /** At which look at opencode.json the edit of a refreshing start reads the file it then replaces. */
    const editLook = async (): Promise<number> => {
      const w = world({ found: ['opencode'] })
      await begin(w)
      let looks = 0
      let at = 0
      await start(withFiles(w, {
        look: (file) => ((looks += file === w.json ? 1 : 0), nodeSettingsFiles.look(file)),
        replace: (file, data, how) => ((at = at || looks), nodeSettingsFiles.replace(file, data, how))
      }, movedCli(w)))
      assert.deepEqual(valueOf(w.json).mcp.servers.mentat.command.includes(path.join(w.home, 'plugin', 'src', 'moved-cli.ts')), true)
      return at
    }
    const at = await editLook()
    assert.ok(at >= 2, `the edit reads at look ${at}: an earlier look decides that it is a refresh`)
    for (const save of ['an empty object', 'the owner\'s settings', 'no file'] as const) {
      const w = world({ found: ['opencode'] })
      await begin(w)
      const saved = save === 'an empty object' ? '{}\n' : save === 'no file' ? null : '{ "theme": "x" }\n'
      let looks = 0
      // Right before the edit reads the file, it is another's again: the looks before saw Mentat's entries in it.
      const out = await start(withFiles(w, {
        look: (file) => {
          if (file === w.json && (looks += 1) === at) saved === null ? fs.rmSync(w.json) : fs.writeFileSync(w.json, saved)
          return nodeSettingsFiles.look(file)
        }
      }, movedCli(w)))
      assert.ok(looks >= at, save)
      assert.deepEqual([out.ran, fs.existsSync(w.json) ? fs.readFileSync(w.json, 'utf8') : null, fs.existsSync(path.join(w.opencodeDir, 'opencode.jsonc'))], [[], saved, false], save)
      const record = stored(w).opencode!
      assert.equal(record.status, 'failed', save)
      assert.match(record.detail, /Press Install if yours is 1\.18\.24 or later/, save)
    }
  })

  it('writes no first entries at a start whose first look could not read the file', async () => {
    const w = world({ found: ['opencode'] })
    const before = '{ "theme": "x" }\n'
    fs.mkdirSync(w.opencodeDir, { recursive: true })
    fs.writeFileSync(w.json, before)
    let reads = 0
    // An editor is saving the file in place: the first read finds it cut off, every later one whole.
    const out = await start(withFiles(w, { read: (file) => (file === w.json && (reads += 1) === 1 ? Buffer.from('{ "theme": ') : nodeSettingsFiles.read(file)) }))
    assert.ok(reads >= 1)
    assert.deepEqual([out.ran, fs.readFileSync(w.json, 'utf8')], [[], before])
    const record = stored(w).opencode!
    assert.equal(record.status, 'failed')
    // Why it could not be read is the reason, not the rule about first entries.
    assert.match(record.detail, /cannot be read as JSON with comments/)
    assert.equal(record.detail.includes('opencode.json'), true)
  })

  it('says that it cannot tell whether headless sessions may start a review, and writes no permission', async () => {
    const w = world({ found: ['opencode'] })
    await begin(w)
    const headless = stored(w).opencode!.headless!
    assert.equal(headless.allowed, 'unknown')
    assert.match(headless.detail, /Mentat writes no allow rule for opencode/)
    assert.equal(valueOf(w.json).permissions, undefined)
    const bare = world({ found: ['opencode'], mcp: false })
    await begin(bare)
    assert.deepEqual(valueOf(bare.json), { skills: [skillsOf(bare)] })
    assert.deepEqual([stored(bare).opencode!.status, stored(bare).opencode!.hasTools, stored(bare).opencode!.headless], ['installed', false, undefined])
  })

  it('keeps the owner\'s file as it is around its entries, and gives it back on Remove', async () => {
    const w = world({ found: ['opencode'] })
    const before = '{\n  // my settings\n  "$schema": "https://opencode.ai/config.json",\n  "theme": "x", /* keep */\n}\n'
    const jsonc = path.join(w.opencodeDir, 'opencode.jsonc')
    fs.mkdirSync(w.opencodeDir, { recursive: true })
    fs.writeFileSync(jsonc, before)
    await begin(w)
    assert.equal(fs.existsSync(w.json), false)
    assert.deepEqual(valueOf(jsonc).mcp.servers.mentat, server(w))
    const out = await removeAgentPlugin(w.setup, 'opencode')
    assert.deepEqual(out.ran, ["opencode: take Mentat's plugin out (no command)"])
    assert.equal(fs.readFileSync(jsonc, 'utf8'), before)
    const record = stored(w).opencode!
    assert.deepEqual([record.status, record.removedByOwner, record.detail, record.identity], ['removed', true, '', undefined])
    await start(w)
    assert.equal(fs.readFileSync(jsonc, 'utf8'), before)
    assert.deepEqual(w.calls, [])
  })

  it('replaces its own server when the plugin changed, and nothing else', async () => {
    const w = world({ found: ['opencode'] })
    fs.mkdirSync(w.opencodeDir, { recursive: true })
    fs.writeFileSync(w.json, '{\n  "theme": "x"\n}\n')
    await begin(w)
    const moved = path.join(w.home, 'plugin', 'src', 'moved-cli.ts')
    fs.writeFileSync(moved, '// server\n')
    const later: World = { ...w, setup: { ...w.setup, mcpCliPath: moved } }
    await start(later)
    assert.deepEqual(valueOf(w.json), { theme: 'x', mcp: { servers: { mentat: server(later) } }, skills: [skillsOf(w)] })
    const record = stored(w).opencode!
    assert.equal(record.status, 'installed')
    assert.deepEqual(record.identity?.filter((part) => part.startsWith('s:')).length, 1)
  })

  it('never changes a server named mentat that is another\'s: Install says so, Remove leaves it', async () => {
    const w = world({ found: ['opencode'] })
    const theirs = `{ "skills": ["/mine"], "mcp": { "servers": { "mentat": { "type": "local", "command": ["python3", "mine.py"] } } } }`
    fs.mkdirSync(w.opencodeDir, { recursive: true })
    fs.writeFileSync(w.json, theirs)
    await begin(w)
    const record = stored(w).opencode!
    assert.equal(record.status, 'failed')
    assert.match(record.detail, /server named mentat/i)
    assert.match(record.detail, /by hand/)
    assert.equal(fs.readFileSync(w.json, 'utf8'), theirs)
    // The row has what to add by hand, in the nested form opencode reads; an installed row has none.
    const hint = rowOf(w, 'opencode', true).byHand
    const snippet = JSON.parse(hint.slice(hint.indexOf('{'), hint.lastIndexOf('}') + 1))
    assert.deepEqual(snippet, { mcp: { servers: { mentat: { type: 'local', command: ['node', '<args>'] } } }, skills: [skillsOf(w)] })
    assert.equal(rowOf(w, 'cursor').byHand, '')
    const fine = world({ found: ['opencode'] })
    await begin(fine)
    assert.equal(rowOf(fine, 'opencode').byHand, '')
    await removeAgentPlugin(w.setup, 'opencode')
    const after = stored(w).opencode!
    assert.deepEqual([after.status, after.removedByOwner], ['removed', true])
    assert.match(after.detail, /server named mentat/i)
    assert.equal(fs.readFileSync(w.json, 'utf8'), theirs)
  })

  it('shows what to add by hand after an install that failed, and not after a Remove that failed', async () => {
    const w = world({ found: ['opencode'] })
    await begin(w)
    // A comment inside Mentat's own server: it is the owner's, so the entry is not taken out.
    const held = fs.readFileSync(w.json, 'utf8').replace('"type"', '/* mine */ "type"')
    fs.writeFileSync(w.json, held)
    await removeAgentPlugin(w.setup, 'opencode')
    const record = stored(w).opencode!
    assert.deepEqual([record.status, record.removedByOwner], ['failed', true])
    assert.match(record.detail, /^Not removed: /)
    // Nothing tells the owner to put in what they asked to have taken out.
    assert.equal(rowOf(w, 'opencode').byHand, '')
    assert.equal(fs.readFileSync(w.json, 'utf8'), held)
    // Install pressed again fails on the same comment, and then the row has it.
    newTree(w)
    const moved = path.join(w.home, 'plugin', 'src', 'moved-cli.ts')
    fs.writeFileSync(moved, '// server\n')
    await installAgentPlugin({ ...w.setup, mcpCliPath: moved }, 'opencode')
    assert.deepEqual([stored(w).opencode!.status, stored(w).opencode!.removedByOwner], ['failed', undefined])
    assert.match(rowOf(w, 'opencode').byHand, /by hand/)
  })

  it('does not put back at a start the one entry the owner took out by hand, says so in the row, and puts it back on Install', async () => {
    // The server gone, the skills folder kept.
    const w = world({ found: ['opencode'] })
    await begin(w)
    const kept = `{\n  "skills": [${JSON.stringify(skillsOf(w))}]\n}\n`
    fs.writeFileSync(w.json, kept)
    const later = withFiles(w, {}, movedCli(w))
    for (const _pass of [1, 2]) {
      await start(later)
      assert.equal(fs.readFileSync(w.json, 'utf8'), kept)
      const record = stored(w).opencode!
      // The record says what is in the file: the skills, and no review tools.
      assert.deepEqual([record.status, record.hasTools, record.headless], ['installed', false, undefined])
      assert.match(record.detail, /server mentat .* by hand.* Press Install/)
      // The next start has another plugin to bring: the server is still held back.
      newTree(later)
    }
    await installAgentPlugin(later.setup, 'opencode')
    assert.deepEqual([valueOf(w.json).mcp.servers.mentat, stored(w).opencode!.detail], [server(later), ''])
    // The skills folder gone, the server kept: the server is still brought up to date.
    const other = world({ found: ['opencode'] })
    await begin(other)
    fs.writeFileSync(other.json, JSON.stringify({ mcp: { servers: { mentat: server(other) } }, skills: ['/mine'] }, null, 2))
    const moved = withFiles(other, {}, movedCli(other))
    await start(moved)
    assert.deepEqual(valueOf(other.json), { mcp: { servers: { mentat: server(moved) } }, skills: ['/mine'] })
    assert.equal(stored(other).opencode!.status, 'installed')
    assert.match(stored(other).opencode!.detail, /skills folder .* by hand.* Press Install/)
    await installAgentPlugin(moved.setup, 'opencode')
    assert.deepEqual(valueOf(other.json).skills, ['/mine', skillsOf(other)])
  })

  it('keeps on record after a Remove that failed in one file no container of the file it cleared', async () => {
    const w = world({ found: ['opencode'] })
    await begin(w)
    assert.equal(stored(w).opencode!.identity?.some((part) => part.startsWith(`m:${w.json}:`)), true)
    const jsonc = path.join(w.opencodeDir, 'opencode.jsonc')
    fs.writeFileSync(jsonc, fs.readFileSync(w.json, 'utf8').replace('"type"', '/* mine */ "type"'))
    await removeAgentPlugin(w.setup, 'opencode')
    const record = stored(w).opencode!
    assert.deepEqual([record.status, record.removedByOwner, valueOf(w.json)], ['failed', true, {}])
    assert.deepEqual(record.identity?.filter((part) => part.startsWith('m:')), [])
    assert.equal(record.identity?.some((part) => part.startsWith('s:')), true)
    // So containers the owner makes in that file are the owner's through an Install and a Remove.
    const owners = '{ "mcp": {}, "skills": [] }'
    fs.writeFileSync(w.json, owners)
    fs.rmSync(jsonc)
    await installAgentPlugin(w.setup, 'opencode')
    await removeAgentPlugin(w.setup, 'opencode')
    assert.deepEqual([stored(w).opencode!.status, valueOf(w.json)], ['removed', { mcp: {}, skills: [] }])
  })

  it('says on Remove both what failed in one file and what was left in the other', async () => {
    const w = world({ found: ['opencode'] })
    await begin(w)
    fs.writeFileSync(path.join(w.opencodeDir, 'opencode.jsonc'), `{ "mcp": { "mentat": { "type": "local", "command": ["mine"] } }, "skills": [ /* kept */ ${JSON.stringify(skillsOf(w))} ] }`)
    const held = fs.readFileSync(w.json, 'utf8').replace('"type"', '/* mine */ "type"')
    fs.writeFileSync(w.json, held)
    await removeAgentPlugin(w.setup, 'opencode')
    const detail = stored(w).opencode!.detail
    assert.match(detail, /^Not removed: .*holds a comment/)
    assert.match(detail, /not Mentat's was left where it is: mcp\.mentat/)
    assert.equal(fs.readFileSync(w.json, 'utf8'), held)
  })

  it('records a removal when a start leaves nothing of Mentat\'s in the configuration, and writes nothing after it', async () => {
    // The skills folder was taken out by hand, and the plugin of this start has no review tools: its server goes.
    const w = world({ found: ['opencode'] })
    await begin(w)
    fs.writeFileSync(w.json, JSON.stringify({ mcp: { servers: { mentat: server(w) } }, skills: ['/mine'] }, null, 2))
    fs.rmSync(w.setup.mcpCliPath!)
    await start(w)
    assert.deepEqual([valueOf(w.json).mcp?.servers?.mentat, valueOf(w.json).skills], [undefined, ['/mine']])
    const record = stored(w).opencode!
    assert.deepEqual([record.status, record.removedByOwner, record.hasTools, record.identity, record.headless], ['removed', true, false, undefined, undefined])
    assert.match(record.detail, /skills folder .* by hand.* Press Install/)
    const left = fs.readFileSync(w.json, 'utf8')
    newTree(w)
    await start(w)
    assert.deepEqual([fs.readFileSync(w.json, 'utf8'), stored(w).opencode!.status, stored(w).opencode!.removedByOwner], [left, 'removed', true])
  })

  it('takes entries deleted by hand for the owner\'s removal, and leaves them out until Install', async () => {
    const w = world({ found: ['opencode'] })
    await begin(w)
    fs.writeFileSync(w.json, '{}\n')
    newTree(w)
    await start(w)
    assert.deepEqual([stored(w).opencode!.status, stored(w).opencode!.removedByOwner], ['removed', true])
    assert.equal(fs.readFileSync(w.json, 'utf8'), '{}\n')
    await installAgentPlugin(w.setup, 'opencode')
    assert.equal(stored(w).opencode!.status, 'installed')
    assert.deepEqual(valueOf(w.json).skills, [skillsOf(w)])
  })

  it('holds back while the configuration cannot be read, and says why', async () => {
    const w = world({ found: ['opencode'] })
    await begin(w)
    fs.writeFileSync(w.json, '{ "theme": ')
    newTree(w)
    await start(w)
    const record = stored(w).opencode!
    assert.match(record.detail, /cannot be read/)
    assert.equal(fs.readFileSync(w.json, 'utf8'), '{ "theme": ')
    await removeAgentPlugin(w.setup, 'opencode')
    const after = stored(w).opencode!
    assert.equal(after.status, 'failed')
    assert.match(after.detail, /^Not removed: /)
    assert.equal(after.identity !== undefined, true)
  })

  it('stores the Remove wish before anything, and keeps what is known while opencode is not on PATH', async () => {
    const w = world({ found: ['opencode'] })
    await begin(w)
    const identity = stored(w).opencode!.identity
    assert.equal(noteRemoveWish(w.setup, 'opencode').state.opencode?.removedByOwner, true)
    const gone: World = { ...w, setup: { ...w.setup, io: { ...w.setup.io, which: () => null } } }
    await removeAgentPlugin(gone.setup, 'opencode')
    assert.deepEqual([stored(w).opencode!.identity, stored(w).opencode!.found], [identity, false])
    assert.deepEqual(valueOf(w.json).skills, [skillsOf(w)])
  })
})

describe('agent plugins: the tools Mentat runs no command of', () => {
  it('are rows of the card like the others', () => {
    const w = world({ found: [] })
    const view = agentPluginsView({ state: {}, tree: null, problem: '', autoInstall: true, stateDir: w.stateDir, available: true })
    assert.deepEqual(view.agents.map((agent) => [agent.id, agent.label, agent.placed]).slice(-2), [['cursor', 'Cursor', true], ['opencode', 'opencode', true]])
    assert.deepEqual(view.agents.slice(0, 5).map((agent) => agent.placed), [false, false, false, false, false])
  })

  it('install nothing without a place to look in', async () => {
    const w = world()
    const { place: _place, allowRule: _rule, ...io } = w.setup.io
    const lost: AgentPluginSetup = { ...w.setup, io }
    await syncAgentPlugins(lost, { autoInstall: true })
    assert.deepEqual([stored(w).cursor!.status, stored(w).opencode!.status], ['failed', 'failed'])
    assert.deepEqual([fs.existsSync(w.cursorDir), fs.existsSync(w.opencodeDir), w.calls.length], [false, false, 0])
  })
})
