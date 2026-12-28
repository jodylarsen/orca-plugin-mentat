/**
 * The `supervisorPromptDir` setting: where the supervisor prompt files live. Pure (no file access)
 * so that a Windows path can be checked on any platform.
 */
import * as path from 'node:path'

/** The part of `node:path` this module uses; `path.win32` fits it, so tests can try Windows rules anywhere. */
export type PromptDirPathApi = Pick<typeof path.posix, 'isAbsolute' | 'resolve' | 'parse' | 'sep'>

/** Longest accepted value; the same as the setting's `maxLength` in orca-plugin.json. */
export const PROMPT_DIR_MAX_LENGTH = 500

const SETTING = 'supervisorPromptDir'

export interface PromptDirResolution {
  /** The folder to use; null means the default folder (the setting is empty, or it was refused). */
  dir: string | null
  /** Why the setting was refused, when it was. Never set for an empty setting. */
  error?: string
}

const refused = (why: string): PromptDirResolution => ({ dir: null, error: `${SETTING}: ${why}; using the default folder` })

/** Absolute without help from the current drive: under Windows rules `\\srv` and `C:x` are not. */
function isAbsoluteOnItsOwn(text: string, pathApi: PromptDirPathApi): boolean {
  if (!pathApi.isAbsolute(text)) return false
  return pathApi.sep !== '\\' || /^([A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(text)
}

/**
 * Turn the setting into a folder. An empty value means the default. An absolute path or one that
 * starts with `~/` (home folder; `~\` too under Windows rules) is normalised; anything else is
 * refused with a message and falls back to the default. Never throws.
 */
export function resolvePromptDirSetting(value: unknown, home: string, pathApi: PromptDirPathApi = path): PromptDirResolution {
  if (value === undefined || value === null) return { dir: null }
  if (typeof value !== 'string') return refused('the value must be text')
  const text = value.trim()
  if (!text) return { dir: null }
  if (text.length > PROMPT_DIR_MAX_LENGTH) return refused(`the value is longer than ${PROMPT_DIR_MAX_LENGTH} characters`)
  if (text.includes('\0')) return refused('the value contains a NUL character')

  const homeRelative = text.startsWith('~/') || (pathApi.sep === '\\' && text.startsWith('~\\'))
  let dir: string
  if (homeRelative) dir = pathApi.resolve(home, text.slice(2))
  else if (isAbsoluteOnItsOwn(text, pathApi)) dir = pathApi.resolve(text)
  else return refused(`"${text.slice(0, 80)}" is not an absolute path or a path starting with ~/`)

  // The folder gets proposals, links and temporary files: never the whole home folder or a drive root.
  if (dir === pathApi.resolve(home) || dir === pathApi.parse(dir).root) {
    return refused(`"${text.slice(0, 80)}" is the home folder or a filesystem root, which is too broad for the prompt folder`)
  }
  return { dir }
}
