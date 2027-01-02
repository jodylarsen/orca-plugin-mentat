/** The dependencies of one driver pass over a `FakeWorld`, and readers of what the pass stored. Split from `driver-fakes-world.ts`: this part reaches the pass, store and settings modules. */
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { HoldSources, RoleSourceDeps } from '../driver-facts'
import { createForgeMeter } from '../driver-forge-reads'
import { createDriverMemory } from '../driver-pass-facts'
import type { DriverPassDeps } from '../driver-pass-run'
import { isRepoExcluded } from '../driver-project-names'
import { driverPaths, readRecord } from '../driver-store'
import type { DriverRecord } from '../driver-types'
import { T0, actSettings, type FakeWorld } from './driver-fakes-world'

function holdSources(world: FakeWorld, excluded: HoldSources['excluded']): { sources: HoldSources } | { error: string } {
  if (world.holdError) return { error: world.holdError }
  return { sources: { pausedProjects: new Set(world.paused), pausedAgents: new Set(world.pausedAgents), excluded, openQuestionHandles: new Set(world.questions), heldSessions: { paused: new Set(world.heldSessions.paused), asked: new Set(world.heldSessions.asked) } } }
}

/** The dependencies of a pass over `world`, with its files under `dir`. */
export function passDeps(world: FakeWorld, dir: string, over: Partial<DriverPassDeps> = {}): DriverPassDeps {
  let requests = 0
  const settings = over.settings ?? actSettings()
  const isExcluded = (project: string, repoNames?: readonly string[]): boolean => isRepoExcluded(project, { repoNames, excludedProjects: (world.settingsNow ?? settings).excludedProjects })
  return {
    paths: driverPaths(dir),
    settings,
    settingsNow: () => world.settingsNow ?? settings,
    now: () => world.now,
    uptime: () => 30 * 24 * 3600,
    pid: 4242,
    cli: (args, options) => world.cli(args, options),
    git: (cwd, args, opts) => world.git(cwd, args, opts),
    prLookup: async (host, repo, branch) => {
      world.prAsked.push(`${host} ${repo} ${branch}`)
      return world.pr === null ? { pr: null, source: 'error', failure: 'unreachable' } : { pr: world.pr, source: 'ok' }
    },
    forgeMeter: createForgeMeter(),
    reviewLookup: () => ({ review: null, source: 'unconfigured' }),
    roles: async (lists) => ({ ...world.roles, ...(lists.ambiguous ? { ambiguousSessions: lists.ambiguous } : {}) }),
    holds: (_lists, repoNames) => holdSources(world, (project) => isExcluded(project, repoNames)),
    retirementProblem: async () => null,
    excluded: isExcluded,
    memory: createDriverMemory(),
    folderState: () => ({ problem: null, unsafe: false }),
    takeLock: () => (world.lockHeld ? { ok: false, reason: 'the lock is held' } : { ok: true, release: () => {} }),
    readPolicy: () => world.policy,
    worktreeExists: (p) => world.trees.has(p),
    sendNudge: async (request) => {
      world.sent.push(request)
      world.onSend(request)
      if (world.noSender) return { result: 'failed', detail: world.noSender }
      if (world.sendResult instanceof Error) throw world.sendResult
      return world.sendResult
    },
    deliveries: {
      times: () => world.nudgeTimes,
      note: ({ id, at }) => void world.delivered.set(id, at),
      settle: (id, result) => void (result === 'failed' && world.delivered.delete(id))
    },
    gateJob: () => world.job,
    gatesGivenUp: () => null,
    startGateRun: (request) => {
      if (world.job) return false
      world.started.push(request)
      world.job = request
      return true
    },
    senderProblem: () => world.noSender,
    notify: (_title, body) => void world.notes.push(body),
    sendNews: async (mail) => {
      world.mails.push(mail)
      if (world.mailResult instanceof Error) throw world.mailResult
      if (world.mailRefuses?.(mail.body)) return { result: 'failed', detail: 'refused' }
      return world.mailResult
    },
    logError: (_source, message) => void world.logged.push(message),
    mayAct: () => world.stopReason,
    requestKey: () => `key-${++requests}`,
    ...over
  }
}

/** A supervisor with these handles, wherever it runs. */
export const supervisorIs = (...handles: string[]): RoleSourceDeps['findSupervisor'] => async () => ({ handles, sessionsThere: new Set<string>(), sender: handles[0] ?? '' })

export function recordOf(dir: string, id: string): DriverRecord {
  const { record } = readRecord(driverPaths(dir), `local:${id}`, T0)
  if (!record) throw new Error(`no record of ${id}`)
  return record
}

export function recordFiles(dir: string): Map<string, string> {
  const { sessionsDir } = driverPaths(dir)
  if (!fs.existsSync(sessionsDir)) return new Map()
  return new Map(fs.readdirSync(sessionsDir).map((name) => [name, fs.readFileSync(path.join(sessionsDir, name), 'utf8')]))
}
