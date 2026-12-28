/**
 * The `supervisorPromptDir` setting: where the supervisor prompt files live. Pure (no file access)
 * so that a Windows path can be checked on any platform.
 */
import * as os from 'node:os'
import * as path from 'node:path'

/** The part of `node:path` this module uses; `path.win32` fits it, so tests can try Windows rules anywhere. */
export type PromptDirPathApi = Pick<typeof path.posix, 'isAbsolute' | 'resolve' | 'parse' | 'sep'>

/** Longest accepted value; the same as the setting's `maxLength` in orca-plugin.json. */
export const PROMPT_DIR_MAX_LENGTH = 500

const SETTING = 'supervisorPromptDir'

export interface PromptDirOptions {
  /** Mentat's own state folder: the prompt folder may not be it or contain it. */
  stateDir?: string
  /** The platform whose system folders apply; Windows rules always follow a `\\` separator, otherwise this platform. */
  platform?: NodeJS.Platform
  /** This machine's name, to refuse a UNC path back to it under Windows rules; defaults to `os.hostname()`. */
  hostname?: string
}

/** Folders under home that hold credentials; the prompt folder may not be one, be inside one, or contain one. */
const SENSITIVE_HOME_FOLDERS = ['.ssh', '.gnupg', '.aws', '.config', '.kube', '.docker', '.netrc', '.password-store', '.local/share/keyrings']
/** More of them that exist on one platform family only. */
const SENSITIVE_HOME_FOLDERS_BY_FAMILY = { posix: [] as string[], darwin: ['Library/Keychains'], win32: ['AppData'] }
/** System folders (below the root, where the prompt folder may not be or be inside) by platform family. */
const SYSTEM_TREES = {
  posix: ['etc', 'proc', 'sys', 'dev', 'boot', 'bin', 'sbin', 'lib', 'lib64'],
  darwin: ['System', 'Library', 'Applications', 'private/etc'],
  win32: ['Windows', 'Program Files', 'Program Files (x86)', 'ProgramData']
}
/** System folders that are too broad as themselves but may have ordinary folders inside. */
const SYSTEM_ROOTS = {
  posix: ['usr', 'var', 'opt', 'srv', 'root', 'tmp'],
  darwin: ['Users', 'Volumes'],
  win32: ['Users']
}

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

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

/** One part of an IPv4 literal as Windows reads it: decimal, 0x hex or leading-0 octal; null when it is none of them. */
function ipv4Part(part: string): number | null {
  if (/^0x[0-9a-f]+$/i.test(part)) return parseInt(part.slice(2), 16)
  if (/^0[0-7]*$/.test(part)) return parseInt(part || '0', 8)
  if (/^[1-9][0-9]*$/.test(part)) return parseInt(part, 10)
  return null
}

/**
 * True when `host` is an IPv4 literal (dotted quad, short form, or a single number, in decimal, hex or
 * octal, the way inet_aton reads them) that is 0.0.0.0 or in 127.0.0.0/8, which reach this machine.
 */
function isLoopbackIpv4(host: string): boolean {
  const parts = host.split('.')
  if (parts.length > 4) return false
  const values = parts.map(ipv4Part)
  if (values.some((v) => v === null)) return false
  const nums = values as number[]
  const last = nums[nums.length - 1]
  if (nums.slice(0, -1).some((n) => n > 255) || last >= 256 ** (5 - nums.length)) return false
  const address = nums.slice(0, -1).reduce((acc, n, i) => acc + n * 256 ** (3 - i), 0) + last
  return address === 0 || Math.floor(address / 256 ** 3) === 127
}

/**
 * Windows spellings that can name a refused folder in a way the text comparison cannot see (a
 * device or `\\?\` prefix, a UNC path back to this machine, an NTFS stream suffix, an 8.3 short name,
 * a name Windows trims). Refused outright: canonicalising them without a file system would be a guess.
 * Out of scope: this machine's own non-loopback addresses and its aliases in DNS, which cannot be
 * known here; a link or a share that leads back is caught by the real-path check in the worker.
 */
function windowsSpellingReason(text: string, hostname: string): string | null {
  if (/^[\\/]{2}[?.][\\/]/.test(text)) return 'is an extended-length or device path (\\\\?\\ or \\\\.\\), which can hide where it leads'
  const unc = /^[\\/]{2}([^\\/]+)[\\/]+([^\\/]*)/.exec(text)
  if (unc) {
    // A trailing dot on a host name is the same host.
    const host = unc[1].toLowerCase().replace(/\.+$/, '')
    const machine = hostname.toLowerCase().replace(/\.+$/, '')
    if (
      LOOPBACK_HOSTS.has(host) ||
      host.endsWith('.ipv6-literal.net') ||
      isLoopbackIpv4(host) ||
      (machine && (host === machine || host.startsWith(`${machine}.`)))
    ) {
      return 'is a UNC path back to this machine, which can hide where it leads'
    }
    if (unc[2].endsWith('$')) return 'is a UNC administrative share (a share name ending in $)'
  }
  const components = text.split(/[\\/]+/)
  const skip = unc ? 2 : /^[A-Za-z]:$/.test(components[0]) ? 1 : 0
  if (components.slice(skip).some((c) => c.includes(':'))) {
    return 'has a component with a colon (NTFS alternate data stream syntax, such as ::$INDEX_ALLOCATION), which can hide where it leads'
  }
  if (components.some((c) => /~\d/.test(c))) return 'has a component that looks like an 8.3 short name (~ and a digit), which can hide where it leads'
  if (components.some((c) => c !== '.' && c !== '..' && /[. ]$/.test(c))) return 'has a component that ends in a dot or a space, which Windows drops'
  return null
}

/** Windows and macOS (by default) treat `Users` and `users` as one folder. */
function ignoresCase(pathApi: PromptDirPathApi, platform: NodeJS.Platform | undefined): boolean {
  return pathApi.sep === '\\' || (platform ?? process.platform) === 'darwin'
}

/** True when `child` is `parent` or inside it; both already resolved with the same path API. */
function isInside(parent: string, child: string, pathApi: PromptDirPathApi, fold: (p: string) => string): boolean {
  const p = fold(parent)
  const c = fold(child)
  const prefix = p.endsWith(pathApi.sep) ? p : p + pathApi.sep
  return c === p || c.startsWith(prefix)
}

/** Why `dir` (resolved) is not acceptable as the prompt folder because of where it is; null when it is fine. */
function tooBroadReason(dir: string, home: string, options: PromptDirOptions, pathApi: PromptDirPathApi): string | null {
  const fold = ignoresCase(pathApi, options.platform) ? (p: string) => p.toLowerCase() : (p: string) => p
  const inside = (parent: string, child: string) => isInside(parent, child, pathApi, fold)
  const resolvedHome = pathApi.resolve(home)
  if (inside(dir, resolvedHome)) return 'is the home folder or a folder that contains it'
  const { root } = pathApi.parse(dir)
  if (fold(dir) === fold(root)) return 'is a filesystem root'
  if (options.stateDir && inside(dir, pathApi.resolve(options.stateDir))) {
    return 'is, or contains, the Mentat state folder'
  }
  const family = pathApi.sep === '\\' ? 'win32' : (options.platform ?? process.platform) === 'darwin' ? 'darwin' : 'posix'
  // Inside one, or above one: a folder that contains ~/.local/share/keyrings exposes it just the same.
  const sensitive = [...SENSITIVE_HOME_FOLDERS, ...SENSITIVE_HOME_FOLDERS_BY_FAMILY[family]].find((name) => {
    const entry = pathApi.resolve(resolvedHome, name)
    return inside(entry, dir) || inside(dir, entry)
  })
  if (sensitive) return `is, contains, or is inside the sensitive folder ${sensitive} under the home folder`
  const under = (name: string) => pathApi.resolve(root, ...name.split('/'))
  const systemFolders = [...SYSTEM_TREES[family], ...(family === 'darwin' ? SYSTEM_TREES.posix : [])]
  const systemRoots = [...SYSTEM_ROOTS[family], ...(family === 'darwin' ? SYSTEM_ROOTS.posix : [])]
  if (systemFolders.some((name) => inside(under(name), dir)) || systemRoots.some((name) => fold(under(name)) === fold(dir))) {
    return 'is a system folder'
  }
  return null
}

/**
 * Turn the setting into a folder. An empty value means the default. An absolute path or one that
 * starts with `~/` (home folder; `~\` too under Windows rules) is normalised; anything else is
 * refused with a message and falls back to the default. So are the home folder and its ancestors, the
 * state folder and its ancestors, credential folders under home and system folders. Never throws.
 */
export function resolvePromptDirSetting(
  value: unknown,
  home: string,
  pathApi: PromptDirPathApi = path,
  options: PromptDirOptions = {}
): PromptDirResolution {
  if (value === undefined || value === null) return { dir: null }
  if (typeof value !== 'string') return refused('the value must be text')
  const text = value.trim()
  if (!text) return { dir: null }
  if (text.length > PROMPT_DIR_MAX_LENGTH) return refused(`the value is longer than ${PROMPT_DIR_MAX_LENGTH} characters`)
  if (text.includes('\0')) return refused('the value contains a NUL character')

  if (pathApi.sep === '\\') {
    const spelling = windowsSpellingReason(text, options.hostname ?? os.hostname())
    if (spelling) return refused(`"${text.slice(0, 80)}" ${spelling}, so it cannot be the prompt folder`)
  }

  const homeRelative = text.startsWith('~/') || (pathApi.sep === '\\' && text.startsWith('~\\'))
  let dir: string
  if (homeRelative) dir = pathApi.resolve(home, text.slice(2))
  else if (isAbsoluteOnItsOwn(text, pathApi)) dir = pathApi.resolve(text)
  else return refused(`"${text.slice(0, 80)}" is not an absolute path or a path starting with ~/`)

  // The folder gets proposals, links and temporary files, and `supervisor.openFile` may open files in it.
  const reason = tooBroadReason(dir, home, options, pathApi)
  if (reason) return refused(`"${text.slice(0, 80)}" ${reason}, so it cannot be the prompt folder`)
  return { dir }
}
