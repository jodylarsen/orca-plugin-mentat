import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ForgeHttpError, type FetchFn } from './pr-review'
import { GITHUB_API_URL, collectGithubPrFacts, githubClient, type PrFacts } from './pr-lifecycle-forge'

const TOKEN = 'ghp_SECRETTOKENVALUE0123456789'
const HEAD = 'a'.repeat(40)
const OLD_HEAD = 'b'.repeat(40)
const BASE_SHA = 'c'.repeat(40)
const REQUIRED = 'Validate and test plugin'

interface World {
  /** Fields merged over the default open, clean pull request. */
  pull?: Record<string, unknown>
  checkRuns?: any[]
  statuses?: any[]
  /** Branch protection body, or an HTTP status to answer with. */
  protection?: any | number
  /** Reviews list, or an HTTP status to answer with. */
  reviews?: any[] | number
  /** Path suffix -> HTTP status to answer with (overrides the routes). */
  fail?: Record<string, number>
  /** Like fail, with response headers and a body (for rate-limit answers). */
  failDetail?: Record<string, { status: number; headers?: Record<string, string>; body?: unknown }>
  /** Rejects the fetch itself, like a network error. */
  reject?: (url: string) => Error | undefined
  calls: string[]
  headers: Array<Record<string, string>>
  redirects: Array<string | undefined>
}

function defaultPull(extra: Record<string, unknown> = {}) {
  return {
    number: 7,
    state: 'open',
    title: 'Add the thing',
    draft: false,
    merged: false,
    merged_at: null,
    merge_commit_sha: null,
    mergeable: true,
    mergeable_state: 'clean',
    head: { sha: HEAD, ref: 'feat-x', repo: { full_name: 'o/r' } },
    base: { sha: BASE_SHA, ref: 'main', repo: { full_name: 'o/r' } },
    ...extra
  }
}

const run = (name: string, status: string, conclusion: string | null = null, id = 1) => ({ id, name, status, conclusion })
const success = (name: string, id = 1) => run(name, 'completed', 'success', id)
const protectionBody = (contexts: string[], approvals?: number) => ({
  required_status_checks: { strict: false, contexts, checks: contexts.map((context) => ({ context, app_id: 15368 })) },
  ...(approvals === undefined ? {} : { required_pull_request_reviews: { required_approving_review_count: approvals } })
})

function world(w: Partial<World> = {}): World {
  return { calls: [], headers: [], redirects: [], ...w }
}

function paged(items: any[], key: string, u: URL) {
  const perPage = Number(u.searchParams.get('per_page') ?? 30)
  const page = Number(u.searchParams.get('page') ?? 1)
  const slice = items.slice((page - 1) * perPage, page * perPage)
  return { total_count: items.length, [key]: slice }
}

function mockFetch(w: World): FetchFn {
  return async (url, init) => {
    const u = new URL(url)
    w.calls.push(u.pathname + u.search)
    w.headers.push(init.headers)
    w.redirects.push(init.redirect)
    const rejected = w.reject?.(url)
    if (rejected) throw rejected
    const reply = (status: number, body: unknown = {}, headers: Record<string, string> = {}) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
      json: async () => body,
      text: async () => JSON.stringify(body)
    })
    const detailed = Object.entries(w.failDetail ?? {}).find(([suffix]) => u.pathname.endsWith(suffix))
    if (detailed) return reply(detailed[1].status, detailed[1].body ?? { message: 'forced' }, detailed[1].headers)
    const failing = Object.entries(w.fail ?? {}).find(([suffix]) => u.pathname.endsWith(suffix))
    if (failing) return reply(failing[1], { message: `forced ${failing[1]}` })
    const p = u.pathname
    if (p === '/repos/o/r/pulls/7') return reply(200, defaultPull(w.pull))
    if (p === `/repos/o/r/commits/${HEAD}/check-runs`) return reply(200, paged(w.checkRuns ?? [success(REQUIRED)], 'check_runs', u))
    if (p === `/repos/o/r/commits/${HEAD}/status`) {
      const statuses = w.statuses ?? []
      return reply(200, { state: 'pending', ...paged(statuses, 'statuses', u) })
    }
    if (p === '/repos/o/r/branches/main/protection') {
      const prot = w.protection === undefined ? protectionBody([REQUIRED]) : w.protection
      return typeof prot === 'number' ? reply(prot, { message: 'denied' }) : reply(200, prot)
    }
    if (p === '/repos/o/r/pulls/7/reviews') {
      const reviews = w.reviews ?? []
      return typeof reviews === 'number' ? reply(reviews) : reply(200, reviews.slice((Number(u.searchParams.get('page') ?? 1) - 1) * Number(u.searchParams.get('per_page') ?? 30), Number(u.searchParams.get('page') ?? 1) * Number(u.searchParams.get('per_page') ?? 30)))
    }
    return reply(404, { message: 'Not Found' })
  }
}

async function collect(w: World, opts?: Parameters<typeof collectGithubPrFacts>[3]): Promise<PrFacts> {
  return collectGithubPrFacts(githubClient(GITHUB_API_URL, TOKEN, mockFetch(w)), 'o/r', 7, opts)
}

describe('githubClient', () => {
  it('sends a bearer token, the API version header and refuses redirects', async () => {
    const w = world()
    await collect(w)
    assert.ok(w.headers.length > 0)
    for (const h of w.headers) {
      assert.equal(h.Authorization, `Bearer ${TOKEN}`)
      assert.equal(h['X-GitHub-Api-Version'], '2022-11-28')
      assert.equal(h.Accept, 'application/vnd.github+json')
    }
    assert.ok(w.redirects.every((r) => r === 'error'))
  })

  it('uses the public API URL constant and keeps a path prefix on enterprise URLs', async () => {
    assert.equal(GITHUB_API_URL, 'https://api.github.com/')
    const urls: string[] = []
    const fetchFn: FetchFn = async (url) => {
      urls.push(url)
      return { ok: true, status: 200, json: async () => ({}), text: async () => '' }
    }
    await githubClient('https://git.example/api/v3', TOKEN, fetchFn).json('repos/o/r')
    assert.deepEqual(urls, ['https://git.example/api/v3/repos/o/r'])
  })

  it('refuses to send a token over plain http to a non-loopback host', () => {
    assert.throws(() => githubClient('http://git.example/api/v3', TOKEN, mockFetch(world())), /https/)
    assert.doesNotThrow(() => githubClient('http://127.0.0.1:8080/', TOKEN, mockFetch(world())))
    assert.doesNotThrow(() => githubClient('http://[::1]:8080/', TOKEN, mockFetch(world())))
    assert.doesNotThrow(() => githubClient('http://localhost:8080/', TOKEN, mockFetch(world())))
    assert.throws(() => githubClient('http://[::2]:8080/', TOKEN, mockFetch(world())), /https/)
    assert.throws(() => githubClient('not a url', TOKEN, mockFetch(world())), /API URL/)
  })

  it('rejects an empty token', () => {
    assert.throws(() => githubClient(GITHUB_API_URL, '', mockFetch(world())), /token/)
  })
})

describe('collectGithubPrFacts: pull request facts', () => {
  it('reads head, base, baseSha, title and refs from the pull request', async () => {
    const f = await collect(world())
    assert.equal(f.forge, 'github')
    assert.equal(f.repo, 'o/r')
    assert.equal(f.number, 7)
    assert.equal(f.head, HEAD)
    assert.equal(f.headRef, 'feat-x')
    assert.equal(f.base, 'main')
    assert.equal(f.baseSha, BASE_SHA)
    assert.equal(f.title, 'Add the thing')
    assert.equal(f.draft, false)
    assert.equal(f.merged, false)
    assert.equal(f.closed, false)
    assert.equal(f.fromFork, false)
  })

  it('reports a draft pull request as draft', async () => {
    const f = await collect(world({ pull: { draft: true, mergeable_state: 'draft' } }))
    assert.equal(f.draft, true)
  })

  it('treats a configured WIP title prefix as draft, case-insensitively', async () => {
    const w = world({ pull: { title: '[wip] not ready' } })
    assert.equal((await collect(w)).draft, false)
    assert.equal((await collect(w, { wipPrefixes: ['WIP:', '[WIP]'] })).draft, true)
    assert.equal((await collect(world({ pull: { title: 'WIP: x' } }), { wipPrefixes: ['WIP:'] })).draft, true)
    assert.equal((await collect(world({ pull: { title: 'Awip: x' } }), { wipPrefixes: ['WIP:'] })).draft, false)
  })

  it('reports a merged pull request as merged and closed, with its merge commit', async () => {
    const f = await collect(world({ pull: { state: 'closed', merged: true, merged_at: '2026-12-25T00:00:00Z', merge_commit_sha: 'd'.repeat(40), mergeable: null, mergeable_state: 'unknown' } }))
    assert.equal(f.merged, true)
    assert.equal(f.closed, true)
    assert.equal(f.mergeCommit, 'd'.repeat(40))
  })

  it('reports a pull request closed without merge as closed, not merged, with no merge commit', async () => {
    const f = await collect(world({ pull: { state: 'closed', merged: false, merge_commit_sha: 'd'.repeat(40) } }))
    assert.equal(f.merged, false)
    assert.equal(f.closed, true)
    assert.equal(f.mergeCommit, null)
  })

  it('flags a pull request from a fork', async () => {
    const f = await collect(world({ pull: { head: { sha: HEAD, ref: 'x', repo: { full_name: 'someone/r' } } } }))
    assert.equal(f.fromFork, true)
    assert.equal(f.headRepo, 'someone/r')
  })

  it('treats a deleted head repository as a fork it cannot read', async () => {
    const f = await collect(world({ pull: { head: { sha: HEAD, ref: 'x', repo: null } } }))
    assert.equal(f.fromFork, true)
    assert.equal(f.headRepo, null)
  })

  it('rejects a pull request with no usable head sha', async () => {
    await assert.rejects(collect(world({ pull: { head: { sha: 'nope', ref: 'x' } } })), /head sha/)
  })

  it('validates the repository and the number before calling the API', async () => {
    const client = githubClient(GITHUB_API_URL, TOKEN, mockFetch(world()))
    await assert.rejects(collectGithubPrFacts(client, '../etc', 7), /OWNER\/REPO/)
    await assert.rejects(collectGithubPrFacts(client, 'o/r', 0), /pull request number/)
    await assert.rejects(collectGithubPrFacts(client, 'o/r', 1.5), /pull request number/)
  })
})

describe('collectGithubPrFacts: mergeable', () => {
  it('maps mergeable true with a known state to yes', async () => {
    const f = await collect(world())
    assert.equal(f.mergeable, 'yes')
    assert.equal(f.mergeableState, 'clean')
  })

  it('maps mergeable false (conflicts) to no', async () => {
    const f = await collect(world({ pull: { mergeable: false, mergeable_state: 'dirty' } }))
    assert.equal(f.mergeable, 'no')
  })

  it('maps mergeable null to unknown (wait one pass)', async () => {
    const f = await collect(world({ pull: { mergeable: null, mergeable_state: 'unknown' } }))
    assert.equal(f.mergeable, 'unknown')
  })

  it('maps mergeable_state unknown to unknown even when mergeable is true', async () => {
    const f = await collect(world({ pull: { mergeable: true, mergeable_state: 'unknown' } }))
    assert.equal(f.mergeable, 'unknown')
  })

  it('maps the mergeable states that allow a merge to yes and keeps the raw state', async () => {
    for (const state of ['clean', 'unstable', 'has_hooks']) {
      const f = await collect(world({ pull: { mergeable: true, mergeable_state: state } }))
      assert.equal(f.mergeable, 'yes', state)
      assert.equal(f.mergeableState, state)
    }
  })

  it('maps blocked, behind, dirty and draft to no and keeps the raw state', async () => {
    for (const state of ['blocked', 'behind', 'dirty', 'draft']) {
      const f = await collect(world({ pull: { mergeable: true, mergeable_state: state } }))
      assert.equal(f.mergeable, 'no', state)
      assert.equal(f.mergeableState, state)
    }
  })

  it('maps mergeable true with no mergeable_state or an unrecognised one to unknown', async () => {
    assert.equal((await collect(world({ pull: { mergeable: true, mergeable_state: undefined } }))).mergeable, 'unknown')
    assert.equal((await collect(world({ pull: { mergeable: true, mergeable_state: 'something_new' } }))).mergeable, 'unknown')
  })

  it('maps mergeable null to unknown whatever the state says', async () => {
    assert.equal((await collect(world({ pull: { mergeable: null, mergeable_state: 'blocked' } }))).mergeable, 'unknown')
  })

  it('maps a missing mergeable field to unknown', async () => {
    const f = await collect(world({ pull: { mergeable: undefined, mergeable_state: undefined } }))
    assert.equal(f.mergeable, 'unknown')
    assert.equal(f.mergeableState, null)
  })
})

describe('collectGithubPrFacts: ci', () => {
  it('is success when every required context is present and successful', async () => {
    const f = await collect(world())
    assert.equal(f.ci.state, 'success')
    assert.deepEqual(f.ci.required, [REQUIRED])
    assert.deepEqual(f.ci.missing, [])
    assert.deepEqual(f.ci.failing, [])
    assert.deepEqual(f.ci.pending, [])
  })

  it('is pending while a required check run is in progress', async () => {
    const f = await collect(world({ checkRuns: [run(REQUIRED, 'in_progress')] }))
    assert.equal(f.ci.state, 'pending')
    assert.deepEqual(f.ci.pending, [REQUIRED])
  })

  it('is pending for queued and waiting check runs', async () => {
    for (const status of ['queued', 'waiting', 'requested', 'pending']) {
      const f = await collect(world({ checkRuns: [run(REQUIRED, status)] }))
      assert.equal(f.ci.state, 'pending', status)
    }
  })

  it('is failure when a required check run failed', async () => {
    const f = await collect(world({ checkRuns: [run(REQUIRED, 'completed', 'failure')] }))
    assert.equal(f.ci.state, 'failure')
    assert.deepEqual(f.ci.failing, [REQUIRED])
  })

  it('counts timed_out, cancelled, action_required, stale and startup_failure as failure', async () => {
    for (const conclusion of ['timed_out', 'cancelled', 'action_required', 'stale', 'startup_failure']) {
      const f = await collect(world({ checkRuns: [run(REQUIRED, 'completed', conclusion)] }))
      assert.equal(f.ci.state, 'failure', conclusion)
    }
  })

  it('counts an unrecognised conclusion as failure, never success', async () => {
    const f = await collect(world({ checkRuns: [run(REQUIRED, 'completed', 'brand_new_value')] }))
    assert.equal(f.ci.state, 'failure')
  })

  it('counts a completed check run with no conclusion as pending', async () => {
    const f = await collect(world({ checkRuns: [run(REQUIRED, 'completed', null)] }))
    assert.equal(f.ci.state, 'pending')
  })

  it('is missing, never success, when a required context has not reported', async () => {
    const f = await collect(world({ checkRuns: [success('lint')] }))
    assert.equal(f.ci.state, 'missing')
    assert.deepEqual(f.ci.missing, [REQUIRED])
  })

  it('is missing when there are no check runs or statuses but a context is required', async () => {
    const f = await collect(world({ checkRuns: [] }))
    assert.equal(f.ci.state, 'missing')
  })

  it('reports failing ahead of missing, and pending ahead of missing', async () => {
    const two = protectionBody([REQUIRED, 'second'])
    const failing = await collect(world({ protection: two, checkRuns: [run(REQUIRED, 'completed', 'failure')] }))
    assert.equal(failing.ci.state, 'failure')
    assert.deepEqual(failing.ci.missing, ['second'])
    const pending = await collect(world({ protection: two, checkRuns: [run(REQUIRED, 'in_progress')] }))
    assert.equal(pending.ci.state, 'pending')
  })

  it('does not accept neutral or skipped for a required check', async () => {
    for (const conclusion of ['neutral', 'skipped']) {
      const f = await collect(world({ checkRuns: [run(REQUIRED, 'completed', conclusion)] }))
      assert.notEqual(f.ci.state, 'success', conclusion)
      assert.equal(f.ci.state, 'failure', conclusion)
      assert.deepEqual(f.ci.failing, [REQUIRED], conclusion)
      assert.equal(f.ci.contexts.find((c) => c.name === REQUIRED)?.state, conclusion)
    }
  })

  it('ignores neutral and skipped runs that are not required', async () => {
    const f = await collect(world({ checkRuns: [success(REQUIRED, 1), run('optional', 'completed', 'skipped', 2), run('info', 'completed', 'neutral', 3)] }))
    assert.equal(f.ci.state, 'success')
    assert.deepEqual(f.ci.failing, [])
  })

  it('is not success while an optional check is still pending or failing', async () => {
    const pending = await collect(world({ checkRuns: [success(REQUIRED, 1), run('optional', 'in_progress', null, 2)] }))
    assert.equal(pending.ci.state, 'pending')
    const failing = await collect(world({ checkRuns: [success(REQUIRED, 1), run('optional', 'completed', 'failure', 2)] }))
    assert.equal(failing.ci.state, 'failure')
  })

  it('takes the highest-id check run when a name appears twice (a re-run)', async () => {
    const rerun = await collect(world({ checkRuns: [run(REQUIRED, 'completed', 'failure', 1), run(REQUIRED, 'completed', 'success', 2)] }))
    assert.equal(rerun.ci.state, 'success')
    const worse = await collect(world({ checkRuns: [run(REQUIRED, 'completed', 'success', 5), run(REQUIRED, 'in_progress', null, 6)] }))
    assert.equal(worse.ci.state, 'pending')
  })

  it('asks for the latest check runs and reads every page', async () => {
    const many = Array.from({ length: 150 }, (_, i) => success(i === 149 ? REQUIRED : `job-${i}`, i + 1))
    const w = world({ checkRuns: many })
    const f = await collect(w)
    assert.equal(f.ci.state, 'success')
    assert.equal(f.ci.contexts.length, 150)
    const runCalls = w.calls.filter((c) => c.includes('/check-runs'))
    assert.ok(runCalls.length >= 2, 'paged')
    assert.ok(runCalls.every((c) => c.includes('filter=latest')))
  })

  it('finds a required context that is on the second page of statuses', async () => {
    const statuses = Array.from({ length: 150 }, (_, i) => ({ context: i === 120 ? REQUIRED : `ci/${i}`, state: 'success' }))
    const w = world({ checkRuns: [], statuses })
    const f = await collect(w)
    assert.equal(f.ci.state, 'success')
    assert.equal(f.ci.contexts.length, 150)
    assert.ok(w.calls.filter((c) => c.includes('/status?')).length >= 2, 'paged')
  })

  it('stops with an error rather than a partial answer when a list has too many pages', async () => {
    const many = Array.from({ length: 2100 }, (_, i) => success(`job-${i}`, i + 1))
    await assert.rejects(collect(world({ checkRuns: many })), /more than 2000 entries/)
  })

  it('satisfies a required context from a commit status', async () => {
    const f = await collect(world({ checkRuns: [], statuses: [{ context: REQUIRED, state: 'success' }] }))
    assert.equal(f.ci.state, 'success')
  })

  it('counts status failure and error as failing and pending as pending', async () => {
    for (const state of ['failure', 'error']) {
      const f = await collect(world({ checkRuns: [success(REQUIRED)], statuses: [{ context: 'ci/legacy', state }] }))
      assert.equal(f.ci.state, 'failure', state)
      assert.deepEqual(f.ci.failing, ['ci/legacy'])
    }
    const pending = await collect(world({ checkRuns: [success(REQUIRED)], statuses: [{ context: 'ci/legacy', state: 'pending' }] }))
    assert.equal(pending.ci.state, 'pending')
  })

  it('takes the worst state when a name is both a check run and a status', async () => {
    const f = await collect(world({ checkRuns: [success(REQUIRED)], statuses: [{ context: REQUIRED, state: 'failure' }] }))
    assert.equal(f.ci.state, 'failure')
  })

  it('is none, not success, when nothing is required and nothing reported', async () => {
    const f = await collect(world({ protection: protectionBody([]), checkRuns: [] }))
    assert.equal(f.ci.state, 'none')
    assert.deepEqual(f.ci.required, [])
  })

  it('is none, not success, when nothing is required and every context is skipped', async () => {
    const f = await collect(world({ protection: protectionBody([]), checkRuns: [run('a', 'completed', 'skipped', 1), run('b', 'completed', 'skipped', 2)] }))
    assert.equal(f.ci.state, 'none')
  })

  it('is none, not success, when nothing is required and every context is neutral', async () => {
    const f = await collect(world({ protection: protectionBody([]), checkRuns: [run('a', 'completed', 'neutral', 1)] }))
    assert.equal(f.ci.state, 'none')
  })

  it('is none when nothing is required and the only contexts are skipped and neutral', async () => {
    const f = await collect(world({ protection: protectionBody([]), checkRuns: [run('a', 'completed', 'skipped', 1), run('b', 'completed', 'neutral', 2)] }))
    assert.equal(f.ci.state, 'none')
  })

  it('is success when nothing is required and one context succeeded beside a skipped one', async () => {
    const f = await collect(world({ protection: protectionBody([]), checkRuns: [run('a', 'completed', 'skipped', 1), success('b', 2)] }))
    assert.equal(f.ci.state, 'success')
  })

  it('is failure when a required context is skipped, even beside a successful one', async () => {
    const f = await collect(world({ protection: protectionBody([REQUIRED]), checkRuns: [run(REQUIRED, 'completed', 'skipped', 1), success('lint', 2)] }))
    assert.equal(f.ci.state, 'failure')
    assert.deepEqual(f.ci.failing, [REQUIRED])
  })

  it('is success when nothing is required but everything that reported succeeded', async () => {
    const f = await collect(world({ protection: protectionBody([]), checkRuns: [success('lint')] }))
    assert.equal(f.ci.state, 'success')
  })

  it('reads required contexts from the legacy contexts list and from checks', async () => {
    const f = await collect(world({ protection: { required_status_checks: { contexts: ['one'], checks: [{ context: 'two', app_id: 1 }, { context: 'one', app_id: 2 }] } }, checkRuns: [success('one', 1), success('two', 2)] }))
    assert.deepEqual([...f.ci.required!].sort(), ['one', 'two'])
    assert.equal(f.ci.state, 'success')
  })

  it('treats protection without required status checks as nothing required', async () => {
    const f = await collect(world({ protection: { required_pull_request_reviews: { required_approving_review_count: 0 } }, checkRuns: [success('lint')] }))
    assert.deepEqual(f.ci.required, [])
    assert.equal(f.ci.state, 'success')
  })

  it('encodes a base branch with a slash one segment at a time', async () => {
    const w = world({ pull: { base: { sha: BASE_SHA, ref: 'release/1.x', repo: { full_name: 'o/r' } } } })
    await collect(w)
    assert.ok(w.calls.includes('/repos/o/r/branches/release/1.x/protection'))
  })
})

describe('collectGithubPrFacts: branch protection unreadable', () => {
  for (const status of [403, 404]) {
    it(`treats ${status} on branch protection as unknown required contexts, never success`, async () => {
      const f = await collect(world({ protection: status }))
      assert.equal(f.ci.required, null)
      assert.equal(f.ci.requiredStatus, status)
      assert.equal(f.ci.state, 'unknown')
      assert.equal(f.approvals.required, null)
    })

    it(`still reports a failing check when protection answers ${status}`, async () => {
      const f = await collect(world({ protection: status, checkRuns: [run(REQUIRED, 'completed', 'failure')] }))
      assert.equal(f.ci.state, 'failure')
    })

    it(`still reports a pending check when protection answers ${status}`, async () => {
      const f = await collect(world({ protection: status, checkRuns: [run(REQUIRED, 'in_progress')] }))
      assert.equal(f.ci.state, 'pending')
    })
  }

  it('records a readable protection as status 200', async () => {
    const f = await collect(world())
    assert.equal(f.ci.requiredStatus, 200)
  })
})

describe('collectGithubPrFacts: approvals', () => {
  const review = (user: string, state: string, commit: string, at: string, id: number) => ({ id, user: { login: user }, state, commit_id: commit, submitted_at: at })

  it('reads the required approval count from branch protection', async () => {
    const f = await collect(world({ protection: protectionBody([REQUIRED], 2) }))
    assert.equal(f.approvals.required, 2)
    const none = await collect(world({ protection: protectionBody([REQUIRED]) }))
    assert.equal(none.approvals.required, 0)
  })

  it('counts an approval only on the current head', async () => {
    const f = await collect(world({ reviews: [review('alice', 'APPROVED', HEAD, '2026-12-25T01:00:00Z', 1), review('bob', 'APPROVED', OLD_HEAD, '2026-12-25T00:00:00Z', 2)] }))
    assert.equal(f.approvals.known, true)
    assert.deepEqual(f.approvals.validOnHead, ['alice'])
    const bob = f.approvals.items.find((i) => i.user === 'bob')
    assert.equal(bob?.state, 'approved')
    assert.equal(bob?.onHead, false)
  })

  it('uses a reviewer latest decision, so a later change request cancels an approval', async () => {
    const f = await collect(world({ reviews: [review('alice', 'APPROVED', HEAD, '2026-12-25T01:00:00Z', 1), review('alice', 'CHANGES_REQUESTED', HEAD, '2026-12-25T02:00:00Z', 2)] }))
    assert.deepEqual(f.approvals.validOnHead, [])
    assert.deepEqual(f.approvals.changesRequested, ['alice'])
  })

  it('does not let a plain comment cancel an approval', async () => {
    const f = await collect(world({ reviews: [review('alice', 'APPROVED', HEAD, '2026-12-25T01:00:00Z', 1), review('alice', 'COMMENTED', HEAD, '2026-12-25T02:00:00Z', 2)] }))
    assert.deepEqual(f.approvals.validOnHead, ['alice'])
  })

  it('does not count a dismissed approval', async () => {
    const f = await collect(world({ reviews: [review('alice', 'DISMISSED', HEAD, '2026-12-25T01:00:00Z', 1)] }))
    assert.deepEqual(f.approvals.validOnHead, [])
    assert.equal(f.approvals.items[0].state, 'dismissed')
  })

  it('ignores pending (unsubmitted) reviews and reviews with no user', async () => {
    const f = await collect(world({ reviews: [{ id: 1, user: { login: 'alice' }, state: 'PENDING', commit_id: HEAD }, { id: 2, user: null, state: 'APPROVED', commit_id: HEAD, submitted_at: '2026-12-25T01:00:00Z' }] }))
    assert.deepEqual(f.approvals.items, [])
  })

  it('reads every page of reviews, so a later decision on page 2 wins', async () => {
    const filler = Array.from({ length: 100 }, (_, i) => review(`user${i}`, 'COMMENTED', HEAD, '2026-12-25T00:00:00Z', i + 1))
    const reviews = [...filler, review('alice', 'APPROVED', HEAD, '2026-12-25T01:00:00Z', 200), review('alice', 'CHANGES_REQUESTED', HEAD, '2026-12-25T02:00:00Z', 201)]
    const w = world({ reviews })
    const f = await collect(w)
    assert.deepEqual(f.approvals.changesRequested, ['alice'])
    assert.deepEqual(f.approvals.validOnHead, [])
    assert.ok(w.calls.filter((c) => c.includes('/reviews?')).length >= 2, 'paged')
  })

  it('treats 403 or 404 on reviews as unknown approvals', async () => {
    for (const status of [403, 404]) {
      const f = await collect(world({ reviews: status }))
      assert.equal(f.approvals.known, false, String(status))
      assert.deepEqual(f.approvals.validOnHead, [])
    }
  })

  it('has no approvals when nobody reviewed', async () => {
    const f = await collect(world())
    assert.equal(f.approvals.known, true)
    assert.deepEqual(f.approvals.items, [])
  })
})

describe('collectGithubPrFacts: failures and secrecy', () => {
  it('throws ForgeHttpError on a 5xx from the pull request', async () => {
    await assert.rejects(collect(world({ fail: { '/pulls/7': 502 } })), (err: any) => err instanceof ForgeHttpError && err.status === 502)
  })

  it('throws on a 5xx from check runs rather than guessing', async () => {
    await assert.rejects(collect(world({ fail: { '/check-runs': 503 } })), (err: any) => err instanceof ForgeHttpError && err.status === 503)
  })

  it('throws on a 5xx from branch protection, and on a 401 or 429', async () => {
    await assert.rejects(collect(world({ fail: { '/protection': 500 } })), (err: any) => err.status === 500)
    await assert.rejects(collect(world({ fail: { '/protection': 401 } })), (err: any) => err.status === 401)
    await assert.rejects(collect(world({ fail: { '/protection': 429 } })), (err: any) => err.status === 429)
  })

  describe('a 403 that is a rate limit', () => {
    const limited: Array<[string, { status: number; headers?: Record<string, string>; body?: unknown }]> = [
      ['x-ratelimit-remaining 0', { status: 403, headers: { 'x-ratelimit-remaining': '0' }, body: { message: 'Forbidden' } }],
      ['retry-after header', { status: 403, headers: { 'retry-after': '60' }, body: { message: 'Forbidden' } }],
      ['primary rate limit text', { status: 403, body: { message: 'API rate limit exceeded for user ID 1.' } }],
      ['secondary rate limit text', { status: 403, body: { message: 'You have exceeded a secondary rate limit.' } }]
    ]
    for (const [name, answer] of limited) {
      it(`throws on branch protection instead of reading it as unknown (${name})`, async () => {
        await assert.rejects(collect(world({ failDetail: { '/protection': answer } })), (err: any) => {
          assert.equal(err.status, 403)
          assert.match(err.message, /rate limit/i)
          assert.ok(!String(err.message).includes(TOKEN))
          return true
        })
      })

      it(`throws on reviews instead of reading them as unknown (${name})`, async () => {
        await assert.rejects(collect(world({ failDetail: { '/reviews': answer } })), /rate limit/i)
      })
    }

    it('still reads an ordinary 403 with quota left as unknown', async () => {
      const f = await collect(world({ failDetail: { '/protection': { status: 403, headers: { 'x-ratelimit-remaining': '4999' }, body: { message: 'Resource not accessible by personal access token' } } } }))
      assert.equal(f.ci.required, null)
      assert.equal(f.ci.requiredStatus, 403)
    })

    it('does not treat a 404 with a rate-limit header as a rate limit', async () => {
      const f = await collect(world({ failDetail: { '/protection': { status: 404, headers: { 'x-ratelimit-remaining': '0' }, body: { message: 'Not Found' } } } }))
      assert.equal(f.ci.requiredStatus, 404)
    })
  })

  it('throws on a 5xx from reviews', async () => {
    await assert.rejects(collect(world({ reviews: 500 })), (err: any) => err.status === 500)
  })

  it('throws on a 404 pull request (it does not exist) and a 403 pull request', async () => {
    await assert.rejects(collect(world({ fail: { '/pulls/7': 404 } })), (err: any) => err.status === 404)
    await assert.rejects(collect(world({ fail: { '/pulls/7': 403 } })), (err: any) => err.status === 403)
  })

  it('throws on a 403 or 404 from check runs (CI cannot be proven)', async () => {
    await assert.rejects(collect(world({ fail: { '/check-runs': 403 } })), (err: any) => err.status === 403)
    await assert.rejects(collect(world({ fail: { '/status': 404 } })), (err: any) => err.status === 404)
  })

  it('keeps the token out of HTTP error messages', async () => {
    const cases: Array<Record<string, number>> = [{ '/pulls/7': 500 }, { '/check-runs': 502 }, { '/protection': 500 }]
    for (const fail of cases) {
      await assert.rejects(collect(world({ fail })), (err: any) => {
        assert.ok(!String(err.message).includes(TOKEN))
        assert.ok(!String(err.stack ?? '').includes(TOKEN))
        return true
      })
    }
  })

  it('redacts the token from a network error that echoes it', async () => {
    const w = world({ reject: () => new Error(`connect ECONNRESET while sending Authorization: Bearer ${TOKEN}`) })
    await assert.rejects(collect(w), (err: any) => {
      assert.ok(!String(err.message).includes(TOKEN))
      assert.ok(!String(err.stack ?? '').includes(TOKEN))
      assert.match(err.message, /repos\/o\/r\/pulls\/7/)
      return true
    })
  })

  it('redacts the token from a non-Error rejection', async () => {
    const w = world({ reject: () => `boom ${TOKEN}` as unknown as Error })
    await assert.rejects(collect(w), (err: any) => !String(err?.message ?? err).includes(TOKEN))
  })

  it('never puts the token in the facts', async () => {
    const f = await collect(world({ reviews: [{ id: 1, user: { login: 'alice' }, state: 'APPROVED', commit_id: HEAD, submitted_at: '2026-12-25T01:00:00Z' }] }))
    assert.ok(!JSON.stringify(f).includes(TOKEN))
  })

  it('fails on a body that is not an object instead of reporting success', async () => {
    const fetchFn: FetchFn = async () => ({ ok: true, status: 200, json: async () => null, text: async () => 'null' })
    await assert.rejects(collectGithubPrFacts(githubClient(GITHUB_API_URL, TOKEN, fetchFn), 'o/r', 7), /pull request/)
  })
})
