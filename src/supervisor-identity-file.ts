/** The file that keeps the picked supervisor session across restarts (`driver/supervisor-identity.json`). */
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { StoredSupervisorIdentity, SupervisorIdentityStore } from './supervisor-handle'

export const supervisorIdentityFile = (stateDir: string): string => path.join(stateDir, 'driver', 'supervisor-identity.json')

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

function isStored(value: unknown): value is StoredSupervisorIdentity {
  const v = value as StoredSupervisorIdentity | null
  return typeof v?.target === 'string' && typeof v.identity?.handle === 'string'
}

/**
 * An absent file is no record and no problem; a file that cannot be read or is not in the form, and a write that
 * fails, are told to `report`: following the session after the next restart is lost without them.
 */
export function identityFileStore(file: string, report: (message: string) => void = () => {}): SupervisorIdentityStore {
  return {
    read: () => {
      try {
        const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
        if (isStored(value)) return value
        report(`The record of the supervisor session (${file}) is not in the expected form.`)
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') report(`The record of the supervisor session could not be read: ${errorText(err)}`)
      }
      return undefined
    },
    write: (value) => {
      const temp = `${file}.${process.pid}.tmp`
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
        fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600 })
        fs.renameSync(temp, file)
      } catch (err: unknown) {
        try {
          fs.rmSync(temp, { force: true })
        } catch {
          // The write error below is the one to tell.
        }
        report(`The supervisor session could not be recorded, so it cannot be found again after a restart: ${errorText(err)}`)
      }
    }
  }
}

/** The same store that never writes, for a pass that sees only part of the lists. */
export const readOnlyStore = (store: SupervisorIdentityStore): SupervisorIdentityStore => ({ read: store.read, write: () => {} })
