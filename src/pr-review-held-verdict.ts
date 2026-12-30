/**
 * The verdict an `--out` folder holds when a run starts there. It is moved aside at once, so that a
 * run that fails early, or is killed, leaves no `verdict.json` that could be taken for its own. A
 * run refused for a cap of the review process reviewed nothing, so it puts the verdict back; every
 * other end removes the copy.
 *
 * A `pr-review-*.ts` file: `node:` builtins and sibling `pr-review-*.ts` imports only, erasable TypeScript.
 */
import fs from 'node:fs'
import path from 'node:path'
import { VERDICT_FILE, clearVerdictFile } from './pr-review.ts'

export const HELD_VERDICT_FILE = `${VERDICT_FILE}.held`

export interface HeldVerdict {
  /** Why the verdict could not be moved aside or removed, for a warning; null when it is out of the way. */
  problem: Error | null
  /** Put the verdict back, unless the run wrote one of its own. */
  restore: () => Error | null
  /** Remove the copy. */
  drop: () => Error | null
}

const asError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)))

/** Move the verdict of `dir` aside. When that fails it is removed instead, as before; a copy left by a run that was killed is replaced. */
export function holdVerdict(dir: string): HeldVerdict {
  const file = path.join(dir, VERDICT_FILE)
  const held = path.join(dir, HELD_VERDICT_FILE)
  let moved = false
  let problem: Error | null = null
  try {
    // Only a file is a verdict. Anything else under that name is left to `clearVerdictFile`, which reports it.
    if (fs.lstatSync(file).isFile()) {
      fs.rmSync(held, { force: true })
      fs.renameSync(file, held)
      moved = true
    } else {
      problem = clearVerdictFile(dir)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') problem = clearVerdictFile(dir)
  }
  const attempt = (act: () => void): Error | null => {
    if (!moved) return null
    moved = false
    try {
      act()
      return null
    } catch (err) {
      return asError(err)
    }
  }
  return {
    problem,
    restore: () => attempt(() => (fs.existsSync(file) ? fs.rmSync(held, { force: true }) : fs.renameSync(held, file))),
    drop: () => attempt(() => fs.rmSync(held, { force: true }))
  }
}
