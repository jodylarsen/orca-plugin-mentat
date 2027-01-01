import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { mockHost, mountWorker } from 'orca/testing'
import { readApprovedRecord } from './prompt-approval'
import { ERROR_LOG_FILE } from './error-log'
import { defaultPaths, type SupervisorPaths } from './supervisor-state'
import { nodeGit, nodeHomeFs, type GitRunner, type SupervisorHomeIo } from './supervisor-home'
import { supervisorSettingsText } from './supervisor-home-settings'
import activate, { deactivate } from './worker'

const hasGit = spawnSync('git', ['--version']).status === 0
const tempDirs: string[] = []
const tempDir = (prefix = 'mentat-svhome-w-'): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const GOOD = 'Proposed. Check {cycle}, then write {completed_path}.'
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const realIo: SupervisorHomeIo = { git: nodeGit, fs: nodeHomeFs }
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull } }).trim()
const subjects = (dir: string): string[] => git(dir, 'log', '--reverse', '--format=%s').split('\n')

/** Paths under a fresh temp home with no legacy prompt folder, so the supervisor home is the default. */
function freshPaths(): SupervisorPaths {
  const home = tempDir()
  const paths = defaultPaths(home)
  fs.mkdirSync(paths.briefingsDir, { recursive: true })
  return paths
}

type Call = string[]
function makeCli(options: { repos?: Array<{ id: string; path: string }>; failRepo?: boolean; supervisor?: { state: string } } = {}) {
  const calls: Call[] = []
  const cli = async (args: string[]) => {
    calls.push(args)
    if (args[0] === 'repo') {
      if (options.failRepo) throw new Error('orca is not running')
      if (args[1] === 'list') return { repos: options.repos ?? [] }
      return { repo: { id: 'added' } }
    }
    if (args[0] === 'terminal' && args[1] === 'list') {
      return { terminals: [{ handle: 'term_sup', tabId: 't1', leafId: 'l1', connected: true, writable: true }] }
    }
    if (args[0] === 'agent' && args[1] === 'list') {
      return { agents: [{ paneKey: 't1:l1', state: options.supervisor?.state ?? 'done', title: 'Orca backlog supervisor' }] }
    }
    if (args[0] === 'orchestration' && args[1] === 'send') return { messageId: 'msg_1' }
    return { projects: [], messages: [], runs: [], workers: [], gates: [], automations: [], worktrees: [], ok: true }
  }
  return { cli, calls }
}

async function mount(
  paths: SupervisorPaths,
  cli: (args: string[]) => Promise<any>,
  settings: Record<string, unknown> = {},
  supervisorHome: SupervisorHomeIo | false = realIo
) {
  const host = mockHost({ settings: { supervisorTerminal: 'term_sup', clockEnabled: false, ...settings } })
  const w = await mountWorker(
    {
      default: (orca) =>
        activate(orca, {
          paths,
          cli,
          probeLock: async () => false,
          acquireLock: async () => null as any,
          releaseLock: () => {},
          disableTimers: true,
          supervisorHome
        }),
      deactivate
    },
    { host }
  )
  return { w, host }
}

async function waitFor(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (condition()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  assert.fail(`timed out waiting for ${what}`)
}

const commitCount = (dir: string): number => {
  try {
    return Number(git(dir, 'rev-list', '--count', 'HEAD'))
  } catch {
    return 0
  }
}
const ready = (paths: SupervisorPaths) => waitFor(() => commitCount(paths.supervisorHome) >= 2, 'the supervisor home to be created')
const errorLog = (paths: SupervisorPaths): string => {
  try {
    return fs.readFileSync(path.join(paths.stateDir, ERROR_LOG_FILE), 'utf8')
  } catch {
    return ''
  }
}

describe('worker: default prompt folder', () => {
  const versionNames = async (w: any): Promise<string[]> => {
    const snap: any = await w.request('supervisor.snapshot')
    return (snap.clock.promptVersions ?? []).map((v: any) => v.name).filter((n: string) => n !== '__builtin__')
  }
  const legacyOf = (paths: SupervisorPaths) => path.join(paths.home, 'prompts/orca-supervisor')
  const freshOf = (paths: SupervisorPaths) => path.join(paths.supervisorHome, 'prompts')
  const put = (dir: string, name: string) => {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, name), GOOD, 'utf8')
  }

  it('is <home>/.mentat/supervisor/prompts when the setting is empty and no legacy folder exists', async () => {
    const paths = freshPaths()
    put(freshOf(paths), 'supervisor-prompt-v7.md')
    const { w } = await mount(paths, makeCli().cli, { supervisorPromptDir: '' }, false)
    assert.deepEqual(await versionNames(w), ['supervisor-prompt-v7.md'])
    assert.ok(w.logs.some((l: string) => l.includes(`Supervisor prompt folder: ${freshOf(paths)}`)), w.logs.join('\n'))
    await w.deactivate()
  })

  it('falls back to the legacy folder only when it exists and the new folder holds nothing yet', async () => {
    const paths = freshPaths()
    put(legacyOf(paths), 'supervisor-prompt-v3.txt')
    fs.mkdirSync(freshOf(paths), { recursive: true })
    fs.writeFileSync(path.join(freshOf(paths), '.gitkeep'), '')
    const { w } = await mount(paths, makeCli().cli, {}, false)
    assert.deepEqual(await versionNames(w), ['supervisor-prompt-v3.txt'])
    await w.deactivate()
  })

  it('uses the new folder as soon as it holds prompts, whatever the legacy folder has', async () => {
    const paths = freshPaths()
    put(legacyOf(paths), 'supervisor-prompt-v3.txt')
    put(freshOf(paths), 'supervisor-prompt-v8.md')
    const { w } = await mount(paths, makeCli().cli, {}, false)
    assert.deepEqual(await versionNames(w), ['supervisor-prompt-v8.md'])
    await w.deactivate()
  })

  it('lets an explicit setting win over both', async () => {
    const paths = freshPaths()
    const mine = path.join(paths.home, 'my-prompts')
    put(mine, 'supervisor-prompt-v5.md')
    put(legacyOf(paths), 'supervisor-prompt-v3.txt')
    put(freshOf(paths), 'supervisor-prompt-v8.md')
    const { w } = await mount(paths, makeCli().cli, { supervisorPromptDir: mine }, false)
    assert.deepEqual(await versionNames(w), ['supervisor-prompt-v5.md'])
    await w.deactivate()
  })

  it('judges the default like an explicit setting: one that leads into a credential folder is refused', async () => {
    const paths = freshPaths()
    fs.mkdirSync(path.join(paths.home, '.ssh', 'm'), { recursive: true })
    fs.symlinkSync(path.join(paths.home, '.ssh', 'm'), path.join(paths.home, '.mentat'))
    put(legacyOf(paths), 'supervisor-prompt-v3.txt')
    const { w } = await mount(paths, makeCli().cli, {}, false)
    // The legacy folder exists, so the candidate is the legacy one and is fine; remove it to force the new default.
    assert.deepEqual(await versionNames(w), ['supervisor-prompt-v3.txt'])
    await w.deactivate()
    fs.rmSync(legacyOf(paths), { recursive: true })
    const second = await mount(paths, makeCli().cli, {}, false)
    const snap: any = await second.w.request('supervisor.snapshot')
    assert.ok(snap.errors.some((e: string) => e.startsWith('supervisorPromptDir:') && /\.ssh/.test(e)), snap.errors.join('; '))
    assert.deepEqual(fs.readdirSync(path.join(paths.home, '.ssh', 'm')), [], 'nothing was written into the credential folder')
    await second.w.deactivate()
  })
})

describe('worker: supervisor home at startup', { skip: !hasGit }, () => {
  it('creates the repository and registers it with Orca by path', async () => {
    const paths = freshPaths()
    const { cli, calls } = makeCli()
    const { w } = await mount(paths, cli)
    await ready(paths)
    await waitFor(() => calls.some((c) => c[0] === 'repo' && c[1] === 'add'), 'the registration')
    assert.deepEqual(subjects(paths.supervisorHome).length, 2)
    const add = calls.find((c) => c[0] === 'repo' && c[1] === 'add')!
    assert.deepEqual(add.slice(0, 6), ['repo', 'add', '--path', paths.supervisorHome, '--kind', 'git'])
    await w.deactivate()
  })

  it('does not add it again when Orca lists a repo at the same real path, and not by name', async () => {
    const paths = freshPaths()
    fs.mkdirSync(paths.supervisorHome, { recursive: true })
    const link = path.join(paths.home, 'via-link')
    fs.symlinkSync(paths.supervisorHome, link)
    const sameNamed = path.join(paths.home, 'elsewhere', 'supervisor')
    const { cli, calls } = makeCli({ repos: [{ id: 'r1', path: sameNamed }, { id: 'r2', path: link }] })
    const { w } = await mount(paths, cli)
    await ready(paths)
    await waitFor(() => calls.some((c) => c[0] === 'repo' && c[1] === 'list'), 'the list')
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(calls.some((c) => c[0] === 'repo' && c[1] === 'add'), false)
    await w.deactivate()
  })

  it('a registration failure is logged, never thrown, and the worker keeps working', async () => {
    const paths = freshPaths()
    const { cli } = makeCli({ failRepo: true })
    const { w } = await mount(paths, cli)
    await ready(paths)
    await waitFor(() => /supervisor-home/.test(errorLog(paths)), 'the logged error')
    assert.match(errorLog(paths), /orca is not running/)
    const snap: any = await w.request('supervisor.snapshot')
    assert.ok(snap.clock)
    await w.deactivate()
  })

  it('git missing is logged, nothing is registered and the worker keeps working', async () => {
    const paths = freshPaths()
    const { cli, calls } = makeCli()
    const missing: GitRunner = async () => {
      throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' })
    }
    const { w } = await mount(paths, cli, {}, { git: missing, fs: nodeHomeFs })
    await waitFor(() => /git is not available/.test(errorLog(paths)), 'the logged error')
    assert.equal(calls.some((c) => c[0] === 'repo' && c[1] === 'add'), false)
    assert.equal(fs.existsSync(paths.supervisorHome), false)
    const snap: any = await w.request('supervisor.snapshot')
    assert.ok(snap.clock)
    await w.deactivate()
  })

  it('brings the committed settings of an existing home up to date with the profile, and logs when it may not', async () => {
    const paths = freshPaths()
    const settingsFile = path.join(paths.supervisorHome, '.claude', 'settings.json')
    const stale = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures', 'supervisor-settings-before-check-complete.json'), 'utf8')
    // A home made by an older Mentat, its settings committed.
    const first = await mount(paths, makeCli().cli)
    await ready(paths)
    await first.w.deactivate()
    fs.writeFileSync(settingsFile, stale)
    git(paths.supervisorHome, 'add', '--', '.claude/settings.json')
    git(paths.supervisorHome, '-c', 'user.name=Old', '-c', 'user.email=old@example.com', 'commit', '-m', 'old profile')

    const second = await mount(paths, makeCli().cli)
    await waitFor(() => fs.readFileSync(settingsFile, 'utf8') === supervisorSettingsText(), 'the settings to be brought up to date')
    await waitFor(() => subjects(paths.supervisorHome).at(-1) !== 'old profile', 'the commit')
    assert.equal(git(paths.supervisorHome, 'status', '--porcelain'), '')
    await second.w.deactivate()

    // An edit the owner has not committed is kept, and the log says why the file was not updated.
    fs.writeFileSync(settingsFile, stale)
    const third = await mount(paths, makeCli().cli)
    await waitFor(() => /settings\.json.*not committed/.test(errorLog(paths)), 'the logged reason')
    assert.equal(fs.readFileSync(settingsFile, 'utf8'), stale)
    await third.w.deactivate()
  })

  it('is left alone when turned off', async () => {
    const paths = freshPaths()
    const { cli, calls } = makeCli()
    const { w } = await mount(paths, cli, {}, false)
    await w.request('supervisor.snapshot')
    assert.equal(fs.existsSync(path.join(paths.supervisorHome, '.git')), false)
    assert.equal(calls.some((c) => c[0] === 'repo' && c[1] === 'add'), false)
    await w.deactivate()
  })
})

describe('worker: commits in the supervisor home', { skip: !hasGit }, () => {
  // The worker's own prompt folder (the base paths still name the legacy default).
  const promptsOf = (paths: SupervisorPaths) => path.join(paths.supervisorHome, 'prompts')
  const propose = (paths: SupervisorPaths, name: string, text = GOOD) => {
    const dir = path.join(promptsOf(paths), 'proposals')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, name), text, 'utf8')
  }

  it('commits after the owner approves a proposal, and the approval record stays outside the repository', async () => {
    const paths = freshPaths()
    const { w } = await mount(paths, makeCli().cli)
    await ready(paths)
    propose(paths, 'supervisor-prompt-proposal-12.txt')
    await w.request('supervisor.snapshot')

    await w.request('supervisor.approvePromptProposal', { fileName: 'supervisor-prompt-proposal-12.txt', sha256: sha(GOOD) })
    await waitFor(() => subjects(paths.supervisorHome).some((s) => /^chore: approve supervisor prompt proposal supervisor-prompt-proposal-12\.txt/.test(s)), 'the approval commit')

    assert.ok(readApprovedRecord(paths).record, 'the approval itself was made by the owner action')
    const tracked = git(paths.supervisorHome, 'ls-files').split('\n')
    assert.ok(tracked.some((f) => f.startsWith('prompts/supervisor-prompt-v')), tracked.join('\n'))
    assert.equal(tracked.some((f) => f.includes('prompt-approved')), false)
    assert.equal(git(paths.supervisorHome, 'status', '--porcelain'), '')
    assert.equal(git(paths.supervisorHome, 'log', '-1', '--format=%an <%ae>'), 'Mentat <mentat@localhost>')
    await w.deactivate()
  })

  it('commits after a rejection, naming the action and the file', async () => {
    const paths = freshPaths()
    const { w } = await mount(paths, makeCli().cli)
    await ready(paths)
    propose(paths, 'supervisor-prompt-proposal-13.txt')
    await w.request('supervisor.rejectPromptProposal', { fileName: 'supervisor-prompt-proposal-13.txt' })
    await waitFor(() => subjects(paths.supervisorHome).some((s) => s === 'chore: reject supervisor prompt proposal supervisor-prompt-proposal-13.txt'), 'the rejection commit')
    assert.equal(git(paths.supervisorHome, 'status', '--porcelain'), '')
    await w.deactivate()
  })

  it('commits after the owner switches the prompt version', async () => {
    const paths = freshPaths()
    const { w } = await mount(paths, makeCli().cli)
    await ready(paths)
    fs.mkdirSync(promptsOf(paths), { recursive: true })
    fs.writeFileSync(path.join(promptsOf(paths), 'supervisor-prompt-v2.txt'), GOOD, 'utf8')
    const review: any = await w.request('supervisor.reviewPromptVersion', { version: 'supervisor-prompt-v2.txt' })
    await w.request('supervisor.setPromptVersion', { version: 'supervisor-prompt-v2.txt', sha256: review.sha256 })
    await waitFor(() => subjects(paths.supervisorHome).some((s) => s === 'chore: switch supervisor prompt to supervisor-prompt-v2.txt'), 'the switch commit')
    await w.deactivate()
  })

  it('makes no commit when the prompt folder is elsewhere', async () => {
    const paths = freshPaths()
    const elsewhere = tempDir('mentat-svhome-prompts-')
    const { w } = await mount(paths, makeCli().cli, { supervisorPromptDir: elsewhere })
    await ready(paths)
    fs.mkdirSync(path.join(elsewhere, 'proposals'), { recursive: true })
    fs.writeFileSync(path.join(elsewhere, 'proposals', 'supervisor-prompt-proposal-14.txt'), GOOD, 'utf8')
    fs.writeFileSync(path.join(paths.supervisorHome, 'stray.txt'), 'dirty tree\n')
    await w.request('supervisor.rejectPromptProposal', { fileName: 'supervisor-prompt-proposal-14.txt' })
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(commitCount(paths.supervisorHome), 2)
    assert.match(git(paths.supervisorHome, 'status', '--porcelain'), /stray\.txt/)
    await w.deactivate()
  })

  it('commits what the self-review changed when the wake after it settles it, and only when dirty', async () => {
    const paths = freshPaths()
    const supervisor = { state: 'done' }
    const { cli } = makeCli({ supervisor })
    const { w } = await mount(paths, cli, { selfReviewEveryWakes: 50 })
    await ready(paths)
    fs.writeFileSync(paths.completedPath, '6\n', 'utf8')
    fs.writeFileSync(paths.requestedPath, '6\n', 'utf8')

    // The self-review goes out; the supervisor then writes a proposal into the repository.
    const review: any = await w.request('mentat.wake', { mode: 'self-review' })
    assert.equal(review.action, 'self-review', review.message)
    assert.equal(commitCount(paths.supervisorHome), 2, 'nothing yet: the review is still going')
    const before = readApprovedRecord(paths) // after the first wake's own bootstrap, which is not the plugin's commit
    propose(paths, 'supervisor-prompt-proposal-6.txt')
    fs.mkdirSync(path.dirname(paths.reviewLogPath), { recursive: true })

    // The review is over once its /compact goes out; wait out the grace period by backdating it.
    const state = JSON.parse(fs.readFileSync(paths.wakeStatePath, 'utf8'))
    fs.writeFileSync(paths.wakeStatePath, JSON.stringify({ ...state, lastReviewAtMs: 1 }))
    const compact: any = await w.request('mentat.wake', { mode: 'compact' })
    assert.equal(compact.action, 'compact', compact.message)
    await waitFor(() => commitCount(paths.supervisorHome) === 3, 'the self-review commit')
    assert.equal(git(paths.supervisorHome, 'log', '-1', '--format=%s'), 'chore: supervisor self-review after check #6')
    assert.deepEqual(git(paths.supervisorHome, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['prompts/proposals/supervisor-prompt-proposal-6.txt'])

    // The plugin approved nothing.
    assert.deepEqual(readApprovedRecord(paths), before)

    // A second review that changed nothing makes no commit.
    fs.writeFileSync(paths.wakeStatePath, JSON.stringify({ ...JSON.parse(fs.readFileSync(paths.wakeStatePath, 'utf8')), compactPending: true, lastReviewAtMs: 1 }))
    await w.request('mentat.wake', { mode: 'compact' })
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(commitCount(paths.supervisorHome), 3)
    await w.deactivate()
  })

  it('makes no self-review commit when the prompt folder is elsewhere', async () => {
    const paths = freshPaths()
    const elsewhere = tempDir('mentat-svhome-prompts-')
    const { cli } = makeCli()
    const { w } = await mount(paths, cli, { supervisorPromptDir: elsewhere })
    await ready(paths)
    fs.writeFileSync(paths.completedPath, '4\n', 'utf8')
    fs.writeFileSync(paths.requestedPath, '4\n', 'utf8')
    fs.writeFileSync(path.join(paths.supervisorHome, 'stray.txt'), 'dirty\n')
    fs.writeFileSync(paths.wakeStatePath, JSON.stringify({ wakes: 1, lastReviewWake: 1, lastReviewCheck: 4, compactPending: true, lastReviewAtMs: 1 }))
    const res: any = await w.request('mentat.wake', { mode: 'compact' })
    assert.equal(res.action, 'compact', res.message)
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(commitCount(paths.supervisorHome), 2)
    await w.deactivate()
  })
})
