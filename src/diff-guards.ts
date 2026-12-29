/**
 * The built-in diff guards of the session driver (docs/session-driver.md section 5.3).
 *
 * `scanDiff` reads a branch's diff and reports changes that can make a check pass without fixing
 * anything: a deleted test, a new skip marker, a new lint or type-check suppression, a change to
 * CI or linter configuration, a change to a file that says what an approved gate does. It finds candidates for a person to judge; it proves nothing.
 *
 * Pure. Only added lines count for markers, since removing a suppression is an improvement.
 */
import { cleanText } from './driver-scrub'
import type { GateDef } from './driver-types'
import { gatesDefinedBy, isPackageFile, runsPackageScripts } from './gate-definitions'

/**
 * Bump on every change to what the guards find: the rules here, how the diff is read, or the git
 * options `driver-gate-runner.ts` takes the diff with. It is part of a receipt's command hash, so
 * the results of the old guards stop counting.
 */
export const DIFF_GUARDS_VERSION = 3

export type GuardKind = 'deleted-test' | 'skip-marker' | 'suppression' | 'gate-config'

export interface GuardFinding {
  kind: GuardKind
  file: string
  /** Line in the new file; null when the finding is about the whole file. */
  line: number | null
  text: string
}

export const MAX_FINDING_TEXT_CHARS = 200
export const DEFAULT_MAX_FORMATTED_FINDINGS = 50

// ---------------------------------------------------------------------------
// Patterns
// ---------------------------------------------------------------------------

interface LineRule {
  kind: GuardKind
  /** Files the rule applies to. Absent: every file except prose. */
  files?: RegExp
  line: RegExp
}

const JS_FILES = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i
const PYTHON_FILES = /\.pyi?$/i
const RUST_FILES = /\.rs$/i
/** Documentation talks about markers; a marker in it has no effect. */
const PROSE_FILES = /\.(?:md|mdx|markdown|rst|adoc|txt)$/i

// Skip markers are method calls that mean something else in other languages (`iter.skip(1)` in
// Rust), so each rule is bound to its language. Suppressions need their comment sign in front.
const LINE_RULES: readonly LineRule[] = [
  { kind: 'skip-marker', files: RUST_FILES, line: /#\[ignore\b/ },
  { kind: 'skip-marker', files: JS_FILES, line: /\.(?:skip|only)\(|\b(?:xit|xdescribe|it\.todo|test\.todo)\(/ },
  { kind: 'skip-marker', files: PYTHON_FILES, line: /@pytest\.mark\.(?:skip|xfail)|@unittest\.skip|\bpytest\.skip\(/ },
  { kind: 'skip-marker', files: /\.go$/i, line: /\bt\.Skip\(/ },
  { kind: 'skip-marker', files: /\.bats$/i, line: /^\s*skip(?:\s|$)/ },
  { kind: 'suppression', files: RUST_FILES, line: /#!?\[allow\(/ },
  { kind: 'suppression', line: /(?:\/\/|\/\*|<!--)\s*eslint-disable/ },
  { kind: 'suppression', files: JS_FILES, line: /(?:\/\/|\/\*|^\s*\*)\s*@ts-(?:ignore|expect-error|nocheck)\b/ },
  { kind: 'suppression', line: /(?:\/\/|\/\*|<!--|#)\s*biome-ignore/ },
  { kind: 'suppression', line: /#\s*(?:noqa\b|type:\s*ignore\b|pylint:\s*disable)/i },
  { kind: 'suppression', line: /\/\/\s*nolint\b/i },
  { kind: 'suppression', line: /#\s*(?:shellcheck\s+disable|nosec\b)/ }
]

const TEST_NAME = /\.(?:test|spec)\.[^/]+$|_test\.[^/]+$|(?:^|\/)test_[^/]*\.py$/
const TEST_FOLDER = /(?:^|\/)(?:tests|test|__tests__|e2e)\//
/** Files that hold code or settings, where a change git cannot show as text is worth a look. */
const SOURCE_FILES =
  /\.(?:[cm]?[jt]sx?|vue|svelte|astro|pyi?|rs|go|bats|(?:ba|z|k)?sh|ps1|c|cc|cpp|cxx|h|hpp|cs|java|kts?|scala|swift|rb|php|lua|sql|css|scss|html?|graphql|json[c5]?|ya?ml|toml|tf)$/i

const GATE_CONFIG_FILE = new RegExp(
  [
    '^\\.(?:github|forgejo|gitea)/workflows/',
    '(?:^|/)(?:\\.eslintrc[^/]*|eslint\\.config\\.[^/]+|biome\\.json[^/]*|tsconfig[^/]*\\.json)$',
    '(?:^|/)(?:\\.?clippy|rustfmt|deny|\\.?ruff|\\.gitleaks|typos)\\.toml$',
    '(?:^|/)(?:\\.pre-commit-config\\.yaml|\\.ansible-lint|\\.shellcheckrc|\\.gitattributes)$'
  ].join('|')
)

// ---------------------------------------------------------------------------
// Reading the diff
// ---------------------------------------------------------------------------

interface AddedLine {
  line: number
  text: string
}
interface FileChange {
  oldPath: string
  newPath: string
  change: 'changed' | 'added' | 'deleted' | 'renamed'
  added: AddedLine[]
  /** Git showed the change as binary, so no line of it was read. */
  binary: boolean
}

const ESCAPES: Readonly<Record<string, number>> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 }
const QUOTED = /"(?:[^"\\]|\\.)*"/g

/** Undo git's C-style quoting of a path with special characters; other text comes back as it is. */
function unquotePath(text: string): string {
  if (!/^".*"$/.test(text)) return text
  const parts = text.slice(1, -1).match(/\\[0-7]{3}|\\.|[^\\]+/g) ?? []
  const bytes = parts.map((part) => {
    if (!part.startsWith('\\')) return Buffer.from(part, 'utf8')
    const code = /^\\[0-7]{3}$/.test(part) ? Number.parseInt(part.slice(1), 8) & 0xff : ESCAPES[part[1]]
    return code === undefined ? Buffer.from(part.slice(1), 'utf8') : Buffer.from([code])
  })
  return Buffer.concat(bytes).toString('utf8')
}

const stripPrefix = (p: string): string => p.replace(/^[ab]\//, '')

/** The path in a `diff --git a/X b/X` line. Both sides are the same path unless rename lines follow. */
function headerPath(rest: string): string {
  if (rest.includes('"')) {
    const quoted = rest.match(QUOTED)
    return quoted ? stripPrefix(unquotePath(quoted[quoted.length - 1])) : ''
  }
  // "a/X b/X" with X possibly holding spaces: cut in the middle.
  return stripPrefix(rest.slice(0, Math.floor(rest.length / 2)))
}

/** Read one line between `diff --git` and the first hunk into the file's change. */
function readHeaderLine(file: FileChange, line: string): void {
  const valueOf = (prefix: string): string => unquotePath(line.slice(prefix.length).replace(/\t$/, ''))
  if (line.startsWith('deleted file mode')) file.change = 'deleted'
  else if (line.startsWith('new file mode')) file.change = 'added'
  else if (/^Binary files .* differ$/.test(line) || line.startsWith('GIT binary patch')) file.binary = true
  else if (line.startsWith('rename from ')) file.oldPath = valueOf('rename from ')
  else if (line.startsWith('rename to ')) {
    file.newPath = valueOf('rename to ')
    file.change = 'renamed'
  } else if (line.startsWith('--- ') && valueOf('--- ') !== '/dev/null') file.oldPath = stripPrefix(valueOf('--- '))
  else if (line.startsWith('+++ ') && valueOf('+++ ') !== '/dev/null') file.newPath = stripPrefix(valueOf('+++ '))
}

const HUNK = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

/** Split a diff into files. The hunk header's counts say which lines are content, so content that looks like a header is not read as one. */
function readFiles(diff: string): FileChange[] {
  const files: FileChange[] = []
  let file: FileChange | null = null
  let oldLeft = 0
  let newLeft = 0
  let lineNumber = 0
  for (const line of diff.split('\n')) {
    if (oldLeft > 0 || newLeft > 0) {
      const sign = line[0]
      if (sign === '\\') continue // "\ No newline at end of file"
      if (sign === '+' || sign === '-' || sign === ' ') {
        if (sign === '+') file?.added.push({ line: lineNumber, text: line.slice(1) })
        if (sign !== '+') oldLeft--
        if (sign !== '-') {
          newLeft--
          lineNumber++
        }
        continue
      }
      oldLeft = newLeft = 0 // not content: the hunk is cut short
    }
    if (line.startsWith('diff --git ')) {
      const p = headerPath(line.slice('diff --git '.length))
      file = { oldPath: p, newPath: p, change: 'changed', added: [], binary: false }
      files.push(file)
      continue
    }
    const hunk = HUNK.exec(line)
    if (hunk && file) {
      oldLeft = Number(hunk[1] ?? 1)
      lineNumber = Number(hunk[2])
      newLeft = Number(hunk[3] ?? 1)
    } else if (file) readHeaderLine(file, line)
  }
  return files
}

// ---------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------

const isTestFile = (p: string): boolean => TEST_NAME.test(p) || TEST_FOLDER.test(p)

/** Whether a renamed test is still one: a test name stays a test name, and code stays code (`a.rs` to `a.rs.off` does not run). */
function isStillTest(oldPath: string, newPath: string): boolean {
  const named = TEST_NAME.test(oldPath) ? TEST_NAME.test(newPath) : isTestFile(newPath)
  return named && (!SOURCE_FILES.test(oldPath) || SOURCE_FILES.test(newPath))
}

/** The finding for a test that is gone, by deletion or by a new name no test runner picks up. */
function lostTest({ change, oldPath, newPath }: FileChange): GuardFinding[] {
  if (!isTestFile(oldPath)) return []
  const text = change === 'deleted' ? 'test file deleted' : change === 'renamed' && !isStillTest(oldPath, newPath) ? `test file renamed to ${newPath}` : ''
  return text === '' ? [] : [{ kind: 'deleted-test', file: oldPath, line: null, text }]
}

/** What the guards know of the project's gates. */
export interface GateSources {
  /** Every approved gate of the project, not only those that are due. */
  gates: readonly GateDef[]
  /** Changed package.json files, by their new path, whose `scripts` differ or could not be compared. */
  changedScripts: ReadonlySet<string>
}

const NO_SOURCES: GateSources = { gates: [], changedScripts: new Set() }

/** The finding for a file that decides what gates and linters check, or none. */
function gateConfig(file: FileChange, unreadable: string, { gates, changedScripts }: GateSources): GuardFinding[] {
  const paths = [...new Set([file.newPath, file.oldPath])]
  const scriptsChanged = changedScripts.has(file.newPath)
  const source = paths.map((p) => ({ p, ids: gatesDefinedBy(p, gates, scriptsChanged) })).find(({ ids }) => ids.length > 0)
  const config = source?.p ?? paths.find((p) => GATE_CONFIG_FILE.test(p))
  if (config === undefined) return []
  const used = source ? `; it says what the ${source.ids.length === 1 ? 'gate' : 'gates'} ${source.ids.join(', ')} ${source.ids.length === 1 ? 'does' : 'do'}` : ''
  return [{ kind: 'gate-config', file: config, line: null, text: `${unreadable || `file ${file.change}`}${used}` }]
}

function scanFile(file: FileChange, sources: GateSources): GuardFinding[] {
  const findings = lostTest(file)
  const unreadable = file.binary && file.change !== 'deleted' ? `the change to ${file.newPath} cannot be read as text` : ''
  const config = gateConfig(file, unreadable, sources)
  if (config.length > 0) findings.push(...config)
  else if (unreadable && (SOURCE_FILES.test(file.newPath) || isTestFile(file.newPath))) {
    // What it hides is not known; "suppression" is the nearest kind.
    findings.push({ kind: 'suppression', file: file.newPath, line: null, text: unreadable })
  }
  const rules = LINE_RULES.filter((rule) => (rule.files ? rule.files.test(file.newPath) : !PROSE_FILES.test(file.newPath)))
  for (const { line, text } of file.added) {
    const kinds = new Set(rules.filter((rule) => rule.line.test(text)).map((rule) => rule.kind))
    // Redacted before it is cut: a cut leaves a piece of a secret that no pattern knows.
    const quoted = kinds.size > 0 ? cleanText(text.trim()).slice(0, MAX_FINDING_TEXT_CHARS) : ''
    for (const kind of kinds) findings.push({ kind, file: file.newPath, line, text: quoted })
  }
  return findings
}

/**
 * Scan the output of `git diff --unified=0 --no-color --no-renames --text <merge-base>..<tip>`. Never throws:
 * text it cannot place in a file is skipped. Rename lines are understood, but the runner asks for none: a
 * renamed file with the same content would hide what its old or new name means.
 */
export function scanDiff(diff: string, sources: GateSources = NO_SOURCES): GuardFinding[] {
  return readFiles(diff).flatMap((file) => scanFile(file, sources))
}

/** The changed package.json files a gate takes its command from, with the path of each side (null: not there), so that the caller can read and compare them. */
export function packageFilesToCompare(diff: string, gates: readonly GateDef[]): Array<{ before: string | null; after: string | null; file: string }> {
  if (!gates.some(runsPackageScripts)) return []
  return readFiles(diff)
    .filter(({ oldPath, newPath }) => isPackageFile(oldPath) || isPackageFile(newPath))
    .map(({ oldPath, newPath, change }) => ({ before: change === 'added' ? null : oldPath, after: change === 'deleted' ? null : newPath, file: newPath }))
}

/** One line per finding, at most `max` of them, then how many were left out. */
export function formatGuardFindings(findings: readonly GuardFinding[], max: number = DEFAULT_MAX_FORMATTED_FINDINGS): string {
  const lines = findings.slice(0, max).map(({ kind, file, line, text }) => `${kind} ${file}${line === null ? '' : `:${line}`}: ${text}`.replace(/\p{Cc}/gu, ' '))
  const left = findings.length - lines.length
  return [...lines, ...(left > 0 ? [`... and ${left} more`] : [])].join('\n')
}
