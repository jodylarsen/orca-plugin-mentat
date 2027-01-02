/**
 * What the findings of one review run mean under the owner's merge rules (docs/review-process.md): the
 * review process says which severities block at each stage, and the run folder has the answers. A
 * `verdict.json` holds no severity, so the answers of the reviewers who found something are read for
 * their `[Severity]` tags. A severity that cannot be read is no standing: the caller then treats the
 * findings as blocking. The text is the reviewers' and is never kept, only counted.
 */
import fs from 'node:fs'
import path from 'node:path'
import type { ReviewStanding } from './driver-types'
import type { VerdictFile } from './pr-review'
import type { ReviewProcess } from './pr-review-process'

/** The part of the review process this reads: the caps and what blocks at each stage. */
export type StandingRules = Pick<ReviewProcess, 'wholeRoundCap' | 'deltaReviewCap' | 'blocking'>

/** An answer larger than this is not read: a review has no need for it. */
const MAX_ANSWER_BYTES = 512 * 1024
const PROVIDER_NAME_RE = /^[A-Za-z0-9_-]{1,40}$/
const FINDING_RE = /^\s*(?:[-*+]\s+)?(?:\*\*|__)?\[(critical|high|medium|low)\](?:\*\*|__)?\s*(.*)$/i

interface Finding {
  severity: string
  /** The file it names, or null when it names none. */
  file: string | null
}

/** The file a finding names: the first code span, or a first word that looks like a path, without its line. */
function fileOf(rest: string): string | null {
  const span = /`([^`]+)`/.exec(rest)?.[1] ?? /^(\S*[/.]\S*)/.exec(rest)?.[1]
  if (!span) return null
  const file = span.replace(/:\d+(?:-\d+)?$/, '').replace(/^\.\//, '')
  return file || null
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

/** The findings of every reviewer who found something, or null when one of those answers cannot be read or holds no tag. */
function findingsOf(runDir: string, verdict: VerdictFile): Finding[] | null {
  const all: Finding[] = []
  for (const provider of verdict.providers.filter((p) => p.verdict === 'findings')) {
    if (!PROVIDER_NAME_RE.test(provider.name)) return null
    const text = readAnswer(path.join(runDir, `${provider.name}.md`))
    if (text === null) return null
    const found = text.split(/\r?\n/).flatMap((line) => {
      const m = FINDING_RE.exec(line)
      return m ? [{ severity: m[1].toLowerCase(), file: fileOf(m[2]) }] : []
    })
    if (found.length === 0) return null
    all.push(...found)
  }
  return all.length > 0 ? all : null
}

const norm = (p: string): string => p.replace(/^\.\//, '')

/**
 * The standing of a run that has findings, or undefined when it cannot be told. `deltaNumber` is the
 * place of a delta run among the delta reviews of the pull request. In a delta review a finding counts
 * only when it names a changed file or no file at all: one on unchanged code is filed, not fixed.
 */
export function standingOf(runDir: string, verdict: VerdictFile, round: number, deltaNumber: number, rules: StandingRules): ReviewStanding | undefined {
  const found = findingsOf(runDir, verdict)
  if (!found) return undefined
  if (verdict.kind === 'delta') {
    const changed = new Set(verdict.files.flatMap((f) => [norm(f.path), ...(f.oldPath ? [norm(f.oldPath)] : [])]))
    const blocking = rules.blocking.delta as readonly string[]
    const blocks = found.some((f) => blocking.includes(f.severity) && (f.file === null || changed.has(norm(f.file))))
    return { stage: 'delta', blocks, deltaNumber, deltaCap: rules.deltaReviewCap }
  }
  const atCap = round >= rules.wholeRoundCap
  const blocking = (atCap ? rules.blocking.atCap : rules.blocking.beforeCap) as readonly string[]
  return { stage: atCap ? 'at-cap' : 'before-cap', blocks: found.some((f) => blocking.includes(f.severity)) }
}
