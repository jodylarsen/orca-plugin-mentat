/** `pr_body` and `pr_open` on a Forgejo forge: real git, a local HTTP server in the place of the forge. */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { FORGE_TOKEN, startFakeForgejo, type FakeForgejo, type FakePull, type ForgeAnswer, type ForgeCall } from './fixtures/fake-forgejo'
import { OPEN_BUDGET_MS } from './pr-forgejo'
import { createPrTools } from './pr-mcp'
import { runGit } from './pr-review-git'
import { runsRoot } from './pr-review-mcp'
import type { PrOpenSettings } from './pr-review-open-settings'
import { resultOf, writeResultFile, writeReviewedHead } from './pr-review-result'

const cleanUp: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanUp.splice(0)) await step()
})
const tmp = (): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-pr-forge-')))
  cleanUp.push(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

const sections = { summary: 'One change.\n\n```text\na -> b\n```', criteria: [{ criterion: 'npm test passes', output: 'pass 12' }], decisions: [], mergeDanger: { door: 'two-way', blastRadius: 'small' } }

/** A work tree on `feat/x`, two commits ahead of `origin/main`, whose origin is the forge, with the branch pushed. */
async function setup(options: { origin?: string; limits?: Partial<PrOpenSettings> } = {}) {
  const forge = await startFakeForgejo()
  cleanUp.push(() => forge.close())
  const [root, stateDir, tokenDir] = [tmp(), tmp(), tmp()]
  fs.writeFileSync(path.join(tokenDir, 'token'), FORGE_TOKEN)
  const git = (...args: string[]): string => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' }).trim()
  const commit = (file: string, text: string): string => {
    fs.writeFileSync(path.join(root, file), text)
    git('add', '--all')
    git('commit', '-q', '-m', file)
    return git('rev-parse', 'HEAD')
  }
  git('init', '-q', '-b', 'main')
  git('remote', 'add', 'origin', options.origin ?? `http://127.0.0.1:${forge.port}/Acme/app.git`)
  const base = commit('a.ts', '1\n')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  git('checkout', '-q', '-b', 'feat/x')
  const between = commit('b.ts', '2\n')
  const head = commit('a.ts', '3\n')
  forge.branches = { main: base, 'feat/x': head }
  forge.commitsSince = (from, to) => git('log', '--format=%H', `${git('merge-base', from, to)}...${to}`).split('\n').filter(Boolean)

  const clock = { now: 5_000 }
  /** What the owner has set; a test changes it. */
  const place = { apiUrl: forge.apiUrl }
  const limits: PrOpenSettings = { forgeUser: '', maxOpenPrs: 0, problems: [], ...options.limits }
  const toolsIn = (worktreePath: string, branch: string) => createPrTools({
    stateDir,
    scope: async () => ({ host: 'local', project: 'acme/app', worktreePath, branch }),
    now: () => clock.now,
    git: runGit,
    gh: async () => assert.fail('gh is not for this forge'),
    forge: { settings: () => ({ apiUrl: place.apiUrl, tokenFile: path.join(tokenDir, 'token'), prOpen: limits }) },
    knownSecrets: () => [FORGE_TOKEN],
    outwardProblem: async () => null
  })
  const tools = toolsIn(root, 'feat/x')
  const review = (repository = `127.0.0.1:${forge.port}/acme/app`, of = { folder: root, head, id: '1' }): void => {
    const runId = of.id.padStart(32, '0')
    const dir = path.join(runsRoot(stateDir), runId)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ runId, repoDir: of.folder, pid: 1, startedAt: 1, mode: 'work', repository }))
    writeReviewedHead(path.join(dir, 'result.json'), of.head)
    writeResultFile(path.join(dir, 'result.json'), { finishedAt: 1, ...resultOf({ exitCode: 0, round: 1, reviewed: { head: of.head, base, baseRef: 'origin/main', fromHead: null, scope: 'whole', mode: 'work' } }) })
  }
  /** Every answer and every refusal is looked through for the token. */
  const checked = async (call: Promise<unknown>): Promise<any> => {
    try {
      const answer = await call
      assert.equal(JSON.stringify(answer).includes(FORGE_TOKEN), false)
      return answer
    } catch (err) {
      assert.equal((err as Error).message.includes(FORGE_TOKEN), false, 'the token is in a refusal')
      throw err
    }
  }
  const build = (): Promise<any> => checked(tools.call('pr_body', sections))
  const open = (more: Record<string, unknown> = {}): Promise<any> => checked(tools.call('pr_open', { title: 'Add b', ...more }))
  /** Another work tree of the repository, on a branch of its own that is pushed, reviewed and has its body. */
  const beside = async (branch: string) => {
    const folder = path.join(tmp(), 'work')
    git('worktree', 'add', '-q', '-b', branch, folder, base)
    fs.writeFileSync(path.join(folder, 'c.ts'), '4\n')
    git('-C', folder, 'add', '--all')
    git('-C', folder, 'commit', '-q', '-m', 'c.ts')
    const tip = git('-C', folder, 'rev-parse', 'HEAD')
    forge.branches[branch] = tip
    review(undefined, { folder, head: tip, id: '2' })
    const other = toolsIn(folder, branch)
    await checked(other.call('pr_body', sections))
    return { open: (): Promise<any> => checked(other.call('pr_open', { title: 'Add c' })) }
  }
  return { beside, forge, place, root, stateDir, git, commit, base, between, head, clock, limits, review, build, open }
}

const ready = async (options?: Parameters<typeof setup>[0]) => {
  const s = await setup(options)
  s.review()
  await s.build()
  return s
}
const pull = (more: Partial<FakePull> & { sha: string }): FakePull => ({ number: 3, title: 'x', body: '', branch: 'feat/x', base: 'main', author: 'some-bot', ...more })
const at = (forge: FakeForgejo, when: (call: ForgeCall) => boolean, answer: ForgeAnswer): void => {
  forge.intercept = (call) => (when(call) ? answer : null)
}
const isCreate = (call: ForgeCall): boolean => call.method === 'POST'

describe('pr_open on a Forgejo forge', () => {
  it('opens the pull request with the body pr_body built, reads it back by its number, and names it by the address in the settings', async () => {
    const s = await setup()
    s.review()
    const { body, review } = await s.build()
    assert.equal(review, 'clean')
    assert.equal(s.forge.calls.length, 0, 'pr_body reaches no forge')
    assert.deepEqual(await s.open(), { url: `http://127.0.0.1:${s.forge.port}/Acme/app/pulls/7`, number: 7, base: 'main', head: s.head, already_open: false })
    const create = s.forge.calls.find(isCreate) as ForgeCall
    assert.deepEqual([create.path, create.body], ['repos/Acme/app/pulls', { title: 'Add b', body, head: 'feat/x', base: 'main' }])
    assert.deepEqual(s.forge.calls.slice(-3).map((c) => c.path), ['repos/Acme/app/pulls/7', 'repos/Acme/app/branches/main', `repos/Acme/app/compare/${s.base}...${s.head}`])
    assert.ok(s.forge.calls.every((c) => c.authorization === `token ${FORGE_TOKEN}` && !c.path.includes('user')), 'no setting asks for the account')
    assert.deepEqual(s.forge.posts(), ['POST pulls'])
  })

  it('returns the one that is open already and does not change it, also past the first page', async () => {
    const s = await ready()
    s.forge.pageCap = 2
    s.forge.pulls = [pull({ number: 1, sha: s.head, headRepoId: 9 }), pull({ number: 2, sha: s.head, flow: 1 }), pull({ number: 3, sha: s.head, base: 'release' }), pull({ number: 4, sha: s.head, state: 'closed' }), pull({ number: 5, sha: s.head, branch: 'feat/xy' }), pull({ number: 6, sha: s.head })]
    const answer = await s.open()
    assert.deepEqual([answer.number, answer.already_open], [6, true])
    assert.match(answer.next, /was not changed/)
    assert.deepEqual(s.forge.posts(), [])
  })

  it('opens one when only a fork, another base or a closed one has the branch name', async () => {
    const s = await ready()
    s.forge.pulls = [pull({ number: 1, sha: s.head, headRepoId: 9 }), pull({ number: 2, sha: s.head, base: 'release' }), pull({ number: 3, sha: s.head, state: 'closed' })]
    assert.deepEqual([(await s.open()).number, s.forge.posts().length], [10, 1])
  })

  it('refuses when the head has moved: before, on the open one, and between the check and the call', async () => {
    const s = await ready()
    s.forge.branches['feat/x'] = s.between
    await assert.rejects(s.open(), /feat\/x on the forge is at another commit than your HEAD/)
    delete s.forge.branches['feat/x']
    await assert.rejects(s.open(), /Acme\/app has no branch feat\/x\. Push it first/)
    s.forge.pulls = [pull({ sha: s.between })]
    await assert.rejects(s.open(), new RegExp(`#3 .* the forge has it at commit ${s.between} and the reviewed commit is ${s.head}\\. Leave its body as it is`))
    assert.deepEqual(s.forge.posts(), [])

    const raced = await ready()
    raced.forge.intercept = (call) => {
      if (isCreate(call)) raced.forge.branches['feat/x'] = raced.between
      return null
    }
    await assert.rejects(raced.open(), /#7 .* the forge has it at commit/)
  })

  it('refuses when the base has moved so that other changes would show, and not for commits beside the work', async () => {
    const s = await ready()
    s.git('checkout', '-q', '-b', 'other', s.base)
    s.forge.branches.main = s.commit('other.ts', '9\n')
    s.git('checkout', '-q', 'feat/x')
    assert.equal((await s.open()).number, 7, 'a new commit beside the work changes nothing')
    s.forge.branches.main = s.between
    await assert.rejects(s.open(), /^Error: pull request #7 .* is open already and was not changed\. Leave its body as it is: main has moved on the forge, .* another merge base\. The review and the body cover those since/)
    s.forge.pulls = []
    await assert.rejects(s.open(), new RegExp(`no pull request was opened: main has moved on the forge.* cover those since ${s.base}\\. Fetch origin`))
    delete s.forge.branches.main
    await assert.rejects(s.open(), /has no branch main to open it into/)
    assert.deepEqual(s.forge.posts(), ['POST pulls'])
  })

  it('confirms no pull request whose reviewed range changed while it was opened, and names it', async () => {
    const s = await ready()
    s.forge.intercept = (call) => {
      if (isCreate(call)) s.forge.branches.main = s.between
      return null
    }
    await assert.rejects(s.open(), (err: Error) => {
      assert.match(err.message, new RegExp(`^pull request #7 \\(http://127\\.0\\.0\\.1:${s.forge.port}/Acme/app/pulls/7\\) was opened`))
      assert.match(err.message, /Do not report it as done.*main has moved on the forge.*The reviewed range changed.*the owner closes/)
      return true
    })
    assert.deepEqual(s.forge.posts(), ['POST pulls'])
    await assert.rejects(s.open(), /#7 .* is open already .*main has moved/)

    // Nor one whose range could not be looked at again, also when the call to open it had no answer.
    const blind = await ready()
    blind.forge.intercept = (call) => {
      if (isCreate(call)) {
        blind.forge.makePull(call.body)
        return 'hang up'
      }
      return blind.forge.pulls.length > 0 && call.path.includes('/compare/') ? { status: 502 } : null
    }
    await assert.rejects(blind.open(), /#7 .* was opened.*Do not report it as done.*could not compare main with/)
    blind.forge.intercept = () => null
    assert.deepEqual([(await blind.open()).already_open, blind.forge.posts().length], [true, 1])
  })

  it('refuses a comparison that is cut off, of an unknown form or of other commits of the same number', async () => {
    const s = await ready()
    const commits = [{ sha: s.head }, { sha: s.between }]
    for (const body of [{ total_commits: 3, commits }, { total_commits: 2, commits: null }, { commits }, { total_commits: 2, commits: [{ sha: s.head }, {}] }, {}, { total_commits: 0, commits: [] }, { total_commits: 2, commits: [{ sha: s.head }, { sha: s.base }] }, { total_commits: 2, commits: [{ sha: s.head }, { sha: s.head }] }]) {
      at(s.forge, (c) => c.path.includes('/compare/'), { status: 200, body })
      await assert.rejects(s.open(), /no pull request was opened: (the forge could not compare|main has moved)/, JSON.stringify(body))
    }
    assert.deepEqual(s.forge.posts(), [])
  })

  it('fails closed when the open ones cannot be listed whole', async () => {
    const s = await ready()
    const list = (c: ForgeCall): boolean => c.path.endsWith('/pulls')
    for (const answer of [{ status: 500 }, { status: 200, body: { message: 'x' } }, { status: 200, body: [null], headers: { 'x-total-count': '1' } }, { status: 404 }] as const) {
      at(s.forge, list, answer)
      await assert.rejects(s.open(), /no pull request was opened: the open ones could not be listed/)
    }
    at(s.forge, list, { status: 200, body: [{ number: 1, head: {}, base: {} }] })
    await assert.rejects(s.open(), /could not be listed: the list has more than 20 pages/)
    assert.deepEqual(s.forge.posts(), [])
  })

  it('opens none when origin is on another host than the forge in the settings, and names the setting', async () => {
    const s = await setup({ origin: 'https://other.example/Acme/app.git' })
    s.review('other.example:443/acme/app')
    await s.build()
    await assert.rejects(s.open(), /origin is on other\.example, and that setting names 127\.0\.0\.1:\d+\/api\/v1\/.*Nothing was sent/)
    assert.equal(s.forge.calls.length, 0)
  })

  it('publishes no body and counts no review that was made for another forge or repository', async () => {
    const s = await setup()
    s.review('github.com/acme/app')
    assert.match((await s.build()).review, /^owed: .* was made for github\.com\/acme\/app, and origin is 127\.0\.0\.1:\d+\/acme\/app now/)
    await assert.rejects(s.open(), /was made for github\.com\/acme\/app/)
    s.review()
    s.git('remote', 'set-url', 'origin', `http://127.0.0.1:${s.forge.port}/Acme/other.git`)
    await s.build()
    s.git('remote', 'set-url', 'origin', `http://127.0.0.1:${s.forge.port}/Acme/app.git`)
    await assert.rejects(s.open(), /the body was built for 127\.0\.0\.1:\d+\/acme\/other, and origin is 127\.0\.0\.1:\d+\/acme\/app now/)
    assert.equal(s.forge.calls.length, 0)
  })

  it('publishes nothing that was reviewed and built for one forge to another one on the same host', async () => {
    const s = await ready()
    const other = await startFakeForgejo()
    cleanUp.push(() => other.close())
    Object.assign(other, { branches: s.forge.branches, commitsSince: s.forge.commitsSince })
    // Another forge in the settings alone is refused too, whatever the scheme of origin.
    s.place.apiUrl = other.apiUrl
    await assert.rejects(s.open(), /they must be the same host and port/)
    s.git('remote', 'set-url', 'origin', `http://127.0.0.1:${other.port}/Acme/app.git`)
    await assert.rejects(s.open(), new RegExp(`the body was built for 127\\.0\\.0\\.1:${s.forge.port}/acme/app, and origin is 127\\.0\\.0\\.1:${other.port}/acme/app now`))
    assert.match((await s.build()).review, new RegExp(`^owed: .* was made for 127\\.0\\.0\\.1:${s.forge.port}/acme/app, and origin is 127\\.0\\.0\\.1:${other.port}/acme/app now`))
    await assert.rejects(s.open(), /is owed .* was made for/)
    assert.equal(other.calls.length, 0)

    // An SSH address names no port of the forge's pages: the one of the API counts.
    const ssh = await setup({ origin: 'ssh://git@127.0.0.1:2222/Acme/app.git' })
    ssh.review()
    await ssh.build()
    ssh.place.apiUrl = other.apiUrl
    await assert.rejects(ssh.open(), /the body was built for/)
    assert.match((await ssh.build()).review, /^owed: .* was made for/)
    ssh.place.apiUrl = ssh.forge.apiUrl
    await ssh.build()
    assert.equal((await ssh.open()).number, 7)
    assert.equal(other.calls.length, 0)
  })

  it('uses no body and no review stored without the port of the forge', async () => {
    const s = await setup()
    s.review('127.0.0.1/acme/app')
    assert.match((await s.build()).review, /^owed: .* was made for 127\.0\.0\.1\/acme\/app/)
    s.review()
    const { body_file: file } = await s.build()
    const json = (file as string).replace(/\.md$/, '.json')
    fs.writeFileSync(json, JSON.stringify({ ...JSON.parse(fs.readFileSync(json, 'utf8')), repository: '127.0.0.1/acme/app' }))
    await assert.rejects(s.open(), /the body was built for 127\.0\.0\.1\/acme\/app, and origin is/)
    assert.equal(s.forge.calls.length, 0)
  })

  it('marks a draft in the title, and says so when the forge does not take it for one', async () => {
    const s = await ready()
    const answer = await s.open({ draft: true })
    assert.equal(s.forge.pulls[0].title, 'WIP: Add b')
    assert.equal('next' in answer, false)
    const other = await ready()
    other.forge.intercept = (call) => {
      if (/pulls\/7$/.test(call.path)) other.forge.pulls[0].title = 'Entwurf'
      return null
    }
    assert.match((await other.open({ draft: true })).next, /does not show it as a draft/)
  })

  it('looks for the pull request after a call that ended without a usable answer, and never opens a second one', async () => {
    const s = await ready()
    s.forge.intercept = (call) => {
      if (!isCreate(call)) return null
      s.forge.makePull(call.body)
      return 'hang up'
    }
    assert.deepEqual([(await s.open()).number, s.forge.posts().length], [7, 1])
    s.forge.pulls = []
    at(s.forge, isCreate, { status: 422, body: { message: `no: ${FORGE_TOKEN}` } })
    await assert.rejects(s.open(), /was not found after the call to open it: .*withheld.*HTTP 422/)
    at(s.forge, isCreate, { status: 201, body: 'x' })
    await assert.rejects(s.open(), /call to open the pull request succeeded, but it could not be found/)

    const lost = await ready()
    lost.forge.intercept = (call) => (lost.forge.pulls.length > 0 && call.method === 'GET' ? { status: 502 } : null)
    await assert.rejects(lost.open(), /pull request #7 .* was opened, but it could not be read back.*Do not report it as done/)
    lost.forge.intercept = () => null
    assert.deepEqual([(await lost.open()).already_open, lost.forge.posts().length], [true, 1])
  })

  it('starts no call to open one when too little time is left', async () => {
    const s = await ready()
    s.forge.intercept = (call) => {
      if (call.path.includes('/compare/')) s.clock.now += OPEN_BUDGET_MS - 14_000
      return null
    }
    await assert.rejects(s.open(), /no pull request was opened: the forge answered so slowly/)
    assert.deepEqual(s.forge.posts(), [])
  })
})

describe('the limits of the owner on a Forgejo forge', () => {
  it('asks for the account first, and refuses another one, another spelling and one that cannot be read', async () => {
    const s = await ready({ limits: { forgeUser: 'some-bot' } })
    s.forge.login = 'Some-Bot'
    await assert.rejects(s.open(), /no pull request was opened: the token in prReviewTokenFile belongs to the account "Some-Bot", and the setting prOpenForgeUser asks for "some-bot"/)
    s.forge.login = 'some-bot'
    for (const answer of [{ status: 403, body: { message: 'token does not have at least one of required scope(s)' } }, { status: 500 }, { status: 200, body: {} }, { status: 200, body: { login: '' } }, 'hang up'] as const) {
      at(s.forge, (c) => c.path === 'user', answer)
      await assert.rejects(s.open(), /no pull request was opened: the forge did not say which account its token belongs to/)
    }
    assert.deepEqual([...new Set(s.forge.calls.map((c) => c.path))], ['user'], 'nothing else was asked')
    s.forge.intercept = () => null
    assert.equal((await s.open()).number, 7)
  })

  it('opens none at the cap, counts only the open ones of the account, drafts included, and returns one that is open already', async () => {
    const s = await ready({ limits: { maxOpenPrs: 3 } })
    s.forge.pageCap = 1
    const mine = (number: number, more: Partial<FakePull> = {}): FakePull => pull({ number, sha: s.head, branch: `b${number}`, ...more })
    s.forge.pulls = [mine(1), mine(2, { author: 'someone' }), mine(3, { title: 'WIP: x' }), mine(4, { state: 'closed' }), mine(5)]
    await assert.rejects(s.open(), /no pull request was opened: the account has 3 or more open ones in Acme\/app, and the setting prOpenMaxOpenPrs allows 3/)
    assert.deepEqual(s.forge.posts(), [])
    s.forge.pulls = s.forge.pulls.slice(0, 4)
    assert.equal((await s.open()).already_open, false)
    assert.equal((await s.open()).already_open, true, 'the cap is reached now, and nothing is opened')
    assert.equal(s.forge.posts().length, 1)
  })

  /** Two open ones of the account where three are allowed. */
  const almostFull = async () => {
    const s = await ready({ limits: { maxOpenPrs: 3 } })
    s.forge.pulls = [1, 2].map((number) => pull({ number, sha: s.head, branch: `b${number}` }))
    return s
  }
  const isCount = (c: ForgeCall): boolean => c.query.has('poster')
  const lockFolder = (stateDir: string): string => path.join(stateDir, 'pr-open')
  const claims = (stateDir: string): string[] => fs.readdirSync(lockFolder(stateDir)).map((name) => path.join(lockFolder(stateDir), name))

  it('counts and opens one call at a time, so that two at once do not both take the last place', async () => {
    const s = await almostFull()
    const other = await s.beside('feat/y')
    s.forge.intercept = async (call) => {
      if (isCount(call) || isCreate(call)) await new Promise((resolve) => setTimeout(resolve, 100))
      return null
    }
    const ended = await Promise.allSettled([s.open(), other.open()])
    assert.deepEqual(ended.map((e) => e.status).sort(), ['fulfilled', 'rejected'])
    const refused = ended.find((e) => e.status === 'rejected') as PromiseRejectedResult
    assert.match(String(refused.reason), /no pull request was opened: the account has 3 or more open ones/)
    assert.deepEqual([s.forge.posts(), s.forge.pulls.length], [['POST pulls'], 3])
    assert.deepEqual(claims(s.stateDir), [], 'the lock is given back')
  })

  it('opens none while another process holds the lock, and takes over from one that has ended', async () => {
    const s = await almostFull()
    let claim = ''
    s.forge.intercept = (call) => {
      if (isCount(call)) claim = claims(s.stateDir)[0]
      return isCreate(call) ? { status: 422 } : null
    }
    await assert.rejects(s.open(), /was not found after the call to open it/)
    assert.equal(fs.existsSync(claim), false, 'a call that failed gives the lock back')
    const claimOf = (pid: number): string => claim.replace(`.${process.pid}.`, `.${pid}.`)

    fs.writeFileSync(claimOf(process.ppid), '')
    const posts = s.forge.posts().length
    // Too little time is left to wait for the other one.
    s.forge.intercept = (call) => {
      if (call.path === 'user') s.clock.now += OPEN_BUDGET_MS - 14_000
      return null
    }
    await assert.rejects(s.open(), new RegExp(`no pull request was opened: another call of pr_open .*process ${process.ppid} holds`))
    assert.equal(s.forge.posts().length, posts)
    assert.equal(fs.existsSync(claimOf(process.ppid)), true, 'the lock of a live process stays')
    fs.rmSync(claimOf(process.ppid))

    s.forge.intercept = () => null
    fs.writeFileSync(claimOf(spawnSync(process.execPath, ['-e', '']).pid), '')
    assert.equal((await s.open()).already_open, false)
    assert.deepEqual(claims(s.stateDir), [])
  })

  it('opens none when the lock cannot be taken or was removed, and needs none without a cap', async () => {
    const s = await almostFull()
    fs.writeFileSync(lockFolder(s.stateDir), '')
    s.forge.intercept = (call) => {
      if (call.path === 'user') s.clock.now += OPEN_BUDGET_MS - 14_000
      return null
    }
    await assert.rejects(s.open(), /no pull request was opened: the lock .* could not be taken \((EEXIST|ENOTDIR)\)/)
    fs.rmSync(lockFolder(s.stateDir))
    s.forge.intercept = (call) => {
      if (isCount(call)) for (const claim of claims(s.stateDir)) fs.rmSync(claim)
      return null
    }
    await assert.rejects(s.open(), /no pull request was opened: the lock .* was removed/)
    assert.deepEqual(s.forge.posts(), [])

    const free = await ready()
    await free.open()
    assert.equal(fs.existsSync(lockFolder(free.stateDir)), false)
  })

  it('opens none when the open ones cannot be counted', async () => {
    const s = await ready({ limits: { maxOpenPrs: 3 } })
    for (const answer of [{ status: 500 }, { status: 400, body: { message: 'Poster not found' } }, { status: 200, body: {} }, { status: 200, body: [null], headers: { 'x-total-count': '1' } }, { status: 200, body: [{ user: null }], headers: { 'x-total-count': '1' } }] as const) {
      at(s.forge, isCount, answer)
      await assert.rejects(s.open(), /no pull request was opened: the open ones of the account in Acme\/app could not be counted/)
    }
    at(s.forge, isCount, { status: 200, body: [{ user: { login: 'someone' } }] })
    await assert.rejects(s.open(), /more than 20 pages/)
    at(s.forge, (c) => c.path === 'user', { status: 502 })
    await assert.rejects(s.open(), /cannot be counted: the forge did not say which account/)
    assert.deepEqual(s.forge.posts(), [])
  })
})
