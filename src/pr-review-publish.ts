/**
 * The handshake between the `mentat` MCP server and the review CLI it starts, about whether phase 1 may file
 * Medium findings as issues. Node builtins only, like the other `pr-review*` files.
 *
 * The server sets `MENTAT_REVIEW_PUBLISH` to `yes` or `no` for every run and, for `no`, `MENTAT_REVIEW_PUBLISH_WHY`
 * with the condition that was false. The CLI is started fresh from the checkout on disk, a server may have been
 * running for days: a variable that is missing altogether means a server older than this CLI (or a standalone run).
 */

export const PUBLISH_ENV = 'MENTAT_REVIEW_PUBLISH'
export const PUBLISH_WHY_ENV = 'MENTAT_REVIEW_PUBLISH_WHY'
const MAX_WHY_CHARS = 400

export type PublishStance = { enabled: true } | { enabled: false; reason: string }

/** What a server puts in the child's environment for one run. The reason is one bounded line. */
export function publishEnvFor(problem: string | null): Record<string, string> {
  if (problem === null) return { [PUBLISH_ENV]: 'yes' }
  return { [PUBLISH_ENV]: 'no', [PUBLISH_WHY_ENV]: problem.replace(/[\r\n\u2028\u2029]+/g, ' ').trim().slice(0, MAX_WHY_CHARS) || 'no reason was given' }
}

/** What the CLI makes of its environment. Anything but `yes` refuses, and the reason names what is known. */
export function publishStance(env: Readonly<Record<string, string | undefined>>): PublishStance {
  const value = env[PUBLISH_ENV]
  if (value === 'yes') return { enabled: true }
  if (value === 'no') {
    const why = env[PUBLISH_WHY_ENV]?.trim()
    // A server of this version always says why; without a reason it is an older server or a standalone run.
    if (why) return { enabled: false, reason: `the MCP server did not allow publishing issues for this run: ${why}` }
    return { enabled: false, reason: `${PUBLISH_ENV}=no came with no ${PUBLISH_WHY_ENV}. Either the MCP server that started this review is older than this CLI (restart the agent session so it loads the current code), or this is a standalone run (set ${PUBLISH_ENV}=yes to allow issue publication)` }
  }
  if (value !== undefined) return { enabled: false, reason: `${PUBLISH_ENV} is ${JSON.stringify(value.slice(0, 40))}, and only "yes" or "no" are understood. Set ${PUBLISH_ENV}=yes to allow issue publication` }
  return {
    enabled: false,
    reason: `${PUBLISH_ENV} is not set at all. Either the MCP server that started this review is older than this CLI (restart the agent session so it loads the current code), or this is a standalone run (set ${PUBLISH_ENV}=yes to allow issue publication)`
  }
}
