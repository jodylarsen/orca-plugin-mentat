/**
 * What is done about headless reviews of one agent tool, from what is known of the plugin in it:
 * one ordered list, the first row that applies decides. Pure. The table is in
 * `docs/agent-plugins.md` ("The order of what is known"), row for row.
 *
 * The order has one rule. What is known to make the allow rule wrong takes it out, whatever else
 * is not known. Only when nothing is known to be wrong does something unknown leave things as
 * they are, and the row then says `unknown`, never "allowed" and never "cannot".
 *
 * One certainty is not in this list, because it is read with the settings file itself and must be
 * judged on the very text the rule is edited in: a server `mentat` that Qwen Code's settings
 * define (`forbiddenBy` in `agent-plugin-allow-rule.ts`). It stands above every row that leaves
 * the rule in: `leave`, `not-looked` and `look` all take the rule out when the settings say so.
 */
import type { HeadlessReview } from './agent-plugin-allow-rule'
import { HEADLESS_BY_DEFAULT, NAMED_MENTAT_ONLY, type AgentPluginAgentId } from './agent-plugin-commands'
import { headlessWithoutRule } from './agent-plugin-ownership'
import type { ToolRecord } from './agent-plugin-records'

export interface HeadlessFacts {
  id: AgentPluginAgentId
  label: string
  /** The tool's own record of what is named `mentat` in it. */
  seen: ToolRecord
  /** Why what is there is not Mentat's, or cannot be told to be (`notMentatsProblem`); '' when it is, or nothing is there. */
  foreign: string
  /** Why the installed extension's own server is not Mentat's (`qwenServerProblem`); null when it is. */
  altered: { why: string; unreadable: boolean } | null
  /** Mentat's record says installed, with the review tools, and the tool is on PATH. */
  installed: boolean
  hasTools: boolean
  found: boolean
}

export type HeadlessVerdict =
  /** Known to be wrong: the rule Mentat wrote goes, and the row says why. */
  | { act: 'take-out'; why: string }
  /** The plugin is not there, or has no review tools: the rule goes, with nothing to say. */
  | { act: 'take-out-quiet' }
  /** Not known: nothing is changed, and the row says what is not known. */
  | { act: 'leave'; said: HeadlessReview }
  /** Nothing wrong is known and the tool cannot be judged now (off PATH, a failed install): nothing is changed or written. */
  | { act: 'not-looked' }
  /** All is as Mentat installed it: the rule is looked at, and written when it is missing. */
  | { act: 'look' }

const cannotTell = (facts: HeadlessFacts, why: string): HeadlessVerdict => ({
  act: 'leave',
  said: { allowed: 'unknown', detail: `Mentat cannot tell whether headless ${facts.label} sessions may start a review: ${why}` }
})

/** The tool's record was read, or is known to hold something Mentat did not install (a folder with no install record). */
const recordKnown = (seen: ToolRecord): boolean => seen.state !== 'unreadable' || seen.noRecord === true
/** A server entry the reader cannot decode has no identity to compare: whose it is, is not known. */
const undecoded = (facts: HeadlessFacts): boolean => HEADLESS_BY_DEFAULT.includes(facts.id) && facts.seen.state === 'present' && !facts.seen.entry?.plain
const named = (facts: HeadlessFacts): boolean => NAMED_MENTAT_ONLY.includes(facts.id)

/** The rows, certainties first. Each returns its verdict, or null when it does not apply. */
export const HEADLESS_ORDER: ReadonlyArray<readonly [name: string, row: (facts: HeadlessFacts) => HeadlessVerdict | null]> = [
  ['not Mentat\'s', (facts) => (facts.foreign && recordKnown(facts.seen) && !undecoded(facts) ? { act: 'take-out', why: facts.foreign } : null)],
  ['the extension\'s server differs', (facts) => (facts.altered && !facts.altered.unreadable ? { act: 'take-out', why: facts.altered.why } : null)],
  ['not in the tool', (facts) => (named(facts) && facts.seen.state === 'absent' ? { act: 'take-out-quiet' } : null)],
  ['installed without the review tools', (facts) => (named(facts) && facts.installed && !facts.hasTools ? { act: 'take-out-quiet' } : null)],
  ['an entry that cannot be decoded', (facts) => (undecoded(facts) ? { act: 'leave', said: headlessWithoutRule(facts.label, facts.seen) } : null)],
  ['the tool\'s record cannot be read', (facts) => (facts.foreign ? cannotTell(facts, facts.foreign) : null)],
  ['the extension\'s manifest cannot be read', (facts) => (facts.altered ? cannotTell(facts, facts.altered.why) : null)],
  ['not installed with the tools, or off PATH', (facts) => (!facts.installed || !facts.hasTools || !facts.found ? { act: 'not-looked' } : null)]
]

export function headlessVerdict(facts: HeadlessFacts): HeadlessVerdict {
  for (const [, row] of HEADLESS_ORDER) {
    const verdict = row(facts)
    if (verdict) return verdict
  }
  return { act: 'look' }
}
