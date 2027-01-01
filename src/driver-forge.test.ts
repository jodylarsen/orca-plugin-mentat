import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { MAX_KEPT_ANSWERS, createConflictMemory, createPrFactCache, findPrFact, remoteMatchesPin, reviewFactFor, type ForgeSources } from './driver-forge'
import { parseRemoteUrl } from './driver-git'
import { createForgeMeter } from './driver-forge-reads'
import type { PrFact } from './driver-types'
import { writeVerdictFile, type FetchFn, type ProviderVerdict, type WorkVerdictFile } from './pr-review'

const TOKEN = 'MARKERTOKEN0123456789'
const HEAD = 'a'.repeat(40)
const OTHER = 'b'.repeat(40)
const BASE = 'c'.repeat(40)
const API = 'https://forge.example/api/v1/'
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

type Answer = unknown | { status: number; body?: unknown }
interface Fake {
  fetchFn: FetchFn
  urls: URL[]
}

/** A forge that answers each URL through `route`; `{ status }` is an HTTP failure and an Error a network one. */
function fake(route: (u: URL) => Answer): Fake {
  const urls: URL[] = []
  const fetchFn: FetchFn = async (url, init) => {
    const u = new URL(url)
    urls.push(u)
    assert.equal(init.redirect, 'error')
    assert.ok(init.signal)
    assert.ok(!url.includes(TOKEN), 'no token in a URL')
    const a = route(u)
    if (a instanceof Error) throw a
    const status = (a as { status?: unknown } | null)?.status
    const failed = typeof status === 'number'
    const body = failed ? (a as { body?: unknown }).body : a
    return { ok: !failed, status: failed ? status : 200, json: async () => body, text: async () => JSON.stringify(body ?? '') }
  }
  return { fetchFn, urls }
}

const sources = (f: Fake, extra: Partial<ForgeSources> = {}): ForgeSources => ({
  fetchFn: f.fetchFn,
  githubToken: () => TOKEN,
  gitea: { apiUrl: API, token: () => TOKEN },
  now: () => 0,
  ...extra
})

// --- GitHub ---

const ghPull = (extra: Record<string, unknown> = {}) => ({
  number: 7,
  state: 'open',
  html_url: 'https://github.com/owner/repo/pull/7',
  title: 'Add it',
  draft: false,
  merged_at: null,
  updated_at: '2026-01-02T00:00:00Z',
  mergeable: true,
  mergeable_state: 'clean',
  head: { sha: HEAD, ref: 'fix-x', repo: { full_name: 'Owner/Repo' } },
  base: { sha: BASE, ref: 'main' },
  ...extra
})

interface GhWorld {
  pulls?: Record<string, any>[]
  runs?: unknown[]
  protection?: Answer
}

function github(w: GhWorld): Fake {
  const pulls = w.pulls ?? [ghPull()]
  return fake((u) => {
    const p = u.pathname
    if (p.endsWith('/pulls')) return pulls
    if (p.endsWith('/reviews')) return []
    if (p.endsWith('/check-runs')) return { check_runs: w.runs ?? [{ id: 1, name: 'test', status: 'completed', conclusion: 'success' }] }
    if (p.endsWith('/status')) return { statuses: [] }
    if (p.endsWith('/protection')) return w.protection ?? { required_status_checks: { contexts: [] } }
    return pulls.find((x) => p.endsWith(`/pulls/${x.number}`)) ?? { status: 404 }
  })
}
const findGh = (f: Fake, extra: Partial<ForgeSources> = {}) => findPrFact(sources(f, extra), 'github.com', 'owner/repo', 'fix-x')

describe('findPrFact on GitHub', () => {
  it('finds the open pull request', async () => {
    const f = github({ pulls: [ghPull({ number: 9, state: 'closed', updated_at: '2026-02-02T00:00:00Z' }), ghPull()] })
    assert.deepEqual(await findGh(f), {
      pr: { number: 7, url: 'https://github.com/owner/repo/pull/7', head: HEAD, base: 'main', draft: false, merged: false, closed: false, mergeable: 'yes', ci: 'success', ciFailing: [] },
      source: 'ok'
    })
    assert.equal(f.urls[0].searchParams.get('head'), 'owner:fix-x')
    assert.equal(f.urls[0].searchParams.get('state'), 'all')
  })
  it('takes the most recently updated when none is open', async () => {
    const merged = ghPull({ number: 8, state: 'closed', merged_at: '2026-03-01T00:00:00Z', updated_at: '2026-03-01T00:00:00Z' })
    const { pr } = await findGh(github({ pulls: [ghPull({ state: 'closed' }), merged] }))
    assert.ok(pr && pr !== 'none')
    assert.deepEqual([pr.number, pr.merged, pr.closed], [8, true, true])
  })
  it('is none with no match, and does not take another branch or a fork', async () => {
    assert.deepEqual(await findGh(github({ pulls: [] })), { pr: 'none', source: 'ok' })
    const others = [ghPull({ head: { sha: HEAD, ref: 'other', repo: { full_name: 'owner/repo' } } }), ghPull({ head: { sha: HEAD, ref: 'fix-x', repo: { full_name: 'fork/repo' } } })]
    assert.deepEqual(await findGh(github({ pulls: others })), { pr: 'none', source: 'ok' })
  })
  it('says no only for a conflict', async () => {
    const mergeable = async (state: string, value: boolean | null) => {
      const { pr } = await findGh(github({ pulls: [ghPull({ mergeable_state: state, mergeable: value })] }))
      return pr && pr !== 'none' ? pr.mergeable : pr
    }
    assert.equal(await mergeable('dirty', false), 'no')
    assert.equal(await mergeable('blocked', true), 'unknown')
    assert.equal(await mergeable('behind', true), 'unknown')
    assert.equal(await mergeable('unknown', null), 'unknown')
  })
  it('maps CI: failed names capped and on one line, a missing required check pending, no checks none', async () => {
    const runs = Array.from({ length: 12 }, (_, i) => ({ id: i, name: `job ${i}\n${'x'.repeat(200)}`, status: 'completed', conclusion: 'failure' }))
    const failed = (await findGh(github({ runs }))).pr
    assert.ok(failed && failed !== 'none')
    assert.equal(failed.ci, 'failure')
    assert.equal(failed.ciFailing.length, 10)
    assert.ok(failed.ciFailing.every((n) => n.length <= 100 && !/[\r\n]/.test(n)))
    const ci = async (w: GhWorld) => ((await findGh(github(w))).pr as { ci: string }).ci
    assert.equal(await ci({ protection: { required_status_checks: { contexts: ['must'] } } }), 'pending')
    assert.equal(await ci({ runs: [] }), 'none')
  })
  it('judges every check when the required ones cannot be read or there are none', async () => {
    const check = (name: string, status: string, conclusion: string | null = null) => ({ id: 1, name, status, conclusion })
    const ok = check('ok', 'completed', 'success')
    const table: Array<[unknown[], string, string[]]> = [
      [[ok], 'success', []],
      [[ok, check('n', 'completed', 'neutral'), check('s', 'completed', 'skipped')], 'success', []],
      [[check('s', 'completed', 'skipped')], 'none', []],
      [[check('n', 'completed', 'neutral'), check('s', 'completed', 'skipped')], 'none', []],
      [[ok, check('q', 'queued')], 'pending', []],
      [[ok, check('p', 'in_progress')], 'pending', []],
      ...['failure', 'cancelled', 'timed_out', 'action_required'].map((c): [unknown[], string, string[]] => [[ok, check('q', 'queued'), check('bad', 'completed', c)], 'failure', ['bad']]),
      [[], 'none', []]
    ]
    for (const protection of [{ status: 404 }, { status: 403 }, { required_status_checks: { contexts: [] } }]) {
      for (const [runs, state, failing] of table) {
        const { pr } = await findGh(github({ runs, protection }))
        assert.ok(pr && pr !== 'none')
        // A list the token may not read is a standing answer: the checks that reported decide, and the fact says so.
        const refused = (protection as { status?: number }).status
        assert.deepEqual([pr.ci, pr.ciSource, pr.ciFailing, pr.requiredUnread], [state, undefined, failing, refused], JSON.stringify([protection, runs]))
      }
    }
  })
  it('keeps the pull request when a request about its CI fails or its answer is of no use', async () => {
    const broken = async (part: string, answer: Answer) => {
      const f = github({})
      const meter = createForgeMeter()
      const fetchFn = fake((u) => (u.pathname.endsWith(part) ? answer : { status: 599 })).fetchFn
      const lookup = await findGh({ ...f, fetchFn: (url, init) => (new URL(url).pathname.endsWith(part) ? fetchFn : f.fetchFn)(url, init) }, { meter })
      return { lookup, reads: meter.take()[0] }
    }
    const kept = { pr: { number: 7, url: 'https://github.com/owner/repo/pull/7', head: HEAD, base: 'main', draft: false, merged: false, closed: false, mergeable: 'yes', ci: 'unknown', ciSource: 'error', ciFailing: [] }, source: 'ok' }
    for (const part of ['/check-runs', '/status', '/protection']) {
      for (const [answer, outcome] of [[{ status: 500 }, 'unreachable'], [new Error('reset'), 'unreachable'], [{ status: 429 }, 'limited']] as const) {
        const { lookup, reads } = await broken(part, answer)
        assert.deepEqual([lookup, reads[outcome]], [kept, 1], `${part} ${outcome}`)
      }
    }
    for (const part of ['/check-runs', '/status']) {
      const { lookup, reads } = await broken(part, { message: 'odd' })
      assert.deepEqual([lookup, reads.notUnderstood], [kept, 1], part)
    }
    // No fact of the driver needs the approvals.
    const { lookup } = await broken('/reviews', { status: 500 })
    assert.deepEqual([lookup.source, (lookup.pr as PrFact).ci, (lookup.pr as PrFact).ciSource], ['ok', 'success', undefined])
  })
  it('says what the checks say when only the request for the required ones fails, and asks again', async () => {
    const run = (status: string, conclusion: string | null) => ({ id: 1, name: 'build', status, conclusion })
    const cases = [[run('completed', 'failure'), 'failure', undefined], [run('in_progress', null), 'pending', undefined], [run('completed', 'success'), 'unknown', 'error']] as const
    for (const protection of [{ status: 500 }, { status: 429 }, new Error('reset')]) {
      for (const [check, ci, ciSource] of cases) {
        const f = github({ runs: [check], protection })
        const look = createPrFactCache(sources(f))
        const { pr } = await look('github.com', 'owner/repo', 'fix-x')
        assert.ok(pr && pr !== 'none')
        assert.deepEqual([pr.ci, pr.ciSource, pr.ciFailing], [ci, ciSource, ci === 'failure' ? ['build'] : []], `${JSON.stringify(protection)} ${ci}`)
        const asked = f.urls.length
        await look('github.com', 'owner/repo', 'fix-x')
        assert.equal(f.urls.length > asked, ciSource === 'error', 'a CI state that was not read is not kept')
      }
    }
  })
  it('does not call CI settled while GitHub blocks the merge and the required checks cannot be read', async () => {
    const run = (conclusion: string) => ({ id: 1, name: 'build', status: 'completed', conclusion })
    const listed = { required_status_checks: { contexts: [] } }
    const table = [
      [{ status: 403 }, 'success', 'blocked', 'pending', 'blocked'],
      [{ status: 403 }, 'success', 'clean', 'success', 403],
      [{ status: 403 }, 'success', 'unstable', 'success', 403],
      [{ status: 403 }, 'failure', 'blocked', 'failure', 403],
      [{ status: 403 }, 'skipped', 'blocked', 'pending', 'blocked'],
      [{ status: 404 }, 'success', 'blocked', 'pending', 'blocked'],
      [{ status: 404 }, 'success', 'clean', 'success', 404],
      [{ status: 404 }, 'failure', 'blocked', 'failure', 404],
      // The list was read, so what is missing is no check.
      [listed, 'success', 'blocked', 'success', undefined]
    ] as const
    for (const [protection, conclusion, state, ci, requiredUnread] of table) {
      const f = github({ pulls: [ghPull({ mergeable_state: state })], runs: [run(conclusion)], protection: protection as Answer })
      const { pr } = await findGh(f)
      assert.ok(pr && pr !== 'none')
      assert.deepEqual([pr.ci, pr.requiredUnread, pr.ciSource], [ci, requiredUnread, undefined], JSON.stringify([protection, conclusion, state]))
      assert.equal(f.urls.length, 6, 'no further request')
    }
    const merged = ghPull({ mergeable_state: 'blocked', state: 'closed', merged_at: '2026-01-02T00:00:00Z' })
    assert.equal(((await findGh(github({ pulls: [merged], protection: { status: 403 } }))).pr as PrFact).ci, 'success', 'nothing blocks a merge that is done')
  })
  it('does not know the CI state while GitHub has not worked out whether it blocks the merge', async () => {
    const run = (conclusion: string) => ({ id: 1, name: 'build', status: 'completed', conclusion })
    for (const status of [403, 404] as const) {
      const table = [
        ['success', 'unknown', 'unknown', 'undecided'],
        ['success', undefined, 'unknown', 'undecided'],
        ['success', 'blocked', 'pending', 'blocked'],
        ['success', 'clean', 'success', status],
        ['failure', 'unknown', 'failure', status]
      ] as const
      for (const [conclusion, state, ci, requiredUnread] of table) {
        const { pr } = await findGh(github({ pulls: [ghPull({ mergeable_state: state })], runs: [run(conclusion)], protection: { status } }))
        assert.ok(pr && pr !== 'none')
        assert.deepEqual([pr.ci, pr.requiredUnread, pr.ciSource], [ci, requiredUnread, undefined], JSON.stringify([status, conclusion, state]))
      }
    }
    const read = github({ pulls: [ghPull({ mergeable_state: 'unknown' })], runs: [run('success')] })
    assert.equal(((await findGh(read)).pr as PrFact).ci, 'success', 'the list was read, so nothing hides')
    const merged = ghPull({ mergeable_state: 'unknown', state: 'closed', merged_at: '2026-01-02T00:00:00Z' })
    assert.equal(((await findGh(github({ pulls: [merged], protection: { status: 403 } }))).pr as PrFact).ci, 'success', 'GitHub works nothing out for a merge that is done')
  })
  it('asks again for a CI state that GitHub had not worked out', async () => {
    const f = github({ pulls: [ghPull({ mergeable_state: 'unknown' })], protection: { status: 403 } })
    const look = createPrFactCache(sources(f))
    await look('github.com', 'owner/repo', 'fix-x')
    const asked = f.urls.length
    await look('github.com', 'owner/repo', 'fix-x')
    assert.ok(f.urls.length > asked)
  })
  it('gives the same CI state on every pass when the token may never read the required checks', async () => {
    const f = github({ protection: { status: 403 } })
    const look = createPrFactCache(sources(f))
    for (let pass = 0; pass < 4; pass++) {
      const { pr } = await look('github.com', 'owner/repo', 'fix-x', undefined, { fresh: true })
      assert.ok(pr && pr !== 'none')
      assert.deepEqual([pr.ci, pr.ciSource, pr.requiredUnread], ['success', undefined, 403])
    }
    const asked = f.urls.length
    await look('github.com', 'owner/repo', 'fix-x')
    assert.equal(f.urls.length, asked, 'it is kept like any answer')
  })
  it('never says a pull request does not exist, or is the branch\'s last one, from a full page that lacks it', async () => {
    const other = ghPull({ head: { sha: OTHER, ref: 'other', repo: { full_name: 'owner/repo' } } })
    const old = ghPull({ number: 9, state: 'closed', head: { sha: OTHER, ref: 'fix-x', repo: { full_name: 'owner/repo' } } })
    const find = (pulls: Record<string, any>[], tip?: string) => findPrFact(sources(github({ pulls })), 'github.com', 'owner/repo', 'fix-x', tip)
    const failed = { pr: null, source: 'error' }
    assert.deepEqual(await find(Array(100).fill(other)), failed)
    assert.deepEqual(await find([old, ...Array(99).fill(other)], HEAD), failed)
    assert.equal((await find([old, ...Array(98).fill(other)], HEAD)).source, 'ok')
    assert.equal((await find([ghPull(), ...Array(99).fill(other)], HEAD)).source, 'ok')
  })
  it('takes the merged pull request whose head is the tip when a branch name was reused', async () => {
    const merged = (number: number, sha: string, day: string) =>
      ghPull({ number, state: 'closed', merged_at: day, updated_at: day, head: { sha, ref: 'fix-x', repo: { full_name: 'owner/repo' } } })
    const pulls = [merged(9, OTHER, '2026-03-01T00:00:00Z'), merged(8, HEAD, '2026-02-01T00:00:00Z')]
    const number = async (tip?: string, list = pulls) => ((await findPrFact(sources(github({ pulls: list })), 'github.com', 'owner/repo', 'fix-x', tip)).pr as { number: number }).number
    assert.equal(await number(HEAD), 8)
    assert.equal(await number(), 9)
    assert.equal(await number(BASE), 9, 'no head is the tip')
    assert.equal(await number(HEAD, [...pulls, ghPull({ number: 7, head: { sha: BASE, ref: 'fix-x', repo: { full_name: 'owner/repo' } } })]), 7, 'an open one wins')
  })
  it('is an error on 404, a rate limit, a network failure and an odd answer, and never shows the token', async () => {
    for (const [a, failure] of [[{ status: 404 }, 'refused'], [{ status: 403, body: 'API rate limit exceeded' }, 'limited'], [new Error(`refused ${TOKEN}`), 'unreachable'], [{ odd: true }, 'notUnderstood']] as const) {
      const got = await findGh(fake(() => a))
      assert.deepEqual(got, { pr: null, source: 'error', failure })
      assert.ok(!JSON.stringify(got).includes(TOKEN))
    }
  })
  it('is unconfigured without a token, with no request', async () => {
    const f = github({})
    assert.deepEqual(await findGh(f, { githubToken: () => null }), { pr: null, source: 'unconfigured' })
    assert.deepEqual(await findGh(f, { githubToken: undefined }), { pr: null, source: 'unconfigured' })
    assert.equal(f.urls.length, 0)
    const throws = () => { throw new Error(TOKEN) }
    assert.deepEqual(await findGh(f, { githubToken: throws }), { pr: null, source: 'unconfigured' })
  })
})

// --- Forgejo / Gitea ---

const gtPull = (label: string, extra: Record<string, unknown> = {}) => ({
  number: 3,
  state: 'open',
  html_url: 'https://forge.example/owner/repo/pulls/3',
  draft: false,
  merged: false,
  mergeable: true,
  updated_at: '2026-01-01T00:00:00Z',
  head: { label, ref: label, sha: HEAD, repo_id: 1 },
  base: { ref: 'main', sha: BASE, repo_id: 1 },
  ...extra
})

interface GtWorld {
  open?: unknown[][]
  closed?: unknown[][]
  status?: Answer
}

function gitea(w: GtWorld): Fake {
  return fake((u) => {
    if (u.pathname.endsWith('/status')) return w.status === undefined ? { state: 'success', total_count: 1, statuses: [{ context: 'ci', status: 'success' }] } : w.status
    const pages = u.searchParams.get('state') === 'open' ? w.open : w.closed
    return pages?.[Number(u.searchParams.get('page')) - 1] ?? []
  })
}
const findGt = (f: Fake, extra: Partial<ForgeSources> = {}) => findPrFact(sources(f, extra), 'forge.example', 'owner/repo', 'fix-x')
const fullPage = Array.from({ length: 50 }, (_, i) => gtPull(`other-${i}`))

describe('findPrFact on Forgejo or Gitea', () => {
  it('finds the branch on the second page', async () => {
    const f = gitea({ open: [fullPage, [gtPull('fix-x')]] })
    assert.deepEqual(await findGt(f), {
      pr: { number: 3, url: 'https://forge.example/owner/repo/pulls/3', head: HEAD, base: 'main', draft: false, merged: false, closed: false, mergeable: 'yes', ci: 'success', ciFailing: [] },
      source: 'ok'
    })
    assert.equal(f.urls[0].pathname, '/api/v1/repos/owner/repo/pulls')
  })
  it('finds a merged one whose branch is deleted', async () => {
    const head = { label: 'fix-x', ref: 'refs/pull/3/head', sha: HEAD, repo_id: 1 }
    const { pr } = await findGt(gitea({ closed: [[gtPull('x', { head, state: 'closed', merged: true })]] }))
    assert.ok(pr && pr !== 'none')
    assert.deepEqual([pr.merged, pr.closed], [true, true])
  })
  it('is none with no match, and does not take a fork', async () => {
    const fork = gtPull('fix-x', { head: { label: 'fix-x', ref: 'fix-x', sha: HEAD, repo_id: 2 } })
    assert.deepEqual(await findGt(gitea({ open: [[fork]] })), { pr: 'none', source: 'ok' })
  })
  it('does not say none when it could not see every open pull request', async () => {
    assert.deepEqual(await findGt(gitea({ open: Array(9).fill(fullPage) })), { pr: null, source: 'error' })
    assert.deepEqual(await findGt(gitea({ open: [[null]] })), { pr: null, source: 'error' })
    assert.deepEqual(await findGt(gitea({ closed: [[null]] })), { pr: null, source: 'error' })
  })
  it('takes the open one over a closed one, and among closed ones the one whose head is the tip', async () => {
    const closed = (number: number, sha: string) =>
      gtPull('fix-x', { number, state: 'closed', merged: true, head: { label: 'fix-x', ref: `refs/pull/${number}/head`, sha, repo_id: 1 } })
    const number = async (w: GtWorld, tip?: string) => ((await findPrFact(sources(gitea(w)), 'forge.example', 'owner/repo', 'fix-x', tip)).pr as { number: number }).number
    assert.equal(await number({ open: [[gtPull('fix-x')]], closed: [[closed(9, HEAD)]] }, HEAD), 3)
    const world = { closed: [[closed(9, OTHER), ...fullPage.slice(1)], [closed(8, HEAD)]] }
    assert.equal(await number(world, HEAD), 8, 'also on the next page')
    assert.equal(await number(world), 9)
    assert.equal(await number(world, BASE), 9)
  })
  it('does not say none, or name an older one, when the search of closed ones stops at its page limit', async () => {
    const closed = (sha: string) => gtPull('fix-x', { number: 9, state: 'closed', merged: true, head: { label: 'fix-x', ref: 'refs/pull/9/head', sha, repo_id: 1 } })
    const find = (f: Fake) => findPrFact(sources(f), 'forge.example', 'owner/repo', 'fix-x', HEAD)
    const failed = { pr: null, source: 'error' }
    const f = gitea({ closed: [fullPage, fullPage, [closed(HEAD)]] })
    assert.deepEqual(await find(f), failed, 'the merged one is on page three')
    assert.equal(f.urls.filter((u) => u.searchParams.get('state') === 'closed').length, 2)
    assert.deepEqual(await findGt(gitea({ closed: Array(9).fill(fullPage) })), failed)
    assert.deepEqual(await find(gitea({ closed: [[closed(OTHER), ...fullPage.slice(1)], fullPage] })), failed)
    assert.deepEqual(await find(gitea({ closed: [[closed(OTHER), null]] })), failed, 'the unreadable entry may be the one')
    assert.equal((await find(gitea({ closed: [[closed(OTHER)]] }))).source, 'ok')
  })
  it('does not call a draft conflicted: the forge reports every draft as not mergeable', async () => {
    const mergeable = async (extra: Record<string, unknown>) => ((await findGt(gitea({ open: [[gtPull('fix-x', extra)]] }))).pr as { mergeable: string }).mergeable
    assert.equal(await mergeable({ mergeable: false }), 'unknown', 'one look cannot tell a conflict from a check in progress')
    assert.equal(await mergeable({ mergeable: false, draft: true }), 'unknown')
    assert.equal(await mergeable({ mergeable: undefined }), 'unknown')
  })
  it('says that a conflict is suspected after one look, and only then', async () => {
    const suspected = async (extra: Record<string, unknown>) => ((await findGt(gitea({ open: [[gtPull('fix-x', extra)]] }))).pr as { conflictSuspected?: boolean }).conflictSuspected
    assert.equal(await suspected({ mergeable: false }), true)
    for (const extra of [{}, { mergeable: undefined }, { mergeable: false, draft: true }]) assert.equal(await suspected(extra), undefined, JSON.stringify(extra))
  })
  it('maps the commit statuses', async () => {
    const ci = async (status: Answer) => {
      const { pr } = await findGt(gitea({ open: [[gtPull('fix-x')]], status }))
      assert.ok(pr && pr !== 'none')
      return [pr.ci, pr.ciFailing]
    }
    const of = (...states: string[]) => ({ total_count: states.length, statuses: states.map((s, i) => ({ context: `c${i}`, status: s })) })
    assert.deepEqual(await ci(of('success', 'skipped')), ['success', []])
    assert.deepEqual(await ci(of('pending', 'error', 'failure')), ['failure', ['c1', 'c2']])
    assert.deepEqual(await ci(of('success', 'pending', 'warning')), ['pending', []])
    assert.deepEqual(await ci(of('success', 'warning')), ['unknown', []])
    assert.deepEqual(await ci(of('skipped')), ['none', []])
    assert.deepEqual(await ci(of()), ['none', []])
    assert.deepEqual(await ci({ state: '', total_count: 0, statuses: null }), ['none', []], 'how these forges write an empty list')
    for (const odd of [null, [], 'x', {}, { message: 'odd' }, { statuses: null }, { total_count: 1, statuses: null }, { statuses: {} }, { statuses: [null] }]) {
      assert.deepEqual(await ci(odd), ['unknown', []], JSON.stringify(odd))
    }
    assert.deepEqual(await ci({ ...of('success'), total_count: 40 }), ['unknown', []])
  })
  it('tells an answer about CI it could not read from a state that is not known', async () => {
    const source = async (status: Answer) => {
      const { pr } = await findGt(gitea({ open: [[gtPull('fix-x')]], status }))
      return pr && pr !== 'none' ? [pr.ci, pr.ciSource] : pr
    }
    assert.deepEqual(await source({ message: 'odd' }), ['unknown', 'error'])
    assert.deepEqual(await source({ total_count: 1, statuses: [{ context: 'c', status: 'warning' }] }), ['unknown', undefined])
  })
  it('keeps the pull request when the request for its CI state fails', async () => {
    for (const [status, outcome] of [[{ status: 404 }, 'refused'], [{ status: 500 }, 'unreachable'], [new Error('reset'), 'unreachable']] as const) {
      const meter = createForgeMeter()
      const { pr, source } = await findGt(gitea({ open: [[gtPull('fix-x')]], status }), { meter })
      assert.ok(pr && pr !== 'none')
      assert.deepEqual([source, pr.number, pr.mergeable, pr.ci, pr.ciSource, pr.ciFailing], ['ok', 3, 'yes', 'unknown', 'error', []])
      const [reads] = meter.take()
      assert.deepEqual([reads.answered, reads[outcome]], [1, 1])
    }
  })
  it('is an error when a list cannot be read', async () => {
    assert.deepEqual(await findGt(fake(() => ({ status: 500 }))), { pr: null, source: 'error', failure: 'unreachable' })
  })
  it('is unconfigured for another host, no token, and an API URL that is not https', async () => {
    const f = gitea({})
    const want = { pr: null, source: 'unconfigured' }
    assert.deepEqual(await findPrFact(sources(f), 'other.example', 'owner/repo', 'fix-x'), want)
    assert.deepEqual(await findGt(f, { gitea: { apiUrl: API, token: () => null } }), want)
    assert.deepEqual(await findGt(f, { gitea: { apiUrl: 'http://forge.example/api/v1/', token: () => TOKEN } }), want)
    assert.deepEqual(await findGt(f, { gitea: { apiUrl: 'nonsense', token: () => TOKEN } }), want)
    assert.equal(f.urls.length, 0)
  })
  it('allows plain http on loopback, and a base URL without a final slash', async () => {
    const f = gitea({ open: [[gtPull('fix-x')]] })
    const got = await findPrFact(sources(f, { gitea: { apiUrl: 'http://127.0.0.1:3000/api/v1', token: () => TOKEN } }), '127.0.0.1', 'owner/repo', 'fix-x')
    assert.equal(got.source, 'ok')
    assert.equal(f.urls[0].pathname, '/api/v1/repos/owner/repo/pulls')
  })
})

describe('createPrFactCache', () => {
  it('answers from memory within the time limit, per branch, and shares a read in progress', async () => {
    let now = 0
    const f = gitea({ open: [[gtPull('fix-x')]] })
    const find = createPrFactCache(sources(f, { now: () => now }), 1000)
    const [a, b] = await Promise.all([find('forge.example', 'owner/repo', 'fix-x'), find('forge.example', 'owner/repo', 'fix-x')])
    assert.deepEqual(a, b)
    const used = f.urls.length
    assert.equal(used, 2, 'one list and one status call')
    now = 999
    await find('forge.example', 'owner/repo', 'fix-x')
    assert.equal(f.urls.length, used)
    await find('forge.example', 'owner/repo', 'other')
    assert.ok(f.urls.length > used)
    const later = f.urls.length
    now = 1000
    await find('forge.example', 'owner/repo', 'fix-x')
    assert.ok(f.urls.length > later)
  })
  it('keeps no answer whose CI state was not read', async () => {
    let status: Answer = { status: 500 }
    const f = fake((u) => (u.pathname.endsWith('/status') ? status : [gtPull('fix-x')]))
    const find = createPrFactCache(sources(f))
    const ci = async () => ((await find('forge.example', 'owner/repo', 'fix-x')).pr as PrFact).ci
    assert.equal(await ci(), 'unknown')
    status = { total_count: 1, statuses: [{ context: 'ci', status: 'success' }] }
    assert.equal(await ci(), 'success')
  })
  it('keeps answers for different tips apart', async () => {
    const f = gitea({ open: [[gtPull('fix-x')]] })
    const find = createPrFactCache(sources(f))
    await find('forge.example', 'owner/repo', 'fix-x', HEAD)
    const used = f.urls.length
    await find('forge.example', 'owner/repo', 'fix-x', HEAD)
    assert.equal(f.urls.length, used)
    await find('forge.example', 'owner/repo', 'fix-x', OTHER)
    assert.ok(f.urls.length > used)
  })
  describe('with a fresh read', () => {
    /** One open pull request whose CI is `ci.state`; a CI answer already given waits for `gate` when it is set. */
    const world = () => {
      const ci = { state: 'success' as string, down: false, gate: null as Promise<void> | null }
      const f = fake((u) => (ci.down ? { status: 500 } : u.pathname.endsWith('/status') ? { total_count: 1, statuses: [{ context: 'ci', status: ci.state }] } : [gtPull('fix-x')]))
      const fetchFn: FetchFn = async (url, init) => {
        const res = await f.fetchFn(url, init)
        const body = await res.json()
        if (ci.gate && url.endsWith('/status')) await ci.gate
        return { ...res, json: async () => body }
      }
      const find = createPrFactCache(sources({ ...f, fetchFn }))
      const read = async (fresh?: boolean) => {
        const { pr, source } = await find('forge.example', 'owner/repo', 'fix-x', HEAD, ...(fresh === undefined ? [] : [{ fresh }]))
        return pr && pr !== 'none' ? pr.ci : source
      }
      return { ci, f, read }
    }
    it('sees a CI failure behind a green answer, and replaces that answer', async () => {
      const { ci, f, read } = world()
      assert.equal(await read(), 'success')
      ci.state = 'failure'
      assert.equal(await read(), 'success', 'from memory')
      assert.equal(await read(false), 'success')
      assert.equal(await read(true), 'failure')
      const used = f.urls.length
      assert.equal(await read(), 'failure')
      assert.equal(f.urls.length, used)
    })
    it('drops the old answer when it fails', async () => {
      const { ci, read } = world()
      assert.equal(await read(), 'success')
      ci.down = true
      assert.equal(await read(true), 'error')
      assert.equal(await read(), 'error')
    })
    it('does not join a read that began earlier, nor lets that one overwrite it', async () => {
      const { ci, read } = world()
      let open = (): void => {}
      ci.gate = new Promise((resolve) => (open = resolve))
      const old = read()
      await new Promise((resolve) => setImmediate(resolve))
      ci.gate = null
      ci.state = 'failure'
      assert.equal(await read(true), 'failure')
      open()
      assert.equal(await old, 'success', 'the read that was overtaken')
      assert.equal(await read(), 'failure')
    })
  })
  it('reports a Forgejo conflict only after two looks a minute apart at the same head', async () => {
    let now = 0
    let extra: Record<string, unknown> = { mergeable: false }
    const f = fake((u) => (u.pathname.endsWith('/status') ? null : [gtPull('fix-x', extra)]))
    const find = createPrFactCache(sources(f, { now: () => now }), 10_000)
    const at = async (ms: number): Promise<string> => {
      now = ms
      const { mergeable, conflictSuspected } = (await find('forge.example', 'owner/repo', 'fix-x')).pr as { mergeable: string; conflictSuspected?: boolean }
      assert.equal(conflictSuspected, mergeable === 'unknown' ? true : undefined)
      return mergeable
    }
    assert.equal(await at(0), 'unknown')
    assert.equal(await at(30_000), 'unknown')
    assert.equal(await at(61_000), 'no')
    extra = { mergeable: false, head: { label: 'fix-x', ref: 'fix-x', sha: OTHER, repo_id: 1 } }
    assert.equal(await at(80_000), 'unknown', 'a new head starts again')
    assert.equal(await at(141_000), 'no')
    extra = { ...extra, mergeable: true }
    assert.equal(await at(160_000), 'yes')
    extra = { ...extra, mergeable: false }
    assert.equal(await at(230_000), 'unknown', 'a clean look starts again')
  })
  it('forgets a conflict nobody looked at for a day, and the oldest above the limit', async () => {
    const memory = createConflictMemory(3)
    assert.equal(memory('a', HEAD, true, 0), false)
    assert.equal(memory('a', HEAD, true, MINUTE), true, 'control: confirmed')
    assert.equal(memory('a', HEAD, true, 2 * DAY), false, 'starts again after a day without a look')
    for (const key of ['b', 'c', 'd']) memory(key, HEAD, true, 2 * DAY + 1)
    assert.equal(memory.size(), 3)
    assert.equal(memory('d', HEAD, true, 2 * DAY + 2 * MINUTE), true)
    assert.equal(memory('a', HEAD, true, 2 * DAY + 2 * MINUTE), false, 'dropped for d')
  })
  it('keeps a limited number of answers', async () => {
    const f = gitea({ open: [[gtPull('fix-x')]] })
    const find = createPrFactCache(sources(f))
    const ask = (branch: string) => find('forge.example', 'owner/repo', branch)
    await ask('first')
    for (let i = 0; i < MAX_KEPT_ANSWERS; i++) await ask(`b${i}`)
    const used = f.urls.length
    await ask(`b${MAX_KEPT_ANSWERS - 1}`)
    assert.equal(f.urls.length, used)
    await ask('first')
    assert.ok(f.urls.length > used, 'the oldest made room')
  })
  it('does not keep an error', async () => {
    let down = true
    const f = fake(() => (down ? { status: 500 } : []))
    const find = createPrFactCache(sources(f))
    assert.equal((await find('forge.example', 'owner/repo', 'fix-x')).source, 'error')
    down = false
    assert.deepEqual(await find('forge.example', 'owner/repo', 'fix-x'), { pr: 'none', source: 'ok' })
  })
})

describe('remoteMatchesPin', () => {
  const cases: Array<[Parameters<typeof remoteMatchesPin>[0], string, string, boolean]> = [
    [undefined, 'forge.example', 'owner/repo', true],
    [null, 'forge.example', 'owner/repo', true],
    [{}, 'forge.example', 'owner/repo', true],
    [{ repo: 'owner/repo' }, 'any.example', 'owner/repo', true],
    [{ repo: 'Owner/Repo.git' }, 'any.example', 'owner/repo', true],
    [{ repo: 'owner/repo' }, 'any.example', 'OWNER/repo.git', true],
    [{ repo: 'owner/repo' }, 'any.example', 'fork/repo', false],
    [{ repo: 'owner/repo' }, 'any.example', 'owner/repo2', false],
    [{ repo: 'owner/repo' }, 'any.example', '', false],
    [{ repo: 'owner/repo', host: 'Forge.Example' }, 'forge.example', 'owner/repo', true],
    [{ repo: 'owner/repo', host: 'forge.example' }, 'evil.example', 'owner/repo', false],
    [{ repo: 'owner/repo', host: 'forge.example:3000' }, 'evil.example', 'owner/repo', false],
    [{ repo: 'owner/repo', host: 'forge.example:3000' }, 'forge.example', 'fork/repo', false],
    ...['https://forge.example:3000/owner/repo.git', 'https://forge.example/owner/repo', 'ssh://git@forge.example:2222/owner/repo.git', 'git@forge.example:owner/repo.git'].map((url): [Parameters<typeof remoteMatchesPin>[0], string, string, boolean] => {
      const { host, repo } = parseRemoteUrl(url)!
      return [{ repo: 'owner/repo', host: 'Forge.example:3000' }, host, repo, true]
    })
  ]
  for (const [pin, host, repo, want] of cases) {
    it(`${JSON.stringify(pin)} and ${host} ${repo} is ${want}`, () => assert.equal(remoteMatchesPin(pin, host, repo), want))
  }
})

// --- Review verdicts ---

const tmpDirs: string[] = []
function runs(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'driver-forge-'))
  tmpDirs.push(dir)
  return dir
}

function writeRun(dir: string, head: string, verdict: 'clean' | 'findings', round: number, finishedAt = '2026-01-01T01:00:00.000Z', folder = `owner__repo-7-${head.slice(0, 12)}`): string {
  const providers: ProviderVerdict[] = [{ name: 'codex', verdict, errorKind: null }]
  const out = path.join(dir, folder)
  writeVerdictFile(out, {
    schema: 1, kind: 'whole', repo: 'owner/repo', number: 7, head, base: BASE, diffHash: 'd'.repeat(64), round, ci: 'success',
    verdict, errorKind: null, providers, startedAt: '2026-01-01T00:00:00.000Z', finishedAt
  })
  return out
}

function writeDelta(dir: string, head: string, fromHead: string, round: number, finishedAt: string, verdict: 'clean' | 'findings' = 'clean'): string {
  const out = path.join(dir, `owner__repo-7-${head.slice(0, 12)}-delta-${fromHead.slice(0, 12)}`)
  writeVerdictFile(out, {
    schema: 1, kind: 'delta', repo: 'owner/repo', number: 7, head, base: BASE, fromHead, deltaHash: 'f'.repeat(64), diffHash: 'd'.repeat(64), round, ci: 'success',
    verdict, errorKind: null, providers: [{ name: 'codex', verdict, errorKind: null }], files: [{ path: 'a.ts', oldPath: null, status: 'M', binary: false, hunks: [] }],
    fullTextFiles: ['a.ts'], coverage: { ok: true, problems: [] }, startedAt: '2026-01-01T00:00:00.000Z', finishedAt
  })
  return out
}

/** A whole-PR run whose only reviewer failed. */
function writeFailed(dir: string, head: string, finishedAt: string): void {
  writeVerdictFile(path.join(dir, `owner__repo-7-${head.slice(0, 12)}`), {
    schema: 1, kind: 'whole', repo: 'owner/repo', number: 7, head, base: BASE, diffHash: 'd'.repeat(64), round: 3, ci: 'success',
    verdict: 'error', errorKind: 'timeout', providers: [{ name: 'codex', verdict: 'error', errorKind: 'timeout' }], startedAt: '2026-01-01T00:00:00.000Z', finishedAt
  })
}

describe('reviewFactFor', () => {
  after(() => tmpDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

  it('reads a clean verdict', () => {
    const dir = runs()
    const runDir = writeRun(dir, HEAD, 'clean', 1)
    assert.deepEqual(reviewFactFor(dir, 'owner/repo', 7, HEAD), { review: { head: HEAD, verdict: 'clean', round: 1, scope: 'whole', basis: 'whole', runDir }, source: 'ok' })
    assert.equal((reviewFactFor(dir, 'Owner/Repo', 7, HEAD).review as { verdict: string }).verdict, 'clean')
  })
  it('reads findings of round 2', () => {
    const dir = runs()
    writeRun(dir, OTHER, 'findings', 1)
    const runDir = writeRun(dir, HEAD, 'findings', 2)
    assert.deepEqual(reviewFactFor(dir, 'owner/repo', 7, HEAD).review, { head: HEAD, verdict: 'findings', round: 2, scope: 'whole', basis: 'whole', runDir })
  })
  it('counts whole-PR rounds only, and marks a delta run', () => {
    const dir = runs()
    writeRun(dir, OTHER, 'findings', 1, '2026-01-01T01:00:00.000Z')
    writeRun(dir, BASE, 'findings', 2, '2026-01-01T02:00:00.000Z')
    const delta = writeDelta(dir, HEAD, BASE, 3, '2026-01-01T03:00:00.000Z')
    assert.deepEqual(reviewFactFor(dir, 'owner/repo', 7, HEAD).review, { head: HEAD, verdict: 'clean', round: 2, scope: 'delta', fromHead: BASE, basis: 'delta-unanchored', runDir: delta })
    const next = 'e'.repeat(40)
    writeRun(dir, next, 'clean', 4, '2026-01-01T04:00:00.000Z')
    assert.equal((reviewFactFor(dir, 'owner/repo', 7, next).review as { round: number }).round, 3)
    assert.equal((reviewFactFor(dir, 'owner/repo', 7, HEAD).review as { round: number }).round, 2, 'a later whole round is not counted')
  })
  describe('says what a delta verdict rests on', () => {
    const sha = (c: string) => c.repeat(40)
    const at = (hour: number) => `2026-01-01T${String(hour).padStart(2, '0')}:00:00.000Z`
    const [R1, R2, R3, D1, D2] = ['1', '2', '3', '4', '5'].map(sha)
    const rounds = (dir: string, ...heads: string[]) => heads.forEach((h, i) => writeRun(dir, h, 'findings', i + 1, at(i + 1)))
    const basis = (dir: string, head: string) => (reviewFactFor(dir, 'owner/repo', 7, head).review as { basis: string }).basis
    const cases: Array<[string, (dir: string) => void, string, string]> = [
      ['a delta from the third whole round', (d) => { rounds(d, R1, R2, R3); writeDelta(d, D1, R3, 4, at(5)) }, D1, 'delta-chain'],
      ['a delta from a delta from the third whole round', (d) => { rounds(d, R1, R2, R3); writeDelta(d, D1, R3, 4, at(5), 'findings'); writeDelta(d, D2, D1, 5, at(6)) }, D2, 'delta-chain'],
      ['a delta after no whole round', (d) => { writeDelta(d, D1, R3, 1, at(5)) }, D1, 'delta-unanchored'],
      ['a delta after two whole rounds', (d) => { rounds(d, R1, R2); writeDelta(d, D1, R2, 3, at(5)) }, D1, 'delta-unanchored'],
      ['a third whole round that came after the delta', (d) => { rounds(d, R1, R2); writeDelta(d, D1, R2, 3, at(5)); writeRun(d, R3, 'findings', 4, at(6)) }, D1, 'delta-unanchored'],
      ['a delta from a head nobody reviewed', (d) => { rounds(d, R1, R2, R3); writeDelta(d, D2, D1, 4, at(5)) }, D2, 'delta-unanchored'],
      ['a delta from a round before the last one', (d) => { rounds(d, R1, R2, R3); writeDelta(d, D1, R2, 4, at(5)) }, D1, 'delta-unanchored'],
      ['a gap in the chain', (d) => { rounds(d, R1, R2, R3); writeDelta(d, D1, sha('6'), 4, at(5)); writeDelta(d, D2, D1, 5, at(6)) }, D2, 'delta-unanchored'],
      ['a link that was reviewed only later', (d) => { rounds(d, R1, R2, R3); writeDelta(d, D2, D1, 4, at(5)); writeDelta(d, D1, R3, 5, at(6)) }, D2, 'delta-unanchored'],
      ['deltas that start from each other', (d) => { rounds(d, R1, R2, R3); writeDelta(d, D1, D2, 4, at(5)); writeDelta(d, D2, D1, 5, at(5)) }, D1, 'delta-unanchored'],
      ['a last round whose reviewers failed', (d) => { rounds(d, R1, R2); writeFailed(d, R3, at(3)); writeDelta(d, D1, R3, 4, at(5)) }, D1, 'delta-unanchored']
    ]
    for (const [name, write, head, want] of cases) {
      it(`${name}: ${want}`, () => {
        const dir = runs()
        write(dir)
        assert.equal(basis(dir, head), want)
      })
    }
    it('takes the number of whole rounds a delta needs from the caller, which passes the review process\'s round cap', () => {
      const dir = runs()
      rounds(dir, R1, R2)
      writeDelta(dir, D1, R2, 3, at(5))
      const basisWith = (minWhole: number) => (reviewFactFor(dir, 'owner/repo', 7, D1, Date.now(), minWhole).review as { basis: string }).basis
      assert.equal(basisWith(2), 'delta-chain')
      assert.equal(basisWith(3), 'delta-unanchored')
      assert.equal(basis(dir, D1), 'delta-unanchored', 'three by default')
    })
    it('and prefers the whole review, then the chained delta, when a head has several clean runs', () => {
      const dir = runs()
      rounds(dir, R1, R2, R3)
      writeDelta(dir, D1, R3, 4, at(5))
      writeDelta(dir, D1, R1, 4, at(6))
      const review = reviewFactFor(dir, 'owner/repo', 7, D1).review as { basis: string; fromHead?: string }
      assert.deepEqual([review.basis, review.fromHead], ['delta-chain', R3])
      writeRun(dir, D1, 'clean', 4, at(4))
      const whole = reviewFactFor(dir, 'owner/repo', 7, D1).review as { basis: string; fromHead?: string }
      assert.deepEqual([whole.basis, 'fromHead' in whole], ['whole', false])
    })
  })
  it('counts no verdict of another kind as a whole review, wherever it lies', () => {
    const dir = runs()
    const [first, second, third] = ['1', '2', '3'].map((c) => c.repeat(40))
    const at = '2026-01-01T02:00:00.000Z'
    writeRun(dir, first, 'findings', 1)
    writeRun(dir, second, 'findings', 2)
    const work: WorkVerdictFile = { schema: 1, kind: 'work', repo: 'owner/repo', branch: 'feat/x', head: third, base: BASE, baseRef: 'origin/main', fromHead: null, diffHash: 'd'.repeat(64), round: 1, verdict: 'clean', errorKind: null, providers: [{ name: 'codex', verdict: 'clean', errorKind: null }], startedAt: at, finishedAt: at }
    writeVerdictFile(path.join(dir, `owner__repo-7-${third.slice(0, 12)}`), work)
    writeDelta(dir, HEAD, third, 3, '2026-01-01T03:00:00.000Z')
    const review = reviewFactFor(dir, 'owner/repo', 7, HEAD).review as { basis: string; round: number }
    assert.deepEqual([review.basis, review.round], ['delta-unanchored', 2])
    assert.equal(reviewFactFor(dir, 'owner/repo', 7, third).review, 'none')
    writeRun(dir, third, 'clean', 3, at)
    assert.equal((reviewFactFor(dir, 'owner/repo', 7, HEAD).review as { basis: string }).basis, 'delta-chain', 'a whole review there does count')
  })
  it('takes the run that finished last on a head', () => {
    const dir = runs()
    writeRun(dir, HEAD, 'findings', 1)
    const runDir = writeRun(dir, HEAD, 'clean', 1, '2026-01-01T02:00:00.000Z', `owner__repo-7-${HEAD.slice(0, 12)}-again`)
    assert.equal((reviewFactFor(dir, 'owner/repo', 7, HEAD).review as { runDir: string }).runDir, runDir)
  })
  describe('with several runs on one head', () => {
    const T1 = '2026-01-01T01:00:00.000Z'
    const T2 = '2026-01-01T02:00:00.000Z'
    const again = `owner__repo-7-${HEAD.slice(0, 12)}-again`
    const verdictOf = (dir: string) => (reviewFactFor(dir, 'owner/repo', 7, HEAD).review as { verdict: string }).verdict
    it('lets a later whole-PR clean run replace findings, and nothing else', () => {
      const cases: Array<[string, (dir: string) => void, string]> = [
        ['whole findings, later whole clean', (d) => { writeRun(d, HEAD, 'findings', 1, T1); writeRun(d, HEAD, 'clean', 1, T2, again) }, 'clean'],
        ['whole clean, later whole findings', (d) => { writeRun(d, HEAD, 'clean', 1, T1); writeRun(d, HEAD, 'findings', 1, T2, again) }, 'findings'],
        ['both at the same time', (d) => { writeRun(d, HEAD, 'clean', 1, T1); writeRun(d, HEAD, 'findings', 1, T1, again) }, 'findings'],
        ['whole findings, later delta clean', (d) => { writeRun(d, HEAD, 'findings', 1, T1); writeDelta(d, HEAD, OTHER, 1, T2) }, 'findings'],
        ['whole clean, later delta findings', (d) => { writeRun(d, HEAD, 'clean', 1, T1); writeDelta(d, HEAD, OTHER, 1, T2, 'findings') }, 'findings'],
        ['delta findings, later whole clean', (d) => { writeDelta(d, HEAD, OTHER, 1, T1, 'findings'); writeRun(d, HEAD, 'clean', 1, T2) }, 'clean']
      ]
      for (const [name, write, want] of cases) {
        const dir = runs()
        write(dir)
        assert.equal(verdictOf(dir), want, name)
      }
    })
    it('is an error for a verdict from the future, whatever else is there', () => {
      const dir = runs()
      writeRun(dir, HEAD, 'findings', 1, T1)
      writeRun(dir, HEAD, 'clean', 1, '2099-01-01T00:00:00.000Z', again)
      assert.deepEqual(reviewFactFor(dir, 'owner/repo', 7, HEAD), { review: null, source: 'error' })
      const soon = runs()
      writeRun(soon, HEAD, 'clean', 1, T2)
      const at = (ms: number) => reviewFactFor(soon, 'owner/repo', 7, HEAD, Date.parse(T2) - ms).source
      assert.equal(at(5 * 60_000), 'ok', 'a clock five minutes off')
      assert.equal(at(5 * 60_000 + 1), 'error')
    })
  })
  it('is none for another head, another pull request, and a tool that never ran', () => {
    const dir = runs()
    writeRun(dir, OTHER, 'clean', 1)
    assert.deepEqual(reviewFactFor(dir, 'owner/repo', 7, HEAD), { review: 'none', source: 'ok' })
    assert.deepEqual(reviewFactFor(dir, 'owner/repo', 70, OTHER), { review: 'none', source: 'ok' })
    assert.deepEqual(reviewFactFor(path.join(dir, 'gone'), 'owner/repo', 7, HEAD), { review: 'none', source: 'ok' })
  })
  it('does not believe a folder name over the recorded head', () => {
    const dir = runs()
    writeRun(dir, OTHER, 'clean', 1, undefined, `owner__repo-7-${HEAD.slice(0, 12)}`)
    assert.deepEqual(reviewFactFor(dir, 'owner/repo', 7, HEAD), { review: 'none', source: 'ok' })
  })
  it('is none while a run has no verdict yet, and an error for a broken verdict', () => {
    const dir = runs()
    const run = path.join(dir, `owner__repo-7-${HEAD.slice(0, 12)}`)
    fs.mkdirSync(run)
    assert.equal(reviewFactFor(dir, 'owner/repo', 7, HEAD).review, 'none')
    fs.writeFileSync(path.join(run, 'verdict.json'), '{')
    assert.deepEqual(reviewFactFor(dir, 'owner/repo', 7, HEAD), { review: null, source: 'error' })
  })
  it('is unconfigured without a folder and an error when it cannot be read', () => {
    assert.deepEqual(reviewFactFor(null, 'owner/repo', 7, HEAD), { review: null, source: 'unconfigured' })
    const file = path.join(runs(), 'file')
    fs.writeFileSync(file, '')
    assert.deepEqual(reviewFactFor(file, 'owner/repo', 7, HEAD), { review: null, source: 'error' })
  })
})

describe('the merge commit of a merged pull request', () => {
  it('is read from GitHub and from Forgejo, and not from an open one', async () => {
    const sha = 'd'.repeat(40)
    const done = ghPull({ state: 'closed', merged_at: '2026-03-01T00:00:00Z', merge_commit_sha: sha })
    assert.equal(((await findGh(github({ pulls: [done] }))).pr as PrFact).mergeCommit, sha)
    // GitHub names a test merge commit on an open pull request too
    assert.equal(((await findGh(github({ pulls: [ghPull({ merge_commit_sha: sha })] }))).pr as PrFact).mergeCommit, undefined)
    const closed = gtPull('fix-x', { number: 9, state: 'closed', merged: true, merge_commit_sha: sha })
    assert.equal(((await findGt(gitea({ closed: [[closed]] }))).pr as PrFact).mergeCommit, sha)
  })
})
