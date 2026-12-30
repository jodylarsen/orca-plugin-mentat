import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { createForgeApi, forgeFailure, madeNothing, readPages, type ForgeOutcome } from './forge-api'
import { forgeSettingsOf, publishTarget, type ForgeSettings } from './forge-origin'
import { FORGE_TOKEN, startFakeForgejo, type FakeForgejo } from './fixtures/fake-forgejo'
import { writePrReviewConfig } from './pr-review'
import { runGit } from './pr-review-git'

const dirs: string[] = []
const forges: FakeForgejo[] = []
const tmp = (): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-forge-')))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  for (const forge of forges.splice(0)) await forge.close()
})
const start = async (): Promise<FakeForgejo> => {
  const forge = await startFakeForgejo()
  forges.push(forge)
  return forge
}

function workTree(url: string): string {
  const root = tmp()
  fs.mkdirSync(path.join(root, '.git', 'objects'), { recursive: true })
  fs.mkdirSync(path.join(root, '.git', 'refs'))
  fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  fs.writeFileSync(path.join(root, '.git', 'config'), `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${url}\n`)
  return root
}

const tokenFile = (): string => {
  const file = path.join(tmp(), 'token')
  fs.writeFileSync(file, `${FORGE_TOKEN}\n`)
  return file
}

const settings = (more: Partial<ForgeSettings> = {}): ForgeSettings => ({ apiUrl: 'https://forge.example/api/v1/', tokenFile: tokenFile(), prOpen: { forgeUser: '', maxOpenPrs: 0, problems: [] }, ...more })
const target = (url: string, more: Partial<ForgeSettings> = {}) => publishTarget(runGit, workTree(url), 'pr_open', { settings: () => settings(more) })

describe('the forge of a work tree', () => {
  it('is GitHub for github.com, whatever the settings say or fail to say', async () => {
    for (const url of ['git@github.com:Acme/app.git', 'https://github.com/Acme/app']) {
      const found = await publishTarget(runGit, workTree(url), 'pr_open', { settings: () => assert.fail('the settings are not asked') })
      assert.deepEqual(found, { forge: 'github', repo: 'Acme/app', repository: 'github.com/acme/app' })
    }
  })

  it('is the forge in the settings when origin is on its host', async () => {
    for (const url of ['https://forge.example/Acme/app.git', 'git@forge.example:Acme/app.git', 'ssh://git@Forge.example:2222/Acme/app', 'https://bot:hunter2@forge.example/Acme/app/']) {
      const found = await target(url)
      assert.ok(found.forge === 'forgejo')
      assert.deepEqual([found.repo, found.repository, found.host, found.webUrl], ['Acme/app', 'forge.example:443/acme/app', 'forge.example:443', 'https://forge.example/'])
    }
  })

  it('refuses every other origin and names the setting, never the URL', async () => {
    const cases: Array<[string, Partial<ForgeSettings>, RegExp]> = [
      ['https://bot:hunter2@other.example/Acme/app.git', {}, /origin is on other\.example, and that setting names forge\.example\/api\/v1\/\. Nothing was sent/],
      ['https://forge.example.evil.example/Acme/app', {}, /origin is on forge\.example\.evil\.example/],
      ['git@ssh.forge.example:Acme/app.git', {}, /origin is on ssh\.forge\.example/],
      ['https://forge.example:8443/Acme/app', {}, /they must be the same host/],
      ['http://forge.example:8080/Acme/app', {}, /they must be the same host and port/],
      ['http://forge.example/Acme/app', {}, /they must be the same host and port/],
      ['https://forge.example/Acme/app', { apiUrl: 'http://forge.example:3000/api/v1/' }, /they must be the same host and port/],
      ['git://forge.example/Acme/app', {}, /they must be the same host and port/],
      ['https://forge.example/sub/Acme/app', {}, /they must be the same host/],
      ['/srv/app.git', {}, /origin is on no host that could be read/],
      ['https://bot:hunter2@forge.example/Acme/app.git', { apiUrl: '' }, /that setting is empty or not valid/],
      ['https://forge.example/Acme/app.git', { apiUrl: 'https://forge.example/' }, /with the API at \/api\/v1 of it/],
      ['https://forge.example/Acme/app.git', { apiUrl: 'https://api.github.com/' }, /that setting names api\.github\.com/],
      ['https://forge.example/Acme/app.git', { tokenFile: '' }, /the setting prReviewTokenFile is empty/],
      ['https://forge.example/Acme/app.git', { tokenFile: '/nowhere/token' }, /has no token for the forge.*does not exist/]
    ]
    for (const [url, more, what] of cases) await assert.rejects(target(url, more), (err: Error) => what.test(err.message) && !err.message.includes('hunter2') && (/prReviewForgeApiUrl|prReviewTokenFile/.test(err.message) || /token file/.test(err.message)), url)
  })

  it('sends nothing while a limit of the owner cannot be used', async () => {
    const { configPath } = writePrReviewConfig(tmp(), { prReviewForgeApiUrl: 'https://forge.example/api/v1', prReviewTokenFile: tokenFile(), prOpenMaxOpenPrs: 'many' }, null)
    await assert.rejects(publishTarget(runGit, workTree('https://forge.example/Acme/app'), 'pr_open', { settings: () => forgeSettingsOf(configPath) }), /cannot be used: prOpenMaxOpenPrs must be a whole number/)
  })

  it('reads the settings from the file the server was started with, and refuses one it cannot read', () => {
    const dir = tmp()
    assert.equal(forgeSettingsOf(path.join(dir, 'missing.json')).apiUrl, '')
    const { configPath } = writePrReviewConfig(dir, { prReviewForgeApiUrl: 'https://forge.example/api/v1', prReviewTokenFile: '~/token', prOpenForgeUser: 'some-bot', prOpenMaxOpenPrs: 60 }, null)
    assert.deepEqual(forgeSettingsOf(configPath), { apiUrl: 'https://forge.example/api/v1/', tokenFile: '~/token', prOpen: { forgeUser: 'some-bot', maxOpenPrs: 60, problems: [] } })
    fs.writeFileSync(configPath, '{')
    assert.throws(() => forgeSettingsOf(configPath), /the forge settings cannot be read, so nothing was sent/)
  })
})

describe('calls to the forge', () => {
  it('tells what a failure means, and shows no token and no secret the forge repeats', async () => {
    const forge = await start()
    const api = createForgeApi(forge.apiUrl, FORGE_TOKEN)
    const of = async (status: number, body: unknown, headers?: Record<string, string>): Promise<ForgeOutcome> => {
      forge.intercept = () => ({ status, body, headers })
      const outcome = await api.call('POST', 'user', undefined, {})
      assert.equal(JSON.stringify(outcome).includes(FORGE_TOKEN), false)
      return outcome
    }
    const cases: Array<[ForgeOutcome, string, boolean, RegExp]> = [
      [await of(422, { message: 'no\u001b[31m such\nthing' }), 'permanent', true, /^the forge answered: no such thing \(HTTP 422\)$/],
      [await of(403, { message: 'token does not have the scope' }), 'permanent', true, /scope/],
      [await of(429, 'slow down'), 'rate-limit', true, /HTTP 429/],
      [await of(502, '<html>'), 'transient', false, /with an error \(HTTP 502\)/],
      [await of(500, { message: `bad token ${FORGE_TOKEN}` }), 'transient', false, /withheld/],
      [await of(401, { message: `ghp_${'d'.repeat(36)}` }), 'permanent', true, /withheld/],
      [await of(301, '', { location: 'https://evil.example/' }), 'permanent', true, /redirect, which is not followed/],
      [await of(200, { login: FORGE_TOKEN }), 'permanent', false, /holds its own token/],
      [await of(200, 'no json'), 'permanent', false, /^$/],
      [await of(200, `"${'x'.repeat(8 * 1024 * 1024)}"`), 'permanent', false, /^$/]
    ]
    for (const [outcome, kind, nothing, problem] of cases) {
      assert.deepEqual([forgeFailure(outcome), madeNothing(outcome), outcome.json], [kind, nothing, undefined], outcome.problem)
      assert.match(outcome.problem, problem)
    }
    forge.intercept = () => 'hang up'
    const broken = await api.call('POST', 'user', undefined, {})
    assert.deepEqual([broken.sent, broken.status, forgeFailure(broken)], [true, null, 'transient'])
    forge.intercept = () => new Promise(() => undefined)
    const late = await api.call('GET', 'user', 50)
    assert.match(late.problem, /no whole answer within 50 ms/)
    assert.equal(madeNothing(late), false)
    const before = forge.calls.length
    assert.equal(madeNothing(await api.call('POST', 'user', 0, {})), true)
    assert.match((await api.call('GET', '../../evil')).problem, /leaves the API/)
    assert.equal(forge.calls.length, before)
    await forge.close()
    assert.equal(madeNothing(await api.call('POST', 'user', undefined, {})), true, 'nobody listens there')
  })

  it('reads a list to its end when the forge gives shorter pages than asked for, and takes no cut-off list for a whole one', async () => {
    const list = Array.from({ length: 7 }, (_, i) => i)
    const page = (total: number | null) => async (query: string): Promise<ForgeOutcome> => {
      const from = (Number(new URLSearchParams(query).get('page')) - 1) * 3
      return { sent: true, status: 200, json: list.slice(from, from + 3), total, problem: '' }
    }
    for (const total of [null, 7]) {
      const seen: unknown[] = []
      assert.equal((await readPages(page(total), 5, (entries) => (seen.push(...entries), false))).ok, true)
      assert.deepEqual(seen, list)
      assert.equal((await readPages(page(total), 2, () => false)).ok, false)
    }
  })
})
