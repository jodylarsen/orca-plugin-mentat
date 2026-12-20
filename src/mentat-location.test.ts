import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { containingWorkspace, ensureGitExcluded, findProject, mainWorktreeFor, mentatLocation } from './mentat-location'

const temps: string[] = []
afterEach(() => {
  while (temps.length) fs.rmSync(temps.pop() as string, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-loc-'))
  temps.push(dir)
  return dir
}

function repo(): string {
  const dir = path.join(tempDir(), 'demo')
  fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true })
  return dir
}

describe('mentat location', () => {
  it('puts the briefing in the project main checkout and opens it in that workspace', () => {
    const dir = repo()
    const worktrees = [
      { id: 'r1::/elsewhere/feature', path: '/elsewhere/feature', projectId: 'git:x/demo', isMainWorktree: false, hostId: 'local' },
      { id: `r1::${dir}`, path: dir, projectId: 'git:x/demo', isMainWorktree: true, hostId: 'local' }
    ]
    const loc = mentatLocation('demo', '/state/briefings', worktrees, { id: 'git:x/demo', repoIds: [] })
    assert.equal(loc.filePath, path.join(dir, '.mentat', 'demo.mentat'))
    assert.equal(loc.workspace?.id, `r1::${dir}`)
    assert.equal(loc.relPath, path.join('.mentat', 'demo.mentat'))
    assert.equal(loc.repoDir, dir)
  })

  it('finds a project by name slug and its checkout by repo id', () => {
    const projects = [
      { id: 'folder:1', displayName: 'Demo', kind: 'folder' },
      { id: 'github:o/demo-repo', displayName: 'Demo', kind: 'git', sourceRepoIds: ['r9'] }
    ]
    const ref = findProject(projects, 'demo')
    assert.deepEqual(ref, { id: 'github:o/demo-repo', repoIds: ['r9'] })
    const worktrees = [{ id: 'r9::/src/demo', path: '/src/demo', repoId: 'r9', projectId: 'other', isMainWorktree: true, hostId: 'local' }]
    assert.deepEqual(mainWorktreeFor(worktrees, ref!), { id: 'r9::/src/demo', path: '/src/demo' })
    assert.equal(findProject(projects, 'nope'), undefined)
  })

  it('ignores main checkouts on other hosts and falls back to the state folder', () => {
    const worktrees = [{ id: 'r1::/remote/demo', path: '/remote/demo', projectId: 'git:x/demo', isMainWorktree: true, hostId: 'ssh:box' }]
    assert.equal(mainWorktreeFor(worktrees, { id: 'git:x/demo', repoIds: [] }), undefined)
    const loc = mentatLocation('demo', '/state/briefings', worktrees, { id: 'git:x/demo', repoIds: [] })
    assert.equal(loc.filePath, path.join('/state/briefings', 'demo.mentat'))
    assert.equal(loc.workspace, undefined)
  })

  it('opens a fallback file in the deepest listed workspace that contains it', () => {
    const worktrees = [
      { id: 'a', path: '/home/u', hostId: null },
      { id: 'b', path: '/home/u/.local', hostId: 'local' },
      { id: 'c', path: '/home/u/.localx', hostId: 'local' }
    ]
    assert.deepEqual(containingWorkspace(worktrees, '/home/u/.local/state/x.mentat'), { id: 'b', path: '/home/u/.local' })
    assert.equal(containingWorkspace(worktrees, '/opt/x.mentat'), undefined)
  })

  it('adds the briefing folder to the local git exclude once', () => {
    const dir = repo()
    fs.writeFileSync(path.join(dir, '.git', 'info', 'exclude'), '# existing\n*.log', 'utf8')
    assert.equal(ensureGitExcluded(dir), true)
    assert.equal(ensureGitExcluded(dir), true)
    const text = fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8')
    assert.equal(text.split('\n').filter((l) => l === '/.mentat/').length, 1)
    assert.match(text, /^# existing\n\*\.log\n/)
  })

  it('follows a .git file to the shared git directory', () => {
    const main = repo()
    const wt = path.join(tempDir(), 'wt')
    const wtGit = path.join(main, '.git', 'worktrees', 'wt')
    fs.mkdirSync(wtGit, { recursive: true })
    fs.writeFileSync(path.join(wtGit, 'commondir'), '../..\n', 'utf8')
    fs.mkdirSync(wt)
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${wtGit}\n`, 'utf8')
    assert.equal(ensureGitExcluded(wt), true)
    assert.match(fs.readFileSync(path.join(main, '.git', 'info', 'exclude'), 'utf8'), /\/\.mentat\//)
  })

  it('reports a checkout without git', () => {
    assert.equal(ensureGitExcluded(tempDir()), false)
  })
})
