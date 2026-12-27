/**
 * Delta mode, part 2: names and places. Where a reviewer's `file:line` lies against the
 * changed lines of a delta (`isInChangedLines`), and the full-text exclude list (globs).
 * Split from pr-review-delta.ts, which re-exports all of it.
 *
 * Rules of the pr-review files: erasable TypeScript, `.ts` relative imports (types only
 * from pr-review-delta.ts, so no import cycle at run time), `node:` imports otherwise.
 */
import type { DeltaFile } from './pr-review-delta.ts'

// ---------------------------------------------------------------------------
// Reading a location
// ---------------------------------------------------------------------------

export interface FindingLocation {
  file: string
  line: number
  endLine: number
}

function normalizeFindingPath(p: string): string {
  let out = p.trim().replace(/\\/g, '/')
  while (out.startsWith('./')) out = out.slice(2)
  return out
}

const WRAP_START = /^[\s`'"(*<]+/
const WRAP_END = /[\s`'")*>.,;:!?]+$/
const LINE_FORMS: readonly RegExp[] = [
  // path#L12, path#L12-L14, path#L12C3-L14C9
  /^(.+?)#L(\d+)(?:C\d+)?(?:\s*[-\u2013]\s*L?(\d+)(?:C\d+)?)?$/,
  // path:12, path:L12, path:12:5, path:12-14, path:12:5-14
  /^(.+?):L?(\d+)(?::\d+)?(?:\s*[-\u2013]\s*L?(\d+))?(?::\d+)?$/
]

/**
 * Every way to read `text` as `file:line`. A decorated form such as `` `src/a.ts`:12 `` or
 * `**src/a.ts:12**` gives the path with the decoration stripped, and also as typed (a file
 * may really be named with an asterisk or a quote), so a caller can treat either reading as
 * the finding's place.
 */
function locationCandidates(text: string): FindingLocation[] {
  const cleaned = text.replace(WRAP_START, '').replace(WRAP_END, '')
  for (const re of LINE_FORMS) {
    const m = re.exec(cleaned)
    if (!m) continue
    const line = Number(m[2])
    const endLine = m[3] === undefined ? line : Number(m[3])
    if (!Number.isSafeInteger(line) || !Number.isSafeInteger(endLine) || line < 1 || endLine < line) return []
    const typed = normalizeFindingPath(m[1])
    const stripped = normalizeFindingPath(m[1].replace(WRAP_START, '').replace(/[\s`'")*>]+$/, ''))
    return [...new Set([stripped, typed])].filter(Boolean).map((file) => ({ file, line, endLine }))
  }
  return []
}

/** Read `file:line`, `file:line:col`, `file:start-end`, `file#L12` and decorated forms of them. Null when there is no line to read. */
export function parseFindingLocation(text: string): FindingLocation | null {
  return locationCandidates(text)[0] ?? null
}

// ---------------------------------------------------------------------------
// Every reading of a reported string
// ---------------------------------------------------------------------------

/** What follows a path: `:12`, `:L12`, `:12:5`, `:12-14`, `#L12`, `#L12-L14`. */
const LINE_TAIL = /^(?::L?|#L)(\d+)(?:C\d+)?(?::\d+)?(?:\s*[-\u2013]\s*L?(\d+))?/

interface Reading {
  start: number
  end: number
  line: number
  endLine: number
  /** The text before it that may be its path: all of it, since the last reading, and the last word of that. */
  paths: string[]
}

/**
 * Every place `text` could say `<path>:<line>`: each colon or `#L` followed by a line number
 * starts a reading, so a name that holds `:5` has the reading with the shorter and the one with
 * the longer path. A later location in the same string has its own readings.
 */
function readingsOf(text: string): Reading[] {
  const out: Reading[] = []
  for (let i = 1; i < text.length; i++) {
    if (text[i] !== ':' && text[i] !== '#') continue
    const m = LINE_TAIL.exec(text.slice(i))
    if (!m) continue
    const line = Number(m[1])
    const endLine = m[2] === undefined ? line : Number(m[2])
    if (!Number.isSafeInteger(line) || !Number.isSafeInteger(endLine) || line < 1 || endLine < line) continue
    const before = out.filter((r) => r.end <= i).reduce((n, r) => Math.max(n, r.end), 0)
    const segment = text.slice(before, i).replace(/^[\s,;:]+/, '')
    const lastWord = segment.split(/[\s,;]+/).filter(Boolean).pop() ?? ''
    const paths = [...new Set([text.slice(0, i), segment, lastWord].map((p) => p.trim()).filter(Boolean))]
    out.push({ start: i, end: i + m[0].length, line, endLine, paths })
  }
  return out
}

// ---------------------------------------------------------------------------
// Every way a reported path may name a file
// ---------------------------------------------------------------------------

const GIT_ESCAPES: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '"': 34, '\\': 92 }

/** The text inside git's C-style quotes: `\"`, `\\`, `\n` and the like, and `\303\274` as the bytes of one UTF-8 character. Null if malformed. */
function gitUnquote(inner: string): string | null {
  const bytes: number[] = []
  for (let i = 0; i < inner.length; ) {
    const c = inner[i]
    if (c !== '\\') {
      bytes.push(...Buffer.from(c.codePointAt(0)! > 0xffff ? String.fromCodePoint(c.codePointAt(0)!) : c, 'utf8'))
      i += c.codePointAt(0)! > 0xffff ? 2 : 1
      continue
    }
    const octal = /^[0-7]{3}/.exec(inner.slice(i + 1))
    if (octal) {
      bytes.push(parseInt(octal[0], 8))
      i += 4
    } else if (i + 1 < inner.length && inner[i + 1] in GIT_ESCAPES) {
      bytes.push(GIT_ESCAPES[inner[i + 1]])
      i += 2
    } else {
      return null
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

/** `text` as typed, with one layer of decoration taken off in each way it is likely to be there. */
function strippedForms(text: string): string[] {
  const out = [text]
  const pairs: [string, string][] = [['`', '`'], ["'", "'"], ['"', '"'], ['**', '**'], ['*', '*'], ['<', '>'], ['(', ')'], ['[', ']']]
  for (const [open, close] of pairs) if (text.length > open.length + close.length && text.startsWith(open) && text.endsWith(close)) out.push(text.slice(open.length, text.length - close.length))
  out.push(text.replace(/^[`'"*]+/, '').replace(/[`'"*]+$/, ''))
  out.push(text.replace(WRAP_START, '').replace(/[\s`'")*>]+$/, ''))
  return out
}

/** `text` and what it says when it is a JSON string body or a git-quoted name (`\"`, `\u200b`, `\303\274`). */
function decodedForms(text: string): string[] {
  const out = [text]
  const quoted = text.length >= 2 && text.startsWith('"') && text.endsWith('"')
  const inner = quoted ? text.slice(1, -1) : text
  if (quoted || text.includes('\\')) {
    try {
      out.push(JSON.parse(`"${inner}"`))
    } catch {
      // not a JSON string body
    }
    const git = gitUnquote(inner)
    if (git !== null) out.push(git)
  }
  return out
}

/** A repository-relative path, or null for one that cannot name a file at head (absolute, home, drive letter, or with `..`). */
function placeablePath(p: string): string | null {
  if (!p || p.startsWith('/') || p.startsWith('~') || /^[A-Za-z]:/.test(p)) return null
  if (p.split('/').includes('..')) return null
  return p
}

/** All the names a reported path may mean: as typed first, then decoded, decoration stripped, backslashes turned to slashes, `./` dropped. */
function pathVariants(reported: string): string[] {
  const all = new Set<string>()
  for (const stripped of new Set(strippedForms(reported.trim()))) {
    for (const decoded of decodedForms(stripped)) {
      for (const form of [decoded, decoded.replace(/\\/g, '/')]) {
        let p = form.trim()
        while (p.startsWith('./')) p = p.slice(2)
        if (p) all.add(p)
      }
    }
  }
  return [...all]
}

// ---------------------------------------------------------------------------
// Is a finding in the changed lines
// ---------------------------------------------------------------------------

const foldPath = (p: string) => p.normalize('NFC').toLowerCase()
const slashes = (p: string) => p.replace(/\\/g, '/')
const withoutDiffPrefix = (p: string) => (/^[ab]\//.test(p) ? p.slice(2) : p)

/**
 * The changed files a reported path may mean, tried from the strictest reading to the loosest
 * and stopping at the first that finds any: the exact path; the path after dropping a leading
 * `a/` or `b/`, in Unicode NFC and ignoring case (a changed name is also read with its
 * backslashes as slashes); then a path that ends, at a `/`, with a changed path or that a
 * changed path ends with. `viaOldPath` marks a hit on a rename's old name.
 */
function matchChangedFiles(reported: string, files: readonly DeltaFile[]): { file: DeltaFile; viaOldPath: boolean }[] {
  const hits = (test: (candidate: string) => boolean) =>
    files.flatMap((file) => {
      const out: { file: DeltaFile; viaOldPath: boolean }[] = []
      if (test(file.path)) out.push({ file, viaOldPath: false })
      else if (file.oldPath !== null && test(file.oldPath)) out.push({ file, viaOldPath: true })
      return out
    })
  const exact = hits((c) => c === reported)
  if (exact.length) return exact
  const wanted = new Set([foldPath(reported), foldPath(withoutDiffPrefix(reported))])
  const folded = hits((c) => wanted.has(foldPath(c)) || wanted.has(foldPath(slashes(c))))
  if (folded.length) return folded
  return hits((c) => {
    const f = foldPath(slashes(c))
    for (const w of wanted) if (f.endsWith('/' + w) || w.endsWith('/' + f)) return true
    return false
  })
}

type Place = 'inside' | 'outside' | 'unknown'

interface HeadIndex {
  exact: ReadonlySet<string>
  folded: ReadonlySet<string>
}

function indexHead(headPaths: Iterable<string> | undefined): HeadIndex | null {
  if (headPaths === undefined) return null
  const exact = new Set<string>()
  const folded = new Set<string>()
  for (const p of headPaths) {
    exact.add(p)
    folded.add(foldPath(slashes(p)))
  }
  return { exact, folded }
}

/** Where the lines `line..endLine` of whichever file `paths` names lie: in a changed line, in a file known to be changed but not there, in a file known to be unchanged, or unknown. */
function placeOf(paths: readonly string[], line: number, endLine: number, files: readonly DeltaFile[], head: HeadIndex | null): Place {
  if (paths.some((p) => placeablePath(slashes(p.trim())) === null)) return 'unknown'
  const variants = [...new Set(paths.flatMap(pathVariants))]
  const matched = new Map<DeltaFile, boolean>()
  for (const v of variants) for (const { file, viaOldPath } of matchChangedFiles(v, files)) matched.set(file, (matched.get(file) ?? false) || viaOldPath)
  if (matched.size > 0) {
    const inside = [...matched].some(([file, viaOldPath]) => viaOldPath || file.status === 'D' || file.binary || file.hunks.length === 0 || file.hunks.some((h) => line <= h.end && endLine >= h.start))
    return inside ? 'inside' : 'outside'
  }
  if (head && variants.some((v) => head.exact.has(v) || head.folded.has(foldPath(withoutDiffPrefix(slashes(v)))) || head.folded.has(foldPath(slashes(v))))) return 'outside'
  return 'unknown'
}

/**
 * Whether a finding lies inside the changed lines of a delta. This gates merges, so every doubt
 * says inside. It is outside only when every place the text names is either a changed text file
 * whose changed lines it misses, or (given `headPaths`, every file at head) a file positively
 * known to be unchanged. A path that is neither (a typo, a name it cannot place, an absolute or
 * `..` path), a location it cannot read, and a string with a location it cannot place among
 * several, answer inside, and so does any one inside location of a string that has several. A
 * deleted file, a binary file, a file with no hunks (a pure rename or a mode change) and the old
 * name of a rename are changed as a whole, so any line in them is inside.
 *
 * A reported path is tried as typed, then with decoration stripped (quotes, backticks, `*`, a
 * pair of parentheses), JSON or git quoting undone, backslashes read as slashes, and `a/`, `b/`
 * and `./` dropped, against each changed name as git holds it and with its backslashes as slashes.
 */
export function isInChangedLines(
  location: string | { file?: string | null; line?: number | null; endLine?: number | null } | null | undefined,
  files: readonly DeltaFile[],
  headPaths?: Iterable<string>
): boolean {
  if (location === null || location === undefined) return true
  const head = indexHead(headPaths)
  if (typeof location !== 'string') {
    const { file, line } = location
    const endLine = location.endLine ?? line
    if (typeof file !== 'string' || !file || typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1) return true
    if (typeof endLine !== 'number' || !Number.isSafeInteger(endLine) || endLine < line) return true
    return placeOf([file], line, endLine, files, head) !== 'outside'
  }
  const readings = readingsOf(location)
  if (readings.length === 0) return true
  // A reading that starts inside the digits of one that placed its file is not a second location (the column of src/a.ts:12:5).
  // An unplaced reading is dropped when a later one that starts inside it is placed (the file weird:5, line 3, in weird:5:3).
  let places: { place: Place; reading: Reading }[] = []
  let placedUntil = 0
  for (const reading of readings) {
    if (reading.start < placedUntil) continue
    const place = placeOf(reading.paths, reading.line, reading.endLine, files, head)
    if (place !== 'unknown') {
      placedUntil = reading.end
      places = places.filter((p) => p.place !== 'unknown' || p.reading.end <= reading.start)
    }
    places.push({ place, reading })
  }
  return places.some((p) => p.place !== 'outside')
}

// ---------------------------------------------------------------------------
// The full-text exclude list
// ---------------------------------------------------------------------------

/** Split a comma-separated glob list. Reports what it cannot match as written instead of guessing. */
export function parseExcludeList(text: string): { patterns: string[]; errors: string[] } {
  if (!text.trim()) return { patterns: [], errors: [] }
  const patterns: string[] = []
  const errors: string[] = []
  for (const raw of text.split(',')) {
    const p = raw.trim()
    if (!p) errors.push('empty pattern (a stray comma)')
    else if (/[[\]{}!\\\0]/.test(p)) errors.push(`pattern ${JSON.stringify(p)} uses syntax that is not supported (only *, ** and ? are)`)
    else if (p.startsWith('/')) errors.push(`pattern ${JSON.stringify(p)} must not start with /`)
    else patterns.push(p)
  }
  return { patterns, errors }
}

function globRegex(pattern: string): RegExp {
  let re = ''
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        i++
        if (pattern[i + 1] === '/') {
          i++
          re += '(?:.*/)?'
        } else {
          re += '.*'
        }
      } else {
        re += '[^/]*'
      }
    } else if (c === '?') {
      re += '[^/]'
    } else {
      re += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
    }
  }
  return new RegExp(`^${re}$`)
}

/** A pattern without a slash matches the file name at any depth; one with a slash matches the whole path from the root. */
export function matchesGlob(pattern: string, filePath: string): boolean {
  const target = pattern.includes('/') ? filePath : filePath.slice(filePath.lastIndexOf('/') + 1)
  return globRegex(pattern).test(target)
}

export function isFullTextExcluded(filePath: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => matchesGlob(p, filePath))
}
