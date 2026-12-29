/**
 * The gates as the panel shows them (docs/session-driver.md section 9): the rules in the file and
 * those in force, whether each command can run on this machine, and each gate's newest run.
 */
import { gateAvailability, type MachineLookup } from './driver-gate-runner'
import type { PolicyState } from './driver-policy-store'
import { entryMeaning, type RepoNames } from './driver-shared-names'
import type { DriverGateProjectView, DriverGatesView, DriverGateView, DriverPolicyConfig, DriverRecord, GateDef, GateReceipt } from './driver-types'
import { gateCommandHash, isDiffGuardsGate, projectViews } from './quality-gates'

type SeenReceipt = { receipt: GateReceipt; tipNow: string | undefined }

/** Whether the rules under this name are the ones a session of `project` is judged by. */
const isRunOf = (name: string, project: string, repos: RepoNames): boolean => name === project.toLowerCase() || entryMeaning([name], project, repos) !== undefined

/** The newest run of a gate, over every session of the project. */
function newestRun(records: readonly DriverRecord[], project: string, gateId: string, repos: RepoNames): SeenReceipt | undefined {
  return records
    .filter((r) => isRunOf(project, r.work?.project ?? r.project ?? '', repos))
    .flatMap((r) => r.receipts.filter((x) => x.gateId === gateId).map((receipt) => ({ receipt, tipNow: r.lastTip })))
    .reduce<SeenReceipt | undefined>((last, x) => (last && last.receipt.at > x.receipt.at ? last : x), undefined)
}

function lastRun(records: readonly DriverRecord[], project: string, gate: GateDef, projectGates: readonly GateDef[], repos: RepoNames): DriverGateView['last'] {
  const newest = newestRun(records, project, gate.id, repos)
  if (!newest) return undefined
  const { receipt, tipNow } = newest
  const { tip, at, passed, durationMs, exit, timedOut } = receipt
  const notes = [
    ...(timedOut ? ['stopped at its time limit'] : !passed && exit === null ? ['it could not be run'] : []),
    ...(receipt.commandHash !== gateCommandHash(gate, receipt.mergeBase, { projectGates }) ? [isDiffGuardsGate(gate) ? 'the guards, their base or the gates of the project changed' : 'the command changed'] : []),
    ...(tipNow !== undefined && tipNow !== tip ? ['the session is at another commit now'] : [])
  ]
  return { tip, at, passed, durationMs, ...(notes.length > 0 ? { note: notes.join('; ') } : {}) }
}

function detailed(config: DriverPolicyConfig, records: readonly DriverRecord[], machine: MachineLookup, repos: RepoNames): DriverGateProjectView[] {
  const found = new Map(gateAvailability(config, machine).map(({ project, gates }) => [project, new Map(gates.map((g) => [g.id, g]))]))
  return projectViews(config).map((view) => ({
    ...view,
    gates: view.gates.map((gate): DriverGateView => {
      const { status = 'unknown', reason = 'it cannot run here' } = found.get(view.project)?.get(gate.id) ?? {}
      const { gates: projectGates } = config.projects[view.project]
      const def = projectGates.find((g) => g.id === gate.id)
      const last = def && lastRun(records, view.project, def, projectGates, repos)
      return { ...gate, ...(status === 'unknown' ? {} : { available: status === 'ok' ? '' : reason }), ...(last ? { last } : {}) }
    })
  }))
}

/** The gates view of `state` with what each gate's command and its runs say. Looks at files on the PATH, so not for every read of the rules. */
export function detailedGatesView(state: PolicyState, records: readonly DriverRecord[], machine: MachineLookup, repos: RepoNames = {}): DriverGatesView {
  const { config, fileConfig, approvedSha256, changed, view } = state
  const showActive = approvedSha256 !== '' && (changed || view.activeProblems !== undefined)
  return {
    ...view,
    ...(fileConfig ? { projects: detailed(fileConfig, records, machine, repos) } : {}),
    ...(showActive ? { active: detailed(config, records, machine, repos) } : {})
  }
}
