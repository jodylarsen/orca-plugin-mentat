/**
 * The two settings that hold back what `pr_open` and `tickets_publish` send to a Forgejo forge
 * (docs/tickets-and-prs.md): the account they must be signed in as, and how many open pull requests it may
 * have. Both are off by default. A stored value that cannot be used never counts as "off": it is kept as a
 * problem, and the tools refuse while there is one. Node runs this without Orca's loader.
 */

export const MAX_OPEN_PRS_SETTING = 1000

export const PR_OPEN_SETTING_KEYS: readonly string[] = ['prOpenForgeUser', 'prOpenMaxOpenPrs']

export interface PrOpenSettings {
  /** The login the forge must answer for the token; '' when any account may be used. */
  forgeUser: string
  /** At this many open pull requests of the account in a repository no other is opened; 0 when there is no cap. */
  maxOpenPrs: number
  /** What is wrong with the stored values. Nothing may be sent out while there is any. */
  problems: readonly string[]
}

const USER_RE = /^[A-Za-z0-9_.-]{1,100}$/
const isAbsent = (value: unknown): boolean => value === undefined || value === null || value === ''

export function parsePrOpenSettings(raw: Record<string, unknown>): PrOpenSettings {
  const { prOpenForgeUser: user, prOpenMaxOpenPrs: cap } = raw
  const isUser = isAbsent(user) || (typeof user === 'string' && USER_RE.test(user))
  const isCap = isAbsent(cap) || (typeof cap === 'number' && Number.isInteger(cap) && cap >= 0 && cap <= MAX_OPEN_PRS_SETTING)
  return {
    forgeUser: isUser && !isAbsent(user) ? (user as string) : '',
    maxOpenPrs: isCap && !isAbsent(cap) ? (cap as number) : 0,
    problems: [
      ...(isUser ? [] : ['prOpenForgeUser must be the login of an account of the forge: letters, digits, hyphens, underscores and dots']),
      ...(isCap ? [] : [`prOpenMaxOpenPrs must be a whole number from 0 to ${MAX_OPEN_PRS_SETTING}`])
    ]
  }
}
