import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import type { GhOutcome } from './github-cli'
import { runGit } from './pr-review-git'
import { MAX_RECORD_BYTES, readRecord, ticketFolder, writeRecord } from './ticket-folder'
import { createTicketTools } from './ticket-mcp'
import { PUBLISH_BUDGET_MS } from './ticket-publish'
import { RECORD_SCHEMA, recordFrom, storedRecord } from './ticket-record'
import { VERIFIED_MS } from './ticket-verified'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-tickets-')))
  dirs.push(dir)
  return dir
}

function repo(origin = 'git@github.com:Acme/app.git'): string {
  const dir = tempDir()
  execFileSync('git', ['init', '-q', '-b', 'main', dir])
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', origin])
  return dir
}

const ok = (value: unknown): GhOutcome => ({ started: true, code: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr: '' })
const failed = (stderr: string, code: number | null = 1): GhOutcome => ({ started: true, code, stdout: '', stderr })

interface Issue {
  number: number
  id: number
  url: string
  title: string
  body: string
  blockedBy: number[]
}

/** A GitHub repository as `gh` shows it. `intercept` may answer a call in its place. */
function fakeGithub(options: { edges?: boolean; facts?: Record<string, unknown>; before?: () => Promise<void>; onCall?: (args: readonly string[], limitMs?: number) => void; intercept?: (args: readonly string[], issues: Issue[]) => GhOutcome | null } = {}) {
  const issues: Issue[] = []
  const calls: string[][] = []
  const flag = (args: readonly string[], name: string): string => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? ''
  const make = (args: readonly string[]): GhOutcome => {
    const number = 10 + issues.length
    const url = `https://github.com/Acme/app/issues/${number}`
    issues.push({ number, id: 9000 + number, url, title: flag(args, 'title'), body: fs.readFileSync(flag(args, 'body-file'), 'utf8'), blockedBy: [] })
    return ok(`${url}\n`)
  }
  const gh = async (args: readonly string[], _worktree?: string, limitMs?: number): Promise<GhOutcome> => {
    calls.push([...args])
    options.onCall?.(args, limitMs)
    await options.before?.()
    const answer = options.intercept?.(args, issues)
    if (answer) return answer
    if (args[0] === 'issue' && args[1] === 'create') return make(args)
    if (args[0] === 'issue' && args[1] === 'list') return ok(issues.map(({ number, url, body }) => ({ number, url, body })))
    const endpoint = args[3]
    if (endpoint === 'repos/Acme/app') return ok({ full_name: 'Acme/app', has_issues: true, archived: false, ...options.facts })
    const found = /^repos\/Acme\/app\/issues\/(\d+)(\/dependencies\/blocked_by)?/.exec(endpoint)
    const issue = issues.find((i) => i.number === Number(found?.[1]))
    if (!issue || (found?.[2] && options.edges === false)) return failed('gh: Not Found (HTTP 404)')
    if (!found?.[2]) return ok({ id: issue.id, number: issue.number, html_url: issue.url, body: issue.body })
    if (args.includes('POST')) {
      const id = Number(args.at(-1)?.replace('issue_id=', ''))
      issue.blockedBy.push((issues.find((i) => i.id === id) as Issue).number)
      return ok({})
    }
    return ok(issue.blockedBy.map((number) => ({ number })))
  }
  return { issues, calls, gh, make, creates: () => calls.filter((c) => c[1] === 'create').length }
}

function setup(options: Parameters<typeof fakeGithub>[0] & { origin?: string; tick?: number; foreign?: string } = {}) {
  const root = repo(options.origin)
  const github = fakeGithub(options)
  const clock = { now: 1_000_000 }
  const stateDir = tempDir()
  const tools = createTicketTools({
    stateDir,
    scope: async () => ({ host: 'local', project: 'acme/app', worktreePath: root, branch: 'main' }),
    now: () => (clock.now += options.tick ?? 1),
    git: runGit,
    gh: github.gh,
    forge: { settings: () => ({ apiUrl: '', tokenFile: '', prOpen: { forgeUser: '', maxOpenPrs: 0, problems: [] } }) },
    knownSecrets: () => ['forge-secret-1'],
    outwardProblem: async () => options.foreign ?? null
  })
  const publish = (more: Record<string, unknown> = {}): Promise<any> => tools.call('tickets_publish', { target: 'github', slug: 'export', tickets, ...more })
  const recordFile = path.join(root, '.scratch', 'export', 'published.json')
  return { root, stateDir, github, tools, publish, clock, recordFile, record: () => JSON.parse(fs.readFileSync(recordFile, 'utf8')) }
}

/** The lock files of the breakdown `export`. */
const locksOf = (root: string): string[] => {
  const folder = path.join(root, '.scratch', 'export')
  return fs.readdirSync(folder).filter((name) => name.startsWith('publish.lock')).map((name) => path.join(folder, name))
}
const lockOf = (root: string, pid: number): string => path.join(root, '.scratch', 'export', `publish.lock.${pid}.${'a'.repeat(16)}`)

/** What the record says of the edges of each ticket. */
const edgeStates = (record: any): unknown[] => record.tickets.map((t: any) => (Array.isArray(t.edges) ? t.edges.map((e: any) => e.state) : t.edges))

const ticket = (key: string, blockedBy: string[] = []) => ({ key, title: `Ticket ${key}`, whatToBuild: `Build ${key}`, acceptance: [`check ${key}`, 'npm test'], blockedBy })
const tickets = [ticket('ui', ['api', 'db']), ticket('db'), ticket('api', ['db'])]

describe('tickets_check', () => {
  it('gives the publishing order, or every problem, and touches nothing', async () => {
    const { tools, root, github } = setup()
    assert.deepEqual(await tools.call('tickets_check', { tickets }), {
      ok: true,
      order: [
        { key: 'db', title: 'Ticket db', blockedBy: [] },
        { key: 'api', title: 'Ticket api', blockedBy: ['db'] },
        { key: 'ui', title: 'Ticket ui', blockedBy: ['api', 'db'] }
      ]
    })
    const bad = (await tools.call('tickets_check', { tickets: [ticket('a', ['b']), ticket('b', ['a'])] })) as { ok: boolean; problems: string[] }
    assert.equal(bad.ok, false)
    assert.match(bad.problems[0], /circle/)
    assert.equal(fs.existsSync(path.join(root, '.scratch')), false)
    assert.equal(github.calls.length, 0)
  })
})

describe('tickets_publish to files', () => {
  it('writes one file per ticket by the template, numbered with blockers first', async () => {
    const { root, publish, github } = setup()
    const answer = await publish({ target: 'files', parent: 'Export (#3)' })
    assert.deepEqual(answer.files, [
      { key: 'db', path: '.scratch/export/issues/01-ticket-db.md' },
      { key: 'api', path: '.scratch/export/issues/02-ticket-api.md' },
      { key: 'ui', path: '.scratch/export/issues/03-ticket-ui.md' }
    ])
    assert.equal(
      fs.readFileSync(path.join(root, answer.files[2].path), 'utf8'),
      '# 03: Ticket ui\n\n**Parent:** Export (#3)\n\n**What to build:** Build ui\n\n**Blocked by:** 02 (Ticket api), 01 (Ticket db)\n\n**Status:** ready\n\n- [ ] check ui\n- [ ] npm test\n'
    )
    assert.match(fs.readFileSync(path.join(root, answer.files[0].path), 'utf8'), /\*\*Blocked by:\*\* None \(can start immediately\)/)
    assert.deepEqual(fs.readdirSync(path.join(root, '.scratch', 'export')), ['issues'], 'no lock or draft is left')
    assert.equal(github.calls.length, 0)
  })

  it('never writes over tickets, and leaves nothing behind when it refuses', async () => {
    const { root, publish } = setup()
    fs.mkdirSync(path.join(root, '.scratch', 'export', 'issues'), { recursive: true })
    fs.writeFileSync(path.join(root, '.scratch', 'export', 'issues', '01-mine.md'), 'mine')
    await assert.rejects(publish({ target: 'files' }), /exists already and is not written over/)
    assert.deepEqual(fs.readdirSync(path.join(root, '.scratch', 'export')), ['issues'])
    assert.deepEqual(fs.readdirSync(path.join(root, '.scratch', 'export', 'issues')), ['01-mine.md'])
  })

  it('names a ticket whose title has no usable letter by its key', async () => {
    const answer = await setup().publish({ target: 'files', tickets: [{ ...ticket('Kay'), title: '導出' }] })
    assert.equal(answer.files[0].path, '.scratch/export/issues/01-kay.md')
  })

  it('refuses a slug that leaves the folder, and a folder that is a link', async () => {
    const { root, publish } = setup()
    for (const slug of ['../x', 'a/b', '', '.', 'A', undefined]) await assert.rejects(publish({ target: 'files', slug }), /slug must be/)
    const outside = repo()
    fs.symlinkSync(outside, path.join(root, '.scratch'))
    await assert.rejects(publish({ target: 'files' }), /not a plain folder/)
    assert.deepEqual(fs.readdirSync(outside), ['.git'])
  })

  it('refuses a bad breakdown, an unknown argument, another target and a secret, and writes nothing', async () => {
    const { root, publish } = setup()
    await assert.rejects(publish({ target: 'files', tickets: [ticket('a', ['x'])] }), /Nothing was published.*problems:\n- a: blockedBy names "x"/s)
    await assert.rejects(publish({ target: 'files', labels: [] }), /takes no field "labels"/)
    await assert.rejects(publish({ target: 'jira' }), /target must be/)
    await assert.rejects(publish({ target: 'files', tickets: [{ ...ticket('a'), whatToBuild: 'use forge-secret-1' }] }), (err: Error) => /forge token/.test(err.message) && !err.message.includes('forge-secret-1'))
    assert.equal(fs.existsSync(path.join(root, '.scratch')), false)
  })
})

describe('tickets_publish to GitHub', () => {
  it('makes the issues blockers first, with real references and native edges, and records them', async () => {
    const { publish, github, record } = setup()
    const answer = await publish({ parent: 'Export (#3)' })
    assert.equal(answer.status, 'published')
    assert.deepEqual(answer.issues.map((i: any) => [i.key, i.number, i.blocked_by, i.native_edges]), [['db', 10, [], false], ['api', 11, [10], true], ['ui', 12, [11, 10], true]])
    assert.deepEqual(github.issues.map((i) => i.blockedBy), [[], [10], [11, 10]])
    const body = github.issues[2].body
    assert.match(body, /^## Parent\n\nExport \(#3\)\n\n## What to build\n\nBuild ui\n\n## Acceptance criteria\n\n- \[ \] check ui\n- \[ \] npm test\n\n## Blocked by\n\n- #11\n- #10\n\n<!-- mentat-ticket [0-9a-f]{16} ui [0-9a-f]{16} -->\n$/)
    assert.deepEqual(record().tickets.map((t: any) => [t.key, t.state, t.number]), [['db', 'created', 10], ['api', 'created', 11], ['ui', 'created', 12]])
    for (const call of github.calls.filter((c) => c[0] === 'issue')) assert.deepEqual(call.slice(2, 4), ['-R', 'github.com/Acme/app'])
  })

  it('makes nothing twice when it is called again', async () => {
    const { publish, github } = setup()
    const first = await publish()
    assert.deepEqual(await publish(), first)
    assert.equal(github.creates(), 3)
  })

  it('passes what the agent wrote as data: the title as one argument, the body in a file', async () => {
    const { publish, github } = setup()
    const title = '--label=x "$(id)" `id`; rm -rf'
    await publish({ tickets: [{ ...ticket('a'), title, whatToBuild: '$(id) body' }] })
    const call = github.calls.find((c) => c[1] === 'create') as string[]
    assert.ok(call.includes(`--title=${title}`))
    assert.equal(call.length, 6)
    assert.equal(call.some((a) => a.includes('body')) && !call.some((a) => a.includes('$(id) body')), true)
    assert.equal(fs.existsSync((call.at(-1) as string).replace('--body-file=', '')), false, 'the body file is removed')
  })

  it('keeps the section alone where the repository has no native edges', async () => {
    const { publish, github, record } = setup({ edges: false })
    const answer = await publish()
    assert.equal(answer.status, 'published')
    assert.deepEqual(answer.issues.map((i: any) => i.native_edges), [false, false, false])
    assert.match(github.issues[1].body, /## Blocked by\n\n- #10\n/)
    assert.deepEqual(edgeStates(record()), ['section', 'section', 'section'])
  })

  it('finishes edges that failed for the moment in the next call, without a second issue or edge', async () => {
    let isDown = true
    const { publish, github } = setup({ intercept: (args) => (isDown && args.includes('POST') ? failed('gh: Bad Gateway (HTTP 502)') : null) })
    const first = await publish()
    assert.equal(first.status, 'incomplete')
    assert.match(first.next, /not every native blocked-by edge/)
    assert.deepEqual(first.pending_edges, [['api', 'db'], ['ui', 'api'], ['ui', 'db']].map(([key, blocked_by]) => ({ key, blocked_by, reason: 'gh: Bad Gateway (HTTP 502)' })), 'one ticket that fails holds up no other')
    isDown = false
    assert.equal((await publish()).status, 'published')
    assert.equal(github.creates(), 3)
    assert.deepEqual(github.issues.map((i) => i.blockedBy), [[], [10], [11, 10]])
  })

  const refusal = 'gh: Validation Failed (HTTP 422)'

  it('ends with published_with_problems when GitHub refuses edges for good, and tries them no more', async () => {
    for (const message of [refusal, 'gh: Not Found (HTTP 404)', 'gh: Resource not accessible by personal access token (HTTP 403)']) {
      const { publish, github, record } = setup({ intercept: (args) => (args.includes('POST') ? failed(message) : null) })
      const answer = await publish()
      assert.equal(answer.status, 'published_with_problems', message)
      assert.deepEqual(answer.failed_edges, [['api', 'db'], ['ui', 'api'], ['ui', 'db']].map(([key, blocked_by]) => ({ key, blocked_by, reason: message })))
      assert.equal('pending_edges' in answer, false)
      assert.match(answer.next, /Do not call again/)
      assert.deepEqual(answer.issues.map((i: any) => i.native_edges), [false, false, false])
      assert.deepEqual(edgeStates(record()), ['section', ['failed'], ['failed', 'failed']])
      const posts = github.calls.filter((c) => c.includes('POST')).length
      assert.deepEqual(await publish(), answer)
      assert.equal(github.calls.filter((c) => c.includes('POST')).length, posts)
      assert.match(github.issues[2].body, /## Blocked by\n\n- #11\n- #10\n/)
    }
  })

  it('sets the edges GitHub takes beside one it refuses', async () => {
    const { publish, github } = setup({ intercept: (args) => (args.at(-1) === 'issue_id=9011' ? failed(refusal) : null) })
    const answer = await publish()
    assert.equal(answer.status, 'published_with_problems')
    assert.deepEqual(answer.failed_edges, [{ key: 'ui', blocked_by: 'api', reason: refusal }])
    assert.deepEqual(github.issues.map((i) => i.blockedBy), [[], [10], [10]])
  })

  it('asks for another call while one edge may still work, and then ends', async () => {
    let isDown = true
    const { publish, github } = setup({
      intercept: (args) => {
        if (!args.includes('POST')) return null
        if (args[3].includes('/issues/11/')) return failed(refusal)
        return isDown && args.at(-1) === 'issue_id=9010' ? failed('gh ran over 30000 ms', null) : null
      }
    })
    const first = await publish()
    assert.equal(first.status, 'incomplete')
    assert.deepEqual(first.pending_edges, [{ key: 'ui', blocked_by: 'db', reason: 'gh ran over 30000 ms' }])
    assert.deepEqual(first.failed_edges, [{ key: 'api', blocked_by: 'db', reason: refusal }])
    isDown = false
    const second = await publish()
    assert.equal(second.status, 'published_with_problems')
    assert.deepEqual(second.failed_edges, first.failed_edges)
    assert.deepEqual(github.issues.map((i) => i.blockedBy), [[], [], [11, 10]])
  })

  const posts = (github: { calls: string[][] }): string[] => github.calls.filter((c) => c.includes('POST')).map((c) => `${/issues\/(\d+)/.exec(c[3])?.[1]} by ${c.at(-1)?.replace('issue_id=90', '')}`)

  it('settles each edge of a ticket by itself: one refused for good is never tried again beside one that may still work', async () => {
    let isDown = true
    const { publish, github, record } = setup({
      intercept: (args) => {
        if (!args.includes('POST') || !args[3].includes('/issues/12/')) return null
        if (args.at(-1) === 'issue_id=9011') return failed(refusal)
        return isDown ? failed('gh: Bad Gateway (HTTP 502)') : null
      }
    })
    const failedEdges = [{ key: 'ui', blocked_by: 'api', reason: refusal }]
    for (let i = 0; i < 3; i++) {
      const answer = await publish()
      assert.equal(answer.status, 'incomplete')
      assert.deepEqual(answer.failed_edges, failedEdges)
      assert.deepEqual(answer.pending_edges, [{ key: 'ui', blocked_by: 'db', reason: 'gh: Bad Gateway (HTTP 502)' }])
    }
    assert.deepEqual(posts(github), ['11 by 10', '12 by 11', '12 by 10', '12 by 10', '12 by 10'])
    assert.deepEqual(edgeStates(record()), ['section', ['done'], ['failed', 'pending']])
    isDown = false
    const last = await publish()
    assert.equal(last.status, 'published_with_problems')
    assert.deepEqual(last.failed_edges, failedEdges)
    assert.equal(posts(github).length, 6)
    assert.deepEqual(await publish(), last)
    assert.equal(posts(github).length, 6)
  })

  it('keeps what became of each edge when the time runs out in the middle of a ticket, so that refusals cannot use up every call', async () => {
    const many = [...Array.from({ length: 30 }, (_, i) => ticket(`b${i}`)), ticket('last', Array.from({ length: 30 }, (_, i) => `b${i}`))]
    const s: ReturnType<typeof setup> = setup({ onCall: () => (s.clock.now += 3_000), intercept: (args) => (args.includes('POST') ? failed(refusal) : null) })
    let answer = await s.publish({ tickets: many })
    for (let i = 0; i < 20 && answer.status === 'incomplete'; i++) answer = await s.publish({ tickets: many })
    assert.equal(answer.status, 'published_with_problems')
    assert.equal(answer.failed_edges.length, 30)
    assert.equal(posts(s.github).length, 30, 'each once')
  })

  it('changes no issue the record names wrongly: one without the marker of this ticket, by a swapped number, stays as it is', async () => {
    const s = setup({ intercept: (args) => (args.includes('POST') ? failed('gh: Bad Gateway (HTTP 502)') : null) })
    await s.publish()
    const whole = s.record()
    const stranger = { number: 77, id: 9077, url: 'https://github.com/Acme/app/issues/77', title: 'Not ours', body: 'Something else', blockedBy: [] as number[] }
    s.github.issues.push(stranger)
    const before = posts(s.github).length
    const rewrite = (key: string, number: number): void => fs.writeFileSync(s.recordFile, JSON.stringify({ ...whole, tickets: whole.tickets.map((t: any) => (t.key === key ? { ...t, number, url: `https://github.com/Acme/app/issues/${number}` } : t)) }))
    const names = (key: string, number: number) => (err: Error): boolean => err.message.includes(s.recordFile) && err.message.includes(`ticket ${key}`) && err.message.includes(`#${number}`) && /was not changed/.test(err.message)
    // The dependent, and a blocker.
    for (const key of ['api', 'db']) {
      rewrite(key, 77)
      await assert.rejects(s.publish(), names(key, 77))
    }
    // Another ticket's issue, the same ticket of another breakdown, and the ticket with another text.
    const marker = (run: string, key: string, hash: string): string => `<!-- mentat-ticket ${run} ${key} ${hash} -->`
    const own = whole.tickets.find((t: any) => t.key === 'api')
    for (const body of [marker(whole.run, 'ui', own.hash.slice(0, 16)), marker('0'.repeat(16), 'api', own.hash.slice(0, 16)), marker(whole.run, 'api', '0'.repeat(16)), null as unknown as string]) {
      stranger.body = body
      rewrite('api', 77)
      await assert.rejects(s.publish(), names('api', 77))
    }
    assert.equal(posts(s.github).length, before)
    assert.deepEqual(stranger.blockedBy, [])
    // An issue that was moved to another repository is answered from there, once it is read again.
    fs.writeFileSync(s.recordFile, JSON.stringify(whole))
    s.clock.now += VERIFIED_MS
    const api = s.github.issues.find((i) => i.number === 11) as Issue
    api.url = 'https://github.com/Acme/other/issues/11'
    await assert.rejects(s.publish(), names('api', 11))
    assert.equal(posts(s.github).length, before)
  })

  it('stores a record it can read again when 50 tickets block 50 others and every edge is refused with a long message of its own', async () => {
    const key = (i: number): string => `${'k'.repeat(37)}${String(i).padStart(3, '0')}`
    const blockers = Array.from({ length: 50 }, (_, i) => key(i))
    const large = Array.from({ length: 100 }, (_, i) => ticket(key(i), i < 50 ? [] : blockers))
    let sent = 0
    const { publish, record, recordFile } = setup({ tick: 0, intercept: (args) => (args.includes('POST') ? failed(`gh: ${++sent} ${'é'.repeat(300)} (HTTP 422)`) : null) })
    const answer = await publish({ tickets: large })
    assert.equal(answer.status, 'published_with_problems')
    assert.equal(answer.failed_edges.length, 2500)
    assert.ok(answer.failed_edges.every((e: any) => e.reason.length > 0 && e.reason.length <= 160))
    assert.ok(new Set(answer.failed_edges.map((e: any) => e.reason)).size <= 21)
    assert.equal(record().tickets.length, 100)
    assert.deepEqual(await publish({ tickets: large }), answer, 'the next call reads it and has nothing to do')
    assert.equal(sent, 2500)
  })

  it('has room in the record for the most tickets, edges and reasons there can be', () => {
    const key = (i: number): string => `${'k'.repeat(37)}${String(i).padStart(3, '0')}`
    const repo = `${'o'.repeat(39)}/${'r'.repeat(100)}`
    const reasons = Array.from({ length: 21 }, (_, i) => `${i} `.padEnd(160, '\u2028'))
    const tickets = Array.from({ length: 100 }, (_, i) => {
      const blockedBy = Array.from({ length: Math.min(i, 50) }, (_, b) => key(i - 1 - b))
      const number = 9_000_000_000 + i
      return { key: key(i), hash: 'f'.repeat(64), blockedBy, state: 'created' as const, number, url: `https://github.com/${repo}/issues/${number}`, edges: i === 0 ? ('section' as const) : blockedBy.map((b, n) => ({ blockedBy: b, state: 'pending' as const, reason: reasons[(i + n) % 21] })) }
    })
    const folder = ticketFolder(setup().root, 'most')
    const record = { schema: RECORD_SCHEMA, repo, run: 'a'.repeat(16), tickets } as const
    writeRecord(folder, storedRecord(record))
    assert.ok(fs.statSync(path.join(folder, 'published.json')).size < MAX_RECORD_BYTES * 0.9, `${fs.statSync(path.join(folder, 'published.json')).size} bytes`)
    assert.deepEqual(recordFrom(readRecord(folder)), record)
  })

  it('writes no record it would refuse to read, and keeps the one it has', () => {
    const { root } = setup()
    const folder = ticketFolder(root, 'big')
    writeRecord(folder, { a: 1 })
    assert.throws(() => writeRecord(folder, { a: 'é'.repeat(MAX_RECORD_BYTES / 2) }), /published\.json would be larger than .* was not written/)
    assert.deepEqual(readRecord(folder), { a: 1 })
    assert.deepEqual(fs.readdirSync(folder), ['published.json'])
  })

  it('stops at a rate limit, which is no missing feature and no refusal, and finishes later', async () => {
    const limits = ['gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. (HTTP 403)', 'gh: API rate limit exceeded for user ID 1. (HTTP 403)', 'gh: You have triggered an abuse detection mechanism. (HTTP 403)', 'gh: Too Many Requests (HTTP 429)']
    for (const message of limits) {
      for (const at of ['POST', 'GET']) {
        let isLimited = true
        let answered = 0
        const { publish, github, record } = setup({
          intercept: (args) => {
            if (!isLimited || !String(args[3]).includes('/dependencies/') || args.includes('POST') !== (at === 'POST')) return null
            answered += 1
            return failed(message)
          }
        })
        const first = await publish()
        assert.equal(first.status, 'incomplete')
        assert.equal(answered, 1, 'nothing more is sent')
        assert.match(first.next, /in a few minutes/)
        assert.deepEqual(first.pending_edges, [{ key: 'api', blocked_by: 'db', reason: message }, { key: 'ui', blocked_by: 'api', reason: 'not settled yet' }, { key: 'ui', blocked_by: 'db', reason: 'not settled yet' }])
        assert.deepEqual(edgeStates(record()), ['section', ['pending'], ['pending', 'pending']])
        isLimited = false
        const second = await publish()
        assert.equal(second.status, 'published')
        assert.deepEqual(second.issues.map((i: any) => i.native_edges), [false, true, true])
        assert.equal(github.creates(), 3)
      }
    }
  })

  it('refuses a record that lost the entry of a blocker, rather than make its issue again', async () => {
    const s = setup()
    await s.publish()
    const whole = s.record()
    const without = (key: string): void => fs.writeFileSync(s.recordFile, JSON.stringify({ ...whole, tickets: whole.tickets.filter((t: any) => t.key !== key) }))
    without('db')
    const names = (key: string) => (err: Error): boolean => err.message.includes(s.recordFile) && err.message.includes(`ticket ${key}, which blocks it`) && err.message.includes(JSON.stringify(`<!-- mentat-ticket ${whole.run} ${key} `))
    await assert.rejects(s.publish(), names('db'))
    await assert.rejects(s.publish({ tickets: [ticket('db')] }), names('db'), 'also when the ticket it blocks is not sent')
    without('api')
    await assert.rejects(s.publish(), names('api'))
    fs.writeFileSync(s.recordFile, JSON.stringify({ ...whole, tickets: whole.tickets.map((t: any) => (t.key === 'db' ? { key: 'db', hash: t.hash, blockedBy: [], state: 'unknown' } : t)) }))
    await assert.rejects(s.publish(), names('db'), 'an entry that is not settled counts for none')
    assert.equal(s.github.issues.length, 3)
    fs.writeFileSync(s.recordFile, JSON.stringify(whole))
    assert.equal((await s.publish()).status, 'published')
    for (const tickets of [[...whole.tickets, whole.tickets[0]], whole.tickets.map((t: any) => ({ ...t, number: 10 })), whole.tickets.map((t: any) => ({ ...t, edges: 'failed' })), whole.tickets.map((t: any) => ({ ...t, url: t.url.replace('Acme/app', 'Acme/other') })), whole.tickets.map((t: any) => ({ ...t, url: `${t.url}0` })), whole.tickets.map((t: any) => (t.key === 'ui' ? { ...t, edges: t.edges.slice(1) } : t))]) {
      fs.writeFileSync(s.recordFile, JSON.stringify({ ...whole, tickets }))
      await assert.rejects(s.publish(), /cannot be read\. Nothing was published/)
    }
  })

  it('finds an issue whose creation ended without an answer, and does not make it again', async () => {
    let isFirst = true
    const github: { make?: (args: readonly string[]) => GhOutcome } = {}
    const s = setup({
      intercept: (args) => {
        if (args[1] !== 'create' || !isFirst) return null
        isFirst = false
        github.make?.(args)
        return failed('gh ran over 30000 ms', null)
      }
    })
    github.make = s.github.make
    const answer = await s.publish()
    assert.deepEqual(answer.issues.map((i: any) => i.number), [10, 11, 12])
    assert.equal(s.github.issues.length, 3)
  })

  it('records an issue it cannot find as unknown, stops, and never repeats the call that may have made it', async () => {
    const { publish, github, record, recordFile } = setup({ intercept: (args) => (args[1] === 'create' ? failed('error connecting to api.github.com') : null) })
    await assert.rejects(publish(), /it is not known whether the issue of ticket db .* was made.*It is not made again/)
    assert.deepEqual(record().tickets.map((t: any) => [t.key, t.state]), [['db', 'unknown']])
    await assert.rejects(publish(), /not known whether/)
    assert.equal(github.creates(), 1)
    // The way out the refusal names.
    fs.writeFileSync(recordFile, JSON.stringify({ ...record(), tickets: [] }))
    await assert.rejects(publish(), /not known whether/)
    assert.equal(github.creates(), 2)
  })

  it('has written the intent before it asks GitHub for the issue', async () => {
    const seen: string[] = []
    const s: ReturnType<typeof setup> = setup({ intercept: (args) => (args[1] === 'create' && seen.push(s.record().tickets.at(-1).state) ? null : null) })
    await s.publish()
    assert.deepEqual(seen, ['unknown', 'unknown', 'unknown'])
  })

  it('takes a call that reached nobody for not made, and goes on from there', async () => {
    let isSignedIn = false
    const { publish, github, record } = setup({ intercept: (args) => (args[1] === 'create' && !isSignedIn ? failed('', 4) : null) })
    await assert.rejects(publish(), /was not made: gh is not signed in/)
    assert.deepEqual(record().tickets, [])
    isSignedIn = true
    assert.equal((await publish()).status, 'published')
    assert.equal(github.issues.length, 3)
  })

  it('ends a long call in time and goes on in the next', async () => {
    const { publish, github } = setup({ tick: PUBLISH_BUDGET_MS / 8 })
    let answer = await publish()
    assert.equal(answer.status, 'incomplete')
    for (let i = 0; i < 10 && answer.status === 'incomplete'; i++) answer = await publish()
    assert.equal(answer.status, 'published')
    assert.equal(github.creates(), 3)
  })

  it('refuses before the first issue: another forge, a repository without issues or of another name, a secret in the last ticket', async () => {
    const forge = setup({ origin: 'https://forge.example/Acme/app.git' })
    await assert.rejects(forge.publish(), /origin is on forge\.example, and that setting is empty/)
    assert.equal(forge.github.calls.length, 0)
    assert.equal(fs.existsSync(path.join(forge.root, '.scratch')), false)
    for (const [facts, what] of [[{ has_issues: false }, /takes no issues/], [{ archived: true }, /takes no issues/], [{ full_name: 'Acme/other' }, /renamed or moved/]] as const) {
      const s = setup({ facts })
      await assert.rejects(s.publish(), what)
      assert.equal(s.github.creates(), 0)
    }
    const secret = setup()
    await assert.rejects(secret.publish({ tickets: [ticket('a'), { ...ticket('b'), acceptance: [`x ghp_${'c'.repeat(36)}`] }] }), /Ticket b is not sent out or stored: it contains a GitHub token/)
    assert.equal(secret.github.calls.length, 0)
  })

  it('refuses a changed text, another repository and a record it cannot read, rather than publish twice', async () => {
    const s = setup()
    await s.publish()
    await assert.rejects(s.publish({ tickets: tickets.map((t) => (t.key === 'db' ? { ...t, title: 'New' } : t)) }), /ticket db was published under this slug with another text/)
    const record = s.record()
    fs.writeFileSync(s.recordFile, JSON.stringify(record).replaceAll('Acme/app', 'Acme/old'))
    await assert.rejects(s.publish(), /is about Acme\/old/)
    fs.writeFileSync(s.recordFile, JSON.stringify({ ...record, repo: 'Acme/old' }))
    await assert.rejects(s.publish(), /cannot be read\. Nothing was published/, 'its addresses are of another repository than it names')
    fs.writeFileSync(s.recordFile, JSON.stringify({ ...record, tickets: record.tickets.map((t: any) => (t.key === 'ui' ? { ...t, blockedBy: ['db'], edges: [{ blockedBy: 'db', state: 'pending' }] } : t)) }))
    await assert.rejects(s.publish(), /its entry of ticket ui names other blockers/)
    for (const text of ['{', '', 'null', '[]', '{}', '0', '"x"', JSON.stringify({ ...record, tickets: [{ key: 'db' }] })]) {
      fs.writeFileSync(s.recordFile, text)
      await assert.rejects(s.publish(), /cannot be read\. Nothing was published/)
    }
    assert.equal(s.github.creates(), 3)
  })

  it('makes no issue from a session whose terminal belongs to another repository, and still writes files', async () => {
    const { publish, github, root } = setup({ foreign: 'this session works in acme/app, and its Orca terminal belongs to a worktree of acme/other' })
    await assert.rejects(publish(), /tickets_publish sends nothing: this session works in acme\/app/)
    assert.equal(github.calls.length, 0)
    assert.equal(fs.existsSync(path.join(root, '.scratch')), false)
    assert.equal((await publish({ target: 'files' })).status, 'published')
  })

  it('takes a damaged record for no missing one, also before anything else is on record', async () => {
    for (const text of ['null', '[]', '0', '"x"', 'false']) {
      const s = setup()
      fs.mkdirSync(path.dirname(s.recordFile), { recursive: true })
      fs.writeFileSync(s.recordFile, text)
      await assert.rejects(s.publish(), /cannot be read\. Nothing was published/, text)
      assert.equal(s.github.calls.length, 0)
      assert.equal(fs.readFileSync(s.recordFile, 'utf8'), text)
    }
  })

  /** Two issues that are made, an edge that is not set, nothing known of either issue, and a GitHub that takes `ms` for every answer. */
  async function slow(ms: number) {
    const two = [ticket('db'), ticket('api', ['db'])]
    const mode = { isSlow: false, limit: Infinity }
    const s: ReturnType<typeof setup> = setup({
      onCall: (_, limitMs = Infinity) => {
        mode.limit = limitMs
        if (mode.isSlow) s.clock.now += Math.min(ms, limitMs)
      },
      intercept: (args) => (mode.isSlow ? (mode.limit < ms ? failed(`gh ran over ${mode.limit} ms`, null) : null) : args.includes('POST') ? failed('gh: Bad Gateway (HTTP 502)') : null)
    })
    assert.equal((await s.publish({ tickets: two })).status, 'incomplete')
    s.clock.now += VERIFIED_MS + 1
    s.github.calls.length = 0
    mode.isSlow = true
    return { ...s, again: (): Promise<any> => s.publish({ tickets: two }) }
  }
  const reads = (github: { calls: string[][] }): string[] => github.calls.map((c) => `${c.includes('POST') ? 'POST ' : ''}${c[3].replace(/^repos\/Acme\/app\/?/, '')}`)

  it('sets an edge in the second call when every answer takes 11.2 seconds, because it reads no issue again', async () => {
    const s = await slow(11_200)
    assert.equal((await s.again()).status, 'incomplete')
    assert.deepEqual(reads(s.github), ['', 'issues/11', 'issues/11/dependencies/blocked_by?per_page=100', 'issues/10'])
    s.github.calls.length = 0
    assert.equal((await s.again()).status, 'published')
    assert.deepEqual(reads(s.github), ['issues/11/dependencies/blocked_by?per_page=100', 'POST issues/11/dependencies/blocked_by'])
    assert.deepEqual(s.github.issues.map((i) => i.blockedBy), [[], [10]])
  })

  it('comes to an end whenever a call has the time for the list and the edge', async () => {
    for (const ms of [14_000, 18_000, 22_000]) {
      const s = await slow(ms)
      let calls = 1
      while ((await s.again()).status === 'incomplete' && calls < 6) calls += 1
      assert.ok(calls <= 3, `${calls} calls at ${ms} ms`)
      assert.deepEqual(s.github.issues.map((i) => i.blockedBy), [[], [10]])
    }
  })

  it('keeps what it verified outside the work tree, for one hour, and reads again when it is lost, old, damaged or about another number', async () => {
    const down = (args: readonly string[]): GhOutcome | null => (args.includes('POST') ? failed('gh: Bad Gateway (HTTP 502)') : null)
    const s = setup({ intercept: down })
    await s.publish()
    const again = async (): Promise<string[]> => {
      s.github.calls.length = 0
      await s.publish()
      return reads(s.github).filter((r) => !r.includes('dependencies'))
    }
    const everything = ['', 'issues/11', 'issues/10', 'issues/12']
    assert.deepEqual(await again(), [])
    const folder = path.join(s.stateDir, 'ticket-issues')
    const file = path.join(folder, fs.readdirSync(folder)[0])
    assert.equal(fs.readdirSync(folder).length, 1)
    assert.equal(fs.readFileSync(s.recordFile, 'utf8').includes('9011'), false, 'the record in the work tree has no id to believe')
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    const kept = JSON.parse(fs.readFileSync(file, 'utf8'))
    for (const damaged of ['null', '{', JSON.stringify({ ...kept, repo: 'Acme/other' }), JSON.stringify({ ...kept, issues: 5, repositoryAt: 'x' })]) {
      fs.writeFileSync(file, damaged)
      assert.deepEqual(await again(), everything, damaged)
    }
    fs.writeFileSync(file, JSON.stringify({ ...kept, issues: kept.issues.map((i: any) => (i.key === 'db' ? { ...i, number: 99 } : i)) }))
    assert.deepEqual(await again(), ['issues/10'])
    fs.rmSync(folder, { recursive: true })
    assert.deepEqual(await again(), everything)
    s.clock.now += VERIFIED_MS + 1
    assert.deepEqual(await again(), everything)
    s.clock.now -= VERIFIED_MS
    assert.deepEqual(await again(), everything, 'a time to come proves nothing')
  })

  it('looks at the repository again before it makes another issue', async () => {
    const s = setup()
    await s.publish()
    s.github.calls.length = 0
    await s.publish({ tickets: [...tickets, ticket('more')] })
    assert.equal(reads(s.github)[0], '')
  })

  it('starts no call to GitHub it has no time for, and gives none more than is left', async () => {
    const many = [...Array.from({ length: 12 }, (_, i) => ticket(`b${i}`)), ticket('last', Array.from({ length: 12 }, (_, i) => `b${i}`))]
    let start = 0
    const late: string[] = []
    const s: ReturnType<typeof setup> = setup({
      onCall: (args, limitMs = Infinity) => {
        const left = start + PUBLISH_BUDGET_MS - s.clock.now
        if (left <= 0 || limitMs > left + 10) late.push(`${args.join(' ')}: ${limitMs} ms with ${left} left`)
        s.clock.now += 3_000
      }
    })
    const publish = (): Promise<any> => {
      start = s.clock.now
      return s.publish({ tickets: many })
    }
    let answer = await publish()
    const seen: { key: string }[][] = []
    for (let i = 0; i < 20 && answer.status === 'incomplete'; i++) {
      assert.ok(s.clock.now - start <= PUBLISH_BUDGET_MS + 3_000, `${s.clock.now - start} ms`)
      seen.push(answer.pending_edges)
      answer = await publish()
    }
    assert.equal(answer.status, 'published')
    assert.equal('pending_edges' in answer, false)
    assert.deepEqual(late, [])
    const left = seen.filter((edges) => edges.length > 0)
    assert.ok(left.length > 1 && left.every((edges, i) => edges.every((e) => e.key === 'last') && (i === 0 || edges.length < left[i - 1].length)), 'it names the edges that are left, fewer each time')
    assert.equal(s.github.creates(), 13)
    assert.equal(s.github.issues[12].blockedBy.length, 12)
    assert.equal(new Set(s.github.issues[12].blockedBy).size, 12, 'no edge twice')
  })

  it('says why the call to make an issue failed, without a secret', async () => {
    const fail = (message: string) => setup({ intercept: (args) => (args[1] === 'create' ? failed(message) : null) })
    await assert.rejects(fail('GraphQL: was submitted too quickly (createIssue)').publish(), /ticket db .* was made \(the call to make it failed: GraphQL: was submitted too quickly/)
    await assert.rejects(fail(`bad token ghp_${'d'.repeat(36)}`).publish(), (err: Error) => /its message is withheld/.test(err.message) && !err.message.includes('dddd'))
  })

  it('adds a ticket to a published breakdown', async () => {
    const { publish, github } = setup()
    await publish()
    const answer = await publish({ tickets: [...tickets, ticket('docs', ['ui'])] })
    assert.deepEqual(answer.issues.map((i: any) => i.key), ['db', 'api', 'ui', 'docs'])
    assert.equal(github.creates(), 4)
  })

  it('lets one call at a time publish, and takes over the lock of a process that is gone', async () => {
    const second: { refused?: Promise<void> } = {}
    const s: ReturnType<typeof setup> = setup({
      // The second call comes while the first waits for GitHub.
      before: async () => {
        second.refused ??= assert.rejects(s.publish(), /being published by another call right now/)
        await second.refused
      }
    })
    const { publish, github, root } = s
    await publish()
    assert.ok(second.refused)
    assert.equal(github.creates(), 3)
    fs.writeFileSync(lockOf(root, 2 ** 30), '')
    assert.equal((await publish()).status, 'published')
    assert.deepEqual(locksOf(root), [])
  })

  it('keeps the lock of a publisher that is alive however long it takes', async () => {
    let refused = 0
    const s: ReturnType<typeof setup> = setup({
      before: async () => {
        if (refused > 0) return
        refused += 1
        const then = new Date(Date.now() - 45_000)
        fs.utimesSync(locksOf(s.root)[0], then, then)
        s.clock.now += 11 * 60_000
        await assert.rejects(s.publish(), /being published by another call right now/)
        s.clock.now -= 11 * 60_000
      }
    })
    await s.publish()
    assert.equal(refused, 1)
    assert.equal(s.github.creates(), 3)
  })

  it("stops when it has lost its lock, and leaves the new holder's where it is", async () => {
    let other = ''
    const s: ReturnType<typeof setup> = setup({
      intercept: (args) => {
        if (args[1] === 'create' && s.github.creates() === 2) {
          for (const lock of locksOf(s.root)) fs.rmSync(lock)
          other = lockOf(s.root, process.pid)
          fs.writeFileSync(other, '')
        }
        return null
      }
    })
    await assert.rejects(s.publish(), /another call has taken over/)
    assert.equal(s.github.creates(), 2)
    assert.deepEqual(locksOf(s.root), [other])
    assert.deepEqual(s.record().tickets.map((t: any) => [t.key, t.state]), [['db', 'created'], ['api', 'unknown']], 'the new holder looks for the second issue and does not make it again')
  })
})
