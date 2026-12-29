/** Facts, settings and calls shared by the tests of the session driver's core. No test lives here. */
import type {
  CriterionKind,
  DriverSettings,
  GateFailure,
  GatesFact,
  GitFact,
  HoldFact,
  PrFact,
  ProjectPolicy,
  ReviewFact,
  RoleFact,
  SessionFact,
  SessionFacts,
  SessionIdentity,
  WorkItem
} from './driver-types'
import { DEFAULT_DRIVER_SETTINGS, decideSession, type DecideInput } from './session-driver'
import { buildCriteria } from './work-item'

export const MIN = 60_000
export const NOW = 1_000_000 * MIN
export const sha = (c: string): string => c.repeat(40)
export const TIP = sha('a')
export const OTHER = sha('b')

export const identity: SessionIdentity = {
  key: 'local:s1',
  host: 'local',
  sessionId: 's1',
  handle: 'term_1',
  kind: 'terminal',
  agent: 'claude',
  label: 'worker',
  project: 'example',
  worktreePath: '/work/repo'
}
export const session = (over: Partial<SessionFact> = {}): SessionFact => ({
  present: true,
  kind: 'terminal',
  rawState: 'done',
  status: 'done',
  statusSince: NOW - 30 * MIN,
  reachable: true,
  lastMessage: 'The change is in.',
  lastTurnOutcome: 'success',
  permissionWait: false,
  ownerDraft: false,
  ...over
})
export const git = (over: Partial<GitFact> = {}): GitFact => ({
  tip: TIP,
  branch: 'fix-x',
  dirty: 0,
  untracked: 0,
  upstream: 'origin/fix-x',
  ahead: 0,
  base: 'main',
  aheadOfBase: 2,
  mergedIntoBase: false,
  mainCheckout: false,
  remoteRepo: 'owner/repo',
  remoteHost: 'forge.example',
  lastCommitAt: 1,
  ...over
})
export const pr = (over: Partial<PrFact> = {}): PrFact => ({
  number: 7,
  url: 'https://forge.example/owner/repo/pulls/7',
  head: TIP,
  base: 'main',
  draft: false,
  merged: false,
  closed: false,
  mergeable: 'yes',
  ci: 'success',
  ciFailing: [],
  ...over
})
export const review = (over: Partial<ReviewFact> = {}): ReviewFact => ({ head: TIP, verdict: 'clean', round: 1, runDir: '/work/reviews/1', ...over })
export const gates = (over: Partial<GatesFact> = {}): GatesFact => ({
  configured: true,
  approved: true,
  tip: TIP,
  due: [],
  failing: [],
  advisoryFailing: [],
  running: false,
  ...over
})
export const failure: GateFailure = { id: 'lint', kind: 'lint', exit: 1, timedOut: false, logTail: 'boom' }
export const broken: GateFailure = { id: 'scan', kind: 'security', exit: null, timedOut: false, logTail: 'starting\nspawn scan "x" ENOENT\n' }
export const role = (over: Partial<RoleFact> = {}): RoleFact => ({ supervisor: false, question: false, briefing: false, unknown: false, ...over })
export const holds = (over: Partial<HoldFact> = {}): HoldFact => ({
  projectPaused: false,
  agentPaused: false,
  projectExcluded: false,
  ownerQuestionOpen: false,
  ...over
})
/** An idle session whose branch is clean, pushed, gated, open as a pull request and green: only the merge is left. */
export const facts = (over: Partial<SessionFacts> = {}): SessionFacts => ({
  observedAt: NOW,
  session: session(),
  role: role(),
  holds: holds(),
  git: git(),
  pr: pr(),
  prSource: 'ok',
  review: review(),
  reviewSource: 'ok',
  gates: gates(),
  files: {},
  ...over
})
export const settings = (over: Partial<DriverSettings> = {}): DriverSettings => ({
  ...DEFAULT_DRIVER_SETTINGS,
  mode: 'act',
  actProjects: new Set(['example']),
  runGates: true,
  // Merge nudges are off by default; most tests are about the rule and not about that switch.
  disabledRules: new Set(),
  ...over
})

/** One required gate, so the default criteria include gates-pass. */
export const POLICY: ProjectPolicy = { base: '', gates: [{ id: 'lint', kind: 'lint', argv: ['lint'], cwd: '.', timeoutSeconds: 60, required: true }] }

export function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const v of Object.values(value)) deepFreeze(v)
  }
  return value
}

/** Every decision in these tests runs on frozen input, so a mutation anywhere fails the test. */
export const decide = (over: Partial<DecideInput> = {}) =>
  decideSession(deepFreeze({ record: null, identity, facts: facts(), policy: POLICY, settings: settings(), now: NOW, ...over }))
export const withKinds = (kinds: CriterionKind[], paths: string[] = []): Partial<DecideInput> => ({ ownerCriteria: buildCriteria(kinds, paths) })

/** A work item without the decision the last pass made about it. */
export function termsOf(work: WorkItem | null | undefined): Omit<WorkItem, 'lastRead'> | null {
  if (!work) return null
  const { lastRead: _decision, ...terms } = work
  return terms
}

export const REVIEWED: CriterionKind[] = ['committed', 'pushed', 'gates-pass', 'pr-open', 'ci-green', 'review-clean', 'pr-merged']
export const MERGED = facts({ pr: pr({ merged: true, closed: true }) })
export const MERGED_DONE: Partial<DecideInput> = { facts: { ...MERGED, session: session({ present: false }) } }
