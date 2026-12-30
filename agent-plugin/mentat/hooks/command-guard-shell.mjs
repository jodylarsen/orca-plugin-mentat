// Reads the text of a shell command for the command guard (docs/agent-plugins.md, "The command guard"): the
// simple commands in it, their words, and how they are joined. Pure. It reads the ordinary cases the way a
// shell would and never fails; it is no shell, and what it cannot read it reads as words.

/** How deep brackets and substitutions are followed; deeper text is read as words. */
const MAX_NESTING = 200

const isBlank = (ch) => ch === ' ' || ch === '\t' || ch === '\r'
const isMeta = (ch) => ch === ';' || ch === '&' || ch === '|' || ch === '(' || ch === ')' || ch === '<' || ch === '>' || ch === '\n'
const isNameChar = (ch) => /[A-Za-z0-9_]/.test(ch)
const OPERATORS = ['&&', '||', ';;', '|&', ';', '&', '|']

/**
 * What a text runs, in the order it is written:
 * - `{ words, before }`: a simple command. `before` is what joins it to the command in front of it in its
 *   list: `&&`, `||`, `;`, `|`, `&`, a new line, or '' for the first. It stands where the command starts,
 *   so what its own words run (substitutions) comes after it.
 * - `{ scope: 'open', before }` and `{ scope: 'close' }` around what runs in a shell of its own: brackets
 *   (with `before` as for a command) and substitutions (without).
 * A word is `{ text, dynamic, tilde, brace, plain }`: its text with the quoting taken off and every expansion
 * left as written, whether it holds an expansion, whether it starts with an unquoted `~` or holds an unquoted
 * `{`, and how many characters of its start are unquoted (Infinity when nothing is quoted).
 */
export function readCommands(source) {
  const state = { src: source, at: 0, out: [], heredocs: [], nesting: 0, closer: null, arithmetic: false }
  while (state.at < state.src.length) {
    readList(state)
    if (state.at < state.src.length) state.at++ // a closing bracket nothing opened
  }
  return state.out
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
      begin()
      readRedirect(state)
    } else if (ch === ';' || ch === '&' || ch === '|') {
      const join = OPERATORS.find((operator) => src.startsWith(operator, state.at))
      end(join)
      state.at += join.length
    } else if (ch === '(') {
      const atStart = command === null
      end(null)
      state.at++
      // `((` where a command starts is arithmetic, or two brackets written together: read as both.
      readNested(state, ')', atStart && src[state.at] === '(' ? 'arithmetic' : 'inherit', atStart ? before : undefined)
      standing = true
    } else if (ch === ')') {
      return
    } else if (ch === '<' || ch === '>') {
      begin()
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
  if (state.nesting >= MAX_NESTING) return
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

/** Steps over the text of the here-documents the line just read announced, and reads what an unquoted one runs. */
function skipHeredocs(state) {
  const { src } = state
  for (const { end, stripTabs, quoted } of state.heredocs.splice(0)) {
    const from = state.at
    let to = src.length
    while (state.at < src.length) {
      const lineStart = state.at
      const stop = src.indexOf('\n', state.at)
      const line = src.slice(state.at, stop === -1 ? src.length : stop)
      state.at = stop === -1 ? src.length : stop + 1
      if ((stripTabs ? line.replace(/^\t+/, '') : line) !== end) continue
      to = lineStart
      break
    }
    if (!quoted) readSubstitutions(state, src.slice(from, to))
  }
}

/** Reads the commands that the substitutions of a here-document's text run. */
function readSubstitutions(state, text) {
  const inner = { src: text, at: 0, out: state.out, heredocs: [], nesting: state.nesting, closer: null, arithmetic: false }
  while (inner.at < text.length) {
    const ch = text[inner.at]
    if (ch === '\\') inner.at += 2
    else if (ch === '`' || (ch === '$' && text[inner.at + 1] === '(')) readExpansion(inner)
    else inner.at++
  }
}

/** Reads one word. Expansions stay in its text as they were written, and what they run is read as commands. */
function readWord(state) {
  const { src } = state
  const word = { text: '', dynamic: false, tilde: false, brace: false, plain: Infinity }
  const start = state.at
  const endsSubstitution = (ch) => ch === '`' && state.closer === '`'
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
    if (isBlank(ch) || isMeta(ch) || endsSubstitution(ch)) break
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
        if (endsSubstitution(inner)) return word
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
    readNested(state, '`', 'command')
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
  if (next !== '' && '?!#@*$-'.includes(next)) {
    state.at++
    return true
  }
  return false
}
