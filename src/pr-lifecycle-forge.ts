import { ForgeHttpError, repoPath, type FetchFn, type ForgeClient } from './pr-review'

// Red stub: the types are final, the behaviour is not written yet.

export const GITHUB_API_URL = 'https://api.github.com/'

export type CiRollup = 'success' | 'pending' | 'failure' | 'missing' | 'none' | 'unknown'
export type CiContextState = 'success' | 'pending' | 'failure' | 'neutral' | 'skipped'
export type MergeableFact = 'yes' | 'no' | 'unknown'

export interface CiContext {
  name: string
  state: CiContextState
  source: 'check-run' | 'status'
  /** The raw conclusion or state the forge reported, for failure reports. */
  detail: string | null
}

export interface CiFacts {
  state: CiRollup
  required: string[] | null
  requiredStatus: number
  contexts: CiContext[]
  missing: string[]
  failing: string[]
  pending: string[]
}

export type ApprovalState = 'approved' | 'changes_requested' | 'dismissed'

export interface ApprovalItem {
  user: string
  state: ApprovalState
  commitId: string | null
  onHead: boolean
  submittedAt: string | null
}

export interface ApprovalFacts {
  known: boolean
  required: number | null
  items: ApprovalItem[]
  validOnHead: string[]
  changesRequested: string[]
}

export interface PrFacts {
  forge: 'github' | 'forgejo'
  repo: string
  number: number
  head: string
  headRef: string
  headRepo: string | null
  fromFork: boolean
  base: string
  baseSha: string
  title: string
  draft: boolean
  merged: boolean
  closed: boolean
  mergeCommit: string | null
  mergeable: MergeableFact
  mergeableState: string | null
  ci: CiFacts
  approvals: ApprovalFacts
}

export interface CollectOptions {
  wipPrefixes?: readonly string[]
}

export function githubClient(_apiUrl: string, _token: string, _fetchFn: FetchFn, _timeoutMs?: number): ForgeClient {
  throw new Error('not implemented')
}

export async function collectGithubPrFacts(_client: ForgeClient, _repo: string, _number: number, _opts: CollectOptions = {}): Promise<PrFacts> {
  void ForgeHttpError
  void repoPath
  throw new Error('not implemented')
}
