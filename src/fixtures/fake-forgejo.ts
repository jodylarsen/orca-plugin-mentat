/**
 * A Forgejo forge on a local port, for the tests of `pr_open` and `tickets_publish`. It answers in the forms of
 * Forgejo's API reference and source (docs/tickets-and-prs.md lists them); no test reaches a real forge.
 */
import { createServer, type IncomingMessage } from 'node:http'

export const FORGE_TOKEN = '0123456789abcdef0123456789abcdef01234567'
const REPO_ID = 1

export interface FakeIssue {
  number: number
  id: number
  title: string
  body: string
  blockedBy: number[]
  repository: string
}

export interface FakePull {
  number: number
  title: string
  body: string
  branch: string
  base: string
  sha: string
  author: string
  state?: string
  headRepoId?: number
  flow?: number
}

export interface ForgeCall {
  method: string
  /** Below `/api/v1/`, without the query. */
  path: string
  query: URLSearchParams
  body: any
  authorization: string
}

export type ForgeAnswer = { status: number; body?: unknown; headers?: Record<string, string> } | 'hang up' | null

export interface FakeForgejo {
  port: number
  apiUrl: string
  login: string
  branches: Record<string, string>
  pulls: FakePull[]
  issues: FakeIssue[]
  facts: Record<string, unknown>
  hasDependencies: boolean
  /** The most entries of a page, whatever is asked for. */
  pageCap: number
  /** The commits of `head` since its merge base with `base`. */
  commitsSince: (base: string, head: string) => string[]
  calls: ForgeCall[]
  /** May answer a call in the forge's place; also called for its effect alone. */
  intercept: (call: ForgeCall) => ForgeAnswer | Promise<ForgeAnswer>
  makePull: (body: any) => FakePull
  makeIssue: (body: any) => FakeIssue
  posts: () => string[]
  close: () => Promise<void>
}

const readBody = async (req: IncomingMessage): Promise<any> => {
  let text = ''
  for await (const chunk of req) text += chunk
  return text ? JSON.parse(text) : undefined
}

export async function startFakeForgejo(repo = 'Acme/app'): Promise<FakeForgejo> {
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '', 'http://x')
      const call: ForgeCall = { method: req.method ?? '', path: decodeURIComponent(url.pathname).replace('/api/v1/', ''), query: url.searchParams, body: await readBody(req), authorization: req.headers.authorization ?? '' }
      forge.calls.push(call)
      const answer = (await forge.intercept(call)) ?? route(call)
      if (answer === 'hang up') return req.socket.destroy()
      res.writeHead(answer.status, { 'content-type': 'application/json', ...answer.headers })
      res.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body ?? {}))
    })()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  const root = `http://127.0.0.1:${port}/`
  const notFound = { status: 404, body: { message: 'The target couldn\'t be found.', url: `${root}api/swagger` } }
  const repository = () => ({ id: REPO_ID, full_name: repo, has_issues: true, archived: false, ...forge.facts })

  const issueJson = (i: FakeIssue) => {
    const [owner, name] = i.repository.split('/')
    // The forge's own idea of its address, which is not where it was reached.
    return { id: i.id, number: i.number, title: i.title, body: i.body, html_url: `https://other-name.example/${i.repository}/issues/${i.number}`, repository: { id: REPO_ID, owner, name, full_name: i.repository }, pull_request: null }
  }
  const pullJson = (p: FakePull) => ({
    id: 500 + p.number,
    number: p.number,
    state: p.state ?? 'open',
    title: p.title,
    draft: /^(WIP:|\[WIP\])/.test(p.title),
    flow: p.flow ?? 0,
    user: { login: p.author },
    html_url: `https://other-name.example/${repo}/pulls/${p.number}`,
    base: { label: p.base, ref: p.base, sha: forge.branches[p.base], repo_id: REPO_ID, repo: repository() },
    head: { label: p.branch, ref: p.branch, sha: p.sha, repo_id: p.headRepoId ?? REPO_ID }
  })
  const page = (all: unknown[], query: URLSearchParams, hasTotal: boolean): Exclude<ForgeAnswer, null> => {
    const limit = Math.min(Number(query.get('limit') ?? 30), forge.pageCap)
    const from = (Number(query.get('page') ?? 1) - 1) * limit
    return { status: 200, body: all.slice(from, from + limit), headers: hasTotal ? { 'x-total-count': String(all.length) } : {} }
  }

  function route({ method, path, query, body, authorization }: ForgeCall): Exclude<ForgeAnswer, null> {
    if (authorization !== `token ${FORGE_TOKEN}`) return { status: 401, body: { message: 'invalid username, password or token' } }
    if (path === 'user') return { status: 200, body: { id: 1, login: forge.login } }
    // The names in a path are compared without regard to case.
    if (!path.toLowerCase().startsWith(`repos/${repo}`.toLowerCase())) return notFound
    const rest = path.slice(`repos/${repo}`.length + 1)
    if (rest === '') return { status: 200, body: repository() }
    if (rest === 'pulls' && method === 'GET') {
      // As Forgejo 15 and before do: `poster` is a filter, `head` and `base` are not known.
      const poster = query.get('poster')
      return page(forge.pulls.filter((p) => (p.state ?? 'open') === 'open' && (!poster || p.author === poster)).map(pullJson), query, true)
    }
    if (rest === 'pulls') {
      if (forge.pulls.some((p) => (p.state ?? 'open') === 'open' && p.branch === body.head && p.base === body.base && p.headRepoId === undefined)) return { status: 409, body: { message: 'pull request already exists for these targets' } }
      return { status: 201, body: pullJson(forge.makePull(body)) }
    }
    const pull = /^pulls\/(\d+)$/.exec(rest)
    if (pull) {
      const found = forge.pulls.find((p) => p.number === Number(pull[1]))
      return found ? { status: 200, body: pullJson(found) } : notFound
    }
    if (rest.startsWith('branches/')) {
      const name = rest.slice('branches/'.length)
      return forge.branches[name] ? { status: 200, body: { name, commit: { id: forge.branches[name] } } } : notFound
    }
    const compared = /^compare\/([0-9a-f]+)\.\.\.([0-9a-f]+)$/.exec(rest)
    if (compared) {
      const commits = forge.commitsSince(compared[1], compared[2]).map((sha) => ({ sha }))
      return { status: 200, body: { total_commits: commits.length, commits, files: [] } }
    }
    if (rest === 'issues' && method === 'GET') return page([...forge.issues].reverse().map(issueJson), query, true)
    if (rest === 'issues') return { status: 201, body: issueJson(forge.makeIssue(body)) }
    const at = /^issues\/(\d+)(\/dependencies)?$/.exec(rest)
    const issue = forge.issues.find((i) => i.number === Number(at?.[1]))
    if (!at || !issue || (at[2] && !forge.hasDependencies)) return notFound
    if (!at[2]) return { status: 200, body: issueJson(issue) }
    if (method === 'GET') return page(issue.blockedBy.map((n) => issueJson(forge.issues.find((i) => i.number === n) as FakeIssue)), query, false)
    // Another spelling of the name is another repository, and dependencies across repositories are off.
    if (`${body.owner}/${body.repo}` !== repo) return { status: 400, body: '"CrossRepositoryDependencies not enabled"' }
    if (issue.blockedBy.includes(body.index)) return { status: 500, body: { message: 'issue dependency does already exist' } }
    issue.blockedBy.push(body.index)
    return { status: 201, body: issueJson(issue) }
  }

  const forge: FakeForgejo = {
    port,
    apiUrl: `${root}api/v1/`,
    login: 'some-bot',
    branches: {},
    pulls: [],
    issues: [],
    facts: {},
    hasDependencies: true,
    pageCap: 50,
    commitsSince: () => [],
    calls: [],
    intercept: () => null,
    makePull: (body) => {
      const made: FakePull = { number: 7 + forge.pulls.length, title: body.title, body: body.body, branch: body.head, base: body.base, sha: forge.branches[body.head], author: forge.login }
      forge.pulls.push(made)
      return made
    },
    makeIssue: (body) => {
      const number = 10 + forge.issues.length
      const made: FakeIssue = { number, id: 9000 + number, title: body.title, body: body.body, blockedBy: [], repository: repo }
      forge.issues.push(made)
      return made
    },
    posts: () => forge.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path.replace(`repos/${repo}/`, '')}`),
    close: () => {
      server.closeAllConnections()
      return new Promise((resolve) => server.close(() => resolve()))
    }
  }
  return forge
}
