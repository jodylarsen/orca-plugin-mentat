// Secrets on a command line: the part of the secret scrub in `pr-lifecycle-test.ts` that knows flags.
//
// A command can go on over several lines (a printed list of arguments, a shell command continued with
// a backslash), so each line is read with what the line before left open. Constraints as there: no
// imports of other plugin modules, erasable TypeScript, and every step is linear in the line: a search
// moves forward only, and what follows a match is read by hand or by a pattern that cannot backtrack.

export const REDACTED = '[REDACTED]'

/** What one line leaves for the next. */
export interface OpenCommand {
  /** The value of a secret flag is still to come. `loose`: only the end of the line says so, so a sentence may go on there. */
  value: 'secret' | 'loose' | 'user' | null
  /** How the command that goes on takes a password with `-p`. */
  password: PasswordStyle | null
  /** The command that goes on is curl. */
  curl: boolean
}

export const NOTHING_OPEN: OpenCommand = { value: null, password: null, curl: false }

/** `apart`: `-p x` or `-px`. `joined`: `-px` only; after a blank comes the name of the database. */
type PasswordStyle = 'apart' | 'joined'

const BARE_VALUE_RE = /[^\s"']+/y
const FLAG_RE = /(?<![A-Za-z0-9_-])--?([A-Za-z][A-Za-z0-9_.-]{0,127})(?![A-Za-z0-9_.-])/g
/** What the name of a flag ends in when its value is the secret itself: not `--token-file`, `--max-tokens` or `--passes`. */
const SECRET_FLAG_RE = /(?:token|secret|passw(?:or)?d|passphrase|(?:api|access|private|secret)[-_.]?key|credentials?|(?:^|[-_.])(?:pass|pat|pwd|auth))$/i
/** Between a flag and its value: a blank, a `=`, or the comma of a printed list of quoted arguments. */
const FLAG_SEPARATOR_RE = /\\*["'][ \t]*,[ \t]*|(?:\\*["'])?(?:=|[ \t]+)/y
const OPEN_QUOTE_RE = /\\*["']/y
const QUOTED_TEXT: Readonly<Record<string, RegExp>> = { '"': /(?:[^"\\]|\\.)*/y, "'": /(?:[^'\\]|\\.)*/y }
/** A sentence about a flag goes on with one of these. */
const PROSE_AFTER_FLAG = new Set('a an and are as but by can cannot did does expects failed flag for from has if in is it must needs not on option or requires should to was were when which will with without'.split(' '))

const isBlank = (c: string | undefined): boolean => c === ' ' || c === '\t'
const isQuote = (c: string | undefined): boolean => c === '"' || c === "'"

function matchAt(re: RegExp, line: string, at: number): string {
  re.lastIndex = at
  return re.exec(line)?.[0] ?? ''
}

function skipBlanks(line: string, from: number): number {
  let at = from
  while (isBlank(line[at])) at++
  return at
}

interface Value {
  start: number
  end: number
  quoted: boolean
}

/**
 * Where the value that begins at `from` starts and ends, inside its quotes. Without a closing quote it
 * goes to the end of the line. `wordEnd`: where a bare value that began further left ended; one that
 * begins before that is in the same word.
 */
function valueAt(line: string, from: number, wordEnd = 0): Value {
  const open = matchAt(OPEN_QUOTE_RE, line, from)
  const start = from + open.length
  if (open === '') return { start, end: start < wordEnd ? wordEnd : start + matchAt(BARE_VALUE_RE, line, start).length, quoted: false }
  if (open.length === 1) return { start, end: start + matchAt(QUOTED_TEXT[open], line, start).length, quoted: true }
  const close = line.indexOf(open, start) // an escaped quote, in text that is quoted itself
  return { start, end: close < 0 ? line.length : close, quoted: true }
}

/** Whether the line ends in a character with which a shell goes on to the next one: `\`, or a backtick or `^` behind a blank. */
function isContinuation(line: string, at: number): boolean {
  return line[at] === '\\' || ((line[at] === '`' || line[at] === '^') && isBlank(line[at - 1]))
}

/**
 * What a flag that ends at `at` leaves open when nothing but a comma, a `=` or a continuation follows
 * on its line, else null. `end`: the end of the line without its trailing blanks.
 */
function leftOpen(line: string, at: number, end: number): 'secret' | 'loose' | null {
  let next = at
  while (line[next] === '\\') next++
  const isClosed = isQuote(line[next])
  next = skipBlanks(line, isClosed ? next + 1 : at)
  let goesOn = false
  if (line[next] === ',' || line[next] === '=') {
    goesOn = true
    next = skipBlanks(line, next + 1)
  }
  if (next < end && isContinuation(line, next)) {
    goesOn = true
    next++
  }
  if (next < end) return null
  if (goesOn) return 'secret'
  return isClosed ? null : 'loose' // a quoted flag without a comma is the last of its list
}

/** Collects the pieces of a line in which values are replaced from left to right. */
function redactor(line: string, onRedact: () => void): { redact: (start: number, end: number) => void; text: () => string } {
  let out = ''
  let copied = 0
  return {
    redact(start, end): void {
      out += line.slice(copied, start) + REDACTED
      copied = end
      onRedact()
    },
    text: () => (copied === 0 ? line : out + line.slice(copied))
  }
}

/** Where the password in `user:password` is, or null when there is none to hide. */
function passwordIn(line: string, { start, end }: Value, isCurl: boolean): number | null {
  const colon = line.slice(start, end).indexOf(':')
  const password = colon < 0 ? '' : line.slice(start + colon + 1, end)
  if (password === '' || password.startsWith(REDACTED) || password.startsWith('//')) return null
  return !isCurl && /^[0-9]+$/.test(password) ? null : start + colon + 1 // `--user 1000:1000` is a user and a group
}

/**
 * `passwordIn` for the flags of one line from left to right. One word can be the value of every flag in
 * it, so where it ends, its next colon and the answer for that colon are kept and not looked for again.
 */
function passwordFinder(line: string): (from: number, isCurl: boolean) => { password: number | null; end: number } {
  let wordEnd = 0
  let colon = -1
  let last = { colon: -1, end: -1, isCurl: false, password: null as number | null }
  return (from, isCurl) => {
    const value = valueAt(line, from, wordEnd)
    const { start, end, quoted } = value
    if (!quoted) wordEnd = end
    if (colon < start) {
      const next = line.indexOf(':', start)
      colon = next < 0 ? line.length : next
    }
    if (colon >= end) return { password: null, end }
    if (last.colon !== colon || last.end !== end || last.isCurl !== isCurl) last = { colon, end, isCurl, password: passwordIn(line, value, isCurl) }
    return { password: last.password, end }
  }
}

/** The value a flag at the end of an earlier line is waiting for. */
function scrubOpenValue(line: string, open: OpenCommand, onRedact: () => void): string {
  if (open.value === null) return line
  const value = valueAt(line, skipBlanks(line, 0))
  const text = line.slice(value.start, value.end)
  const { redact, text: result } = redactor(line, onRedact)
  if (open.value === 'user') {
    const password = passwordIn(line, value, open.curl)
    if (password !== null) redact(password, value.end)
    return result()
  }
  if (text === '' || text.startsWith(REDACTED)) return line
  // Another flag, the bracket that ends a list, or a sentence that goes on.
  if (!value.quoted && (text.startsWith('-') || !/[\p{L}\p{N}]/u.test(text) || (open.value === 'loose' && PROSE_AFTER_FLAG.has(text.toLowerCase())))) return line
  redact(value.start, value.end)
  return result()
}

/** Where the text of a line ends, without its trailing blanks. */
const endOf = (line: string): number => line.trimEnd().length

interface Scrubbed {
  text: string
  value: OpenCommand['value']
}

/** Redact the value after a flag such as `--token x`, `--password='a b'` or `'--api-key', 'x'`. */
function scrubFlagValues(line: string, onRedact: () => void): Scrubbed {
  FLAG_RE.lastIndex = 0
  const first = FLAG_RE.exec(line)
  if (!first) return { text: line, value: null }
  const { redact, text } = redactor(line, onRedact)
  const lineEnd = endOf(line)
  for (let m: RegExpExecArray | null = first; m; m = FLAG_RE.exec(line)) {
    if (!SECRET_FLAG_RE.test(m[1]) || /^no[-_.]/i.test(m[1])) continue
    const flagEnd = m.index + m[0].length
    const open = leftOpen(line, flagEnd, lineEnd)
    if (open) return { text: text(), value: open }
    const separator = matchAt(FLAG_SEPARATOR_RE, line, flagEnd)
    if (separator === '') continue
    const { start, end, quoted } = valueAt(line, flagEnd + separator.length)
    const value = line.slice(start, end)
    if (value === '' || value === REDACTED) continue
    // Another flag, or a sentence about this one.
    if (!quoted && !separator.endsWith('=') && (value.startsWith('-') || PROSE_AFTER_FLAG.has(value.toLowerCase()))) continue
    redact(start, end)
    FLAG_RE.lastIndex = end
  }
  return { text: text(), value: null }
}

/**
 * The commands that take a password with `-p`, which is a folder, a port or a package almost everywhere
 * else; the flag; and what can end the command. Quotes are followed from the command on.
 */
const PASSWORD_RE =
  /(?<![A-Za-z0-9_-])(?:(sshpass|(?:docker|podman|nerdctl|buildah|skopeo|oras|registry|az)(?:\.exe)?[ \t"',]+login)|(mysql|mysqldump|mysqladmin|mariadb|mariadb-dump))(?![A-Za-z0-9_-])|(?<=[ \t"']|^)(-p)|\\.|["'|;&]/g

function scrubPasswordFlags(line: string, before: PasswordStyle | null, onRedact: () => void): Scrubbed & { password: PasswordStyle | null } {
  const { redact, text } = redactor(line, onRedact)
  const lineEnd = endOf(line)
  let style = before
  let quote = ''
  PASSWORD_RE.lastIndex = 0
  for (let m = PASSWORD_RE.exec(line); m; m = PASSWORD_RE.exec(line)) {
    const [found, apart, joined, flag] = m
    if (apart || joined) {
      // The user of a login can be called "mysql".
      if (style !== 'apart') [style, quote] = [apart ? 'apart' : 'joined', '']
    } else if (flag && style) {
      const at = m.index + found.length
      const isApart = style === 'apart'
      if (isApart && leftOpen(line, at, lineEnd) === 'secret') return { text: text(), value: 'secret', password: null }
      const isListed = isQuote(line[at]) && line[m.index - 1] === line[at]
      if (!isApart && (isListed || isBlank(line[at]))) continue
      const separator = isApart ? matchAt(FLAG_SEPARATOR_RE, line, at) : ''
      const { start, end, quoted } = valueAt(line, isListed || !isQuote(line[at]) ? at + separator.length : at)
      const value = line.slice(start, end)
      if (value === '' || (!quoted && value.startsWith('-'))) continue
      if (value !== REDACTED) redact(start, end)
      style = null
      PASSWORD_RE.lastIndex = quoted ? end + 1 : end
    } else if (isQuote(found)) {
      if (quote === '') quote = found
      else if (quote === found) quote = ''
    } else if (quote === '' && '|;&'.includes(found)) style = null
  }
  return { text: text(), value: null, password: style }
}

/** A part of every command in PASSWORD_RE. */
const TAKES_PASSWORD_RE = /sshpass|login|mysql|mariadb/

/** `--user x:y` of any command, and the short forms of curl, alone (`-u x:y`), joined (`-ux:y`) or in a group (`-sSu x:y`). */
const USER_RE = /(?<![A-Za-z0-9_-])(?:(curl)(?:\.exe)?(?![A-Za-z0-9_-])|(--(?:proxy-)?user)(?![A-Za-z0-9_.-])|-[A-Za-z]{0,8}?[uU])/g

function scrubUsers(line: string, before: boolean, onRedact: () => void): Scrubbed & { curl: boolean } {
  const { redact, text } = redactor(line, onRedact)
  const lineEnd = endOf(line)
  const find = passwordFinder(line)
  let curl = before
  USER_RE.lastIndex = 0
  for (let m = USER_RE.exec(line); m; m = USER_RE.exec(line)) {
    if (m[1]) curl = true
    if (m[1] || (!m[2] && !curl)) continue
    const at = m.index + m[0].length
    if (leftOpen(line, at, lineEnd) === 'secret') return { text: text(), value: 'user', curl }
    const { password, end } = find(at + matchAt(FLAG_SEPARATOR_RE, line, at).length, curl)
    if (password === null) continue
    redact(password, end)
    USER_RE.lastIndex = end
  }
  return { text: text(), value: null, curl }
}

/** A part of everything USER_RE needs to find a password: curl itself, or the long flag of any command. */
const TAKES_USER_RE = /curl|-user/

/**
 * Redact what the flags on one line give away. `open` is what the line before left, and the answer has
 * what this one leaves. Most lines have no flag and none of the commands, so each scan runs only when
 * the line, or what is open, has something for it.
 */
export function scrubCommandLine(line: string, open: OpenCommand, onRedact: () => void): { text: string; open: OpenCommand } {
  const end = endOf(line)
  if (end === 0) return { text: line, open }
  // The command goes on in the next line: a continuation, or the comma of a printed list.
  const goesOn = line[end - 1] === ',' || isContinuation(line, end - 1)
  let text = open.value === null ? line : scrubOpenValue(line, open, onRedact)
  const hasFlag = text.includes('-')
  if (!hasFlag && !goesOn) return { text, open: NOTHING_OPEN }

  let { password, curl } = open
  let value: OpenCommand['value'] = null
  if (password !== null || TAKES_PASSWORD_RE.test(text)) {
    const scrubbed = scrubPasswordFlags(text, password, onRedact)
    ;({ text, password, value } = scrubbed)
  }
  if (curl || TAKES_USER_RE.test(text)) {
    const scrubbed = scrubUsers(text, curl, onRedact)
    ;({ text, curl } = scrubbed)
    value ??= scrubbed.value
  }
  if (hasFlag) {
    const scrubbed = scrubFlagValues(text, onRedact)
    text = scrubbed.text
    value ??= scrubbed.value
  }
  if (!goesOn) [password, curl] = [null, false]
  return { text, open: value === null && password === null && !curl ? NOTHING_OPEN : { value, password, curl } }
}
