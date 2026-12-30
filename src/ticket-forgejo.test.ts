/** `tickets_publish` to a Forgejo forge: a local HTTP server in the place of the forge. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { FORGE_TOKEN, startFakeForgejo, type ForgeAnswer, type ForgeCall } from './fixtures/fake-forgejo'
import { runGit } from './pr-review-git'
import type { PrOpenSettings } from './pr-review-open-settings'
import { createTicketTools } from './ticket-mcp'
import { issueOf } from './ticket-record'
import { VERIFIED_MS } from './ticket-verified'

const cleanUp: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanUp.splice(0)) await step()
})
const tmp = (): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-tickets-forge-')))
  cleanUp.push(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
const ticket = (key: string, blockedBy: string[] = []) => ({ key, title: `Ticket ${key}`, whatToBuild: `Build ${key}`, acceptance: [`check ${key}`], blockedBy })
const tickets = [ticket('ui', ['api', 'db']), ticket('db'), ticket('api', ['db'])]

async function setup(options: { origin?: string; limits?: Partial<PrOpenSettings> } = {}) {
  const forge = await startFakeForgejo()
  cleanUp.push(() => forge.close())
  const [root, stateDir] = [tmp(), tmp()]
  const tokenFile = path.join(tmp(), 'token')
  fs.writeFileSync(tokenFile, FORGE_TOKEN)
  execFileSync('git', ['init', '-q', '-b', 'main', root])
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', options.origin ?? `http://127.0.0.1:${forge.port}/Acme/app.git`])
  const clock = { now: 1_000_000 }
  const place = { apiUrl: forge.apiUrl }
  const tools = createTicketTools({
    stateDir,
    scope: async () => ({ host: 'local', project: 'acme/app', worktreePath: root, branch: 'main' }),
    now: () => (clock.now += 1),
    git: runGit,
    gh: async () => assert.fail('gh is not for this forge'),
    forge: { settings: () => ({ apiUrl: place.apiUrl, tokenFile, prOpen: { forgeUser: '', maxOpenPrs: 0, problems: [], ...options.limits } }) },
    knownSecrets: () => [FORGE_TOKEN],
    outwardProblem: async () => null
  })
  const recordFile = path.join(root, '.scratch', 'export', 'published.json')
  /** Every answer, every refusal and the record are looked through for the token. */
  const publish = async (more: Record<string, unknown> = {}): Promise<any> => {
    const said = (text: string): void => assert.equal(text.includes(FORGE_TOKEN), false, 'the token is in an answer')
    try {
      const answer = await tools.call('tickets_publish', { target: 'forgejo', slug: 'export', tickets, ...more })
      said(JSON.stringify(answer))
      return answer
    } catch (err) {
      said((err as Error).message)
      throw err
    } finally {
      if (fs.existsSync(recordFile)) said(fs.readFileSync(recordFile, 'utf8'))
    }
  }
  const at = (when: (call: ForgeCall) => boolean, answer: ForgeAnswer): void => {
    forge.intercept = (call) => (when(call) ? answer : null)
  }
  const blockers = (): number[][] => forge.issues.map((i) => i.blockedBy)
  return { forge, place, root, clock, publish, at, blockers, recordFile, record: () => JSON.parse(fs.readFileSync(recordFile, 'utf8')) }
}

const isEdge = (c: ForgeCall): boolean => c.method === 'POST' && c.path.endsWith('/dependencies')
const isCreate = (c: ForgeCall): boolean => c.method === 'POST' && c.path.endsWith('/issues')

describe('tickets_publish to a Forgejo forge', () => {
  it('makes the issues blockers first, sets the dependencies, and makes nothing twice', async () => {
    const s = await setup()
    const answer = await s.publish()
    assert.equal(answer.status, 'published')
    const web = `127.0.0.1:${s.forge.port}/Acme/app`
    assert.equal(answer.repo, web)
    assert.deepEqual(answer.issues.map((i: any) => [i.key, i.number, i.url, i.blocked_by, i.native_edges]), [['db', 10, `http://${web}/issues/10`, [], false], ['api', 11, `http://${web}/issues/11`, [10], true], ['ui', 12, `http://${web}/issues/12`, [11, 10], true]])
    assert.deepEqual(s.blockers(), [[], [10], [11, 10]])
    assert.match(s.forge.issues[2].body, /## Blocked by\n\n- #11\n- #10\n\n<!-- mentat-ticket [0-9a-f]{16} ui [0-9a-f]{16} -->\n$/)
    assert.equal(s.record().repo, web)
    const posts = s.forge.posts()
    assert.deepEqual(posts, ['POST issues', 'POST issues', 'POST issues', 'POST issues/11/dependencies', 'POST issues/12/dependencies', 'POST issues/12/dependencies'])
    assert.deepEqual(await s.publish(), answer)
    assert.deepEqual(s.forge.posts(), posts)
  })

  it('names the repository in an edge as the forge spells it, whatever origin does', async () => {
    const s = await setup()
    execFileSync('git', ['-C', s.root, 'remote', 'set-url', 'origin', `http://127.0.0.1:${s.forge.port}/acme/APP`])
    assert.equal((await s.publish()).status, 'published')
    assert.deepEqual(s.blockers(), [[], [10], [11, 10]])
  })

  it('keeps the section alone where the repository has no dependencies', async () => {
    const s = await setup()
    s.forge.hasDependencies = false
    const answer = await s.publish()
    assert.equal(answer.status, 'published')
    assert.deepEqual(answer.issues.map((i: any) => i.native_edges), [false, false, false])
  })

  it('settles each edge by itself: what was refused for good is not tried again, what may still work is', async () => {
    const s = await setup()
    let isDown = true
    s.forge.intercept = (call) => {
      if (!isEdge(call)) return null
      if (call.path.includes('/issues/12/') && call.body.index === 11) return { status: 403, body: { message: 'not allowed' } }
      return isDown ? { status: 502 } : null
    }
    const first = await s.publish()
    assert.equal(first.status, 'incomplete')
    const failed = [{ key: 'ui', blocked_by: 'api', reason: 'the forge answered: not allowed (HTTP 403)' }]
    assert.deepEqual(first.failed_edges, failed)
    assert.deepEqual(first.pending_edges.map((e: any) => [e.key, e.blocked_by]), [['api', 'db'], ['ui', 'db']])
    isDown = false
    const second = await s.publish()
    assert.equal(second.status, 'published_with_problems')
    assert.deepEqual(second.failed_edges, failed)
    assert.match(second.next, /the forge refused the native blocked-by edges/)
    assert.deepEqual(s.blockers(), [[], [10], [10]])
    const posts = s.forge.posts().length
    assert.deepEqual(await s.publish(), second)
    assert.equal(s.forge.posts().length, posts)
  })

  it('takes an edge that is there already for set, also when the call that made it ended without an answer', async () => {
    const s = await setup()
    s.forge.pageCap = 1
    s.forge.intercept = (call) => {
      if (!isEdge(call)) return null
      s.forge.issues.find((i) => call.path.includes(`/${i.number}/`))?.blockedBy.push(call.body.index)
      return 'hang up'
    }
    assert.equal((await s.publish()).status, 'incomplete')
    s.forge.intercept = () => null
    assert.equal((await s.publish()).status, 'published')
    assert.deepEqual(s.blockers(), [[], [10], [11, 10]], 'none twice')
  })

  it('stops at a rate limit and finishes later', async () => {
    const s = await setup()
    s.at(isEdge, { status: 429, body: { message: 'Too Many Requests' } })
    const first = await s.publish()
    assert.match(first.next, /in a few minutes/)
    assert.equal(s.forge.calls.filter(isEdge).length, 1)
    s.forge.intercept = () => null
    assert.equal((await s.publish()).status, 'published')
  })

  it('finds an issue whose creation ended without an answer, stops when it cannot, and makes it again only when it was certainly not made', async () => {
    const s = await setup()
    let isFirst = true
    s.forge.intercept = (call) => {
      if (!isCreate(call) || !isFirst) return null
      isFirst = false
      s.forge.makeIssue(call.body)
      return 'hang up'
    }
    assert.equal((await s.publish()).status, 'published')
    assert.equal(s.forge.issues.length, 3)

    const lost = await setup()
    lost.at(isCreate, { status: 502 })
    await assert.rejects(lost.publish(), /it is not known whether the issue of ticket db .* was made .*HTTP 502.*It is not made again/)
    lost.forge.intercept = () => null
    await assert.rejects(lost.publish(), /not known whether/)
    assert.equal(lost.forge.calls.filter(isCreate).length, 1)

    const refused = await setup()
    refused.at(isCreate, { status: 403, body: { message: `scope of ${FORGE_TOKEN}` } })
    await assert.rejects(refused.publish(), /the issue of ticket db was not made: .*withheld/)
    assert.deepEqual(refused.record().tickets, [])
    refused.forge.intercept = () => null
    assert.equal((await refused.publish()).status, 'published')
  })

  it('changes no issue without the marker of its ticket, of another repository or of a pull request', async () => {
    const s = await setup()
    s.at(isEdge, { status: 502 })
    await s.publish()
    s.forge.intercept = () => null
    s.clock.now += VERIFIED_MS + 1
    const api = s.forge.issues[1]
    const { body } = api
    for (const change of [() => (api.body = 'else'), () => (api.repository = 'Acme/other')]) {
      change()
      await assert.rejects(s.publish(), /ticket api is on record as issue #11, and that is no issue of Acme\/app .* was not changed/)
      Object.assign(api, { body, repository: 'Acme/app' })
    }
    s.at((c) => /issues\/11$/.test(c.path), { status: 200, body: { id: 9011, number: 11, body, repository: { full_name: 'Acme/app' }, pull_request: { merged: false } } })
    await assert.rejects(s.publish(), /that is no issue of Acme\/app/)
    assert.deepEqual(s.blockers(), [[], [], []])
  })

  it('refuses before the first issue: another host, the wrong target, a repository without issues or of another name', async () => {
    const other = await setup({ origin: 'https://other.example/Acme/app.git' })
    await assert.rejects(other.publish(), /prReviewForgeApiUrl\. origin is on other\.example/)
    const github = await setup({ origin: 'git@github.com:Acme/app.git' })
    await assert.rejects(github.publish(), /target is "forgejo", and origin is on github\.com\. Nothing was published: use target "github"/)
    const wrong = await setup()
    await assert.rejects(wrong.publish({ target: 'github' }), /target is "github", and origin is on the forge at 127\.0\.0\.1:\d+\. Nothing was published: use target "forgejo"/)
    for (const s of [other, github, wrong]) assert.deepEqual([s.forge.calls.length, fs.existsSync(path.join(s.root, '.scratch'))], [0, false])
    for (const [facts, what] of [[{ has_issues: false }, /takes no issues/], [{ archived: true }, /takes no issues/], [{ full_name: 'Acme/new' }, /renamed or moved/]] as const) {
      const s = await setup()
      s.forge.facts = facts
      await assert.rejects(s.publish(), what)
      assert.deepEqual(s.forge.posts(), [])
    }
  })

  it('goes on with no record of another forge or repository', async () => {
    const s = await setup()
    await s.publish()
    const record = fs.readFileSync(s.recordFile, 'utf8')
    for (const [from, to] of [[`http://127.0.0.1:${s.forge.port}/Acme/app`, 'https://github.com/Acme/app'], ['Acme/app', 'Acme/old'], [`127.0.0.1:${s.forge.port}`, 'other.example:80']] as const) {
      const changed = record.replaceAll(from, to).replace(`"repo": "127.0.0.1:${s.forge.port}/Acme/app"`, to.startsWith('https') ? '"repo": "Acme/app"' : '$&')
      fs.writeFileSync(s.recordFile, changed)
      await assert.rejects(s.publish(), /is about .*, and origin is 127\.0\.0\.1:\d+\/Acme\/app now/, to)
    }
    fs.writeFileSync(s.recordFile, record.replace(`"repo": "127.0.0.1:${s.forge.port}/`, '"repo": "127.0.0.1/'))
    await assert.rejects(s.publish(), /cannot be read\. Nothing was published/, 'a name without the port of the forge')
    assert.equal(s.forge.issues.length, 3)
  })

  it('publishes to no other forge on the same host what it began on one', async () => {
    const s = await setup()
    s.at(isEdge, { status: 502 })
    assert.equal((await s.publish()).status, 'incomplete')
    const other = await startFakeForgejo()
    cleanUp.push(() => other.close())
    s.place.apiUrl = other.apiUrl
    await assert.rejects(s.publish(), /they must be the same host and port/)
    execFileSync('git', ['-C', s.root, 'remote', 'set-url', 'origin', `http://127.0.0.1:${other.port}/Acme/app.git`])
    await assert.rejects(s.publish(), new RegExp(`is about 127\\.0\\.0\\.1:${s.forge.port}/Acme/app, and origin is 127\\.0\\.0\\.1:${other.port}/Acme/app now`))
    assert.equal(other.calls.length, 0)
  })

  it('tells the address of an issue by the port too, also when it is the usual one of the scheme', () => {
    const [plain, secure] = ['http://forge.example/Acme/app/issues/4', 'https://forge.example/Acme/app/issues/4']
    assert.deepEqual(issueOf(secure, 'forge.example:443/Acme/app'), { number: 4, url: secure })
    assert.deepEqual(issueOf(plain, 'forge.example:80/Acme/app'), { number: 4, url: plain })
    for (const [url, repo] of [[plain, 'forge.example:443/Acme/app'], [secure, 'forge.example:80/Acme/app'], [secure, 'forge.example/Acme/app'], ['https://forge.example:1:2/Acme/app/issues/4', 'forge.example:1/Acme/app']]) assert.equal(issueOf(url, repo), null, `${url} ${repo}`)
    assert.deepEqual(issueOf('https://github.com/Acme/app/issues/4', 'Acme/app'), { number: 4, url: 'https://github.com/Acme/app/issues/4' })
  })

  it('publishes only as the account in the settings, in every call', async () => {
    const s = await setup({ limits: { forgeUser: 'some-bot' } })
    s.forge.login = 'owner'
    await assert.rejects(s.publish(), /nothing was published: the token in prReviewTokenFile belongs to the account "owner", and the setting prOpenForgeUser asks for "some-bot"/)
    s.at((c) => c.path === 'user', { status: 403 })
    await assert.rejects(s.publish(), /nothing was published: the forge did not say which account/)
    assert.deepEqual(new Set(s.forge.calls.map((c) => c.path)), new Set(['user']))
    s.forge.intercept = () => null
    s.forge.login = 'some-bot'
    assert.equal((await s.publish()).status, 'published')
    s.forge.login = 'owner'
    await assert.rejects(s.publish({ tickets: [...tickets, ticket('more')] }), /belongs to the account "owner"/)
    assert.equal(s.forge.issues.length, 3)
  })
})
