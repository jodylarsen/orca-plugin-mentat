// The rules of the command guard (docs/agent-plugins.md, "The command guard"): which commands of the Bash
// tool are refused inside an Orca session. Pure: it reads the command text and the folders it is given, no
// file, no process, no environment; which worktree a path outside the session's own is in, it asks the
// look-up it is given. It is a guard against an agent's mistakes and shortcuts, not a sandbox:
// it reads a command the way a shell would in the ordinary cases and knows nothing of aliases, functions,
// scripts or what a variable holds.
import { posix, win32 } from 'node:path'
import { readCommands } from './command-guard-shell.mjs'

/** The most of a refused command that a refusal quotes. */
export const MAX_EXCERPT_CHARS = 60
/** How deep `bash -c "bash -c ..."` and `eval` are followed; deeper text is not judged. */
const MAX_DEPTH = 8

const PREFIX = 'Refused by the Mentat command guard'
const REASONS = {
  'no-verify':
    '`--no-verify` (`-n` for commit and am) skips the hooks of the repository. Run the command without it and fix what the hook reports. If the hook itself is wrong, say so and ask the owner.',
  'hooks-override':
    "the command changes where git looks for its hooks, or passes git configuration through the environment (`-c core.hooksPath=`, `--config-env`, `git config core.hooksPath <folder>`, `GIT_CONFIG_*`). Run git with the repository's own hooks and fix what they report. If a hook itself is wrong, say so and ask the owner.",
  'force-push':
    'a forced push (`--force`, `-f`, `--force-with-lease`, a `+refspec`) replaces what the remote branch holds. Push normally; when the remote branch has moved, fetch it and merge it into yours first. If the branch really has to be replaced, ask the owner.',
  'reset-hard':
    '`git reset --hard` throws away uncommitted work, which may not be yours. Commit what is there first (a WIP commit will do), undo single files with `git restore <path>`, or move the branch with `git reset --keep <commit>`, which stops when work would be lost. For anything else ask the owner.',
  stash:
    'the stash stack is shared by every worktree of the repository, so an untagged stash, `pop`, `drop`, `clear` and `apply` without a commit can take or lose the work of another session. Prefer a WIP commit. If you must stash: `git stash push -u -m "<unique-tag>"`, find your entry with `git stash list --format=\'%H %gs\'`, and restore it with `git stash apply <sha>`. Leave the entry on the stack and say in your answer that it is there.',
  'rm-outside':
    "`rm -rf` of a path that is not inside a worktree of this session's repository (a worktree folder itself, a folder that holds one and anything in `.git` count as outside, and a session in no repository has none). Remove only what is inside the worktree. If something outside it has to go, ask the owner.",
  'rm-unjudged':
    'the guard cannot tell where a path of this `rm -rf` leads: it holds a variable, a command substitution, braces or `~user`, comes from `xargs` or `find -exec`, or the guard cannot be sure which folder the command runs in (a `cd` that is not joined to the `rm` by `&&`, or one it could not follow). Run it again with a literal path inside the worktree: an absolute one, or `cd <folder> && rm -rf <path>`.'
}

// ---------------------------------------------------------------------------------------------------------
// Options of a command.

/** Whether `name` is `full` or an abbreviation of it of at least `least` characters, as git and GNU tools take them. */
const isAbbreviation = (name, full, least) => name.length >= least && full.startsWith(name)

/**
 * The options and operands of a command's words. `shape.short` are the short options that take a value,
 * `shape.long` the long ones and `shape.attached` the short ones whose value, if any, is written onto them
 * (`-uno`): a value is neither an option nor an operand, so that the text of a message is never read as one.
 * `values` has the value of each option that took one, by its letter or its long name as written; a value
 * that is missing is absent from it. Everything after `--` is an operand.
 */
function readOptions(words, shape = {}) {
  const { short = '', long = [], attached = '' } = shape
  const found = { short: new Set(), long: [], operands: [], values: new Map() }
  for (let index = 0; index < words.length; index++) {
    const word = words[index]
    const text = word.text
    if (text === '--') {
      found.operands.push(...words.slice(index + 1))
      break
    }
    if (text.startsWith('--')) {
      const name = text.split('=')[0]
      found.long.push(name)
      if (text.includes('=')) found.values.set(name, { ...word, text: text.slice(name.length + 1) })
      else if (long.some((full) => isAbbreviation(name, `--${full}`, Math.min(full.length + 2, 5)))) {
        index++
        if (index < words.length) found.values.set(name, words[index])
      }
    } else if (text.startsWith('-') && text.length > 1) {
      for (let at = 1; at < text.length; at++) {
        const letter = text[at]
        found.short.add(letter)
        if (attached.includes(letter)) break
        if (!short.includes(letter)) continue
        if (at < text.length - 1) found.values.set(letter, { ...word, text: text.slice(at + 1) })
        else if (++index < words.length) found.values.set(letter, words[index])
        break
      }
    } else found.operands.push(word)
  }
  return found
}

// ---------------------------------------------------------------------------------------------------------
// git.

/** Git's own options that take the next word as their value. */
const GIT_VALUE_OPTIONS = ['-C', '-c', '--config-env', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--attr-source']
/** The git commands that have `--no-verify`: their options that take a value, and whether `-n` means it. */
const NO_VERIFY_COMMANDS = {
  commit: { short: 'mFCct', attached: 'uS', long: ['message', 'file', 'reuse-message', 'reedit-message', 'fixup', 'squash', 'author', 'date', 'template', 'cleanup', 'trailer', 'pathspec-from-file'], shortFlag: true },
  push: { short: 'o', long: ['push-option', 'repo', 'receive-pack', 'exec', 'recurse-submodules'], shortFlag: false },
  merge: { short: 'mFsX', attached: 'S', long: ['message', 'file', 'strategy', 'strategy-option', 'into-name', 'cleanup'], shortFlag: false },
  pull: { short: 'sXj', attached: 'S', long: ['strategy', 'strategy-option', 'upload-pack', 'depth', 'shallow-since', 'shallow-exclude', 'deepen', 'refmap', 'server-option', 'negotiation-tip', 'jobs'], shortFlag: false },
  rebase: { short: 'xsX', attached: 'SC', long: ['onto', 'exec', 'strategy', 'strategy-option', 'whitespace'], shortFlag: false },
  am: { short: '', attached: 'SCp', long: ['directory', 'exclude', 'include', 'patch-format', 'whitespace'], shortFlag: true }
}
/** What `git stash` does without changing or losing an entry of the shared stack. */
const STASH_HARMLESS = ['list', 'show', 'create', 'store']
const STASH_PUSH = { short: 'm', long: ['message', 'pathspec-from-file'] }
const CONFIG_OPTIONS = { short: 'ft', long: ['file', 'blob', 'type', 'default', 'comment', 'value', 'url'] }
/** The actions of `git config` that set nothing, as words and as options. */
const CONFIG_READS = ['get', 'unset', 'list', 'rename-section', 'remove-section', 'edit']
const CONFIG_READ_OPTIONS = ['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--get-color', '--get-colorbool', '--unset', '--unset-all', '--list', '--edit', '--rename-section', '--remove-section']
const HOOKS_SETTING = 'core.hookspath'

/** Whether a `-c` or `--config-env` setting is one of the hooks folder, or one whose name cannot be read. */
function overridesHooks(setting) {
  if (!setting) return false
  const name = setting.text.split('=')[0]
  return name.toLowerCase() === HOOKS_SETTING || (setting.dynamic && /[$`]/.test(name))
}

/** `git config`: setting the hooks folder, or a setting whose name cannot be read, is refused. */
function judgeConfig(words) {
  const options = readOptions(words, CONFIG_OPTIONS)
  const isRead = options.short.has('l') || options.short.has('e') || options.long.some((name) => CONFIG_READ_OPTIONS.includes(name))
  const action = options.operands[0]?.text
  if (isRead || CONFIG_READS.includes(action)) return null
  const isSet = action === 'set'
  const [name, ...values] = options.operands.slice(isSet ? 1 : 0)
  const writes = isSet || values.length > 0 || options.long.some((option) => option === '--add' || option === '--replace-all')
  return name !== undefined && writes && overridesHooks(name) ? 'hooks-override' : null
}

/** The rule a call of git breaks, or null. `words` are those after `git`. */
function judgeGit(words) {
  let index = 0
  for (; index < words.length && words[index].text.startsWith('-'); index++) {
    const text = words[index].text
    if ((text === '-c' || text === '--config-env') && overridesHooks(words[index + 1])) return 'hooks-override'
    if (text.startsWith('--config-env=') && overridesHooks({ ...words[index], text: text.slice('--config-env='.length) })) return 'hooks-override'
    if (GIT_VALUE_OPTIONS.includes(text)) index++
  }
  const command = words[index]?.text
  const rest = words.slice(index + 1)
  if (command === undefined) return null
  if (command === 'stash') return judgeStash(rest)
  if (command === 'config') return judgeConfig(rest)
  if (command === 'reset') return readOptions(rest).long.some((name) => isAbbreviation(name, '--hard', 4)) ? 'reset-hard' : null
  if (!Object.hasOwn(NO_VERIFY_COMMANDS, command)) return null
  const shape = NO_VERIFY_COMMANDS[command]
  const options = readOptions(rest, shape)
  if (options.long.some((name) => isAbbreviation(name, '--no-verify', 9)) || (shape.shortFlag && options.short.has('n'))) return 'no-verify'
  if (command !== 'push') return null
  const isForced = options.short.has('f') || options.long.some((name) => isAbbreviation(name, '--force', 5) || isAbbreviation(name, '--force-with-lease', 9) || name.startsWith('--force-with-lease'))
  return isForced || options.operands.some((word) => word.text.startsWith('+')) ? 'force-push' : null
}

/** `git stash`: only a tagged push, a look at the stack and an apply of a named commit go on. */
function judgeStash(words) {
  const action = words[0]
  if (action && STASH_HARMLESS.includes(action.text) && !action.dynamic) return null
  if (action?.text === 'apply' && !action.dynamic) {
    const entry = readOptions(words.slice(1)).operands[0]
    const isCommit = entry !== undefined && (entry.dynamic || (/^[0-9a-f]{7,40}$/i.test(entry.text) && !/^[0-9]+$/.test(entry.text)))
    return isCommit ? null : 'stash'
  }
  if (action?.text === 'push' && !action.dynamic) {
    const options = readOptions(words.slice(1), STASH_PUSH)
    const messages = [...options.values].filter(([name]) => name === 'm' || isAbbreviation(name, '--message', 5)).map(([, value]) => value)
    // A tag that is a variable is taken to hold one; a tag that is written out must not be empty.
    return messages.some((value) => value.dynamic || value.text.trim() !== '') ? null : 'stash'
  }
  return 'stash'
}

// ---------------------------------------------------------------------------------------------------------
// rm -rf, and the folder a command runs in.

const isWindowsPath = (path) => /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\')

/** The absolute path a word means in `place`, or null when that cannot be told from the text. */
function pathOf(word, place) {
  if (word.dynamic || word.brace) return null
  let text = word.text
  if (word.tilde) {
    if (!place.home || !(text === '~' || text.startsWith('~/'))) return null
    text = place.paths.join(place.home, text.slice(1))
  }
  // Git Bash on Windows writes drive C as /c.
  if (place.paths === win32) text = text.replace(/^\/([A-Za-z])(?=\/|$)/, '$1:/')
  if (!place.paths.isAbsolute(text)) return place.cwd === null ? null : place.paths.resolve(place.cwd, text)
  // On Windows a path without a drive is on the drive of the folder the command runs in.
  return place.paths.resolve(place.cwd ?? place.roots[0] ?? (place.paths === win32 ? 'C:\\' : '/'), text)
}

/** Whether `inner` is `outer` or below it. */
function isAtOrBelow(inner, outer, paths) {
  const steps = paths.relative(outer, inner)
  return steps !== '..' && !steps.startsWith(`..${paths.sep}`) && !paths.isAbsolute(steps)
}

/** The worktree of the session's repository that `path` is in, by the look-up of `place`; null when it names none. */
function otherWorktreeOf(path, place) {
  try {
    const root = place.worktreeAt?.(path)
    return typeof root === 'string' && root !== '' ? root : null
  } catch {
    return null
  }
}

/**
 * Whether `path` may be removed: below a worktree of the session's repository, and neither a worktree, nor a
 * folder that holds one, nor a `.git` entry or anything in one.
 */
function isInsideWorktree(path, place) {
  const { paths } = place
  if (path.split(paths.sep).some((part) => (paths === win32 ? part.toLowerCase() : part) === '.git')) return false
  if ([...place.roots, ...place.worktrees].some((root) => isAtOrBelow(root, path, paths))) return false
  if (place.roots.some((root) => isAtOrBelow(path, root, paths))) return true
  const other = otherWorktreeOf(path, place)
  return other !== null && isAtOrBelow(path, other, paths) && paths.relative(other, path) !== ''
}

/** The rule a call of rm breaks, or null. `fromInput` says that more paths reach it than its words name. */
function judgeRm(words, place, fromInput) {
  if (place.roots === null) return null
  const options = readOptions(words)
  const isRecursive = options.short.has('r') || options.short.has('R') || options.long.some((name) => isAbbreviation(name, '--recursive', 3))
  const isForced = options.short.has('f') || options.long.some((name) => isAbbreviation(name, '--force', 3))
  if (!isRecursive || !isForced) return null
  const paths = options.operands.map((word) => pathOf(word, place))
  if (paths.some((path) => path !== null && !isInsideWorktree(path, place))) return 'rm-outside'
  return fromInput || paths.includes(null) ? 'rm-unjudged' : null
}

/**
 * The folder of the shell, in `place`: `cwd` (null when it is not known), and while a `cd` of the commands
 * joined by `&&` up to here is only assumed to have worked, `moved` and the folder before it, `origin`.
 */
function moveTo(place, folder) {
  if (!place.moved) place.origin = place.cwd
  place.moved = true
  place.cwd = folder
}

/** Ends a run of commands joined by `&&`: a `cd` in it may have failed, so the folder is known only if it did not change. */
function endOfChain(place) {
  if (place.moved && place.cwd !== place.origin) place.cwd = null
  place.moved = false
}

const folderState = (place) => ({ cwd: place.cwd, moved: place.moved, origin: place.origin })

/** The folder after `cd` or `pushd` with these words: null when it cannot be told. */
function folderAfterCd(words, place) {
  const target = readOptions(words).operands[0]
  if (target === undefined || target.text === '-') return null
  return pathOf(target, place)
}

// ---------------------------------------------------------------------------------------------------------
// What a simple command really runs.

const SHELLS = ['bash', 'sh', 'zsh', 'dash', 'ksh']
const RESERVED = ['{', '}', '!', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until']
const DECLARATIONS = ['export', 'declare', 'typeset', 'local', 'readonly']
/** Programs that run the command that follows their own options: the short options of each that take a value. */
const WRAPPERS = { sudo: 'ughpCDRTUrt', doas: 'uC', env: 'uCS', command: '', builtin: '', exec: 'a', time: '', nohup: '', setsid: '', nice: 'n', ionice: 'cnp', stdbuf: 'ioe', timeout: 'sk', xargs: 'InPLsaEd' }
/** The wrappers that run the command in the shell itself, so that its `cd` moves the shell. */
const IN_SHELL = ['command', 'builtin', 'time', 'exec']
/** The long options of the wrappers that take the next word as their value. */
const WRAPPER_VALUE_LONG = ['--user', '--group', '--unset', '--signal', '--kill-after', '--adjustment', '--chdir']
/** Options of a wrapper that start the command in another folder, which the guard does not follow. */
const MOVES_FOLDER = { sudo: ['D', '--chdir'], env: ['C', '--chdir'] }
const FIND_RUNS = ['-exec', '-execdir', '-ok', '-okdir']
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/
const isGitConfigName = (name) => name === 'GIT_CONFIG' || name.startsWith('GIT_CONFIG_')
/** The variable a word of a shell assigns to, or '' when the word is no assignment: its name and `=` must be unquoted. */
function assignedName(word) {
  const match = ASSIGNMENT.exec(word.text)
  return match && match[0].length <= word.plain ? match[1] : ''
}
/** The variable an argument of `env` or `export` names, quoted or not, or ''. */
const namedVariable = (word) => /^([A-Za-z_][A-Za-z0-9_]*)(\+?=|$)/.exec(word.text)?.[1] ?? ''

/** The name a command word runs: the last part of its path, without `.exe`. */
const programOf = (word) => (word.dynamic ? '' : word.text.split(/[\\/]/).pop().replace(/\.exe$/i, ''))

/** A wrapper's own words (`own`), the command after them (`rest`), and whether an option starts it in another folder. */
function afterWrapper(name, words) {
  const valueShort = WRAPPERS[name]
  const moves = MOVES_FOLDER[name] ?? []
  let index = 0
  let moved = false
  for (; index < words.length; index++) {
    const text = words[index].text
    if (text === '--') {
      index++
      break
    }
    if (!text.startsWith('-') || text === '-') {
      if (name === 'env' && (text === '-' || ASSIGNMENT.test(text))) continue
      break
    }
    if (text.startsWith('--')) {
      const option = text.split('=')[0]
      moved = moved || moves.includes(option)
      if (!text.includes('=') && WRAPPER_VALUE_LONG.includes(option)) index++
      continue
    }
    for (let at = 1; at < text.length; at++) {
      if (!valueShort.includes(text[at])) continue
      moved = moved || moves.includes(text[at])
      if (at === text.length - 1) index++
      break
    }
  }
  if (name === 'timeout') index++ // the duration
  return { own: words.slice(0, index), rest: words.slice(index), moved }
}

/** The commands `find` is told to run: the words between each `-exec` and its `;` or `+`. */
function commandsOfFind(words) {
  const commands = []
  for (let index = 0; index < words.length; index++) {
    if (!FIND_RUNS.includes(words[index].text)) continue
    const end = words.findIndex((word, at) => at > index && (word.text === ';' || word.text === '+'))
    commands.push(words.slice(index + 1, end === -1 ? words.length : end))
    index = end === -1 ? words.length : end
  }
  return commands
}

/**
 * The rule one simple command breaks, or null. A `cd` moves the shell in `place`. `fromInput` says that
 * the command gets more arguments than its words name.
 */
function judgeSimple(words, shell, depth, fromInput = false) {
  let place = shell
  let rest = words
  let negated = false
  for (;;) {
    while (rest.length > 0 && assignedName(rest[0]) !== '') {
      if (isGitConfigName(assignedName(rest[0]))) return { rule: 'hooks-override', words: rest }
      rest = rest.slice(1)
    }
    if (rest.length === 0) return null
    const name = programOf(rest[0])
    const args = rest.slice(1)
    const refused = (rule) => (rule ? { rule, words: rest } : null)
    if (RESERVED.includes(name)) {
      negated = negated || name === '!'
      rest = args
    } else if (Object.hasOwn(WRAPPERS, name)) {
      if (name === 'command' && /^-[vV]+$/.test(args[0]?.text ?? '')) return null
      const wrapped = afterWrapper(name, args)
      if (name === 'env' && wrapped.own.some((word) => isGitConfigName(namedVariable(word)))) return refused('hooks-override')
      // What a program starts cannot move the shell, and what it starts elsewhere runs in a folder not followed.
      if (!IN_SHELL.includes(name)) place = { ...place, cwd: wrapped.moved ? null : place.cwd }
      fromInput = fromInput || name === 'xargs'
      rest = wrapped.rest
    } else if (DECLARATIONS.includes(name)) {
      return refused(args.some((word) => isGitConfigName(namedVariable(word))) ? 'hooks-override' : null)
    } else if (name === 'git') return refused(judgeGit(args))
    else if (name === 'rm') return refused(judgeRm(args, place, fromInput))
    else if (name === 'cd' || name === 'pushd') {
      moveTo(place, negated ? null : folderAfterCd(args, place))
      return null
    } else if (name === 'popd') {
      moveTo(place, null)
      return null
    } else if (name === 'find') {
      for (const command of commandsOfFind(args)) {
        const refusal = judgeSimple(command, { ...place }, depth, true)
        if (refusal) return refusal
      }
      return null
    } else if (name === 'eval') {
      // eval runs its text in the shell itself: a `cd` in it stays, and text that cannot be read may hold one.
      const refusal = judgeText(args.map((word) => word.text).join(' '), place, depth + 1)
      if (args.some((word) => word.dynamic)) moveTo(place, null)
      return refusal
    } else if (SHELLS.includes(name)) {
      const flag = args.findIndex((word) => /^-[A-Za-z]*c[A-Za-z]*$/.test(word.text))
      const script = flag === -1 ? undefined : args.slice(flag + 1).find((word) => !/^[-+]/.test(word.text))
      return script ? judgeText(script.text, { ...place }, depth + 1) : null
    } else return null
  }
}

/** The first refusal among the commands of a text, or null. Leaves the shell's folder after them in `place`. */
function judgeText(text, place, depth) {
  if (depth > MAX_DEPTH) return null
  const outer = []
  for (const command of readCommands(text)) {
    if (command.scope === 'close') {
      Object.assign(place, outer.pop())
      continue
    }
    // Only `&&` runs what follows a `cd` in the folder it names; anything else may run without it.
    if (command.before !== undefined && command.before !== '' && command.before !== '&&') endOfChain(place)
    if (command.scope === 'open') outer.push(folderState(place))
    else {
      const refusal = judgeSimple(command.words, place, depth)
      if (refusal) return refusal
    }
  }
  return null
}

/** At most `MAX_EXCERPT_CHARS` printable characters of the command that was refused. */
function excerptOf(words) {
  const text = words.map((word) => word.text).join(' ').replace(/[^\x20-\x7e]+/g, ' ').replace(/["`]/g, "'")
  return text.length > MAX_EXCERPT_CHARS ? `${text.slice(0, MAX_EXCERPT_CHARS - 3)}...` : text
}

/**
 * Judges the command of one Bash call. `place` is `{ cwd, roots, home, worktrees, worktreeAt }`: the folder
 * the command starts in, the session's worktrees and the home folder, each an absolute path (what is not one
 * is left out); every worktree of the session's repository that is known, none of which may be removed; and
 * a look-up that names, for an absolute path outside `roots`, the worktree of that repository it is in, or
 * null. With `roots` there is a rule about `rm -rf`, and with an empty list and no look-up every such
 * removal is refused; without `roots` there is none. Returns null to let the call go on, or `{ rule, reason }`: the reason is fixed text
 * for the rule, with a bounded excerpt of the refused command.
 */
export function judgeCommand(command, place = {}) {
  if (typeof command !== 'string') return null
  const absolute = (path) => (typeof path === 'string' && (posix.isAbsolute(path) || isWindowsPath(path)) ? path : null)
  const roots = Array.isArray(place.roots) ? place.roots.filter((root) => absolute(root) !== null) : null
  const cwd = absolute(place.cwd)
  const paths = isWindowsPath(roots?.[0] ?? cwd ?? '') ? win32 : posix
  const worktrees = (Array.isArray(place.worktrees) ? place.worktrees : []).filter((root) => absolute(root) !== null)
  const worktreeAt = typeof place.worktreeAt === 'function' ? place.worktreeAt : undefined
  const refusal = judgeText(command, { cwd, moved: false, origin: cwd, roots, worktrees, worktreeAt, home: absolute(place.home), paths }, 0)
  if (!refusal) return null
  return { rule: refusal.rule, reason: `${PREFIX} (rule ${refusal.rule}), at "${excerptOf(refusal.words)}": ${REASONS[refusal.rule]}` }
}
