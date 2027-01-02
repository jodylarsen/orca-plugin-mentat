/**
 * Paired Orca hosts in the driver's pass (docs/session-driver.md §10). A paired host is another machine's Orca,
 * reached from here with `--environment <id>`. Inside the lists it gives, its own sessions say `hostId: "local"`,
 * so every row is marked with the host it came from before anything else sees it: the driver never takes one
 * host's session for another's, and a terminal handle or worktree path is only ever used together with its host.
 *
 * Pure apart from the CLI calls, which go through the runner the pass is given.
 */
import { pairedHost } from './agent-pause'
import { readList, readPermissionWaits } from './driver-facts'
import { isHostOff } from './driver-host-names'
import { LOCAL_HOST } from './driver-place'
import { TERMINAL_LIST_LIMIT, type CliRunner } from './supervisor-state'

/** A paired Orca environment: `host` is what `--environment` and the keys of sessions use, `label` what the owner calls it. */
export interface PairedHost {
  host: string
  label: string
  /** The runtime of the environment: a host that omits this one names it as `runtime:<id>`. */
  runtimeId?: string
}

export { actsOnHost, hostList, hostNamesOf, isHostOff } from './driver-host-names'

type Json = Readonly<Record<string, unknown>>

const rec = (v: unknown): Json => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {})

/** A name is shown as the owner's own words, so any printable text of reasonable length will do; no control, format or private-use character. */
const USABLE_LABEL = /^[^\p{C}]{1,100}$/u

/** The paired environments Orca knows. Not ok when the list cannot be read: then no host is read, and this machine still is. */
export async function readPairedHosts(cli: CliRunner): Promise<{ ok: true; hosts: PairedHost[]; skipped: number } | { ok: false; reason: string }> {
  const read = await readList(cli, ['environment', 'list'], 'environments')
  if (!read.ok) return read
  const seen = new Set<string>()
  const hosts: PairedHost[] = []
  let skipped = 0
  for (const item of read.items) {
    const env = rec(item)
    const host = pairedHost(env)
    if (host === LOCAL_HOST) continue
    if (!host || seen.has(host)) {
      skipped++
      continue
    }
    seen.add(host)
    // Trimmed as the settings are, so that a name with a space at its end can be written.
    const name = typeof env.name === 'string' ? env.name.trim() : ''
    hosts.push({ host, label: USABLE_LABEL.test(name) ? name : host, ...(typeof env.runtimeId === 'string' && env.runtimeId ? { runtimeId: env.runtimeId } : {}) })
  }
  return { ok: true, hosts, skipped }
}

export interface HostListing {
  ok: true
  host: PairedHost
  /** `agent list` rows, each with `hostId` set to the host. */
  agents: unknown[]
  terminals: unknown[]
  /** How many sessions the host lists twice. They are left out of the judging: which row is the session's is not known. */
  listedTwice: number
  /** The rows of those sessions: each still holds its worktree, as a session of this machine that is listed twice does. */
  doubled: unknown[]
}

/**
 * Why an answer of a host does not cover the host's own sessions, or null. Orca says which hosts a list covers
 * (`hostScope`): it must name the host's own (`local`, in the host's words) and omit neither it nor, by ID or name, the host
 * itself. What the host omits of the hosts it paired itself is not ours. No scope is no proof, and a partial snapshot is no snapshot.
 */
function scopeProblem(scope: unknown, host: PairedHost): string | null {
  const { hostIds, omittedHostIds } = rec(scope)
  if (!Array.isArray(hostIds) || !Array.isArray(omittedHostIds)) return 'the list does not say which hosts it covers'
  if (!hostIds.includes(LOCAL_HOST)) return 'the list does not cover the sessions of the host itself'
  const omitted = omittedHostIds.map((name) => (typeof name === 'string' ? name.trim() : name))
  const itself = [LOCAL_HOST, host.host, host.label, ...(host.runtimeId ? [`runtime:${host.runtimeId}`, host.runtimeId] : [])]
  return itself.some((name) => omitted.includes(name)) ? 'the list leaves out the host itself' : null
}

/**
 * The agents and terminals of one paired host, whole or not at all: a failed or truncated list leaves the host
 * out of the pass, so nothing of it is judged from part of a list and nothing is sent to it.
 */
export async function readHostListing(cli: CliRunner, host: PairedHost): Promise<HostListing | { ok: false; host: PairedHost; reason: string }> {
  const scopes: unknown[] = []
  const seeing: CliRunner = async (args, options) => {
    const answer = await cli(args, options)
    scopes.push(rec(answer).hostScope)
    return answer
  }
  const [agents, terminals] = await Promise.all([
    readList(seeing, ['agent', 'list', '--environment', host.host], 'agents'),
    readList(seeing, ['terminal', 'list', '--environment', host.host, '--limit', String(TERMINAL_LIST_LIMIT)], 'terminals')
  ])
  const failed = [agents, terminals].find((r) => !r.ok)
  if (failed && !failed.ok) return { ok: false, host, reason: `${host.label}: ${failed.reason}` }
  const partial = scopes.map((scope) => scopeProblem(scope, host)).find((problem) => problem !== null)
  if (partial) return { ok: false, host, reason: `${host.label}: ${partial}` }
  if (!agents.ok || !terminals.ok) return { ok: false, host, reason: `${host.label}: the lists could not be read` }
  // A row of a host that this host has paired itself is not this host's: its handles belong to that host.
  const own = (row: unknown): boolean => {
    const id = rec(row).hostId
    return id === undefined || id === null || id === LOCAL_HOST
  }
  const mark = (row: unknown): unknown => ({ ...rec(row), hostId: host.host })
  const rows = agents.items.filter(own)
  const count = new Map<unknown, number>()
  for (const row of rows) count.set(rec(row).orcaSessionId, (count.get(rec(row).orcaSessionId) ?? 0) + 1)
  const twice = (row: unknown): boolean => typeof rec(row).orcaSessionId === 'string' && (count.get(rec(row).orcaSessionId) ?? 0) > 1
  return { ok: true, host, agents: rows.filter((row) => !twice(row)).map(mark), terminals: terminals.items.filter(own).map(mark), listedTwice: new Set(rows.filter(twice).map((row) => rec(row).orcaSessionId)).size, doubled: rows.filter(twice).map(mark) }
}

/** What a read of the paired hosts gives. `unread`: whose memory must not be pruned, because its sessions were not listed (`all`: every host's). */
export interface HostsRead {
  worlds: HostWorld[]
  warnings: string[]
  unread: { all: boolean; hosts: readonly string[] }
  /** The names of every paired host, read or not (off, failed): by environment ID. Absent when the list of hosts could not be read. */
  labels?: ReadonlyMap<string, string>
}

/** One paired host as a pass reads it: its lists, and which of its agents wait on a prompt, by terminal handle. */
export interface HostWorld extends HostListing {
  waits: Map<string, boolean>
}

/** Each call to a host ends by its own limit, below the runner's default of 20 s: a host that hangs costs a pass a warning, not a wait. */
export const HOST_CALL_TIMEOUT_MS = 15_000

/**
 * The paired hosts a pass judges. A host whose lists or permission prompts could not be read whole is left out with
 * a warning, and so nothing is judged of it or sent to it; a host the owner switched off is left out without one.
 * A list of hosts that cannot be read leaves this machine's sessions as they are.
 */
export async function readHostWorlds(cli: CliRunner, off: ReadonlySet<string> | undefined, only?: ReadonlySet<string>): Promise<HostsRead> {
  // A look that reads no host asks for no list of them either.
  if (only?.size === 0) return { worlds: [], warnings: [], unread: { all: true, hosts: [] } }
  const paired = await readPairedHosts(cli)
  if (!paired.ok) return { worlds: [], warnings: [`the paired hosts could not be read, so their sessions are not judged: ${paired.reason}`], unread: { all: true, hosts: [] } }
  // `only`: the look right before an act reads the host of its session and no other.
  const asked = paired.hosts.filter((host) => !isHostOff(off, host) && (only === undefined || only.has(host.host)))
  const reads = await Promise.all(asked.map(async (host): Promise<{ world: HostWorld } | { warning: string }> => {
    const limited: CliRunner = (args, options) => cli(args, { ...options, timeoutMs: HOST_CALL_TIMEOUT_MS })
    const listing = await readHostListing(limited, host)
    if (!listing.ok) return { warning: `${listing.reason}; its sessions are not judged` }
    const waits = await readPermissionWaits(limited, listing.terminals, host.host, (scope) => scopeProblem(scope, host))
    return waits ? { world: { ...listing, waits } } : { warning: `${host.label}: permission prompts could not be looked for; its sessions are not judged` }
  }))
  return {
    labels: new Map(paired.hosts.map((h) => [h.host, h.label])),
    worlds: reads.flatMap((r) => ('world' in r ? [r.world] : [])),
    // What the pass remembers of a host it did not read is kept: the next pass should find the idle times it had.
    unread: { all: only !== undefined, hosts: [...paired.hosts.filter((h) => isHostOff(off, h)).map((h) => h.host), ...asked.filter((_, i) => 'warning' in reads[i]).map((h) => h.host)] },
    warnings: [
      ...(paired.skipped > 0 ? [`${paired.skipped} paired host(s) have no usable name or ID and are not read`] : []),
      ...reads.flatMap((r) => ('warning' in r ? [r.warning] : 'world' in r && r.world.listedTwice > 0 ? [`${r.world.host.label} lists ${r.world.listedTwice} session(s) twice; they are not judged`] : []))
    ]
  }
}
