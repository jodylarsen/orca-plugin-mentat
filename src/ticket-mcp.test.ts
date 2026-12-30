import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import type { GhOutcome } from './github-cli'
import { runGit } from './pr-review-git'
import { createTicketTools } from './ticket-mcp'
import { PUBLISH_BUDGET_MS } from './ticket-publish'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function repo(origin = 'git@github.com:Acme/app.git'): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-tickets-')))
  dirs.push(dir)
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
    if (!found?.[2]) return ok({ id: issue.id, number: issue.number })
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
  const tools = createTicketTools({
    scope: async () => ({ host: 'local', project: 'acme/app', worktreePath: root, branch: 'main' }),
    now: () => (clock.now += options.tick ?? 1),
    git: runGit,
    gh: github.gh,
    knownSecrets: () => ['forge-secret-1'],
    outwardProblem: async () => options.foreign ?? null
  })
  const publish = (more: Record<string, unknown> = {}): Promise<any> => tools.call('tickets_publish', { target: 'github', slug: 'export', tickets, ...more })
  const recordFile = path.join(root, '.scratch', 'export', 'published.json')
  return { root, github, tools, publish, clock, recordFile, record: () => JSON.parse(fs.readFileSync(recordFile, 'utf8')) }
}

/** The lock files of the breakdown `export`. */
const locksOf = (root: string): string[] => {
  const folder = path.join(root, '.scratch', 'export')
  return fs.readdirSync(folder).filter((name) => name.startsWith('publish.lock')).map((name) => path.join(folder, name))
}
const lockOf = (root: string, pid: number): string => path.join(root, '.scratch', 'export', `publish.lock.${pid}.${'a'.repeat(16)}`)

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
    assert.match(body, /^## Parent\n\nExport \(#3\)\n\n## What to build\n\nBuild ui\n\n## Acceptance criteria\n\n- \[ \] check ui\n- \[ \] npm test\n\n## Blocked by\n\n- #11\n- #10\n\n<!-- mentat-ticket [0-9a-f]{16} ui -->\n$/)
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
    assert.deepEqual(record().tickets.map((t: any) => t.edges), ['section', 'section', 'section'])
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
      assert.deepEqual(record().tickets.map((t: any) => t.edges), ['section', 'failed', 'failed'])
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
        assert.deepEqual(record().tickets.map((t: any) => t.edges), ['section', 'pending', 'pending'])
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
    const names = (key: string) => (err: Error): boolean => err.message.includes(s.recordFile) && err.message.includes(`ticket ${key}, which blocks it`) && err.message.includes(`<!-- mentat-ticket ${whole.run} ${key} -->`)
    await assert.rejects(s.publish(), names('db'))
    await assert.rejects(s.publish({ tickets: [ticket('db')] }), names('db'), 'also when the ticket it blocks is not sent')
    without('api')
    await assert.rejects(s.publish(), names('api'))
    fs.writeFileSync(s.recordFile, JSON.stringify({ ...whole, tickets: whole.tickets.map((t: any) => (t.key === 'db' ? { key: 'db', hash: t.hash, blockedBy: [], state: 'unknown' } : t)) }))
    await assert.rejects(s.publish(), names('db'), 'an entry that is not settled counts for none')
    assert.equal(s.github.issues.length, 3)
    fs.writeFileSync(s.recordFile, JSON.stringify(whole))
    assert.equal((await s.publish()).status, 'published')
    for (const tickets of [[...whole.tickets, whole.tickets[0]], whole.tickets.map((t: any) => ({ ...t, number: 10 })), whole.tickets.map((t: any) => ({ ...t, edges: 'failed' }))]) {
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
    await assert.rejects(forge.publish(), /github\.com only, and origin is on forge\.example/)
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
    fs.writeFileSync(s.recordFile, JSON.stringify({ ...record, repo: 'Acme/old' }))
    await assert.rejects(s.publish(), /is about Acme\/old/)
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
    assert.ok(seen.some((edges) => edges.length === 12 && edges.every((e) => e.key === 'last')), 'it names the edges that are left')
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
