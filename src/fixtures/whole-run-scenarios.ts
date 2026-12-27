/**
 * Whole-PR review scenarios, driven through `runPrReview` with a mocked forge and mocked
 * reviewers, whose complete observable output (printed lines, the run folder's files, the
 * exit code and the review slot arguments) is canonicalised to plain data.
 *
 * `pr-review-branch.test.ts` hashes this output and compares it with hashes recorded by
 * running this same file against the review tool as it was on main before branch mode, so a
 * change to a whole-PR run shows up as a changed hash. Keep the scenarios deterministic.
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { parsePrReviewSettings, writeVerdictFile, type FetchFn, type ProcessOutcome } from '../pr-review'
import { runPrReview, type RunArgs, type RunDeps } from '../pr-review-run'

const TOKEN = 'forge-token-abcdef123456'
const BASE = 'b'.repeat(40)
const DIFF = 'diff --git a/x.ts b/x.ts\n+export const x = 1\n'
// Assembled at runtime so no file holds a literal secret-shaped string.
const SECRET_DIFF = `diff --git a/k.ts b/k.ts\n+const k = '${'gh' + 'p_' + 'A'.repeat(36)}'\n`

const ok = (stdout: string): ProcessOutcome => ({ code: 0, stdout, stderr: '', timedOut: false })
const claudeOut = (result: unknown) => ok(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result }))
const codexOut = (text: string) =>
  ok([{ type: 'thread.started' }, { type: 'item.completed', item: { type: 'agent_message', text } }, { type: 'turn.completed' }].map((x) => JSON.stringify(x)).join('\n'))
const googleOut = (response: unknown) => ok(JSON.stringify({ response }))

const ANSWERS: Record<string, ProcessOutcome> = {
  codex: codexOut('No findings.'),
  claude: claudeOut('# Review\nNo findings.'),
  agy: googleOut('1. LOW x.ts: nit.')
}

/** Nothing to report from any reviewer, so an error is the only thing that can make a verdict. */
const CLEAN_ANSWERS: Record<string, ProcessOutcome> = { codex: codexOut('No findings.'), claude: claudeOut('No findings.'), agy: googleOut('No findings.') }

interface World {
  /** Head SHAs the PR has, one per run, the last one repeating. */
  heads: string[]
  ciState: string
  diff: string
  state: string
}

function mockFetch(w: World, runIndex: () => number): FetchFn {
  return async (url) => {
    const u = new URL(url)
    const p = u.pathname.replace('/api/v1/', '')
    const head = w.heads[Math.min(runIndex(), w.heads.length - 1)]
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) })
    const text = (body: string) => ({ ok: true, status: 200, json: async () => ({}), text: async () => body })
    if (p === 'repos/o/r/pulls/7') return json({ state: w.state, title: 'T', body: 'B', base: { sha: BASE, ref: 'main' }, head: { sha: head } })
    if (p === 'repos/o/r/pulls/7.diff') return text(w.diff)
    if (p === `repos/o/r/commits/${head}/status`) return json({ state: w.ciState, statuses: [{ context: 'ci/test', status: w.ciState, target_url: 'https://forge.example/run/1' }] })
    if (p === 'repos/o/r/actions/runs') return json({ workflow_runs: [{ id: 11, head_sha: head }, { id: 12, head_sha: 'c'.repeat(40) }] })
    if (p === 'repos/o/r/actions/runs/11/jobs') return json({ jobs: [{ id: 21, name: 'test', conclusion: 'failure' }, { id: 22, name: 'lint', conclusion: 'success' }] })
    if (p === 'repos/o/r/actions/jobs/21/logs') return text('line1\nFAILED: test_x\n')
    return { ok: false, status: 404, json: async () => ({}), text: async () => '' }
  }
}

interface Observed {
  exit: number
  printed: string[]
  files: Record<string, string>
  /** Every file of every run folder under <state>/pr-review after the run, by folder name then file name. */
  folders: Record<string, Record<string, string>>
  outDirRelative: string | null
  /** The files left in an explicit --out folder after the run, or null when none was given. */
  explicitOutFiles: string[] | null
  slotCalls: [string, number][]
}

/** Run the tool `runs` times on one state folder and observe each run. */
async function scenario(opts: { world?: Partial<World>; answers?: Record<string, ProcessOutcome>; maxDiffKb?: number; runs?: number; argsFor?: (stateDir: string, run: number) => Partial<RunArgs>; before?: (stateDir: string) => void }): Promise<Observed[]> {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-whole-scenario-'))
  try {
    opts.before?.(stateDir)
    const world: World = { heads: ['a'.repeat(40)], ciState: 'success', diff: DIFF, state: 'open', ...opts.world }
    let run = 0
    const { config } = parsePrReviewSettings({
      prReviewForgeApiUrl: 'https://forge.example/api/v1',
      prReviewTokenFile: '/unused',
      prReviewCodexCommand: 'codex',
      prReviewClaudeCommand: 'claude',
      prReviewGoogleCommand: 'agy',
      prReviewSlots: 2,
      ...(opts.maxDiffKb ? { prReviewMaxDiffKb: opts.maxDiffKb } : {})
    })
    const observed: Observed[] = []
    for (; run < (opts.runs ?? 1); run++) {
      const printed: string[] = []
      const slotCalls: [string, number][] = []
      let t = 1_700_000_000_000
      const norm = (s: string) => s.split(stateDir).join('<state>').split(path.sep).join('/')
      const deps: RunDeps = {
        config,
        readToken: () => TOKEN,
        fetch: mockFetch(world, () => run),
        now: () => (t += 1000),
        sleep: async (ms) => {
          t += ms
        },
        print: (l) => printed.push(norm(l)),
        stateDir,
        acquireSlot: async (dir, slots) => {
          slotCalls.push([norm(dir), slots])
          return () => {}
        },
        runReviewer: async (inv) => (opts.answers ?? ANSWERS)[inv.command]
      }
      const args: RunArgs = { repo: 'o/r', number: 7, ciOnly: false, ...opts.argsFor?.(stateDir, run) }
      const r = await runPrReview(args, deps)
      const files: Record<string, string> = {}
      if (r.outDir && fs.existsSync(r.outDir)) for (const name of fs.readdirSync(r.outDir).sort()) files[name] = norm(fs.readFileSync(path.join(r.outDir, name), 'utf8'))
      const folders: Record<string, Record<string, string>> = {}
      const runsDir = path.join(stateDir, 'pr-review')
      if (fs.existsSync(runsDir)) {
        for (const folder of fs.readdirSync(runsDir).sort()) {
          const dir = path.join(runsDir, folder)
          if (!fs.statSync(dir).isDirectory()) continue
          folders[folder] = {}
          for (const name of fs.readdirSync(dir).sort()) folders[folder][name] = norm(fs.readFileSync(path.join(dir, name), 'utf8'))
        }
      }
      observed.push({ exit: r.exitCode, printed, files, folders, outDirRelative: r.outDir ? norm(r.outDir) : null, explicitOutFiles: args.outDir ? (fs.existsSync(args.outDir) ? fs.readdirSync(args.outDir).sort() : []) : null, slotCalls })
    }
    return observed
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true })
  }
}

const STALE_VERDICT = {
  schema: 1, kind: 'whole', repo: 'o/r', number: 7, head: 'e'.repeat(40), base: BASE, diffHash: '0'.repeat(64), round: 1, ci: 'success',
  verdict: 'clean', errorKind: null, providers: [{ name: 'codex', verdict: 'clean', errorKind: null }],
  startedAt: '2026-12-25T00:00:00.000Z', finishedAt: '2026-12-25T00:01:00.000Z'
}

/** Every scenario's observed output, as plain data. */
export async function runWholeScenarios(): Promise<Record<string, Observed[]>> {
  const out: Record<string, Observed[]> = {}
  out.findings = await scenario({})
  out.secretsRefusal = await scenario({ world: { diff: SECRET_DIFF } })
  out.ciFailure = await scenario({ world: { ciState: 'failure' } })
  out.secondRound = await scenario({ world: { heads: ['a'.repeat(40), 'd'.repeat(40), 'd'.repeat(40)] }, runs: 3 })
  // A stale verdict.json in an explicit --out folder is removed before the first forge call; a later full run replaces it.
  const custom = (stateDir: string) => path.join(stateDir, 'custom-out')
  out.outDirStale = await scenario({
    runs: 2,
    world: { state: 'closed' },
    before: (stateDir) => writeVerdictFile(custom(stateDir), STALE_VERDICT as any),
    argsFor: (stateDir) => ({ outDir: custom(stateDir) })
  })
  out.outDirReview = await scenario({
    argsFor: (stateDir) => ({ outDir: custom(stateDir) }),
    before: (stateDir) => writeVerdictFile(custom(stateDir), STALE_VERDICT as any)
  })
  // A reviewer that answers nothing is retried once, then reported as an error (exit 3) with its answer file.
  out.reviewerEmptyAnswer = await scenario({ answers: { ...CLEAN_ANSWERS, claude: claudeOut('') } })
  // Quota (HTTP 429) and timeout error kinds reach verdict.json and the exit code.
  out.reviewerQuota = await scenario({ answers: { ...CLEAN_ANSWERS, agy: { code: 1, stdout: '', stderr: 'Error 429: RESOURCE_EXHAUSTED', timedOut: false } } })
  out.reviewerTimeout = await scenario({ answers: { ...CLEAN_ANSWERS, claude: { code: null, stdout: '', stderr: '', timedOut: true } } })
  // A diff over the cap is refused before any reviewer sees it.
  out.tooLarge = await scenario({ maxDiffKb: 10, world: { diff: DIFF + '+' + 'word '.repeat(2500) + '\n' } })
  // --ci-only stops after CI and writes no verdict.
  out.ciOnly = await scenario({ argsFor: () => ({ ciOnly: true }) })
  return out
}
