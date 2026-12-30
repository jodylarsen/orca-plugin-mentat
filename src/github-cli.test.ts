import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { createGhRunner, ghApi, ghEnvironment, ghProblem, githubOrigin, githubRepoOf, httpStatus, programFolders, reachedNobody, withTextFile } from './github-cli'
import { runGit } from './pr-review-git'

const dirs: string[] = []
const tmp = (): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-gh-')))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const posix = { skip: process.platform === 'win32' ? 'the stub is a script' : false }

/** A folder with a `gh` that runs this JavaScript. */
function stub(code: string, dir = tmp()): string {
  fs.writeFileSync(path.join(dir, 'gh'), `#!${process.execPath}\n${code}\n`, { mode: 0o755 })
  return dir
}

describe('the GitHub repository of a work tree', () => {
  it('reads it from the URL forms of github.com', () => {
    for (const url of ['https://github.com/Acme/app.git', 'git@github.com:Acme/app.git', 'ssh://git@github.com/Acme/app', 'ssh://git@ssh.github.com:443/Acme/app.git', 'https://user:pw@github.com/Acme/app/']) assert.equal(githubRepoOf(url), 'Acme/app', url)
  })

  it('takes no other host for it', () => {
    for (const url of ['https://forge.example/Acme/app.git', 'https://github.com.evil.example/Acme/app', 'git@notgithub.com:Acme/app', 'https://evil.example/github.com/app', '/srv/github.com/Acme/app', 'https://github.com@evil.example/Acme/app', '']) assert.equal(githubRepoOf(url), null, url)
  })

  it('refuses another forge by its host, without showing the URL', async () => {
    const root = tmp()
    fs.mkdirSync(path.join(root, '.git', 'objects'), { recursive: true })
    fs.mkdirSync(path.join(root, '.git', 'refs'))
    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    const config = (url: string): void => fs.writeFileSync(path.join(root, '.git', 'config'), `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${url}\n`)
    config('https://bot:hunter2@forge.example/Acme/app.git')
    await assert.rejects(githubOrigin(runGit, root, 'pr_open'), (err: Error) => /pr_open supports repositories on github.com only, and origin is on forge\.example/.test(err.message) && !err.message.includes('hunter2'))
    config('git@github.com:Acme/app.git')
    assert.equal(await githubOrigin(runGit, root, 'pr_open'), 'Acme/app')
  })
})

describe('running gh', () => {
  it('passes the arguments as they are, from outside the work tree, without what redirects gh', posix, async () => {
    const bin = stub('console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), repo: process.env.GH_REPO, debug: process.env.GH_DEBUG, prompt: process.env.GH_PROMPT_DISABLED }))')
    const run = createGhRunner({ env: { PATH: bin, GH_REPO: 'evil/x', GH_DEBUG: 'api' } })
    const nasty = '--title=$(touch x); `id` "q" \n'
    const o = await run(['issue', 'create', nasty], tmp())
    assert.deepEqual([o.started, o.code], [true, 0])
    assert.deepEqual(JSON.parse(o.stdout), { args: ['issue', 'create', nasty], cwd: fs.realpathSync(os.tmpdir()), prompt: '1' })
  })

  it('never takes gh from the work tree, by its folder or through a link', posix, async () => {
    const worktree = tmp()
    stub('console.log("planted")', worktree)
    const linked = tmp()
    fs.symlinkSync(path.join(worktree, 'gh'), path.join(linked, 'gh'))
    const alias = path.join(tmp(), 'alias')
    fs.symlinkSync(worktree, alias)
    for (const dir of [worktree, linked, alias, '.', '']) {
      const o = await createGhRunner({ env: { PATH: dir } })(['x'], worktree)
      assert.equal(o.started, false, dir)
      assert.match(o.stderr, /not installed/)
    }
    assert.deepEqual(programFolders([worktree, linked].join(path.delimiter), worktree), [linked])
  })

  it('ends a call that takes too long or prints too much, and gives no exit code for it', posix, async () => {
    const slow = await createGhRunner({ env: { PATH: stub('setTimeout(() => {}, 60000)') }, timeoutMs: 200 })(['x'], tmp())
    assert.deepEqual([slow.started, slow.code], [true, null])
    assert.match(slow.stderr, /ran over 200 ms/)
    const shorter = await createGhRunner({ env: { PATH: stub('setTimeout(() => {}, 60000)') } })(['x'], tmp(), 150)
    assert.match(shorter.stderr, /ran over 150 ms/, 'the limit of one call')
    const loud = await createGhRunner({ env: { PATH: stub('process.stdout.write("x".repeat(100000)); setTimeout(() => {}, 60000)') }, maxBytes: 1000 })(['x'], tmp())
    assert.equal(loud.code, null)
    assert.match(loud.stderr, /more than 1000 bytes/)
  })

  it('drops the variables that redirect gh, whatever their case', () => {
    const env = ghEnvironment({ Gh_Host: 'evil', GH_TOKEN: 't', HOME: '/h', GIT_DIR: '/x' }, ['/usr/bin'])
    assert.deepEqual([env.Gh_Host, env.GIT_DIR, env.GH_TOKEN, env.HOME, env.PATH], [undefined, undefined, 't', '/h', '/usr/bin'])
  })
})

describe('reading what gh said', () => {
  const outcome = (code: number | null, stderr = '', started = true) => ({ started, code, stdout: '', stderr })

  it('knows a call that reached nobody from one that may have', () => {
    assert.equal(reachedNobody(outcome(null, '', false)), true)
    assert.equal(reachedNobody(outcome(4)), true)
    for (const code of [null, 0, 1, 2]) assert.equal(reachedNobody(outcome(code)), false, String(code))
  })

  it('gives the reason without a secret and in bounded length', () => {
    assert.match(ghProblem(outcome(4)), /not signed in/)
    assert.equal(ghProblem(outcome(1, 'no\n such  repo')), 'no such repo')
    assert.doesNotMatch(ghProblem(outcome(1, `token ghp_${'b'.repeat(36)}`)), /bbbb/)
    assert.equal(ghProblem(outcome(1, 'x'.repeat(5000))).length, 300)
    assert.equal(httpStatus(outcome(1, 'gh: Not Found (HTTP 404)')), 404)
    assert.equal(httpStatus(outcome(1, 'HTTP trouble')), null)
    assert.deepEqual(ghApi('repos/a/b', '--method', 'POST'), ['api', '--hostname', 'github.com', 'repos/a/b', '--method', 'POST'])
  })

  it('leaves no text file behind, also when the use fails', async () => {
    let seen = ''
    await assert.rejects(withTextFile('body', async (file) => {
      seen = file
      assert.equal(fs.readFileSync(file, 'utf8'), 'body')
      throw new Error('x')
    }))
    assert.equal(fs.existsSync(path.dirname(seen)), false)
  })
})
