/** A forge that does not answer is told of (docs/session-driver.md sections 2 and 7). */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { createPrFactCache, findPrFact } from './driver-forge'
import { forgeProblem, forgeViews, storedForges, trackForges } from './driver-forge-health'
import { MAX_FORGE_HOSTS, createForgeMeter } from './driver-forge-reads'
import type { ForgeHostReads, ForgeOutcome } from './driver-forge-types'
import { runDriverPass } from './driver-runner'
import { driverPaths, readHeartbeat, readJournalTail } from './driver-store'
import type { FetchFn } from './pr-review'
import { FakeWorld, MINUTE, actSettings, session, tree } from './fixtures/driver-fakes-world'
import { passDeps } from './fixtures/driver-fakes-pass'

const TOKEN = 'MARKERTOKEN0123456789'
const API = 'https://forge.example/api/v1'
const HOST = 'forge.example'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

type Answer = Awaited<ReturnType<FetchFn>>
const reply = (status: number, body: unknown = {}): Answer => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) })
const tlsError = (): Error => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }) })
const reads = (over: Partial<ForgeHostReads> = {}): ForgeHostReads => ({ host: HOST, answered: 0, unreachable: 0, refused: 0, limited: 0, notUnderstood: 0, notSetUp: 0, ...over })

/** How the requests of one lookup are counted, and what the lookup says. */
async function counted(answer: () => Promise<Answer>, host = HOST) {
  const meter = createForgeMeter()
  const sources = { fetchFn: answer, githubToken: () => TOKEN, gitea: { apiUrl: API, token: () => TOKEN }, now: () => 0, meter }
  const lookup = await findPrFact(sources, host, 'owner/repo', 'feat-x')
  return { lookup, taken: meter.take() }
}

describe('how a request to a forge ended', () => {
  const cases: Array<[string, () => Promise<Answer>, ForgeOutcome, RegExp]> = [
    ['a certificate nobody trusts', () => Promise.reject(tlsError()), 'unreachable', /DEPTH_ZERO_SELF_SIGNED_CERT: self-signed certificate/],
    ['a timeout', () => Promise.reject(new DOMException('aborted', 'TimeoutError')), 'unreachable', /no answer in time/],
    ['a server error', async () => reply(502), 'unreachable', /HTTP 502/],
    ['401', async () => reply(401), 'refused', /HTTP 401/],
    ['403', async () => reply(403), 'refused', /HTTP 403/],
    ['404', async () => reply(404), 'refused', /HTTP 404/],
    ['429', async () => reply(429), 'limited', /HTTP 429/],
    ['another form', async () => reply(200, { message: `${TOKEN} in a body` }), 'notUnderstood', /expected form/],
    ['no JSON', async () => ({ ...reply(200), json: async () => JSON.parse('<html>private</html>') }), 'notUnderstood', /not JSON/],
    ['a body that breaks off', async () => ({ ...reply(200), json: () => Promise.reject(new TypeError('terminated')) }), 'unreachable', /terminated/]
  ]
  for (const host of [HOST, 'github.com']) {
    for (const [name, answer, outcome, reason] of cases) {
      it(`${host}: ${name} is ${outcome}`, async () => {
        const { lookup, taken } = await counted(answer, host)
        assert.deepEqual(lookup, { pr: null, source: 'error', failure: outcome })
        assert.equal(taken.length, 1)
        assert.deepEqual([taken[0].host, taken[0][outcome], taken[0].answered], [host, 1, 0])
        assert.match(taken[0].reason ?? '', reason)
        assert.doesNotMatch(JSON.stringify(taken), /MARKER|private|in a body/)
      })
    }
  }

  it('says that a forge answers again only when it had answered before', () => {
    const reads = (over: Partial<ForgeHostReads>): ForgeHostReads => ({ host: 'forge.example', answered: 0, unreachable: 0, refused: 0, limited: 0, notUnderstood: 0, notSetUp: 0, ...over })
    const first = trackForges([], [reads({ unreachable: 2 })])
    const heard = trackForges(first.forges, [reads({ answered: 2 })])
    assert.equal(heard.journal[0].text, 'The forge at forge.example answers (2 requests).')
    const down = trackForges(heard.forges, [reads({ unreachable: 2 })])
    assert.equal(trackForges(down.forges, [reads({ answered: 3 })]).journal[0].text, 'The forge at forge.example answers again (3 requests).')
  })

  it('counts an answer, and a host without a forge', async () => {
    assert.deepEqual((await counted(async () => reply(200, []))).taken, [reads({ answered: 2 })])
    const { lookup, taken } = await counted(async () => reply(200, []), 'other.example')
    assert.deepEqual([lookup.source, taken], ['unconfigured', [reads({ host: 'other.example', notSetUp: 1 })]])
  })

  it('takes a GitHub rate limit sent as 403 for a limit', async () => {
    const { lookup } = await counted(async () => ({ ...reply(403, { message: 'API rate limit exceeded' }) }), 'github.com')
    assert.equal(lookup.failure, 'limited')
  })

  it('takes required checks a GitHub token may not read for a note, never for an outage', async () => {
    const sha = 'a'.repeat(40)
    const pull = { number: 7, state: 'open', html_url: '', title: '', draft: false, mergeable: true, updated_at: '2026-01-01T00:00:00Z', head: { sha, ref: 'feat-x', repo: { full_name: 'owner/repo' } }, base: { sha, ref: 'main' } }
    const meter = createForgeMeter()
    let refusal = 403
    const fetchFn: FetchFn = async (url) => {
      const { pathname } = new URL(url)
      if (/\/(protection|reviews)$/.test(pathname)) return reply(refusal, { message: 'Resource not accessible' })
      if (pathname.endsWith('/check-runs')) return reply(200, { check_runs: [] })
      if (pathname.endsWith('/status')) return reply(200, { statuses: [] })
      return reply(200, pathname.endsWith('/pulls') ? [pull] : pull)
    }
    for (const [status, note] of [[403, /^The token for github\.com may not read which checks are required \(HTTP 403\)\./], [404, /^github\.com did not say which checks are required \(HTTP 404\): the base branch has no protection, or the token may not read it\./]] as const) {
      refusal = status
      let forges: unknown = []
      for (let pass = 0; pass < 5; pass++) {
        const look = () => findPrFact({ fetchFn, githubToken: () => TOKEN, now: () => 0, meter }, 'github.com', 'owner/repo', 'feat-x')
        assert.deepEqual([(await look()).source, (await look()).source], ['ok', 'ok'])
        const taken = meter.take()
        assert.equal(forgeProblem(taken[0]), null)
        const [shown] = forgeViews(taken)
        assert.equal(shown.problem, undefined)
        assert.match(shown.note ?? '', note)
        assert.match(shown.note ?? '', /CI is judged from the checks that reported\.$/)
        const tracked = trackForges(forges, taken)
        assert.deepEqual([tracked.notify, tracked.journal], [[], []])
        assert.deepEqual(storedForges(JSON.parse(JSON.stringify(tracked.forges))), tracked.forges)
        forges = tracked.forges
      }
    }
  })

  it('redacts the token before the reason is cut', async () => {
    const { taken } = await counted(() => Promise.reject(new TypeError(`${'x'.repeat(150)} ${TOKEN} ${'y'.repeat(100)}`)))
    assert.ok((taken[0].reason ?? '').length <= 160)
    assert.doesNotMatch(taken[0].reason ?? '', /MARK/)
  })

  it('keeps the number of hosts within a limit', () => {
    const meter = createForgeMeter()
    for (let i = 0; i < 100; i++) meter.note(`h${i}.example`, { outcome: 'notSetUp' })
    assert.equal(meter.take().length, MAX_FORGE_HOSTS)
    assert.deepEqual(meter.take(), [])
  })
})

describe('what is told of a forge', () => {
  it('names the host, the numbers, the reason and what is unknown', () => {
    assert.equal(
      forgeProblem(reads({ unreachable: 81, reason: 'self-signed certificate' })),
      'The forge at forge.example could not be reached in the last pass (81 of 81 requests): self-signed certificate. Pull request, CI and review facts are unknown until it answers.'
    )
    assert.match(forgeProblem(reads({ answered: 5, refused: 2, limited: 1, reason: 'HTTP 403' })) ?? '', /refused the driver .*\(2 of 8 requests\): HTTP 403\. 1 more failed in another way\. .* it did not give are unknown/)
    assert.equal(forgeProblem(reads({ answered: 5 })), null)
  })

  it('is a calm line for a host without a forge', () => {
    const [shown] = forgeViews([reads({ notSetUp: 4 })])
    assert.deepEqual([shown.problem, shown.note], [undefined, 'No forge is set up for forge.example; pull requests there are not read.'])
  })

  it('leaves out stored entries that cannot be used', () => {
    const good = { ...reads({ answered: 1 }), silentPasses: 0, heard: true }
    assert.deepEqual(storedForges([good, null, 'x', { host: 1 }, { ...good, silentPasses: -1 }, { ...good, condition: 'odd' }]), [good])
    assert.deepEqual(storedForges({}), [])
  })

  describe('a notification about an outage', () => {
    const silent = reads({ unreachable: 2, reason: 'self-signed certificate' })
    const answers = reads({ answered: 2 })
    /** The numbers of the passes that notified, and the texts. The state goes through JSON each time, as when the worker restarts. */
    const play = (passes: readonly ForgeHostReads[]) => {
      let stored: unknown
      const texts: string[] = []
      const at = passes.flatMap((read, i) => {
        const { forges, notify } = trackForges(stored, [read])
        stored = JSON.parse(JSON.stringify(forges))
        texts.push(...notify.map((n) => n.text))
        return notify.map(() => i + 1)
      })
      return { at, texts }
    }
    const times = (n: number, read: ForgeHostReads): ForgeHostReads[] => Array.from({ length: n }, () => read)

    it('goes out once, at the third pass, about a forge that has never answered', () => {
      const { at, texts } = play(times(5, silent))
      assert.deepEqual(at, [3])
      assert.match(texts[0], /^No answer since the driver first asked \(3 passes in a row\)\. The forge at forge\.example could not be reached .*self-signed certificate/)
    })

    it('says something else about a forge that answered before', () => {
      const { at, texts } = play([answers, ...times(5, silent)])
      assert.deepEqual(at, [4])
      assert.match(texts[0], /^No answer for 3 passes in a row\. The forge at/)
    })

    it('goes out again only after an answer and three more silent passes', () => {
      const { at, texts } = play([...times(4, silent), answers, ...times(6, silent), answers, ...times(3, silent)])
      assert.deepEqual(at, [3, 8, 15])
      assert.deepEqual(texts.map((t) => /^No answer (since|for)/.exec(t)?.[1]), ['since', 'for', 'for'])
    })

    it('counts no pass that was served from the cache or could not judge', () => {
      const cached = reads()
      assert.deepEqual(play([silent, cached, silent, cached, cached, silent, cached, silent]).at, [6])
    })

    it('goes out for a stored count that is past three and was never told of', () => {
      for (const stored of [{ silentPasses: 3 }, { silentPasses: 40, heard: true }, { silentPasses: 2 }]) {
        const before = { ...silent, condition: 'unreachable', ...stored }
        const first = trackForges([before], [silent])
        assert.equal(first.notify.length, 1, JSON.stringify(stored))
        const cached = trackForges(JSON.parse(JSON.stringify(first.forges)), [])
        const again = trackForges(cached.forges, [silent])
        assert.deepEqual(again.notify, [])
        const later = play([answers, silent, silent, silent])
        assert.deepEqual(later.at, [4])
      }
    })

    it('never goes out about a host without a forge', () => {
      assert.deepEqual(play(times(6, reads({ notSetUp: 3 }))).at, [])
    })
  })

  it('stays as it was after a pass that asked for nothing', () => {
    const { forges } = trackForges([], [reads({ refused: 2 })])
    const idle = trackForges(forges, [])
    assert.deepEqual([idle.journal, idle.forges[0].condition, idle.forges[0].refused, idle.forges[0].silentPasses], [[], 'refused', 0, 1])
  })
})

function setup(mode: 'act' | 'observe' = 'act', token: () => string = () => TOKEN) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-forge-'))
  dirs.push(dir)
  const world = new FakeWorld()
  // Their turns have just ended: nothing is due yet, so no second look asks again.
  world.add([session('s1', { updatedAt: world.now }), tree()], [session('s2', { updatedAt: world.now }), tree({ branch: 'feat-y', upstream: 'origin/feat-y' })])
  const forge = { answer: (): Promise<Answer> => Promise.reject(tlsError()) }
  const meter = createForgeMeter()
  const prLookup = createPrFactCache({ fetchFn: () => forge.answer(), gitea: { apiUrl: API, token }, now: () => world.now, meter })
  const settings = actSettings({ driverMode: mode })
  let previousView: Awaited<ReturnType<typeof runDriverPass>>['view'] | undefined
  const pass = async () => {
    world.now += 2 * MINUTE
    for (const s of world.sessions) s.updatedAt = world.now
    const result = await runDriverPass(passDeps(world, dir, { prLookup, forgeMeter: meter, settings, ...(previousView ? { previousView } : {}) }))
    previousView = result.view
    return result
  }
  const lines = () => readJournalTail(driverPaths(dir), 200).filter((e) => e.event === 'forge').reverse()
  return { dir, world, forge, pass, lines }
}

describe('a pass with a token file that cannot be read', () => {
  it('takes the forge as not set up: told at once, with the reason, and never with the path or an answer', async () => {
    const { dir, world, forge, pass, lines } = setup('act', () => {
      throw new Error('token file /work/private/MARKERPATH does not exist')
    })
    let asked = 0
    forge.answer = async () => (asked++, reply(200, []))
    const { view } = await pass()
    assert.deepEqual(view.sessions.map((s) => [s.state, s.rule]), [['blocked', 'unverifiable'], ['blocked', 'unverifiable']])
    assert.equal(world.notes.filter((n) => /No forge is set up/.test(n)).length, 2)
    const note = `No forge is set up for ${HOST} (the token file cannot be read); pull requests there are not read.`
    assert.deepEqual([view.forges?.[0].note, view.forges?.[0].problem, view.forges?.[0].notSetUp], [note, undefined, 2])
    const stored = readHeartbeat(driverPaths(dir))?.forges?.[0]
    assert.deepEqual([stored?.host, stored?.notSetUp, stored?.reason], [HOST, 2, 'the token file cannot be read'])
    await pass()
    assert.deepEqual([asked, lines().length, world.notes.length], [0, 0, 2], 'told once')
    assert.doesNotMatch(JSON.stringify([view, stored, world.notes]), /MARKER/)
  })
})

describe('a pass with a forge that does not answer', () => {
  const cases: Array<[string, () => Promise<Answer>, ForgeOutcome, RegExp]> = [
    ['the network fails', () => Promise.reject(tlsError()), 'unreachable', /could not be reached in the last pass \(2 of 2 requests\): DEPTH_ZERO/],
    ['it answers 401', async () => reply(401), 'refused', /refused the driver/],
    ['it answers 429', async () => reply(429), 'limited', /limited the number of requests/],
    ['its answers have another form', async () => reply(200, { message: 'no' }), 'notUnderstood', /could not read/]
  ]
  for (const [name, answer, outcome, text] of cases) {
    it(`says so in the view, the heartbeat, the journal and the evidence when ${name}`, async () => {
      const { dir, world, forge, pass, lines } = setup()
      forge.answer = answer
      const { view } = await pass()
      assert.match(view.forges?.[0].problem ?? '', text)
      assert.deepEqual([view.forges?.[0].host, view.forges?.[0][outcome]], [HOST, 2])
      assert.equal(readHeartbeat(driverPaths(dir))?.forges?.[0][outcome], 2)
      assert.equal(lines().length, 1)
      assert.match(lines()[0].detail ?? '', text)
      for (const s of view.sessions) {
        assert.equal(s.state, 'unknown')
        assert.match(s.reason, /the forge did not answer/)
        assert.match(s.criteria.find((c) => c.kind === 'pr-open')?.evidence ?? '', /^the forge did not answer/)
      }
      assert.deepEqual(world.sent, [])
      assert.doesNotMatch(JSON.stringify([view, lines(), readHeartbeat(driverPaths(dir))]), /MARKER/)
    })
  }

  it('writes a line when it starts, when it changes and when it ends, and none in between', async () => {
    const { forge, pass, lines } = setup()
    for (let i = 0; i < 3; i++) await pass()
    assert.equal(lines().length, 1)
    forge.answer = async () => reply(401)
    for (let i = 0; i < 3; i++) await pass()
    assert.equal(lines().length, 2)
    forge.answer = async () => reply(200, [])
    const { view } = await pass()
    await pass()
    assert.equal(view.forges?.[0].problem, undefined)
    assert.deepEqual(lines().map((e) => /could not be reached|refused|answers/.exec(e.detail ?? '')?.[0]), ['could not be reached', 'refused', 'answers'])
  })

  for (const mode of ['act', 'observe'] as const) {
    it(`notifies once in ${mode} mode when a forge is silent for three passes, from the first one on too, and again only after an answer`, async () => {
      const { world, forge, pass } = setup(mode)
      const silent = () => Promise.reject(tlsError())
      const answers = async () => reply(200, [])
      const about = () => world.notes.filter((n) => n.includes(HOST)).length
      for (let i = 0; i < 2; i++) await pass()
      assert.equal(about(), 0)
      for (let i = 0; i < 3; i++) await pass()
      assert.equal(about(), 1, 'it never answered before')
      assert.match(world.notes.find((n) => n.includes(HOST)) ?? '', /since the driver first asked/)
      forge.answer = answers
      await pass()
      forge.answer = silent
      await pass()
      await pass()
      assert.equal(about(), 1)
      await pass()
      assert.equal(about(), 2)
      for (let i = 0; i < 4; i++) await pass()
      assert.equal(about(), 2)
      forge.answer = answers
      await pass()
      forge.answer = silent
      for (let i = 0; i < 3; i++) await pass()
      assert.equal(about(), 3)
    })
  }

  it('keeps what it knows of the forge through a pass that could not judge', async () => {
    const { dir, world, pass, lines } = setup()
    await pass()
    world.truncated = true
    const { view } = await pass()
    assert.match(view.forges?.[0].problem ?? '', /could not be reached/)
    assert.deepEqual([readHeartbeat(driverPaths(dir))?.forges?.[0].condition, readHeartbeat(driverPaths(dir))?.forges?.[0].unreachable], ['unreachable', 0])
    world.truncated = false
    await pass()
    assert.equal(lines().length, 1)
  })

  it('tells a host without a forge from one that does not answer', async () => {
    const { world, pass, lines } = setup()
    world.trees.set('/work/s1', tree({ origin: 'https://other.example/owner/repo.git' }))
    const { view } = await pass()
    assert.deepEqual(view.forges?.map((f) => [f.host, Boolean(f.problem), Boolean(f.note)]).sort(), [[HOST, true, false], ['other.example', false, true]])
    assert.equal(lines().length, 1)
    const evidence = view.sessions.map((s) => s.criteria.find((c) => c.kind === 'pr-open')?.evidence).sort()
    assert.deepEqual(evidence, ['no forge is set up for this repository', 'the forge did not answer'])
  })
})
