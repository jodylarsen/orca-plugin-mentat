// Reads the text of a shell command for the command guard (docs/agent-plugins.md, "The command guard"): the
// simple commands in it, their words, and how they are joined. Pure. It is no shell. What it does not model
// it does not pass over in silence: the result then says that the text was not read to its end (`unread`),
// and the rules refuse such a text when it names something they refuse.

/** How deep brackets and substitutions are followed. */
const MAX_NESTING = 200

const isBlank = (ch) => ch === ' ' || ch === '\t' || ch === '\r'
const isMeta = (ch) => ch === ';' || ch === '&' || ch === '|' || ch === '(' || ch === ')' || ch === '<' || ch === '>' || ch === '\n'
const isNameChar = (ch) => /[A-Za-z0-9_]/.test(ch)
const OPERATORS = ['&&', '||', ';;', '|&', ';', '&', '|']
/** The escapes of `$'...'` that stand for one character; with the numbered ones below they are all that is read. */
const ANSI_ESCAPES = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' }
const ANSI_ESCAPE = /\\(x[0-9A-Fa-f]{1,2}|u[0-9A-Fa-f]{1,4}|U[0-9A-Fa-f]{1,8}|[0-7]{1,3}|[\s\S])/g

/** The text of a `$'...'` string, and whether it holds an escape that is not read. */
function ansiText(body) {
  let unknown = false
  const text = body.replace(ANSI_ESCAPE, (escape, code) => {
    if (/^[xuU]/.test(code)) return String.fromCodePoint(Math.min(parseInt(code.slice(1), 16), 0x10ffff))
    if (/^[0-7]/.test(code)) return String.fromCharCode(parseInt(code, 8) & 0xff)
    unknown = unknown || !Object.hasOwn(ANSI_ESCAPES, code)
    return ANSI_ESCAPES[code] ?? escape
  })
  return { text, unknown }
}

/**
 * What a text runs, in the order it is written, as `{ commands, unread, opaque }`; `opaque` when a backtick
 * substitution holds a backslash, so that not even the names in the text can be relied on. A command is one of:
 * - `{ words, before, redirected }`: a simple command; `redirected` when it has a redirection. `before` is what joins it to the command in front of it in its
 *   list: `&&`, `||`, `;`, `|`, `|&`, `&`, a new line, or '' for the first. It stands where the command
 *   starts, so what its own words run (substitutions) comes after it.
 * - `{ scope: 'open', before }` and `{ scope: 'close' }` around what runs in a shell of its own: brackets
 *   (with `before` as for a command) and substitutions (without).
 * A word is `{ text, dynamic, tilde, brace, plain, globs }`: its text with the quoting taken off and every
 * expansion left as written; whether it holds an expansion; whether it starts with an unquoted `~` or holds
 * an unquoted `{`; how many characters of its start are unquoted (Infinity when nothing is quoted); and where
 * in the text an unquoted `*`, `?` or `[` stands.
 * `unread` is true when the text holds something this reader does not model: a quote, bracket, `${` or
 * here-document without its end, a bracket that closes nothing or closes the wrong thing (the patterns of
 * `case`), a bracket written onto a word (`!(x)`), an escape in `$'...'` it does not know (`\cX`), a
 * backslash inside backticks (a shell takes some of them off before it reads the text), or brackets deeper
 * than it follows.
 */
export function readCommands(source) {
  const state = { src: source, at: 0, out: [], heredocs: [], nesting: 0, closer: null, arithmetic: false, flags: { unread: false } }
  while (state.at < state.src.length) {
    readList(state)
    if (state.at < state.src.length) {
      state.flags.unread = true // a closing bracket nothing opened
      state.at++
    }
  }
  if (state.heredocs.length > 0) state.flags.unread = true
  return { commands: state.out, unread: state.flags.unread, opaque: state.flags.opaque === true }
}

/** Reads commands up to the end of the text or to what closes this list, which is left unread. */
function readList(state) {
  const { src } = state
  let command = null
  let before = ''
  let standing = false // whether a command or a bracket stands since the last join
  const begin = () => {
    if (command === null) {
      command = { words: [], before }
      state.out.push(command)
    }
    return command
  }
  const end = (join) => {
    standing = standing || command !== null
    command = null
    if (join !== null && (join !== '\n' || standing)) {
      before = join
      standing = false
    }
  }
  while (state.at < src.length) {
    const ch = src[state.at]
    if (ch === state.closer || (ch === ')' && state.closer !== null)) break
    if (isBlank(ch)) state.at++
    else if (ch === '\\' && src[state.at + 1] === '\n') state.at += 2
    else if (ch === '\n') {
      end('\n')
      state.at++
      skipHeredocs(state)
    } else if (ch === '#') {
      while (state.at < src.length && src[state.at] !== '\n') state.at++
    } else if (ch === '&' && src[state.at + 1] === '>') {
      begin().redirected = true
      readRedirect(state)
    } else if (ch === ';' || ch === '&' || ch === '|') {
      const join = OPERATORS.find((operator) => src.startsWith(operator, state.at))
      end(join)
      state.at += join.length
    } else if (ch === '(') {
      const atStart = command === null
      // A bracket written onto a word is a pattern (`!(x)`), but for an array (`a=(`) and a function (`f()`).
      const onWord = !atStart && state.at > 0 && !isBlank(src[state.at - 1]) && !isMeta(src[state.at - 1])
      if (onWord && src[state.at - 1] !== '=' && src[state.at + 1] !== ')') state.flags.unread = true
      end(null)
      state.at++
      // `((` where a command starts is arithmetic, or two brackets written together: read as both.
      readNested(state, ')', atStart && src[state.at] === '(' ? 'arithmetic' : 'inherit', atStart ? before : undefined)
      standing = true
    } else if (ch === ')') {
      return
    } else if (ch === '<' || ch === '>') {
      begin().redirected = true
      readRedirect(state)
    } else {
      const words = begin().words
      const word = readWord(state)
      const isDescriptor = /^[0-9]+$/.test(word.text) && word.plain === Infinity && (src[state.at] === '<' || src[state.at] === '>')
      if (!isDescriptor) words.push(word)
    }
  }
}

/**
 * Reads what runs in a shell of its own, up to and with its closing character. `mode` says what `<<` means
 * inside: 'arithmetic' a shift, 'command' a here-document, 'inherit' what it meant outside.
 */
function readNested(state, closer, mode, before) {
  if (state.nesting >= MAX_NESTING) {
    state.flags.unread = true
    return
  }
  const outer = { closer: state.closer, arithmetic: state.arithmetic }
  state.nesting++
  state.closer = closer
  state.arithmetic = mode === 'inherit' ? state.arithmetic : mode === 'arithmetic'
  state.out.push({ scope: 'open', before })
  readList(state)
  state.out.push({ scope: 'close' })
  state.nesting--
  state.closer = outer.closer
  state.arithmetic = outer.arithmetic
  if (state.src[state.at] === closer) state.at++
  else state.flags.unread = true
}

/** A redirection and its target, which is no word of the command; a here-document is noted for the line's end. */
function readRedirect(state) {
  const { src } = state
  const rest = src.slice(state.at, state.at + 3)
  if (rest.startsWith('<(') || rest.startsWith('>(')) {
    state.at += 2
    readNested(state, ')', state.arithmetic ? 'arithmetic' : 'command')
    return
  }
  if (rest.startsWith('<<') && state.arithmetic) {
    state.at += 2
    return
  }
  if (rest === '<<<') state.at += 3
  else if (rest.startsWith('<<')) {
    state.at += 2
    const stripTabs = src[state.at] === '-'
    if (stripTabs) state.at++
    while (isBlank(src[state.at])) state.at++
    const end = readWord(state)
    state.heredocs.push({ end: end.text, stripTabs, quoted: end.plain !== Infinity })
    return
  } else {
    const operator = /^(&>>|&>|>>|>&|>\||<&|<>|>|<)/.exec(rest)
    state.at += operator ? operator[0].length : 1
  }
  while (isBlank(src[state.at])) state.at++
  if (state.at < src.length && !isMeta(src[state.at])) readWord(state)
}

/**
 * Where the text of a here-document that starts at `from` ends, as `{ to, next }`: `to` is where its end
 * line starts (null when there is none) and `next` where reading goes on. A line that starts with the end
 * word and one of `closers`, the characters that close a substitution, ends it at that character.
 */
function heredocEnd(src, from, end, stripTabs, closers) {
  for (let at = from; at < src.length; ) {
    const stop = src.indexOf('\n', at)
    const whole = src.slice(at, stop === -1 ? src.length : stop)
    const line = stripTabs ? whole.replace(/^\t+/, '') : whole
    if (line === end) return { to: at, next: stop === -1 ? src.length : stop + 1 }
    if (closers.some((closer) => line.startsWith(end + closer))) return { to: at, next: at + (whole.length - line.length) + end.length }
    at = stop === -1 ? src.length : stop + 1
  }
  return { to: null, next: src.length }
}

/** Steps over the text of the here-documents the line just read announced, and reads what an unquoted one runs. */
function skipHeredocs(state) {
  const { src } = state
  for (const { end, stripTabs, quoted } of state.heredocs.splice(0)) {
    const from = state.at
    const { to, next } = heredocEnd(src, from, end, stripTabs, state.closer === null ? [] : [state.closer])
    state.at = next
    if (to === null) state.flags.unread = true
    if (!quoted) readSubstitutions(state, src.slice(from, to ?? src.length))
  }
}

/** Reads the commands that the substitutions of a here-document's text run. */
function readSubstitutions(state, text) {
  const inner = { src: text, at: 0, out: state.out, heredocs: [], nesting: state.nesting, closer: null, arithmetic: false, flags: state.flags }
  while (inner.at < text.length) {
    const ch = text[inner.at]
    if (ch === '\\') inner.at += 2
    else if (ch === '`' || (ch === '$' && (text[inner.at + 1] === '(' || text[inner.at + 1] === '{'))) readExpansion(inner, true)
    else inner.at++
  }
}

/** Reads one word. Expansions stay in its text as they were written, and what they run is read as commands. */
function readWord(state) {
  const { src } = state
  const word = { text: '', dynamic: false, tilde: false, brace: false, plain: Infinity, globs: [] }
  const start = state.at
  const endsSubstitution = (ch) => ch === '`' && state.closer === '`'
  const quoting = () => {
    word.plain = Math.min(word.plain, word.text.length)
  }
  const expansion = (inQuotes) => {
    const from = state.at
    word.dynamic = readExpansion(state, inQuotes) || word.dynamic
    word.text += src.slice(from, state.at)
  }
  while (state.at < src.length) {
    const ch = src[state.at]
    if (isBlank(ch) || isMeta(ch) || endsSubstitution(ch)) break
    if (ch === '\\') {
      quoting()
      if (src[state.at + 1] !== '\n') word.text += src[state.at + 1] ?? ''
      state.at += 2
    } else if (ch === "'") {
      const end = src.indexOf("'", state.at + 1)
      if (end === -1) state.flags.unread = true
      quoting()
      word.text += src.slice(state.at + 1, end === -1 ? src.length : end)
      state.at = end === -1 ? src.length : end + 1
    } else if (ch === '"') {
      quoting()
      state.at++
      while (state.at < src.length && src[state.at] !== '"') {
        const inner = src[state.at]
        if (endsSubstitution(inner)) break
        if (inner === '\\' && '$`"\\\n'.includes(src[state.at + 1] ?? ' ')) {
          if (src[state.at + 1] !== '\n') word.text += src[state.at + 1]
          state.at += 2
        } else if (inner === '$' || inner === '`') expansion(true)
        else {
          word.text += inner
          state.at++
        }
      }
      if (src[state.at] !== '"') {
        state.flags.unread = true
        return word
      }
      state.at++
    } else if (ch === '$' && src[state.at + 1] === "'") {
      const body = /^(?:[^'\\]|\\[\s\S])*/.exec(src.slice(state.at + 2))[0]
      const end = state.at + 2 + body.length
      const read = ansiText(body)
      if (src[end] !== "'" || read.unknown) state.flags.unread = true
      quoting()
      word.text += read.text
      state.at = end + 1
    } else if (ch === '$' || ch === '`') expansion(false)
    else {
      if (ch === '~' && state.at === start) word.tilde = true
      if (ch === '{') word.brace = true
      if (ch === '*' || ch === '?' || ch === '[') word.globs.push(word.text.length)
      word.text += ch
      state.at++
    }
  }
  return word
}

/**
 * Steps over one expansion at `$` or a backtick. True when it is one, false for a `$` that stands for itself.
 * `inQuotes` says that it stands in double quotes or a here-document, where `'` quotes nothing.
 */
function readExpansion(state, inQuotes) {
  const { src } = state
  if (src[state.at] === '`') {
    const from = state.at++
    readNested(state, '`', 'command')
    // A shell takes some backslashes off the text between backticks before it reads it: not modelled, and
    // what the text then names cannot be looked for either (`opaque`).
    if (src.slice(from, state.at).includes('\\')) state.flags.unread = state.flags.opaque = true
    return true
  }
  const next = src[state.at + 1] ?? ''
  if (next === '(') {
    state.at += 2
    // `$((` is arithmetic, or a substitution that starts with a bracket: read as both.
    readNested(state, ')', src[state.at] === '(' ? 'arithmetic' : 'command')
    return true
  }
  if (next === '{') {
    state.at += 2
    readParameter(state, inQuotes)
    return true
  }
  state.at++
  if (isNameChar(next)) {
    while (state.at < src.length && isNameChar(src[state.at])) state.at++
    return true
  }
  if (next !== '' && '?!#@*$-'.includes(next)) {
    state.at++
    return true
  }
  return false
}

/** Steps over the rest of `${ ... }` up to and with its `}`: its quotes and escapes, and what it runs. */
function readParameter(state, inQuotes) {
  const { src } = state
  while (state.at < src.length) {
    const ch = src[state.at]
    if (ch === '}') {
      state.at++
      return
    }
    if (ch === '\\') state.at += 2
    else if (ch === '`' && state.closer === '`') break
    else if (ch === '$' || ch === '`') readExpansion(state, inQuotes)
    else if (ch === '"') {
      state.at++
      while (state.at < src.length && src[state.at] !== '"') {
        if (src[state.at] === '\\') state.at += 2
        else if (src[state.at] === '$' || (src[state.at] === '`' && state.closer !== '`')) readExpansion(state, true)
        else state.at++
      }
      if (src[state.at] !== '"') break
      state.at++
    } else if (ch === "'") {
      // In double quotes shells differ on whether `'` quotes here: not modelled.
      const end = inQuotes ? -1 : src.indexOf("'", state.at + 1)
      if (end === -1) break
      state.at = end + 1
    } else state.at++
  }
  state.flags.unread = true
}

/**
 * The text without what cannot run or name anything: the contents of single-quoted strings and of
 * here-documents whose end word is quoted. For a text that was not read to its end, where the rules look
 * for the names they refuse. Never fails; a quote without its end takes the rest. It does not know whether a
 * here-document stands inside a substitution, where a bracket or backtick behind the end word ends it:
 * `inSubstitution` says which of the two to take, and the caller looks at both.
 */
export function outsideQuotedText(source, inSubstitution) {
  let out = ''
  let inDouble = false
  const ends = []
  for (let at = 0; at < source.length; at++) {
    const ch = source[at]
    const atWordStart = at === 0 || /[\s;&|(]/.test(source[at - 1])
    if (ch === '\\') {
      out += source.slice(at, at + 2)
      at++
    } else if (ch === '"') {
      inDouble = !inDouble
      out += ch
    } else if (ch === '$' && source[at + 1] === "'" && !inDouble) {
      // `$'...'` can spell a name with escapes: its text stays.
      const body = /^\$'(?:[^'\\]|\\[\s\S])*'?/.exec(source.slice(at))[0]
      out += body
      at += body.length - 1
    } else if (ch === "'" && !inDouble) {
      const end = source.indexOf("'", at + 1)
      at = end === -1 ? source.length : end
      out += ' '
    } else if (ch === '#' && !inDouble && atWordStart) {
      const stop = source.indexOf('\n', at)
      at = stop === -1 ? source.length : stop - 1
    } else if (ch === '\n' && ends.length > 0) {
      // The text of each here-document the line announced: left out when its end word is quoted, else kept
      // as it is. It ends as for the reader.
      let from = at + 1
      for (const { end, quoted, stripTabs } of ends.splice(0)) {
        const { next } = heredocEnd(source, from, end, stripTabs, inSubstitution ? [')', '`'] : [])
        if (!quoted) out += source.slice(from, next)
        from = next
      }
      out += '\n'
      at = from - 1
    } else {
      const heredoc = inDouble ? null : /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\([^\s;&|<>()]+)|([^\s;&|<>()'"\\]+))/.exec(source.slice(at, at + 200))
      if (heredoc && source[at + 2] !== '<') {
        ends.push({ end: heredoc[2] ?? heredoc[3] ?? heredoc[4] ?? heredoc[5], quoted: heredoc[5] === undefined, stripTabs: heredoc[1] === '-' })
        at += heredoc[0].length - 1
        out += ' '
      } else out += ch
    }
  }
  return out
}
