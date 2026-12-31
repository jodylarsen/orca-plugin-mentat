// The command guard's rules about git (docs/agent-plugins.md, "The command guard"), and how the options of
// a command are read. Pure.

/**
 * Whether a shell builds the word when it runs: it holds a variable, a substitution or a brace expansion.
 * (`{}` and `HEAD@{1}..HEAD` are no expansion: the reader takes only a pair with a comma or `..` inside.)
 */
export const isBuiltWord = (word) => word.dynamic === true || word.brace === true

/** Whether `name` is `full` or an abbreviation of it of at least `least` characters, as git and GNU tools take them. */
export const isAbbreviation = (name, full, least) => name.length >= least && full.startsWith(name)

/**
 * The options and operands of a command's words. `shape.short` are the short options that take a value,
 * `shape.long` the long ones and `shape.attached` the short ones whose value, if any, is written onto them
 * (`-uno`): a value is neither an option nor an operand, so that the text of a message is never read as one.
 * `values` has, in the order written, `[option, value, word]` for each option that takes one, by its letter
 * or its long name as written; the value is undefined when it is missing, and `word` is the word the value
 * was written in (the value itself when it is a word of its own). Everything after `--` is an operand.
 */
export function readOptions(words, shape = {}) {
  const { short = '', long = [], attached = '' } = shape
  const found = { short: new Set(), long: [], operands: [], values: [] }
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
      if (text.includes('=')) found.values.push([name, { ...word, text: text.slice(name.length + 1) }, word])
      else if (long.some((full) => isAbbreviation(name, `--${full}`, Math.min(full.length + 2, 5)))) found.values.push([name, words[++index], words[index]])
    } else if (text.startsWith('-') && text.length > 1) {
      for (let at = 1; at < text.length; at++) {
        const letter = text[at]
        found.short.add(letter)
        if (attached.includes(letter)) break
        if (!short.includes(letter)) continue
        found.values.push(at < text.length - 1 ? [letter, { ...word, text: text.slice(at + 1) }, word] : [letter, words[++index], words[index]])
        break
      }
    } else found.operands.push(word)
  }
  return found
}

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
/** The sections whose settings change what git runs: an alias, and a file of further settings. */
const RUNS_OTHER = ['alias.', 'include.', 'includeif.']

/** The commands that take a message, and the options of each that take a value. */
const MESSAGE_COMMANDS = {
  commit: NO_VERIFY_COMMANDS.commit,
  merge: NO_VERIFY_COMMANDS.merge,
  tag: { short: 'mFu', long: ['message', 'file', 'local-user', 'cleanup', 'sort', 'format', 'contains', 'no-contains', 'merged', 'no-merged', 'points-at'] }
}
const MESSAGE_OPTIONS = ['-m', '--message', '-F', '--file']
const MESSAGE_LONG = ['--message', '--file']

/** Whether a setting is that of the hooks folder, an alias or an included file, or one whose name holds a pattern. */
function overridesHooks(setting) {
  if (!setting) return false
  const name = setting.text.split('=')[0].toLowerCase()
  // A name with a pattern in it may become that of the hooks folder when a file has the name.
  return name === HOOKS_SETTING || RUNS_OTHER.some((section) => name.startsWith(section)) || (setting.globs ?? []).some((at) => at >= 0 && at < name.length)
}

/**
 * The words of a git command that may be built when it runs: the message or message file of a command that
 * takes one, written as the word of its own after `-m`, `--message`, `-F` or `--file`, or behind `=` of
 * `--message=` and `--file=`. Which word is that value is asked of `readOptions`, so that `-m -m "$X"` has
 * one and a word behind `--` none. A word a shell may make several words of is no message: the further ones
 * would be options (`-m $X`, `-m "$@"`, `-m {x,-}n`).
 */
function messagesOf(command, rest) {
  if (!Object.hasOwn(MESSAGE_COMMANDS, command)) return () => false
  const values = readOptions(rest, MESSAGE_COMMANDS[command]).values
  const isValue = (word, at) => values.some(([name, value, written]) => written === word && (value === word ? MESSAGE_OPTIONS.includes(rest[at - 1]?.text) : MESSAGE_LONG.includes(name)))
  return (word, at) => word.splits !== true && isValue(word, at)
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

/** `git stash`: only a tagged push, a look at the stack and an apply of a named commit go on. */
function judgeStash(words) {
  const action = words[0]
  if (action && STASH_HARMLESS.includes(action.text)) return null
  if (action?.text === 'apply') {
    const entry = readOptions(words.slice(1)).operands[0]
    return entry !== undefined && /^[0-9a-f]{7,40}$/i.test(entry.text) && !/^[0-9]+$/.test(entry.text) ? null : 'stash'
  }
  if (action?.text === 'push') {
    const options = readOptions(words.slice(1), STASH_PUSH)
    // Git takes the last message, which must not be empty.
    const tag = options.values.filter(([name]) => name === 'm' || isAbbreviation(name, '--message', 5)).at(-1)?.[1]
    return tag !== undefined && tag.text.trim() !== '' ? null : 'stash'
  }
  return 'stash'
}

/**
 * The rule a call of git breaks, or null. `words` are those after `git`. A git command is written in literal
 * words: one that is built when the command runs is not read, wherever it stands, but for a message.
 */
export function judgeGit(words) {
  let index = 0
  for (; index < words.length && words[index].text.startsWith('-'); index++) {
    const text = words[index].text
    if ((text === '-c' || text === '--config-env') && overridesHooks(words[index + 1])) return 'hooks-override'
    if (text.startsWith('--config-env=') && overridesHooks({ ...words[index], text: text.slice('--config-env='.length), globs: (words[index].globs ?? []).map((at) => at - '--config-env='.length) })) return 'hooks-override'
    if (GIT_VALUE_OPTIONS.includes(text)) index++
  }
  const command = words[index]?.text
  const rest = words.slice(index + 1)
  const isMessage = messagesOf(command, rest)
  if (words.some((word, at) => isBuiltWord(word) && !(at > index && isMessage(word, at - index - 1)))) return 'not-read'
  if (command === undefined) return null
  // A pattern in the subcommand or in an option may become another one when a file has the name: not read.
  if (words.some((word, at) => (at === index || /^[-+]/.test(word.text)) && (word.globs ?? []).length > 0)) return 'not-read'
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
