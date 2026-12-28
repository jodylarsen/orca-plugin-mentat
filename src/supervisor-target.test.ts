import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  findMentatWorktree,
  findTargetProject,
  formatSupervisorTarget,
  isSupervisorTargetValue,
  parseSupervisorTarget,
  pickWorktreeSession,
  supervisorTargetForPicker,
  supervisorTargetProjects
} from './supervisor-target'

const ALPHA = { id: 'git:host/alpha', displayName: 'Alpha App', kind: 'git', sourceRepoIds: ['r1'] }
const BETA = { id: 'git:host/beta', displayName: 'beta', kind: 'git', sourceRepoIds: ['r2'] }
const NOTES = { id: 'folder:notes', displayName: 'notes', kind: 'folder', sourceRepoIds: ['r3'] }

describe('supervisor target: the setting', () => {
  it('reads the three kinds and writes them back unchanged', () => {
    assert.deepEqual(parseSupervisorTarget(''), { kind: 'home' })
    assert.deepEqual(parseSupervisorTarget('project:git:host/alpha'), { kind: 'project', project: 'git:host/alpha' })
    assert.deepEqual(parseSupervisorTarget('session:term_1'), { kind: 'session', handle: 'term_1' })
    for (const value of ['', 'project:git:host/alpha', 'session:term_1']) {
      assert.equal(formatSupervisorTarget(parseSupervisorTarget(value)), value)
      assert.equal(isSupervisorTargetValue(value), true)
    }
  })

  it('treats anything else as the default and refuses it as a value', () => {
    for (const value of [undefined, 7, 'alpha', 'project:', 'session:', 'session:has space', 'project:a\nb', `project:${'x'.repeat(201)}`]) {
      assert.deepEqual(parseSupervisorTarget(value), { kind: 'home' })
      assert.equal(isSupervisorTargetValue(value), false)
    }
  })
})

describe('supervisor target: the project and its mentat worktree', () => {
  it('finds a git project by id, then by name or slug, and never a folder project', () => {
    const projects = [NOTES, BETA, ALPHA]
    assert.equal(findTargetProject(projects, 'git:host/alpha'), ALPHA)
    assert.equal(findTargetProject(projects, 'alpha app'), ALPHA)
    assert.equal(findTargetProject(projects, 'alpha-app'), ALPHA)
    assert.equal(findTargetProject(projects, 'notes'), undefined)
    assert.equal(findTargetProject(projects, 'gamma'), undefined)
  })

  it('picks the linked worktree whose folder or name is mentat, in this project only', () => {
    const main = { id: 'r1::/src/alpha', repoId: 'r1', isMainWorktree: true, path: '/src/alpha', displayName: 'mentat' }
    const other = { id: 'r1::/ws/alpha/fix', repoId: 'r1', isMainWorktree: false, path: '/ws/alpha/fix', displayName: 'fix' }
    const byFolder = { id: 'r1::/ws/alpha/mentat', repoId: 'r1', isMainWorktree: false, path: '/ws/alpha/mentat', displayName: 'Supervise backlog' }
    const byName = { id: 'r1::/ws/alpha/kaluga', projectId: 'git:host/alpha', isMainWorktree: false, path: '/ws/alpha/kaluga', displayName: 'Mentat' }
    const foreign = { id: 'r2::/ws/beta/mentat', repoId: 'r2', isMainWorktree: false, path: '/ws/beta/mentat' }
    const archived = { ...byFolder, id: 'r1::/old/mentat', path: '/old/mentat', isArchived: true }

    assert.equal(findMentatWorktree(ALPHA, [main, other, foreign, archived]), undefined)
    assert.equal(findMentatWorktree(ALPHA, [main, other, byName, foreign]), byName)
    assert.equal(findMentatWorktree(ALPHA, [main, byName, byFolder]), byFolder)
    assert.equal(findMentatWorktree(ALPHA, [{ ...byFolder, path: 'C:\\ws\\alpha\\Mentat\\' }])?.path, 'C:\\ws\\alpha\\Mentat\\')
  })

  it('picks a session in the worktree: the one in use, else the lowest handle with an agent', () => {
    const wt = { id: 'r1::/ws/alpha/mentat', path: '/ws/alpha/mentat' }
    const term = (handle: string, n: number, extra: Record<string, unknown> = {}) => ({
      handle,
      tabId: `t${n}`,
      leafId: 'l',
      worktreeId: wt.id,
      connected: true,
      writable: true,
      ...extra
    })
    const terminals = [
      term('term_c', 3),
      term('term_b', 2),
      term('term_shell', 4),
      term('term_gone', 5, { connected: false }),
      term('term_elsewhere', 6, { worktreeId: 'r1::/src/alpha' })
    ]
    const agents = [3, 2, 5, 6].map((n) => ({ paneKey: `t${n}:l`, state: 'idle' }))

    assert.equal(pickWorktreeSession(wt, terminals, agents)?.handle, 'term_b')
    assert.equal(pickWorktreeSession(wt, terminals, agents, 'term_c')?.handle, 'term_c')
    assert.equal(pickWorktreeSession(wt, terminals, agents, 'term_gone')?.handle, 'term_b')
    // The one in use is kept even before its agent is listed, so a second one is never launched beside it.
    assert.equal(pickWorktreeSession(wt, terminals, agents, 'term_shell')?.handle, 'term_shell')
    assert.equal(pickWorktreeSession(wt, terminals, [], 'term_c')?.handle, 'term_c')
    assert.equal(pickWorktreeSession(wt, terminals, [], 'term_elsewhere'), undefined)
    assert.equal(pickWorktreeSession(wt, terminals, []), undefined)
  })
})

describe('supervisor target: the picker contents', () => {
  it('lists every project alphabetically with its connected agent sessions, alphabetically', () => {
    const terminals = [
      { handle: 'term_2', title: 'zeta', worktreeId: 'r1::/ws/alpha/fix', worktreePath: '/ws/alpha/fix', tabId: 't2', leafId: 'l', connected: true },
      { handle: 'term_1', title: 'Codex', worktreeId: 'r1::/src/alpha', worktreePath: '/src/alpha', tabId: 't1', leafId: 'l', connected: true },
      { handle: 'term_3', title: 'dead', worktreeId: 'r1::/src/alpha', worktreePath: '/src/alpha', tabId: 't3', leafId: 'l', connected: false },
      { handle: 'term_4', title: 'notes', worktreeId: 'r3::/notes', worktreePath: '/notes', tabId: 't4', leafId: 'l', connected: true }
    ]
    const terminalsWithShell = [...terminals, { handle: 'term_5', title: 'bash', worktreeId: 'r1::/src/alpha', worktreePath: '/src/alpha', tabId: 't5', leafId: 'l', connected: true }]
    const agents = [
      { paneKey: 't1:l', state: 'working' },
      { paneKey: 't2:l', state: 'idle' },
      { paneKey: 't3:l', state: 'idle' },
      { paneKey: 't4:l' }
    ]
    const list = supervisorTargetProjects([NOTES, BETA, ALPHA, { ...ALPHA, sourceRepoIds: ['r1b'] }], terminalsWithShell, agents)

    assert.deepEqual(list.map((p) => p.name), ['Alpha App', 'beta', 'notes'])
    assert.deepEqual(list[0].sessions, [
      { handle: 'term_1', label: 'alpha · Codex (working)' },
      { handle: 'term_2', label: 'fix · zeta (idle)' }
    ])
    assert.deepEqual(list[1].sessions, [])
    assert.equal(list[0].canHostMentat, true)
    assert.equal(list[2].canHostMentat, false)
    assert.deepEqual(list[2].sessions, [{ handle: 'term_4', label: 'notes · notes (agent)' }])
  })

  it('shows a project stored by name as its id, and leaves every other value alone', () => {
    const list = supervisorTargetProjects([NOTES, ALPHA], [], [])
    assert.equal(supervisorTargetForPicker('project:alpha-app', list), 'project:git:host/alpha')
    assert.equal(supervisorTargetForPicker('project:git:host/alpha', list), 'project:git:host/alpha')
    assert.equal(supervisorTargetForPicker('project:notes', list), 'project:notes')
    assert.equal(supervisorTargetForPicker('session:term_1', list), 'session:term_1')
    assert.equal(supervisorTargetForPicker('', list), '')
  })
})
