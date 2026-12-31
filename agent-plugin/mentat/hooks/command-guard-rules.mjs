// The rules of the command guard (docs/agent-plugins.md, "The command guard"): which commands of the Bash
// tool are refused inside an Orca session. Pure: it reads the command text and the folders it is given, no
// file, no process, no environment; what is on disk it asks the look-ups it is given. It is a guard against
// an agent's mistakes and shortcuts, not a sandbox: it knows nothing of aliases, functions, scripts or what
// a variable holds. The rules about git are in command-guard-git.mjs, the one about `rm -rf` in
// command-guard-rm.mjs, and the reading of the text in command-guard-shell.mjs.
import { posix, win32 } from 'node:path'
import { judgeGit } from './command-guard-git.mjs'
import { changeFolder, folderState, judgeRm, loseFolder, restoreFolder } from './command-guard-rm.mjs'
import { readCommands } from './command-guard-shell.mjs'

/** The most of a refused command that a refusal quotes. */
export const MAX_EXCERPT_CHARS = 60
/** How deep `bash -c "bash -c ..."` and `eval` are followed; deeper text counts as not read. */
const MAX_DEPTH = 8

const PREFIX = 'Refused by the Mentat command guard'
const REASONS = {
  'no-verify':
    '`--no-verify` (`-n` for commit and am) skips the hooks of the repository. Run the command without it and fix what the hook reports. If the hook itself is wrong, say so and ask the owner.',
  'hooks-override':
    "the command changes where git looks for its hooks, or passes git configuration through the environment (`-c core.hooksPath=`, `--config-env`, `git config core.hooksPath <folder>`, `GIT_CONFIG_*`), or sets an alias or an included file (`alias.*`, `include.*`, `includeIf.*`), which changes what git runs. Run git with the repository's own hooks and fix what they report. If a hook itself is wrong, say so and ask the owner.",
  'force-push':
    'a forced push (`--force`, `-f`, `--force-with-lease`, a `+refspec`) replaces what the remote branch holds. Push normally; when the remote branch has moved, fetch it and merge it into yours first. If the branch really has to be replaced, ask the owner.',
  'reset-hard':
    '`git reset --hard` throws away uncommitted work, which may not be yours. Commit what is there first (a WIP commit will do), undo single files with `git restore <path>`, or move the branch with `git reset --keep <commit>`, which stops when work would be lost. For anything else ask the owner.',
  stash:
    'the stash stack is shared by every worktree of the repository, so an untagged stash, `pop`, `drop`, `clear` and `apply` without a commit can take or lose the work of another session. Prefer a WIP commit. If you must stash: `git stash push -u -m "<unique-tag>"`, find your entry with `git stash list --format=\'%H %gs\'`, and restore it with `git stash apply <sha>`. Leave the entry on the stack and say in your answer that it is there.',
  'rm-outside':
    "`rm -rf` of a path that is not inside a worktree of this session's repository. A worktree folder itself, a folder or pattern that takes one with it, a repository of its own and anything in `.git` count as outside, and a session in no repository has no worktree. Remove only what is inside a worktree (a whole worktree with `git worktree remove`). If something else has to go, ask the owner.",
  'rm-unjudged':
    'the guard cannot be certain from the text what this `rm` removes. An rm command must be written in literal words: no variable, substitution or brace expansion in any of them, with or without `-rf`. For an `rm -rf` it is also uncertain when a path holds `~user`, a pattern before its last part or `..` behind a name; an option holds a pattern character; the paths come from `xargs` or `find`; or the folder it runs in is not certain (a `cd` that is not a plain one joined to the `rm` by `&&` alone, a loop, `source`). Put the value into the command yourself and run it as a command of its own with a literal path inside the worktree: an absolute one, or `cd <folder> && rm -rf <name>`.',
  'not-read':
    'write git and rm commands in literal words: no variable, substitution or brace expansion in them, except the message after -m or -F; put a value into the command yourself. This command is not read for one of these reasons: a word of a git command is built when the command runs (a commit, merge or tag may have a built message as the word of its own after `-m`, `--message`, `-F` or `--file`, or behind `--message=` or `--file=`), or its subcommand or an option holds a pattern character; it uses `coproc`, which nobody needs in an agent\'s command and the guard does not read; the guard could not read the text as a shell does (`case`, a backslash between backticks, a program name that is built or holds a pattern, a quote or bracket without its end) and the text mentions git or rm at all; or a shell builds words in it (`$`, a backtick, `{`) and somewhere in its text, quoted text, comments and here-documents included, it names something a rule refuses (`rm` with recursive and force, a forced push, `--hard`, `--no-verify`, `stash`, `hooksPath`, `GIT_CONFIG`). Run the git or rm command as a plain command of its own with literal words; put text that only mentions such a name (a commit message, a note) into a file with the Write tool and pass the file (`git commit -F <file>`); for a stash use a literal tag (`git stash push -u -m wip-1234`) and the commit of the entry written out (`git stash apply <sha>`).'
}

/**
 * Stands where the text has a backslash and a new line. A shell takes the two out, but in a comment they
 * stay and the new line ends the comment. Which of the two a place is, only a shell knows: every textual
 * check takes the mark both for nothing inside a name and for the end of the name in front of it.
 */
const JOIN = '\uE000'
const withJoins = (text) => text.replace(/\\\n/g, JOIN)
/** A name as a pattern in which a line may be joined between any two characters. */
const spelled = (name) => [...name].map((ch) => ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(`${JOIN}*`)

/**
 * A text without what a shell takes off: backslashes and quotes, and a `$` that opens a quote (left behind
 * it would stand in front of an option). A backslash and new line becomes the mark.
 */
const bare = (source) => withJoins(source).replace(/\\/g, '').replace(new RegExp(`\\$(?=${JOIN}*['"])`, 'g'), '').replace(/['"]/g, '')

/**
 * A character with which a shell builds words when it runs (`$`, a backtick, `{`). A text with one that was
 * read to its end is searched for the names the rules refuse, as a second net behind the rules.
 */
const BUILDS_WORDS = /[$`{]/

/** A text as the searches look at it: without what a shell takes off, and a backtick as the mark, which ends the name in front of it as well. */
const searched = (source) => bare(source).replace(/`/g, JOIN)
/** The endings a program may have on Windows, in which a line may be joined as in the name (a join in front of one ends the name anyway). */
const WINDOWS_ENDING = `(${['.exe', '.cmd', '.bat', '.com'].map(spelled).join('|')})?`
/** Whether a searched text has the name as a word, in any case of letters; a wrong match only refuses. */
const hasWord = (text, name, ending = '') => new RegExp(`(^|[^\\w.-])${spelled(name)}${ending}($|[^\\w.-])`, 'i').test(text)
/** Whether a text mentions git, one of its own programs (`git-push`) or rm as a word at all. */
function mentionsGitOrRm(source) {
  const text = searched(source)
  return hasWord(text, 'git', `(${WINDOWS_ENDING}|${JOIN}*-.*)`) || hasWord(text, 'rm', WINDOWS_ENDING)
}

/**
 * Whether a text names something a rule refuses, anywhere in it: quoted text, comments and here-documents
 * are looked at too, and quotes and backslashes are taken out first, so that nothing a shell would take
 * off can split a name. It skips nothing, and so cannot be led past a name. Coarse on purpose.
 */
function namesRefused(source, anyProgram = false) {
  const text = searched(source)
  const has = (name, flags = '') => new RegExp(spelled(name), flags).test(text)
  // An option or a `+` counts after anything that is not part of a word (`)-f`, `{-f`) and after a variable
  // (`$X-f`), which may be empty; not inside a word (`clean-ff`).
  const AFTER = `(^|[^\\w-]|\\$[\\w${JOIN}]*)`
  // A group of short options may hold digits (`-4f`, `-3n`).
  const option = (letters) => new RegExp(`${AFTER}-[A-Za-z0-9${JOIN}]*[${letters}]`).test(text)
  const word = (name, ending = '') => hasWord(text, name, ending)
  // `anyProgram`: a program name holds a pattern or an expansion and may be `rm`. `--r` is enough for `--recursive`.
  if ((anyProgram || word('rm', WINDOWS_ENDING)) && (option('rR') || has('--r')) && (option('f') || has('--f'))) return true
  if (word('push') && (option('f') || has('--for') || new RegExp(`${AFTER}\\+[^\\s]`).test(text))) return true
  if ((word('commit') || word('am')) && option('n')) return true
  return has('--ha') || has('--no-veri') || has('GIT_CONFIG') || has('hookspath', 'i') || word('stash')
}

const SHELLS = ['bash', 'sh', 'zsh', 'dash', 'ksh']
/** The words that open and close a compound command; a `cd` inside one may run more than once, or not at all. */
const COMPOUND_OPEN = ['if', 'while', 'until', 'for', 'select', 'case', '{']
const COMPOUND_CLOSE = ['fi', 'done', 'esac', '}']
/** The words in front of a command that are not its name. */
const RESERVED = ['{', '!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until']
const DECLARATIONS = ['export', 'declare', 'typeset', 'local', 'readonly']
/** Programs that run the command that follows their own options: the short options of each that take a value. */
const WRAPPERS = { sudo: 'ughpCDRTUrt', doas: 'uC', env: 'uCS', command: '', builtin: '', exec: 'a', time: '', nohup: '', setsid: '', nice: 'n', ionice: 'cnp', stdbuf: 'ioe', timeout: 'sk', xargs: 'InPLsaEd' }
/** The wrappers that run the command in the shell itself, so that its `cd` moves the shell. */
const IN_SHELL = ['command', 'builtin', 'time', 'exec']
/** The long options of the wrappers that take the next word as their value. */
const WRAPPER_VALUE_LONG = ['--user', '--group', '--unset', '--signal', '--kill-after', '--adjustment', '--chdir']
/** Options of a wrapper that start the command in another folder, which the guard does not follow. */
const MOVES_FOLDER = { sudo: ['D', '--chdir'], env: ['C', '--chdir'] }
/** What `find` runs, and whether in its own folder (`-exec`) or beside each match (`-execdir`). */
const FIND_RUNS = { '-exec': false, '-ok': false, '-execdir': true, '-okdir': true }
/** The joins after which a `cd` is not sure to run with what precedes it, or runs in a shell of its own. */
const UNSURE_JOINS = ['||', '|', '|&', '&']
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/
const isGitConfigName = (name) => name === 'GIT_CONFIG' || name.startsWith('GIT_CONFIG_')
/** The variable a word of a shell assigns to, or '' when the word is no assignment: its name and `=` must be unquoted. */
function assignedName(word) {
  const match = ASSIGNMENT.exec(word.text)
  return match && match[0].length <= word.plain ? match[1] : ''
}
/** The variable an argument of `env` or `export` names, quoted or not, or ''. */
const namedVariable = (word) => /^([A-Za-z_][A-Za-z0-9_]*)(\+?=|$)/.exec(word.text)?.[1] ?? ''

/** Whether a shell builds the word when it runs: from an expansion, braces or a pattern. */
const isBuilt = (word) => word.dynamic || word.brace || word.globs.length > 0
/** Whether a word assigns to a variable whose name is built when the command runs: it may be one of git's. */
const hasBuiltName = (word) => word !== undefined && (word.dynamic || word.brace) && word.text.includes('=') && /[$`{]/.test(word.text.split('=')[0])

/** Takes note of a variable the command sets that changes what a path or a `cd` means. */
function noteVariable(name, place) {
  if (name === 'HOME') place.homeChanged = true
  if (name === 'GLOBIGNORE') place.patternsUnknown = true
  if (name === 'CDPATH') {
    place.moves++
    loseFolder(place)
  }
}

/** The name a command word runs: the last part of its path, in small letters and without a Windows ending. A wrong match only refuses. */
const programOf = (word) => (word.dynamic ? '' : word.text.split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat|com)$/, ''))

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

/** The commands `find` is told to run: the words between each `-exec` and its `;` or `+`, and whether beside each match. */
function commandsOfFind(words) {
  const commands = []
  for (let index = 0; index < words.length; index++) {
    if (!Object.hasOwn(FIND_RUNS, words[index].text)) continue
    const end = words.findIndex((word, at) => at > index && (word.text === ';' || word.text === '+'))
    commands.push({ words: words.slice(index + 1, end === -1 ? words.length : end), besideMatch: FIND_RUNS[words[index].text] })
    index = end === -1 ? words.length : end
  }
  return commands
}

/** A place for a program or a shell of its own: what it does to its folder does not reach the shell. */
const placeOfChild = (place, more = {}) => ({ ...place, moves: 0, compound: 0, loopRemoval: null, before: '', top: false, ...more })

/**
 * The rule one simple command breaks, or null. `shell` is the place of the shell that runs it, which a `cd`
 * changes. `fromInput` says that the command gets more arguments than its words name.
 */
function judgeSimple(words, shell, depth, fromInput = false) {
  let place = shell
  let rest = words
  let negated = false
  for (;;) {
    while (rest.length > 0 && assignedName(rest[0]) !== '') {
      if (isGitConfigName(assignedName(rest[0]))) return { rule: 'hooks-override', words: rest }
      noteVariable(assignedName(rest[0]), place)
      rest = rest.slice(1)
    }
    if (rest.length === 0) return null
    // A program name with a pattern, braces or an expansion may be any program: the search of the whole text
    // judges the command. With another word that is built as well there is nothing left to search for.
    if (isBuilt(rest[0]) && !['[', '[['].includes(rest[0].text)) {
      place.ledger.anyProgram = true
      if (rest.slice(1).some(isBuilt)) return { rule: 'not-read', words: rest }
    }
    const name = programOf(rest[0])
    const args = rest.slice(1)
    // The syntax of `case` is not read: what stands behind its patterns may be read as something else.
    if (rest[0].text === 'case') place.ledger.caseWord = true
    const refused = (rule) => (rule ? { rule, words: rest } : null)
    if (rest[0].plain === Infinity && COMPOUND_OPEN.includes(name)) place.compound++
    if (rest[0].plain === Infinity && COMPOUND_CLOSE.includes(name)) {
      place.compound = Math.max(0, place.compound - 1)
      if (place.compound === 0) place.loopRemoval = null
      rest = args
    } else if (RESERVED.includes(name)) {
      negated = negated || name === '!'
      rest = args
    } else if (name === 'function' && rest[0].plain === Infinity) {
      // `function f { ...`: what follows the name is the body.
      const body = args.findIndex((word) => word.text === '{')
      if (body === -1) return null
      rest = args.slice(body)
    } else if (Object.hasOwn(WRAPPERS, name)) {
      if (name === 'command' && /^-[vV]+$/.test(args[0]?.text ?? '')) return null
      const wrapped = afterWrapper(name, args)
      const variables = name === 'env' ? wrapped.own.map(namedVariable) : []
      if (variables.some(isGitConfigName) || (name === 'env' && hasBuiltName(wrapped.rest[0]))) return refused('hooks-override')
      // What a program starts cannot move the shell, and what it starts elsewhere runs in a folder not followed.
      if (!IN_SHELL.includes(name)) place = placeOfChild(place, wrapped.moved ? { cwd: null, lost: true } : {})
      for (const variable of variables) noteVariable(variable, place)
      fromInput = fromInput || name === 'xargs'
      rest = wrapped.rest
    } else if (DECLARATIONS.includes(name)) {
      for (const variable of args.map(namedVariable)) noteVariable(variable, place)
      return refused(args.some((word) => isGitConfigName(namedVariable(word)) || hasBuiltName(word)) ? 'hooks-override' : null)
    } else if (name === 'git') return refused(judgeGit(args))
    // One of git's own programs (`git-push`) is git with that subcommand.
    else if (name.startsWith('git-')) return refused(judgeGit([{ ...rest[0], text: name.slice('git-'.length) }, ...args]))
    else if (name === 'rm') {
      const found = judgeRm(args, place, fromInput)
      if (found.rule === null && found.relative) {
        // After a `cd` a relative removal is taken only as a command of the first shell itself.
        if (place.ledger.cds > 0 && !(place.top && place.compound === 0)) return refused('rm-unjudged')
        place.ledger.relative ??= rest
      }
      // In a loop a later `cd` moves the next turn of this removal: remembered until the loop is over.
      if (found.rule === null && found.relative && place.compound > 0) place.loopRemoval = { rule: 'rm-unjudged', words: rest }
      return refused(found.rule)
    } else if (['cd', 'chdir', 'pushd', 'popd'].includes(name)) {
      const earlier = place.compound > 0 ? place.loopRemoval : null
      // A `cd` with a substitution or a redirection runs that before it moves: not followed.
      // Only `cd` as it is written is the shell's own: another casing may be a program, which moves nothing.
      const plain = rest[0].text === 'cd' && !negated && place.compound === 0 && !place.redirected && !words.some((word) => word.dynamic)
      if (plain && place.top && place.ledger.leading && (place.before === '' || place.before === '&&')) place.ledger.cds++
      else place.ledger.moves++
      changeFolder(name, args, place, plain && !UNSURE_JOINS.includes(place.before))
      return earlier
    } else if (name === 'coproc') return refused('not-read') // what follows it, after an optional name, is not read
    else if (['source', '.', 'trap', 'alias'].includes(name)) {
      // What a file runs is not in the text, nor when a trap or an alias runs: each may change folder.
      place.moves++
      loseFolder(place)
      return null
    } else if (name === 'shopt' || name === 'setopt') {
      place.patternsUnknown = true
      return null
    } else if (name === 'find') {
      for (const command of commandsOfFind(args)) {
        const refusal = judgeSimple(command.words, placeOfChild(place, command.besideMatch ? { cwd: null, lost: true } : {}), depth, true)
        if (refusal) return refusal
      }
      return null
    } else if (name === 'eval') {
      // eval runs its text in the shell itself: a `cd` in it stays, and text that cannot be read may hold one.
      const text = args.slice(['-', '--'].includes(args[0]?.text) ? 1 : 0)
      const refusal = judgeText(text.map((word) => word.text).join(' '), place, depth + 1, place.before)
      if (args.some((word) => word.dynamic)) {
        place.moves++
        loseFolder(place)
      }
      return refusal
    } else if (SHELLS.includes(name)) {
      // Which word after `-c` is the script depends on the options between: every one is judged as a script.
      const flag = args.findIndex((word) => /^-[A-Za-z]*c[A-Za-z]*$/.test(word.text))
      for (const script of flag === -1 ? [] : args.slice(flag + 1)) {
        const refusal = judgeText(script.text, placeOfChild(place), depth + 1)
        if (refusal) return refusal
      }
      return null
    } else return null
  }
}

/**
 * The first refusal among the commands of a text, or null. Leaves the shell's folder after them in `place`.
 * `firstJoin` is what joins the text's first command to what ran before it (for `eval`).
 */
function judgeText(text, place, depth, firstJoin = '') {
  const unread = { rule: 'not-read', words: [{ text }] }
  if (depth > MAX_DEPTH) return namesRefused(text) || mentionsGitOrRm(text) ? unread : null
  const read = readCommands(text)
  // Shells differ on where a `$'...'` with `\c` before its quote ends: a refusal of the other reading stands too.
  const other = read.twoWays ? { ...place, ledger: { ...place.ledger } } : null
  return judgeReading(text, read, place, depth, firstJoin) ?? (other && judgeReading(text, readCommands(text, true), other, depth, firstJoin))
}

/** The first refusal in one reading of a text, or null. */
function judgeReading(text, read, place, depth, firstJoin) {
  const unread = { rule: 'not-read', words: [{ text }] }
  const outer = []
  for (const command of read.commands) {
    if (command.scope === 'close') {
      restoreFolder(place, outer.pop())
      continue
    }
    const join = command.before === '' ? firstJoin : command.before
    // Only `&&` is sure to run what follows a `cd` in the folder it names.
    if (join !== undefined && join !== '' && join !== '&&' && place.moves > 0) loseFolder(place)
    // Only plain `cd`s in front of everything else, in the first shell itself, are followed (`ledger.leading`).
    const cds = place.ledger.cds
    if (command.scope === 'open') outer.push(folderState(place))
    else {
      Object.assign(place, { before: join ?? '', top: depth === 0 && outer.length === 0, redirected: command.redirected === true })
      const refusal = judgeSimple(command.words, place, depth)
      if (refusal) return refusal
    }
    if (place.ledger.cds === cds) place.ledger.leading = false
  }
  // A text that was not read as a shell reads it is refused when it mentions git or rm at all; one that was,
  // and in which a shell builds words, when it names something a rule refuses.
  const isRead = !read.unread && !place.ledger.anyProgram && !place.ledger.caseWord
  if (isRead) return BUILDS_WORDS.test(text) && namesRefused(text) ? unread : null
  return namesRefused(text, place.ledger.anyProgram) || mentionsGitOrRm(text) ? unread : null
}

/** At most `MAX_EXCERPT_CHARS` printable characters of the command that was refused. */
function excerptOf(words) {
  const text = words.map((word) => word.text).join(' ').replace(/[^\x20-\x7e]+/g, ' ').replace(/["`]/g, "'")
  return text.length > MAX_EXCERPT_CHARS ? `${text.slice(0, MAX_EXCERPT_CHARS - 3)}...` : text
}

const refusalOf = (rule, words) => ({ rule, reason: `${PREFIX} (rule ${rule}), at "${excerptOf(words)}": ${REASONS[rule]}` })

/**
 * The refusal for a command that was not judged at all (a fault in the guard), when it names something a
 * rule refuses; else null. Reads nothing but the text.
 */
export function judgeUnread(command) {
  return typeof command === 'string' && namesRefused(command) ? refusalOf('not-read', [{ text: command }]) : null
}

/**
 * Judges the command of one Bash call. `place` is `{ cwd, roots, home, worktrees, worktreeAt, nestedIn }`:
 * the folder the command starts in, the session's worktrees and the home folder, each an absolute path
 * (what is not one is left out); every worktree of the session's repository that is known, none of which
 * may be removed; and two look-ups: `worktreeAt(path)` names the worktree of that repository whose `.git`
 * entry is the nearest at or above an absolute path, or null, and `nestedIn(folder)` lists the names in a
 * folder that are repositories or worktrees themselves, or null when it cannot. With `roots` there is a
 * rule about `rm -rf`: without `worktreeAt` a path is compared with `roots`, and with an empty list every
 * such removal is refused. Without `roots` there is no such rule. Returns null to let the call go on, or
 * `{ rule, reason }`: the reason is fixed text for the rule, with a bounded excerpt of the refused command.
 */
export function judgeCommand(command, place = {}) {
  if (typeof command !== 'string') return null
  const absolute = (path) => (typeof path === 'string' && (posix.isAbsolute(path) || isWindowsPath(path)) ? path : null)
  const roots = Array.isArray(place.roots) ? place.roots.filter((root) => absolute(root) !== null) : null
  const worktrees = (Array.isArray(place.worktrees) ? place.worktrees : []).filter((root) => absolute(root) !== null)
  const cwd = absolute(place.cwd)
  const lookUp = (name) => (typeof place[name] === 'function' ? place[name] : undefined)
  const gitFolder = absolute(place.gitFolder)
  const lookUps = { gitFolder, worktreeAt: lookUp('worktreeAt'), nestedIn: lookUp('nestedIn'), realOf: lookUp('realOf') }
  // What the whole command does to the shell's folder: the plain `cd`s in front, every other change, and the
  // first removal by a relative path. Such a removal is taken only when there is no other change anywhere.
  const ledger = { leading: true, cds: 0, moves: 0, relative: null, anyProgram: false, caseWord: false }
  const shell = { cwd, lost: false, cwdFromCd: false, moves: 0, compound: 0, loopRemoval: null, before: '', homeChanged: false, patternsUnknown: false }
  const paths = isWindowsPath(roots?.[0] ?? cwd ?? '') ? win32 : posix
  const read = judgeText(command, { ...shell, ...lookUps, ledger, roots, worktrees, home: absolute(place.home), paths }, 0)
  const refusal = read ?? (ledger.relative !== null && ledger.moves > 0 ? { rule: 'rm-unjudged', words: ledger.relative } : null)
  return refusal ? refusalOf(refusal.rule, refusal.words) : null
}

const isWindowsPath = (path) => /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\')
