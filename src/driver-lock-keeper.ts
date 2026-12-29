/**
 * The driver lock as the service uses it: held as long as a pass, a gate job or an owner's change
 * needs it, refreshed meanwhile, and given back when the last of them is done.
 */
import { acquireDriverLock, type DriverLock, type LockDeps } from './driver-lock'

export const LOCK_REFRESH_MS = 30_000

export interface LockKeeperDeps {
  lockPath: string
  /** Read at each acquisition: it follows the interval setting. */
  staleMs: () => number
  lockDeps?: Partial<LockDeps>
  setTimer: (task: () => void, ms: number) => unknown
  clearTimer: (timer: unknown) => void
  onError: (what: string) => void
}

/** `lost`: why this very hold no longer protects its user, looked up on disk; null while it does. */
export type Hold = { ok: true; release: () => void; lost: () => string | null } | { ok: false; reason: string }

export interface LockKeeper {
  hold(): Hold
  /** Why the lock no longer protects what is going on, or null. */
  lost(): string | null
  /** Stop refreshing. A lock that is still held goes when its last user is done, or gets stale. */
  stop(): void
}

export function createLockKeeper(deps: LockKeeperDeps): LockKeeper {
  let lock: DriverLock | null = null
  let users = 0
  let lostWhy: string | null = null
  let timer: unknown = null
  let stopped = false

  const report = (what: string, err: unknown): void => deps.onError(`${what}: ${err instanceof Error ? err.message : String(err)}`)

  const cancel = (): void => {
    if (timer !== null) deps.clearTimer(timer)
    timer = null
  }
  /** Whether the lock file is still this process's, looked up now. */
  const verify = (): string | null => {
    if (!lock) return 'the driver lock is not held'
    if (lostWhy) return lostWhy
    try {
      if (!lock.refresh()) lostWhy = 'another process took the driver lock over'
    } catch (err: unknown) {
      lostWhy = 'the driver lock could not be refreshed'
      report(lostWhy, err)
    }
    return lostWhy
  }
  const refresh = (): void => {
    timer = null
    if (!lock || lostWhy) return
    verify()
    schedule()
  }
  const schedule = (): void => {
    if (!stopped && lock && !lostWhy) timer = deps.setTimer(refresh, LOCK_REFRESH_MS)
  }
  const drop = (held: DriverLock): void => {
    try {
      held.release()
    } catch (err: unknown) {
      report('the driver lock could not be given back', err)
    }
  }

  const acquire = (): string | null => {
    if (lock && !lostWhy) return null
    // A lost lock removes nothing: the file is another owner's now, unless only the refresh failed.
    if (lock) drop(lock)
    const res = acquireDriverLock(deps.lockPath, deps.staleMs(), deps.lockDeps)
    if (!res.ok) return res.reason
    cancel()
    lock = res.lock
    lostWhy = null
    schedule()
    return null
  }

  return {
    hold(): Hold {
      const refused = acquire()
      if (refused) return { ok: false, reason: refused }
      users += 1
      const mine = lock
      let released = false
      return {
        ok: true,
        // A lock taken again after a loss does not give back what may have happened in between.
        lost: () => (lock !== mine ? 'the driver lock was lost meanwhile' : verify()),
        release: () => {
          if (released) return
          released = true
          users -= 1
          if (users > 0 || !lock) return
          cancel()
          drop(lock)
          lock = null
          lostWhy = null
        }
      }
    },
    lost: () => lostWhy,
    stop(): void {
      stopped = true
      cancel()
    }
  }
}
