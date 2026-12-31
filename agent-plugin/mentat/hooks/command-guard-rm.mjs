// The command guard's rule about `rm -rf` (docs/agent-plugins.md, "The command guard"): which paths a
// recursive forced removal names, whether they lie in a worktree of the session's repository, and which
// folder of the shell is certain. Pure: what is on disk it asks the look-ups of `place`.
//
// The rule is no shell. The folder an `rm -rf` runs in and the names it removes must be certain from the
// text; whatever is not is refused as `rm-unjudged`, never guessed.
import { win32 } from 'node:path'
import { isAbbreviation, isBuiltWord, readOptions } from './command-guard-git.mjs'

/** Stand-ins for an unquoted `*` and `?` in a path, so that a quoted one stays a plain character. */
const PATTERN = { '*': '\uE000', '?': '\uE001' }
const HAS_PATTERN = /[\uE000\uE001]/
/** A name no folder has: stands for any match of a pattern when its place is judged. */
const SOME_MATCH = '\uE003'

/** What a look-up of `place` answers, or undefined when there is none or it fails. */
function ask(lookUp, ...given) {
  try {
    return typeof lookUp === 'function' ? lookUp(...given) : undefined
  } catch {
    return undefined
  }
}

/**
 * The absolute path a word names in `place`, as `{ path, pattern, whole }`: `pattern` when its last part holds
 * an unquoted `*` or `?`, `whole` when the word ends in `/` or `.` and so names what a link leads to. Null
 * when the path is not certain from the text: an expansion, braces, `~user`, `~` after `HOME` was set, a word
 * with a pattern that also holds an unquoted `[` or a character that is not plain ASCII, a pattern before
 * the last part, `..` behind a name (`~` is one), behind a `cd` or in an absolute path (the name may be a
 * link), a relative path while the folder is unknown, or on Windows a path without a drive then.
 */
export function pathOf(word, place) {
  if (word.dynamic || word.brace) return null
  const { paths } = place
  // Only `*` and `?` are patterns that are judged, and only in plain ASCII, where a place in the text is a character.
  if (word.globs.length > 0 && (/[^\x20-\x7e]/.test(word.text) || word.globs.some((index) => word.text[index] === '['))) return null
  let text = [...word.text].map((ch, index) => (word.globs.includes(index) ? PATTERN[ch] : ch)).join('')
  if (word.tilde && (!place.home || place.homeChanged || !(text === '~' || text.startsWith('~/')))) return null
  // Git Bash on Windows writes drive C as /c.
  if (paths === win32) text = text.replace(/^\/([A-Za-z])(?=\/|$)/, '$1:/')
  // `..` is looked for in the word as it is written: joining paths would take it away.
  const parts = text.split(paths === win32 ? /[\\/]/ : '/')
  const firstName = parts.findIndex((part) => part !== '' && part !== '.' && part !== '..')
  const whole = ['', '.', '..'].includes(parts.at(-1))
  if (parts.some((part, index) => part === '..' && (paths.isAbsolute(text) || place.cwdFromCd || (firstName !== -1 && index > firstName)))) return null
  if (word.tilde) text = paths.join(place.home, text.slice(1))
  const isAbsolute = paths.isAbsolute(text)
  if (!isAbsolute && place.cwd === null) return null
  const hasDrive = paths !== win32 || /^[A-Za-z]:/.test(text) || /^[\\/]{2}/.test(text)
  if (isAbsolute && !hasDrive && place.cwd === null) return null
  const path = paths.resolve(place.cwd ?? (paths === win32 ? 'C:\\' : '/'), text)
  const resolved = path.split(paths.sep)
  if (resolved.slice(0, -1).some((part) => HAS_PATTERN.test(part))) return null
  return { path, pattern: HAS_PATTERN.test(resolved.at(-1)), whole }
}

/** Whether `inner` is `outer` or below it. */
function isAtOrBelow(inner, outer, paths) {
  const steps = paths.relative(outer, inner)
  return steps !== '..' && !steps.startsWith(`..${paths.sep}`) && !paths.isAbsolute(steps)
}

/** Whether a part of the path is called `.git`, in any case of letters. */
const hasGitPart = (path, paths) => path.split(paths.sep).some((part) => part.toLowerCase() === '.git')

/** The folders that may not be removed, alone or with what holds them: every worktree and the repository's git folder. */
const keptFolders = (place) => [...place.roots, ...place.worktrees, ...(place.gitFolder ? [place.gitFolder] : [])]

/**
 * Whether `path` may be removed: below a worktree of the session's repository, and neither a worktree, nor a
 * folder that holds one, nor a `.git` entry or anything in one. With the look-up `worktreeAt` the worktree is
 * that of the nearest repository at or above the path, so a repository of its own inside a worktree is
 * outside; without it the path is compared with `roots`.
 */
function isInsideWorktree(path, place) {
  const { paths } = place
  if (hasGitPart(path, paths)) return false
  // The git folder is compared without case, both ways: a wrong match only refuses.
  const [low, git] = [path.toLowerCase(), (place.gitFolder ?? '').toLowerCase()]
  if (git !== '' && (isAtOrBelow(low, git, paths) || isAtOrBelow(git, low, paths))) return false
  if (keptFolders(place).some((root) => isAtOrBelow(root, path, paths))) return false
  if (place.worktreeAt === undefined) return place.roots.some((root) => isAtOrBelow(path, root, paths))
  const worktree = ask(place.worktreeAt, path)
  return typeof worktree === 'string' && worktree !== '' && isAtOrBelow(path, worktree, paths) && paths.relative(worktree, path) !== ''
}

/**
 * The names a pattern of `*` and `?` matches, as a test. As in a shell without further options, a pattern
 * matches a name that starts with a dot only when it starts with one itself. Case is ignored, which matches
 * all that a match by case does and more: a wrong match only refuses.
 */
function matcherOf(pattern) {
  // With `u` a `?` is one whole character of a name, also one outside the BMP; only syntax characters are escaped.
  const source = [...pattern].map((ch) => (ch === PATTERN['*'] ? '.*' : ch === PATTERN['?'] ? '.' : ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('')
  const matcher = new RegExp(`^${pattern[0] === '.' ? '' : '(?!\\.)'}${source}$`, 'isu')
  return (name) => matcher.test(name)
}

/** One path of an `rm -rf`: 'inside', 'outside', or 'unjudged' when it is not certain what it names. */
function judgePath(word, place) {
  const named = pathOf(word, place)
  // A pattern with something behind it (`*/`) names what its matches lead to: not judged.
  if (named === null || (named.pattern && (named.whole || place.patternsUnknown))) return 'unjudged'
  // Everything is compared on the real path: that of the deepest folder that exists, links resolved, and
  // the rest behind it. What cannot be resolved is not judged.
  // `.git` is refused as written too: it may be a link to a folder of another name.
  if (hasGitPart(named.path, place.paths)) return 'outside'
  const real = place.realOf === undefined ? named.path : ask(place.realOf, named.path, named.whole)
  if (typeof real !== 'string' || real === '') return 'unjudged'
  if (!named.pattern) return isInsideWorktree(real, place) ? 'inside' : 'outside'
  const { paths } = place
  const folder = paths.dirname(real)
  const matches = matcherOf(paths.basename(real))
  // Whatever it matches lies in `folder`: that place must be inside, and no match may be a worktree, hold
  // one, be a repository of its own, or be `.git`.
  if (!isInsideWorktree(paths.join(folder, SOME_MATCH), place) || matches('.git')) return 'outside'
  // Which kept folders lie below is decided without case, since a wrong match only refuses. The pattern is
  // then matched against the name on the way to each, as it is written and in small letters.
  const parts = (path) => paths.normalize(path).split(paths.sep).filter((part) => part !== '')
  const depth = parts(folder).length
  const isBelow = (root) => isAtOrBelow(root.toLowerCase(), folder.toLowerCase(), paths) && parts(root).length > depth
  if (keptFolders(place).some((root) => isBelow(root) && (matches(parts(root)[depth]) || matches(parts(root.toLowerCase())[depth])))) return 'outside'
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
  // An rm command is written in literal words: one that is built when it runs may be an option or any path.
  if (words.some(isBuiltWord)) return { rule: 'rm-unjudged', relative: false }
  // A pattern in an option (a word in front of `--`) may become another option when a file has the name.
  const end = words.findIndex((word) => word.text === '--')
  if (words.slice(0, end === -1 ? words.length : end).some((word) => word.text.startsWith('-') && (word.globs ?? []).length > 0)) return { rule: 'rm-unjudged', relative: false }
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
  if (place.ledger) place.ledger.moves++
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
