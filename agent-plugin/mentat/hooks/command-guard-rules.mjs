// The rules of the command guard (docs/agent-plugins.md, "The command guard"): which commands of the Bash
// tool are refused inside an Orca session. Pure: it reads the command text and the folders it is given, no
// file, no process, no environment. It is a guard against an agent's mistakes and shortcuts, not a sandbox:
// it reads a command the way a shell would in the ordinary cases and knows nothing of aliases, functions,
// scripts or what a variable holds.
import { posix, win32 } from 'node:path'

/** The most of a refused command that a refusal quotes. */
export const MAX_EXCERPT_CHARS = 60
/** How deep `bash -c "bash -c ..."` and `eval` are followed; deeper text is not judged. */
const MAX_DEPTH = 8
/** How deep brackets and substitutions are followed while a command is read; deeper text is read as words. */
const MAX_NESTING = 200

const PREFIX = 'Refused by the Mentat command guard'
const REASONS = {
  'no-verify':
    '`--no-verify` (`-n` for commit and am) skips the hooks of the repository. Run the command without it and fix what the hook reports. If the hook itself is wrong, say so and ask the owner.',
  'hooks-override':
    "the command changes where git looks for its hooks, or passes git configuration through the environment (`-c core.hooksPath=`, `--config-env`, `GIT_CONFIG_*`). Run git with the repository's own hooks and fix what they report. If a hook itself is wrong, say so and ask the owner.",
  'force-push':
    'a forced push (`--force`, `-f`, `--force-with-lease`, a `+refspec`) replaces what the remote branch holds. Push normally; when the remote branch has moved, fetch it and merge it into yours first. If the branch really has to be replaced, ask the owner.',
  'reset-hard':
    '`git reset --hard` throws away uncommitted work, which may not be yours. Commit what is there first (a WIP commit will do), undo single files with `git restore <path>`, or move the branch with `git reset --keep <commit>`, which stops when work would be lost. For anything else ask the owner.',
  stash:
    'the stash stack is shared by every worktree of the repository, so an untagged stash, `pop`, `drop`, `clear` and `apply` without a commit can take or lose the work of another session. Prefer a WIP commit. If you must stash: `git stash push -u -m "<unique-tag>"`, find your entry with `git stash list --format=\'%H %gs\'`, and restore it with `git stash apply <sha>`. Leave the entry on the stack and say in your answer that it is there.',
  'rm-outside':
    "`rm -rf` of a path that is not inside this session's worktree (the worktree folder itself counts as outside). Remove only what is inside the worktree. If something outside it has to go, ask the owner.",
  'rm-unjudged':
    'the guard cannot tell where a path of this `rm -rf` leads: it holds a variable, a command substitution, braces or `~user`, comes from `xargs` or `find -exec`, or follows a `cd` the guard could not follow. Run it again with a literal path inside the worktree.'
}

// ---------------------------------------------------------------------------------------------------------
// Reading a command: words, as a shell would split them, in the simple commands they belong to.

const isBlank = (ch) => ch === ' ' || ch === '\t' || ch === '\r'
const isMeta = (ch) => ch === ';' || ch === '&' || ch === '|' || ch === '(' || ch === ')' || ch === '<' || ch === '>' || ch === '\n'
const isNameChar = (ch) => /[A-Za-z0-9_]/.test(ch)

/**
 * The simple commands of a text in the order they are written: `{ words }`, and `{ scope: 'open' | 'close' }`
 * around what runs in a shell of its own (brackets, substitutions). A word is `{ text, dynamic, tilde, brace, plain }`:
 * its text with the quoting taken off and every expansion left as written, whether it holds an expansion,
 * whether it starts with an unquoted `~` or holds an unquoted `{`, and how much of its start is unquoted. Never throws: a text that ends inside a
 * quote or a bracket is read to its end.
 */
function readCommands(source) {
  const state = { src: source, at: 0, out: [], heredocs: [], nesting: 0 }
  while (state.at < state.src.length) {
    readList(state, null)
    if (state.at < state.src.length) state.at++ // a closing bracket nothing opened
  }
  return state.out
}

/** Reads commands up to the end of the text or to the closing `)` or backtick, which is left unread. */
function readList(state, closer) {
  const { src } = state
  let words = []
  const flush = () => {
    if (words.length > 0) state.out.push({ words })
    words = []
  }
  while (state.at < src.length) {
    const ch = src[state.at]
    if (ch === closer || (ch === ')' && closer !== null)) break
    if (isBlank(ch)) state.at++
    else if (ch === '\\' && src[state.at + 1] === '\n') state.at += 2
    else if (ch === '\n') {
      flush()
      state.at++
      skipHeredocs(state)
    } else if (ch === '#') {
      while (state.at < src.length && src[state.at] !== '\n') state.at++
    } else if (ch === '&' && src[state.at + 1] === '>') readRedirect(state)
    else if (ch === ';' || ch === '&' || ch === '|') {
      flush()
      state.at++
    } else if (ch === '(') {
      flush()
      state.at++
      readNested(state, ')')
    } else if (ch === ')') {
      flush()
      return
    } else if (ch === '<' || ch === '>') readRedirect(state)
    else {
      const word = readWord(state, closer)
      const isDescriptor = /^[0-9]+$/.test(word.text) && word.plain === Infinity && (src[state.at] === '<' || src[state.at] === '>')
      if (!isDescriptor) words.push(word)
    }
  }
  flush()
}

/** Reads what runs in a shell of its own, up to and with its closing character. */
function readNested(state, closer) {
  if (state.nesting >= MAX_NESTING) return
  state.nesting++
  state.out.push({ scope: 'open' })
  readList(state, closer)
  state.out.push({ scope: 'close' })
  state.nesting--
  if (state.src[state.at] === closer) state.at++
}

/** A redirection and its target, which is no word of the command; a here-document is noted for the line's end. */
function readRedirect(state) {
  const { src } = state
  const rest = src.slice(state.at, state.at + 3)
  if (rest.startsWith('<(') || rest.startsWith('>(')) {
    state.at += 2
    readNested(state, ')')
    return
  }
  if (rest === '<<<') state.at += 3
  else if (rest.startsWith('<<')) {
    state.at += 2
    const stripTabs = src[state.at] === '-'
    if (stripTabs) state.at++
    while (isBlank(src[state.at])) state.at++
    state.heredocs.push({ end: readWord(state, null).text, stripTabs })
    return
  } else {
    const operator = /^(&>>|&>|>>|>&|>\||<&|<>|>|<)/.exec(rest)
    state.at += operator ? operator[0].length : 1
  }
  while (isBlank(src[state.at])) state.at++
  if (state.at < src.length && !isMeta(src[state.at])) readWord(state, null)
}

/** Skips the text of the here-documents the line just read announced. */
function skipHeredocs(state) {
  const { src } = state
  for (const { end, stripTabs } of state.heredocs.splice(0)) {
    while (state.at < src.length) {
      const stop = src.indexOf('\n', state.at)
      const line = src.slice(state.at, stop === -1 ? src.length : stop)
      state.at = stop === -1 ? src.length : stop + 1
      if ((stripTabs ? line.replace(/^\t+/, '') : line) === end) break
    }
  }
}

/** Reads one word. Expansions stay in its text as they were written, and what they run is read as commands. */
function readWord(state, closer) {
  const { src } = state
  const word = { text: '', dynamic: false, tilde: false, brace: false, plain: Infinity }
  const start = state.at
  const quoting = () => {
    word.plain = Math.min(word.plain, word.text.length)
  }
  const expansion = () => {
    const from = state.at
    word.dynamic = readExpansion(state) || word.dynamic
    word.text += src.slice(from, state.at)
  }
  while (state.at < src.length) {
    const ch = src[state.at]
    if (isBlank(ch) || isMeta(ch) || (ch === '`' && closer === '`')) break
    if (ch === '\\') {
      quoting()
      if (src[state.at + 1] !== '\n') word.text += src[state.at + 1] ?? ''
      state.at += 2
    } else if (ch === "'") {
      const end = src.indexOf("'", state.at + 1)
      quoting()
      word.text += src.slice(state.at + 1, end === -1 ? src.length : end)
      state.at = end === -1 ? src.length : end + 1
    } else if (ch === '"') {
      quoting()
      state.at++
      while (state.at < src.length && src[state.at] !== '"') {
        const inner = src[state.at]
        if (inner === '\\' && '$`"\\\n'.includes(src[state.at + 1] ?? ' ')) {
          if (src[state.at + 1] !== '\n') word.text += src[state.at + 1]
          state.at += 2
        } else if (inner === '$' || inner === '`') expansion()
        else {
          word.text += inner
          state.at++
        }
      }
      state.at++
    } else if (ch === '$' && src[state.at + 1] === "'") {
      const end = /^(?:[^'\\]|\\[\s\S])*/.exec(src.slice(state.at + 2))[0].length + state.at + 2
      quoting()
      word.text += src.slice(state.at + 2, end)
      state.at = end + 1
    } else if (ch === '$' || ch === '`') expansion()
    else {
      if (ch === '~' && state.at === start) word.tilde = true
      if (ch === '{') word.brace = true
      word.text += ch
      state.at++
    }
  }
  return word
}

/** Steps over one expansion at `$` or a backtick. True when it is one, false for a `$` that stands for itself. */
function readExpansion(state) {
  const { src } = state
  if (src[state.at] === '`') {
    state.at++
    readNested(state, '`')
    return true
  }
  const next = src[state.at + 1] ?? ''
  if (next === '(') {
    state.at += 2
    readNested(state, ')')
    return true
  }
  if (next === '{') {
    let depth = 0
    for (; state.at < src.length; state.at++) {
      if (src[state.at] === '{') depth++
      else if (src[state.at] === '}' && --depth === 0) break
    }
    state.at++
    return true
  }
  state.at++
  if (isNameChar(next)) {
    while (state.at < src.length && isNameChar(src[state.at])) state.at++
    return true
  }
  if ('?!#@*$-'.includes(next) && next !== '') {
    state.at++
    return true
  }
  return false
}

// ---------------------------------------------------------------------------------------------------------
// Options of a command.

/** Whether `name` is `full` or an abbreviation of it of at least `least` characters, as git and GNU tools take them. */
const isAbbreviation = (name, full, least) => name.length >= least && full.startsWith(name)

/**
 * The options and operands of a command's words. `valueShort` are the short options that take a value and
 * `valueLong` the long ones: a value is neither an option nor an operand, so that the text of a message is
 * never read as one. Everything after `--` is an operand.
 */
function readOptions(words, valueShort = '', valueLong = []) {
  const found = { short: new Set(), long: [], operands: [], shortValues: new Map() }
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
      if (!text.includes('=') && valueLong.some((full) => isAbbreviation(name, `--${full}`, Math.min(full.length + 2, 5)))) index++
    } else if (text.startsWith('-') && text.length > 1) {
      for (let at = 1; at < text.length; at++) {
        found.short.add(text[at])
        if (!valueShort.includes(text[at])) continue
        if (at === text.length - 1) index++
        found.shortValues.set(text[at], at === text.length - 1 ? words[index] : { ...word, text: text.slice(at + 1) })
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
/** The git commands that have `--no-verify`, with their options that take a value and whether `-n` means it. */
const NO_VERIFY_COMMANDS = {
  commit: { short: 'mFCct', long: ['message', 'file', 'reuse-message', 'reedit-message', 'fixup', 'squash', 'author', 'date', 'template', 'cleanup', 'trailer', 'pathspec-from-file'], shortFlag: true },
  push: { short: 'o', long: ['push-option', 'repo', 'receive-pack', 'exec', 'recurse-submodules'], shortFlag: false },
  merge: { short: 'mFsX', long: ['message', 'file', 'strategy', 'strategy-option', 'into-name', 'cleanup'], shortFlag: false },
  pull: { short: 'sXj', long: ['strategy', 'strategy-option', 'upload-pack', 'depth', 'shallow-since', 'shallow-exclude', 'deepen', 'refmap', 'server-option', 'negotiation-tip', 'jobs'], shortFlag: false },
  rebase: { short: 'xsX', long: ['onto', 'exec', 'strategy', 'strategy-option', 'whitespace'], shortFlag: false },
  am: { short: '', long: ['directory', 'exclude', 'include', 'patch-format', 'whitespace'], shortFlag: true }
}
/** What `git stash` does without changing or losing an entry of the shared stack. */
const STASH_HARMLESS = ['list', 'show', 'create', 'store']
const STASH_PUSH_VALUE_LONG = ['message', 'pathspec-from-file']

/** Whether a `-c` or `--config-env` setting is one of the hooks folder, or one whose name cannot be read. */
function overridesHooks(setting) {
  if (!setting) return false
  const name = setting.text.split('=')[0]
  return name.toLowerCase() === 'core.hookspath' || (setting.dynamic && /[$`]/.test(name))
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
  if (command === 'reset') return readOptions(rest).long.some((name) => isAbbreviation(name, '--hard', 4)) ? 'reset-hard' : null
  if (!Object.hasOwn(NO_VERIFY_COMMANDS, command)) return null
  const shape = NO_VERIFY_COMMANDS[command]
  const options = readOptions(rest, shape.short, shape.long)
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
    const options = readOptions(words.slice(1), 'm', STASH_PUSH_VALUE_LONG)
    const message = options.short.has('m') || options.long.some((name) => isAbbreviation(name, '--message', 5))
    return message ? null : 'stash'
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
  if (place.paths === win32) text = text.replace(/^\/([A-Za-z])(?=\/|$)/, '$1:')
  if (place.paths.isAbsolute(text)) return place.paths.resolve(place.roots[0], text)
  return place.cwd === null ? null : place.paths.resolve(place.cwd, text)
}

/** Whether `path` is below one of the session's worktrees; a worktree folder itself is not. */
function isInsideWorktree(path, place) {
  return place.roots.some((root) => {
    const steps = place.paths.relative(root, path)
    return steps !== '' && steps !== '..' && !steps.startsWith(`..${place.paths.sep}`) && !place.paths.isAbsolute(steps)
  })
}

/** The rule a call of rm breaks, or null. `fromInput` says that more paths reach it than its words name. */
function judgeRm(words, place, fromInput) {
  if (place.roots.length === 0) return null
  const options = readOptions(words)
  const isRecursive = options.short.has('r') || options.short.has('R') || options.long.some((name) => isAbbreviation(name, '--recursive', 3))
  const isForced = options.short.has('f') || options.long.some((name) => isAbbreviation(name, '--force', 3))
  if (!isRecursive || !isForced) return null
  const paths = options.operands.map((word) => pathOf(word, place))
  if (paths.some((path) => path !== null && !isInsideWorktree(path, place))) return 'rm-outside'
  return fromInput || paths.includes(null) ? 'rm-unjudged' : null
}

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
/** Options of a wrapper that move the command to a folder the guard does not follow. */
const MOVES_FOLDER = { sudo: ['D', '--chdir'], env: ['C', '--chdir'] }
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/
/** The variable a word assigns to, or '' when the word is no assignment: its name and `=` must be unquoted. */
function assignedName(word) {
  const match = ASSIGNMENT.exec(word.text)
  return match && match[0].length <= word.plain ? match[1] : ''
}
/** Whether a word sets a variable through which git takes configuration. */
const setsGitConfig = (word) => assignedName(word) === 'GIT_CONFIG' || assignedName(word).startsWith('GIT_CONFIG_')

/** The name a command word runs: the last part of its path, without `.exe`. */
const programOf = (word) => (word.dynamic ? '' : word.text.split(/[\\/]/).pop().replace(/\.exe$/i, ''))

/** The words after a wrapper's own options, and whether one of them moved the command to another folder. */
function afterWrapper(name, words) {
  const valueShort = WRAPPERS[name]
  let index = 0
  let moved = false
  for (; index < words.length; index++) {
    const text = words[index].text
    if (text === '--') {
      index++
      break
    }
    if (!text.startsWith('-') || text === '-') {
      if (name === 'env' && (text === '-' || assignedName(words[index]) !== '')) continue
      break
    }
    const moves = MOVES_FOLDER[name] ?? []
    if (moves.some((option) => (option.startsWith('--') ? text.split('=')[0] === option : !text.startsWith('--') && text.includes(option)))) moved = true
    if (!text.startsWith('--') && valueShort.includes(text[text.length - 1])) index++
    else if (text.startsWith('--') && !text.includes('=') && (moves.includes(text) || ['--user', '--group', '--unset', '--signal', '--kill-after', '--adjustment'].includes(text))) index++
  }
  if (name === 'timeout') index++ // the duration
  return { rest: words.slice(index), moved }
}

/** The rule one simple command breaks, or null. Follows `cd` in `place`, which it changes. */
function judgeSimple(words, place, depth) {
  let rest = words
  let fromInput = false
  for (;;) {
    while (rest.length > 0 && assignedName(rest[0]) !== '') {
      if (setsGitConfig(rest[0])) return { rule: 'hooks-override', words: rest }
      rest = rest.slice(1)
    }
    if (rest.length === 0) return null
    const name = programOf(rest[0])
    const args = rest.slice(1)
    const refused = (rule) => (rule ? { rule, words: rest } : null)
    if (RESERVED.includes(name)) rest = args
    else if (Object.hasOwn(WRAPPERS, name)) {
      if (name === 'command' && /^-[vV]+$/.test(args[0]?.text ?? '')) return null
      const wrapped = afterWrapper(name, args)
      if (name === 'env' && args.slice(0, args.length - wrapped.rest.length).some(setsGitConfig)) return refused('hooks-override')
      if (wrapped.moved) place.cwd = null
      if (name === 'xargs') fromInput = true
      rest = wrapped.rest
    } else if (DECLARATIONS.includes(name)) {
      return refused(args.some(setsGitConfig) ? 'hooks-override' : null)
    } else if (name === 'git') return refused(judgeGit(args))
    else if (name === 'rm') return refused(judgeRm(args, place, fromInput))
    else if (name === 'cd' || name === 'pushd') {
      place.cwd = folderAfterCd(args, place)
      return null
    } else if (name === 'popd') {
      place.cwd = null
      return null
    } else if (name === 'find') {
      const at = args.findIndex((word) => ['-exec', '-execdir', '-ok', '-okdir'].includes(word.text))
      if (at === -1) return null
      const end = args.findIndex((word, index) => index > at && (word.text === ';' || word.text === '+'))
      rest = args.slice(at + 1, end === -1 ? args.length : end)
      fromInput = true
    } else if (name === 'eval') return judgeText(args.map((word) => word.text).join(' '), { ...place }, depth + 1)
    else if (SHELLS.includes(name)) {
      const flag = args.findIndex((word) => /^-[A-Za-z]*c[A-Za-z]*$/.test(word.text))
      const script = flag === -1 ? undefined : args.slice(flag + 1).find((word) => !/^[-+]/.test(word.text))
      return script ? judgeText(script.text, { ...place }, depth + 1) : null
    } else return null
  }
}

/** The first refusal among the commands of a text, or null. */
function judgeText(text, place, depth) {
  if (depth > MAX_DEPTH) return null
  const outer = []
  for (const command of readCommands(text)) {
    if (command.scope === 'open') outer.push(place.cwd)
    else if (command.scope === 'close') place.cwd = outer.pop() ?? place.cwd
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
 * Judges the command of one Bash call. `place` is `{ cwd, roots, home }`: the folder the command starts in, the
 * session's worktrees (the first decides whether paths are read by Windows rules), and the home folder, each an
 * absolute path; what is not one is left out. Without a worktree there is no rule about `rm -rf`. Returns null to let the call go on, or `{ rule, reason }`: the reason is fixed text for the rule,
 * with a bounded excerpt of the refused command.
 */
export function judgeCommand(command, place = {}) {
  if (typeof command !== 'string') return null
  const absolute = (path) => (typeof path === 'string' && (posix.isAbsolute(path) || isWindowsPath(path)) ? path : null)
  const roots = (Array.isArray(place.roots) ? place.roots : []).filter((root) => absolute(root) !== null)
  const paths = roots.length > 0 && isWindowsPath(roots[0]) ? win32 : posix
  const refusal = judgeText(command, { cwd: absolute(place.cwd), roots, home: absolute(place.home), paths }, 0)
  if (!refusal) return null
  return { rule: refusal.rule, reason: `${PREFIX} (rule ${refusal.rule}), at "${excerptOf(refusal.words)}": ${REASONS[refusal.rule]}` }
}
