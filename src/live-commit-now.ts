/**
 * The live commit of this worker: read once when the module loads, which is when the worker's code was loaded, and
 * compared with the folder's own commit and `origin/main` each time the view is asked for.
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkoutCommit, liveCommitView, originMainCommit, type LiveCommitView } from './live-commit'

/** The plugin's folder (the parent of `src`), or null when the code was not loaded from a file. */
function pluginFolder(): string | null {
  try {
    const url = new URL('..', import.meta.url)
    return url.protocol === 'file:' ? path.resolve(fileURLToPath(url)) : null
  } catch {
    // A URL that cannot be read as a path: the folder is not known.
    return null
  }
}

const FOLDER = pluginFolder()
const RUNNING = FOLDER ? checkoutCommit(FOLDER) : null

/** What runs against what the folder and `origin/main` have now. Reads three small files. */
export function currentLiveCommit(): LiveCommitView {
  return liveCommitView(RUNNING, FOLDER ? checkoutCommit(FOLDER) : null, FOLDER ? originMainCommit(FOLDER) : null, FOLDER ?? '<plugin folder>')
}
