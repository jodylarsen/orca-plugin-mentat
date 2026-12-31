/**
 * What a record says of headless reviews, and the allow rule with it: the one ordered list of
 * `headlessVerdict` applied to what the tool's own record holds now, for the runner
 * (`agent-plugins.ts`). No command of an agent tool is run here; the settings files are changed
 * only through the allow-rule code.
 */
import { headlessAfterInstall, headlessAfterRemove, headlessIfForbidden, toldWrote, type HeadlessReview, type RuleLedger } from './agent-plugin-allow-rule'
import type { ToolRecord } from './agent-plugin-records'
import { HEADLESS_BY_DEFAULT, NAMED_MENTAT_ONLY, agentDef, isPlaced, type AgentPluginAgentId, type PlacedAgentId } from './agent-plugin-commands'
import { headlessVerdict, type HeadlessVerdict } from './agent-plugin-headless-order'
import { headlessWithoutRule, knownForeign, qwenServerProblem } from './agent-plugin-ownership'
import { scrubDetail, type AgentPluginRecord } from './agent-plugin-state'
import { foreignProblem, halted, load, ownedRecord, ownershipFacts, sentence, writeAgentPluginState, type AgentPluginSetup } from './agent-plugins-setup'

/**
 * Where the rule's editor stores what Mentat wrote before it changes a settings file: the tool's
 * stored record, at once, also while the worker is stopping and into a record with the owner's
 * Remove wish (so not `changeState`). `inFlight`: for a tool with no stored record yet. Throws when
 * it cannot be stored; then no settings file is changed.
 */
export function ruleLedger(setup: AgentPluginSetup, id: AgentPluginAgentId, inFlight: AgentPluginRecord): RuleLedger {
  return {
    note: (wrote, allowed) => {
      const stored = load(setup)
      if (stored.problem) throw new Error(`Mentat's record of the agent plugins cannot be read (${stored.problem})`)
      const live = stored.state[id] ?? inFlight
      const headless: HeadlessReview = { allowed, detail: '', ...(wrote.length ? { wrote } : {}) }
      writeAgentPluginState(setup.stateDir, { ...stored.state, [id]: { ...live, headless } }, setup.io.fs)
    }
  }
}

/**
 * Headless reviews while what is named `mentat` in the tool is known not to be Mentat's (`why`):
 * a rule Mentat wrote for its own server goes, none is written, and the row says why.
 */
export function takenOut(setup: AgentPluginSetup, id: AgentPluginAgentId, bare: AgentPluginRecord, why: string): AgentPluginRecord {
  const label = agentDef(id).label
  // Without Mentat's own record what it wrote is not known: nothing is taken out, and nothing is forgotten.
  const stored = halted(setup) ? null : load(setup)
  if (!stored || stored.problem) return bare
  // Only what the removal itself leaves (a rule it could not take out, and why) is kept.
  const left = toldWrote(headlessAfterRemove(setup.io, id, scrubDetail, stored.state[id]?.headless, ruleLedger(setup, id, bare))).headless
  // The rule could not be taken out: it still allows whatever is named mentat there, and the row says that first.
  if (left?.active) return { ...bare, headless: { ...left, allowed: 'unknown', detail: scrubDetail(`${left.detail} It allows what is named mentat in ${label} now, which is not Mentat's.`, setup.io.home) } }
  const detail = scrubDetail(`Headless ${label} sessions cannot start a review with Mentat's tools: ${why}.${left?.detail ? ` ${left.detail}` : ''}`, setup.io.home)
  return { ...bare, headless: { ...left, allowed: false, detail } }
}

/** The verdict of the ordered list (`headlessVerdict`) on what the tool's own record and the extension's manifest hold now: read here, at every call. */
export function verdictNow(setup: AgentPluginSetup, id: AgentPluginAgentId, record: AgentPluginRecord): { verdict: HeadlessVerdict; seen: ToolRecord } {
  // Asked whatever the record is (a failed one, one without the tools) and also at a start that runs no command.
  const seen = ownedRecord(setup, id)
  const facts = { ...ownershipFacts(setup), stored: record.identity }
  // The install record says where the extension came from, not what runs as `mentat` in it now: its own manifest does.
  const altered = id === 'qwen-code' ? qwenServerProblem(seen, facts.server ?? null) : null
  const verdict = headlessVerdict({ id, label: agentDef(id).label, seen, foreign: foreignProblem(setup, id, seen, record.identity), foreignKnown: knownForeign(id, seen, facts), altered, installed: record.status === 'installed', hasTools: record.hasTools, found: record.found })
  return { verdict, seen }
}

/** What a rule is written for, and stands for right after it was written: Mentat's own plugin, there and switched on. The ordered list has no row for a plugin that is switched off; a rule that was there before stays through it. */
export const stillOwn = (now: { verdict: HeadlessVerdict; seen: ToolRecord }): boolean => now.verdict.act === 'look' && now.seen.state === 'present'

/**
 * Right after this run wrote the rule: what the rule is for is looked at once more, and when it is
 * no longer exactly Mentat's own, or cannot be read, the rule goes out again at once. Mentat wrote
 * it a moment ago for what it saw then and cannot stand behind it. Null when all is as it was.
 */
export function afterAdd(setup: AgentPluginSetup, id: AgentPluginAgentId, bare: AgentPluginRecord, record: AgentPluginRecord): AgentPluginRecord | null {
  const now = verdictNow(setup, id, record)
  const { verdict } = now
  if (stillOwn(now)) return null
  if (verdict.act === 'look') return takenOut(setup, id, bare, `the plugin was switched off in ${agentDef(id).label} right after Mentat wrote its allow rule, so it took the rule out again`)
  if (verdict.act === 'take-out-quiet') return withoutHeadless(setup, id, bare)
  return takenOut(setup, id, bare, verdict.act === 'take-out' ? verdict.why : `right after Mentat wrote its allow rule it could not make sure that what is named mentat in ${agentDef(id).label} is still its own, so it took the rule out again`)
}

/**
 * Why Mentat writes no allow rule for the tools it runs no command of. What a headless session of
 * either does with a call of the review tool when no rule is there could not be established
 * without running a model (`docs/agent-plugins.md`), and the owner's decision was a rule for
 * `review_work` and nothing broader: so no rule, and the row says that Mentat cannot tell.
 */
export const NO_RULE_WRITTEN: Record<PlacedAgentId, string> = {
  cursor: "Mentat writes no allow rule for Cursor: it could not establish what a headless Cursor session does with the review tool, and Cursor asks for an approval of a plugin's server in each project besides.",
  opencode: 'Mentat writes no allow rule for opencode: it could not establish what a headless opencode session does with a tool of an MCP server when no rule is there.'
}

/** Headless reviews for a tool of `isPlaced`: unknown while the plugin is there with the review tools, and nothing said otherwise. No settings file is read or written. */
function placedHeadless(id: PlacedAgentId, record: AgentPluginRecord): AgentPluginRecord {
  const { headless: _earlier, ...bare } = record
  return record.status === 'installed' && record.hasTools ? { ...bare, headless: { allowed: 'unknown', detail: NO_RULE_WRITTEN[id] } } : bare
}

/**
 * What a record says of headless reviews, and the allow rule with it, by the one ordered list of
 * `headlessVerdict` (`agent-plugin-headless-order.ts`): what is known to make the rule wrong takes
 * it out, and only then does something unknown leave things as they are. A problem with the rule
 * is the record's `headless.detail` and never a failed install. Nothing for a tool the owner
 * removed, also while this run was under way, nothing once the worker is stopping, and nothing
 * while Mentat's own record cannot be read: it may say what the owner removed and what Mentat wrote.
 * `again`: decided once more after the tool's record changed under the look; not a third time.
 */
export function withHeadless(setup: AgentPluginSetup, id: AgentPluginAgentId, record: AgentPluginRecord, again = false): AgentPluginRecord {
  if (record.removedByOwner || halted(setup)) return record
  if (isPlaced(id)) return placedHeadless(id, record)
  const stored = load(setup)
  const live = stored.state[id]
  if (stored.problem || live?.removedByOwner) return record
  const { verdict, seen } = verdictNow(setup, id, record)
  // What the record said before came along from an older one: it is said again below, or not at all.
  const { headless: _earlier, ...bare } = record
  if (verdict.act === 'take-out') return takenOut(setup, id, bare, verdict.why)
  if (verdict.act === 'take-out-quiet') return withoutHeadless(setup, id, bare)
  if (verdict.act !== 'look') {
    // Nothing of the plugin is known to be wrong, and the rule stays as it is: unless the settings themselves, read once by the allow-rule code, are known to make it wrong.
    const gone = headlessIfForbidden(setup.io, id, scrubDetail, live?.headless, ruleLedger(setup, id, bare))
    if (gone) return { ...bare, ...toldWrote(gone) }
    // What Mentat only says, with no rule looked at, carries no list of what it wrote: the stored one stands (`keepHeadless`).
    return verdict.act === 'leave' ? { ...bare, headless: { allowed: verdict.said.allowed, detail: scrubDetail(sentence(verdict.said.detail), setup.io.home) } } : bare
  }
  if (HEADLESS_BY_DEFAULT.includes(id)) {
    // No rule to write: what the tool's own record says of the server is all there is to tell.
    const said = headlessWithoutRule(agentDef(id).label, seen)
    return { ...record, headless: { ...said, detail: scrubDetail(said.detail, setup.io.home) } }
  }
  // The tool has no permission bound to what a server is, and no way to check and grant in one step: for a tool whose thing is known by name alone, the record is read again right before the rule is written, and once more right after.
  const watched = NAMED_MENTAT_ONLY.includes(id)
  const lastLook = watched ? (): string => (stillOwn(verdictNow(setup, id, record)) ? '' : `what is named mentat in ${agentDef(id).label} changed while Mentat was looking at it`) : undefined
  // The ledger hears `allowed` only from a look that wrote the rule.
  let added = false
  const base = ruleLedger(setup, id, record)
  const ledger: RuleLedger = { note: (wrote, allowed) => ((added = added || allowed), base.note(wrote, allowed)) }
  const out = toldWrote(headlessAfterInstall(setup.io, id, scrubDetail, live?.headless, ledger, lastLook))
  // Changed before the write: nothing was written, and what is there now is judged from the top.
  if (out.headless?.refused) return again ? { ...bare, ...out } : withHeadless(setup, id, record, true)
  const undone = watched && added ? afterAdd(setup, id, bare, record) : null
  return undone ?? { ...record, ...out }
}

/** A tool whose plugin is out, by the owner's Remove or in the tool itself: a rule Mentat wrote goes too. Nothing once the worker is stopping, or while Mentat's own record cannot be read. */
export function withoutHeadless(setup: AgentPluginSetup, id: AgentPluginAgentId, record: AgentPluginRecord): AgentPluginRecord {
  // No rule was ever written for these tools, so none is looked for.
  if (isPlaced(id)) return record
  const stored = halted(setup) ? null : load(setup)
  if (!stored || stored.problem) return record
  const out = toldWrote(headlessAfterRemove(setup.io, id, scrubDetail, stored.state[id]?.headless, ruleLedger(setup, id, record)))
  // A rule that was seen and could not be taken out is in force: the record must not say that reviews cannot start.
  return { ...record, ...(out.headless?.active ? { headless: { ...out.headless, allowed: 'unknown' as const } } : out) }
}

/**
 * At a start, a row the owner removed whose rule could not be taken out then (still on record as
 * written): tried again, through the allow-rule code alone and with no command, until it is out.
 */
export function ruleRetried(setup: AgentPluginSetup, id: AgentPluginAgentId, record: AgentPluginRecord): AgentPluginRecord {
  if (!record.headless?.wrote?.length || halted(setup) || load(setup).problem) return record
  const { headless: _before, ...bare } = record
  return withoutHeadless(setup, id, bare)
}
