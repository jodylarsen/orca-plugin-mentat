// The command guard's rules about git (docs/agent-plugins.md, "The command guard"), and how the options of
// a command are read. Pure.

/** Whether `name` is `full` or an abbreviation of it of at least `least` characters, as git and GNU tools take them. */
export const isAbbreviation = (name, full, least) => name.length >= least && full.startsWith(name)

/**
 * The options and operands of a command's words. `shape.short` are the short options that take a value,
 * `shape.long` the long ones and `shape.attached` the short ones whose value, if any, is written onto them
 * (`-uno`): a value is neither an option nor an operand, so that the text of a message is never read as one.
 * `values` has, in the order written, `[option, value]` for each option that takes one, by its letter or its
 * long name as written; the value is undefined when it is missing. Everything after `--` is an operand.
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
      if (text.includes('=')) found.values.push([name, { ...word, text: text.slice(name.length + 1) }])
      else if (long.some((full) => isAbbreviation(name, `--${full}`, Math.min(full.length + 2, 5)))) found.values.push([name, words[++index]])
    } else if (text.startsWith('-') && text.length > 1) {
      for (let at = 1; at < text.length; at++) {
        const letter = text[at]
        found.short.add(letter)
        if (attached.includes(letter)) break
        if (!short.includes(letter)) continue
        found.values.push([letter, at < text.length - 1 ? { ...word, text: text.slice(at + 1) } : words[++index]])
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

/** Whether a `-c` or `--config-env` setting is one of the hooks folder, or one whose name cannot be read. */
function overridesHooks(setting) {
  if (!setting) return false
  const name = setting.text.split('=')[0]
  // A name with a pattern or an expansion in it may become that of the hooks folder.
  const isBuilt = ((setting.dynamic || setting.brace) && /[$`{]/.test(name)) || (setting.globs ?? []).some((at) => at >= 0 && at < name.length)
  return name.toLowerCase() === HOOKS_SETTING || isBuilt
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
  if (action && STASH_HARMLESS.includes(action.text) && !action.dynamic) return null
  if (action?.text === 'apply' && !action.dynamic) {
    const entry = readOptions(words.slice(1)).operands[0]
    const isCommit = entry !== undefined && (entry.dynamic || (/^[0-9a-f]{7,40}$/i.test(entry.text) && !/^[0-9]+$/.test(entry.text)))
    return isCommit ? null : 'stash'
  }
  if (action?.text === 'push' && !action.dynamic) {
    const options = readOptions(words.slice(1), STASH_PUSH)
    // Git takes the last message. A tag that is a variable is taken to hold one; one written out must not be empty.
    const tag = options.values.filter(([name]) => name === 'm' || isAbbreviation(name, '--message', 5)).at(-1)?.[1]
    return tag !== undefined && (tag.dynamic || tag.text.trim() !== '') ? null : 'stash'
  }
  return 'stash'
}

/** The rule a call of git breaks, or null. `words` are those after `git`. */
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
  if (command === undefined) return null
  // A pattern in the subcommand or in an option may become another one when a file has the name, and so
  // may an expansion in its name (the part before `=`): not read.
  const isBuilt = (word) => (word.globs ?? []).length > 0 || ((word.dynamic || word.brace) && /[$`{]/.test(word.text.split('=')[0]))
  if (words.some((word, at) => (at === index || /^[-+]/.test(word.text)) && isBuilt(word))) return 'not-read'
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
