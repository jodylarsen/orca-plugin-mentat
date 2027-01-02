/**
 * What the findings of one review run mean under the owner's merge rules (docs/review-process.md): the
 * review process says which severities block at each stage, and the run folder has the answers. A
 * `verdict.json` holds no severity, so the answers of the reviewers who found something are read for
 * their `[Severity]` tags. A severity that cannot be read is no standing: the caller then treats the
 * findings as blocking. The text is the reviewers' and is never kept, only counted.
 */
import fs from 'node:fs'
import path from 'node:path'
import { cleanText } from './driver-scrub'
import type { ReviewStanding } from './driver-types'
import type { VerdictFile } from './pr-review'
import type { ReviewProcess } from './pr-review-process'

/** The part of the review process this reads: the caps and what blocks at each stage. */
export type StandingRules = Pick<ReviewProcess, 'wholeRoundCap' | 'deltaReviewCap' | 'blocking'>

/** An answer larger than this is not read: a review has no need for it. */
const MAX_ANSWER_BYTES = 512 * 1024
/** The finding the owner is shown when a review is at the cap. */
const MAX_FINDING_CHARS = 300
const PROVIDER_NAME_RE = /^[A-Za-z0-9_-]{1,40}$/
/** A finding as the reviewers write it: a severity tag at the start of a line, behind at most a quote, list, number or heading mark. */
const FINDING_RE = /^[\s>#*_+-]*(?:\d+[.)]\s*)?[\s>#*_-]*\[(critical|high|medium|low)\][\s*_]*(.*)$/i
/**
 * A line that looks like the start of a finding in another shape: a severity word as a label (followed by a colon or a
 * dash, or after "severity"), or first on the line, or a code-span location first on the line. Prose that only has the
 * word ("a high retry count") is no such line.
 */
const LABEL_RE = /\b(?:critical|high|medium|low)\b\s*(?:severity|priority)?\s*[:—–]|\b(?:critical|high)\b\s+-\s|\b(?:severity|priority)\s*[:=—–]?\s*(?:critical|high|medium|low)\b|^[\s>#*_+\-[(]*(?:\d+[.)]\s*)?(?:critical|high)\b/i
const SEVERITY_SHAPES_RE = /\[(?:critical|high|medium|low)\]|\|\s*(?:critical|high|medium|low)\s*\||\b(?:severity|priority)\b[\s*_:=|—–-]*(?:critical|high|medium|low)\b/i
const LOCATION_LINE_RE = /^[\s>#*_+-]*(?:\d+[.)]\s*)?`[^`\s]+:\d+[^`]*`\s*[—–:-]/
const SPANS_RE = /`([^`\s]+)`/g
const LOCATION_RE = /^(.+?)(?::\d+(?::\d+)?(?:-\d+)?)?$/
/** A name is a file only with an extension that is one: `Class.method`, `origin/main` and a folder are no file. */
const FILE_EXTENSIONS = new Set(['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'json', 'md', 'py', 'rs', 'go', 'java', 'kt', 'c', 'h', 'cc', 'cpp', 'css', 'html', 'yml', 'yaml', 'toml', 'sh', 'sql', 'txt', 'lock', 'cfg', 'ini'])

interface Finding {
  severity: string
  /**
   * The repository paths named on its line, or null when the first thing it names is not plainly a file (a
   * symbol, a folder, a ref, or nothing): then nothing is known of where it is. Other code spans that are no file are symbols.
   */
  files: string[] | null
  /** The line, cleaned, for the owner. */
  text: string
  /** The lines after it that carry no tag: what the finding says in more words, and where. */
  more: string
}

const norm = (p: string): string => p.replace(/^\.\//, '')

function asPath(span: string): string | null {
  const name = norm(LOCATION_RE.exec(span)?.[1] ?? '')
  if (!/^[A-Za-z0-9_@+./-]+$/.test(name) || name.startsWith('/') || name.includes('..')) return null
  const extension = /\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase()
  return extension !== undefined && FILE_EXTENSIONS.has(extension) ? name : null
}

function filesOf(rest: string): string[] | null {
  const spans = [...rest.matchAll(SPANS_RE)].map((m) => m[1])
  if (spans.length === 0 || !rest.trimStart().startsWith('`') || asPath(spans[0]) === null) return null
  return spans.flatMap((span) => asPath(span) ?? [])
}

function readAnswer(file: string): string | null {
  let fd: number | null = null
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.size > MAX_ANSWER_BYTES) return null
    const buffer = Buffer.alloc(stat.size)
    const read = fs.readSync(fd, buffer, 0, stat.size, 0)
    return buffer.subarray(0, read).toString('utf8')
  } catch {
    return null
  } finally {
    if (fd !== null) fs.closeSync(fd)
  }
}

/**
 * The findings of an answer, or null when a line may be a finding that was not read as one: a severity
 * word near the start of a line in any shape but the tag. Text that is no finding is skipped.
 */
function parseAnswer(text: string): Finding[] | null {
  const found: Finding[] = []
  for (const line of text.split(/\r?\n/)) {
    const m = FINDING_RE.exec(line)
    if (m) found.push({ severity: m[1].toLowerCase(), files: filesOf(m[2]), text: line.trim(), more: '' })
    else if (LABEL_RE.test(line) || SEVERITY_SHAPES_RE.test(line) || LOCATION_LINE_RE.test(line)) return null
    else if (found.length > 0) found[found.length - 1].more += `\n${line}`
  }
  return found.length > 0 ? found : null
}

/** Every reviewer must have given an answer: one that errored or stopped is no answer. The findings of those who found something, or null when one cannot be read. */
function findingsOf(runDir: string, verdict: VerdictFile): Finding[] | null {
  if (!wasAnswered(verdict)) return null
  if (verdict.kind === 'delta' && verdict.coverage?.ok !== true) return null
  const all: Finding[] = []
  for (const provider of verdict.providers.filter((p) => p.verdict === 'findings')) {
    if (!PROVIDER_NAME_RE.test(provider.name)) return null
    const text = readAnswer(path.join(runDir, `${provider.name}.md`))
    const found = text === null ? null : parseAnswer(text)
    if (!found) return null
    all.push(...found)
  }
  return all.length > 0 ? all : null
}

/** Every reviewer gave an answer: none errored or stopped, and the run has no error. */
export function wasAnswered(verdict: VerdictFile): boolean {
  return verdict.errorKind === null && verdict.providers.length > 0 && verdict.providers.every((p) => p.verdict === 'clean' || p.verdict === 'findings')
}

/** Whether the line of a finding names a changed file anywhere, quoted or not, by its path or its file name. */
function mentionsChanged(text: string, changed: readonly string[]): boolean {
  const named = (name: string): boolean => {
    for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
      // A name inside a longer one (`id.ts` in `userid.ts`) is another file.
      if (!/[\w.-]/.test(text[at - 1] ?? ' ') && !/[\w-]/.test(text[at + name.length] ?? ' ') && !/^\.\w/.test(text.slice(at + name.length))) return true
    }
    return false
  }
  return changed.some((c) => named(c) || named(c.slice(c.lastIndexOf('/') + 1)))
}

/** Whether a finding's file is one of the changed ones; a name that is the tail of another counts, so that a path given from another root is never taken for unchanged. */
function touches(file: string, changed: readonly string[]): boolean {
  return changed.some((c) => c === file || c.endsWith(`/${file}`) || file.endsWith(`/${c}`))
}

/**
 * The standing of a run that has findings, or undefined when it cannot be told. `deltaNumber` is the
 * place of a delta run among the delta reviews of the pull request. In a delta review a finding counts
 * only when it names a changed file, or no file that can be told from a symbol: one on a file the delta did not touch is filed, not fixed. The grain is the file, not the line. Whatever is not plainly such a finding blocks.
 */
export function standingOf(runDir: string, verdict: VerdictFile, round: number, deltaNumber: number, rules: StandingRules): ReviewStanding | undefined {
  const found = findingsOf(runDir, verdict)
  if (!found) return undefined
  const caps = { deltaCap: rules.deltaReviewCap, wholeCap: rules.wholeRoundCap }
  const standing = (stage: ReviewStanding['stage'], first: Finding | undefined, more: Partial<ReviewStanding>): ReviewStanding =>
    ({ stage, blocks: first !== undefined, ...caps, ...more, ...(first ? { finding: cleanText(first.text).slice(0, MAX_FINDING_CHARS) } : {}) })
  if (verdict.kind === 'delta') {
    // A delta review stands in for a whole one only behind as many whole rounds as the process asks, each answered by every reviewer.
    if (round < rules.wholeRoundCap) return undefined
    const changed = verdict.files.flatMap((f) => [norm(f.path), ...(f.oldPath ? [norm(f.oldPath)] : [])])
    const blocking = rules.blocking.delta as readonly string[]
    const first = found.find((f) => blocking.includes(f.severity) && (f.files === null || f.files.some((file) => touches(file, changed)) || mentionsChanged(`${f.text}${f.more}`, changed)))
    return standing('delta', first, { deltaNumber })
  }
  const atCap = round >= rules.wholeRoundCap
  const blocking = (atCap ? rules.blocking.atCap : rules.blocking.beforeCap) as readonly string[]
  return standing(atCap ? 'at-cap' : 'before-cap', found.find((f) => blocking.includes(f.severity)), {})
}
