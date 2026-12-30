// The command guard's rule about `rm -rf` (docs/agent-plugins.md, "The command guard"): which paths a
// recursive forced removal names, whether they lie in a worktree of the session's repository, and which
// folder of the shell is certain. Pure: what is on disk it asks the look-ups of `place`.
//
// The rule is no shell. The folder an `rm -rf` runs in and the names it removes must be certain from the
// text; whatever is not is refused as `rm-unjudged`, never guessed.
import { win32 } from 'node:path'
import { isAbbreviation, readOptions } from './command-guard-git.mjs'

/** Stand-ins for an unquoted `*`, `?` and `[` in a path, so that a quoted one stays a plain character. */
const PATTERN = { '*': '\uE000', '?': '\uE001', '[': '\uE002' }
const HAS_PATTERN = /[\uE000-\uE002]/
/** A name no folder has: stands for any match of a pattern when its place is judged. */
const SOME_MATCH = '\uE003'

/** What a look-up of `place` answers, or undefined when there is none or it fails. */
function ask(lookUp, argument) {
  try {
    return typeof lookUp === 'function' ? lookUp(argument) : undefined
  } catch {
    return undefined
  }
}

/**
 * The absolute path a word names in `place`, as `{ path, pattern }`: `pattern` when its last part holds an
 * unquoted `*`, `?` or `[`. Null when the path is not certain from the text: an expansion, braces, `~user`,
 * `~` after `HOME` was set, a pattern before the last part, `..` behind a name or behind a `cd` (the name may
 * be a link), a relative path while the folder is unknown, or on Windows a path without a drive then.
 */
export function pathOf(word, place) {
  if (word.dynamic || word.brace) return null
  const { paths } = place
  let text = [...word.text].map((ch, index) => (word.globs.includes(index) ? PATTERN[ch] : ch)).join('')
  if (word.tilde) {
    if (!place.home || place.homeChanged || !(text === '~' || text.startsWith('~/'))) return null
    text = paths.join(place.home, text.slice(1))
  }
  // Git Bash on Windows writes drive C as /c.
  if (paths === win32) text = text.replace(/^\/([A-Za-z])(?=\/|$)/, '$1:/')
  const parts = text.split(paths === win32 ? /[\\/]/ : '/')
  const firstName = parts.findIndex((part) => part !== '' && part !== '.' && part !== '..')
  const isAbsolute = paths.isAbsolute(text)
  if (parts.some((part, index) => part === '..' && (isAbsolute || place.cwdFromCd || (firstName !== -1 && index > firstName)))) return null
  if (!isAbsolute && place.cwd === null) return null
  const hasDrive = paths !== win32 || /^[A-Za-z]:/.test(text) || /^[\\/]{2}/.test(text)
  if (isAbsolute && !hasDrive && place.cwd === null) return null
  const path = paths.resolve(place.cwd ?? (paths === win32 ? 'C:\\' : '/'), text)
  const resolved = path.split(paths.sep)
  if (resolved.slice(0, -1).some((part) => HAS_PATTERN.test(part))) return null
  return { path, pattern: HAS_PATTERN.test(resolved.at(-1)) }
}

/** Whether `inner` is `outer` or below it. */
function isAtOrBelow(inner, outer, paths) {
  const steps = paths.relative(outer, inner)
  return steps !== '..' && !steps.startsWith(`..${paths.sep}`) && !paths.isAbsolute(steps)
}

/**
 * Whether `path` may be removed: below a worktree of the session's repository, and neither a worktree, nor a
 * folder that holds one, nor a `.git` entry or anything in one. With the look-up `worktreeAt` the worktree is
 * that of the nearest repository at or above the path, so a repository of its own inside a worktree is
 * outside; without it the path is compared with `roots`.
 */
function isInsideWorktree(path, place) {
  const { paths } = place
  if (path.split(paths.sep).some((part) => part.toLowerCase() === '.git')) return false
  if ([...place.roots, ...place.worktrees].some((root) => isAtOrBelow(root, path, paths))) return false
  if (place.worktreeAt === undefined) return place.roots.some((root) => isAtOrBelow(path, root, paths))
  const worktree = ask(place.worktreeAt, path)
  return typeof worktree === 'string' && worktree !== '' && isAtOrBelow(path, worktree, paths) && paths.relative(worktree, path) !== ''
}

/**
 * The names a pattern matches, as a test; null for a pattern that is not judged (a class such as `[[:alpha:]]`).
 * As in a shell without further options, a pattern matches a name that starts with a dot only when it
 * starts with one itself. Case is ignored: a wrong match only refuses.
 */
function matcherOf(pattern) {
  let source = pattern[0] === '.' ? '' : '(?!\\.)'
  for (let at = 0; at < pattern.length; at++) {
    const ch = pattern[at]
    if (ch === PATTERN['*']) source += '.*'
    else if (ch === PATTERN['?']) source += '.'
    else if (ch === PATTERN['[']) {
      const end = pattern.indexOf(']', at + 2)
      if (end === -1) source += '\\['
      else {
        const body = pattern.slice(at + 1, end)
        if (/\[[:.=]/.test(body) || HAS_PATTERN.test(body)) return null
        const negated = body[0] === '!' || body[0] === '^'
        source += `[${negated ? '^' : ''}${(negated ? body.slice(1) : body).replace(/[\\\]^]/g, '\\$&')}]`
        at = end
      }
    } else source += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  try {
    const matcher = new RegExp(`^${source}$`, 'is')
    return (name) => matcher.test(name)
  } catch {
    return null
  }
}

/** One path of an `rm -rf`: 'inside', 'outside', or 'unjudged' when it is not certain what it names. */
function judgePath(word, place) {
  const named = pathOf(word, place)
  if (named === null) return 'unjudged'
  if (!named.pattern) return isInsideWorktree(named.path, place) ? 'inside' : 'outside'
  if (place.patternsUnknown) return 'unjudged'
  const { paths } = place
  const folder = paths.dirname(named.path)
  const matches = matcherOf(paths.basename(named.path))
  if (matches === null) return 'unjudged'
  // Whatever it matches lies in `folder`: that place must be inside, and no match may be a worktree, hold
  // one, be a repository of its own, or be `.git`.
  if (!isInsideWorktree(paths.join(folder, SOME_MATCH), place) || matches('.git')) return 'outside'
  const below = [...place.roots, ...place.worktrees].filter((root) => isAtOrBelow(root, folder, paths) && paths.relative(folder, root) !== '')
  if (below.some((root) => matches(paths.relative(folder, root).split(paths.sep)[0]))) return 'outside'
  if (place.nestedIn === undefined) return 'inside'
  const repositories = ask(place.nestedIn, folder)
  if (!Array.isArray(repositories)) return 'unjudged'
  return repositories.some((name) => matches(name)) ? 'outside' : 'inside'
}

/**
 * A call of rm, as `{ rule, relative }`: the rule it breaks or null, and whether a path of it is read from
 * the shell's folder. `fromInput` says that more paths reach it than its words name.
 */
export function judgeRm(words, place, fromInput) {
  if (place.roots === null) return { rule: null, relative: false }
  const options = readOptions(words)
  const isRecursive = options.short.has('r') || options.short.has('R') || options.long.some((name) => isAbbreviation(name, '--recursive', 3))
  const isForced = options.short.has('f') || options.long.some((name) => isAbbreviation(name, '--force', 3))
  if (!isRecursive || !isForced) return { rule: null, relative: false }
  const found = options.operands.map((word) => judgePath(word, place))
  const rule = found.includes('outside') ? 'rm-outside' : fromInput || found.includes('unjudged') ? 'rm-unjudged' : null
  return { rule, relative: options.operands.some((word) => !place.paths.isAbsolute(word.text)) }
}

/** The shell's folder is no longer certain, and stays so. */
export function loseFolder(place) {
  place.cwd = null
  place.lost = true
}

/**
 * A `cd`, `pushd` or `popd` with these words. The folder stays certain only for a plain `cd` to a path that
 * is certain from the text, and only where `mayMove` says the shell is sure to have run it.
 */
export function changeFolder(name, words, place, mayMove) {
  place.moves++
  const target = name === 'cd' && mayMove && !place.lost ? readOptions(words).operands[0] : undefined
  const named = target === undefined || target.text === '-' ? null : pathOf(target, place)
  if (named === null || named.pattern) return loseFolder(place)
  place.cwd = named.path
  place.cwdFromCd = true
}

/** What a shell of its own (brackets, a substitution) must leave as it was. */
export const folderState = (place) => ({ cwd: place.cwd, lost: place.lost, cwdFromCd: place.cwdFromCd, moves: place.moves, compound: place.compound })

/** Closes a shell of its own: the folder is as before it, unless something in it moved: then it is not certain. */
export function restoreFolder(place, saved) {
  if (saved === undefined) return
  const moved = place.moves > saved.moves
  Object.assign(place, saved, { moves: place.moves })
  if (moved) loseFolder(place)
}
