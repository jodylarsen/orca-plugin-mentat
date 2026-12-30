/**
 * One call of `pr_open` at a time counts the open pull requests of an account and opens the next one, over all
 * processes that use this state folder: two at once would both see the last place free. The lock is that of
 * lock-file.ts, `<stateDir>/pr-open/<hash>.lock`, one for each forge, repository and account.
 * Node runs this without Orca's loader.
 */
import fs from 'node:fs'
import path from 'node:path'
import { lockHolderText, tryLock, type HeldLock } from './lock-file.ts'
import { sha256Hex } from './pr-review.ts'
import { TaskRefused } from './task-store.ts'

/** A call that holds the lock is through in a few seconds, unless the forge is slow. */
const MAX_WAIT_MS = 20_000
const RETRY_MS = 50
const NOT_OPENED = 'no pull request was opened'

export interface OpenTurn {
  stateDir: string
  /** The repository with its forge, as `repositoryIdOf` writes it. */
  repository: string
  account: string
  /** Whether the call has time left to wait. */
  mayWait: () => boolean
}

async function take(file: string, mayWait: () => boolean): Promise<HeldLock> {
  const deadline = Date.now() + MAX_WAIT_MS
  for (;;) {
    let problem = ''
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      const lock = tryLock(file)
      if (lock) return lock
    } catch (err) {
      // On Windows a file that is just being removed fails for a moment, so an error too is tried again.
      problem = (err as NodeJS.ErrnoException).code ?? 'unknown error'
    }
    if (Date.now() >= deadline || !mayWait()) {
      throw new TaskRefused(
        problem
          ? `${NOT_OPENED}: the lock ${file} could not be taken (${problem}), and without it two calls at once could open more than the setting prOpenMaxOpenPrs allows.`
          : `${NOT_OPENED}: another call of pr_open is opening one in this repository right now. Call pr_open again with the same arguments. (${lockHolderText(file)}.)`
      )
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS + Math.floor(Math.random() * RETRY_MS)))
  }
}

/** Runs `count` and then `open` holding the lock. `count` throws when there is no room. Refuses when the lock cannot be had in time. */
export async function inOpenTurn<T>({ stateDir, repository, account, mayWait }: OpenTurn, count: () => Promise<void>, open: () => Promise<T>): Promise<T> {
  const file = path.join(stateDir, 'pr-open', `${sha256Hex(`${repository}\n${account}`).slice(0, 32)}.lock`)
  const lock = await take(file, mayWait)
  try {
    await count()
    if (!lock.isMine()) throw new TaskRefused(`${NOT_OPENED}: the lock ${file} was removed while the open ones were counted. Call pr_open again with the same arguments.`)
    return await open()
  } finally {
    lock.release()
  }
}
