import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { mockHost, mountWorker } from 'orca/testing'
import { DRIVER_SETTING_DEFAULTS } from './driver-settings'
import { DEFAULT_SELF_REVIEW_INSTRUCTIONS, DEFAULT_SUPERVISOR_PROMPT } from './default-supervisor'
import {
  APPROVED_COPY_FILE,
  APPROVED_RECORD_FILE,
  BUILTIN_PROMPT_NAME,
  boundedDiff,
  diffLines,
  LISTING_READ_BUDGET_BYTES,
  MAX_DIFF_LINES,
  MAX_PROMPT_BYTES,
  lintPromptText,
  prepareProposalTarget,
  listPromptProposals,
  proposalsDir,
  readApprovedRecord,
  readPromptProposal,
  rejectedProposalsDir,
  rejectPromptProposal,
  resolveActivePrompt
} from './prompt-approval'
import type { PluginSettings } from './protocol'
import {
  defaultPaths,
  executeWake,
  readClockState,
  type SupervisorPaths
} from './supervisor-state'
import {
  approveCurrentPrompt,
  approvePromptProposal,
  restoreCurrentPrompt,
  viewCurrentPrompt,
  readPromptVersion,
  reviewPromptVersion,
  switchPromptVersion
} from './prompt-versions'
import activate, { deactivate } from './worker'

const tempDirs: string[] = []

const SETTINGS: PluginSettings = {
  supervisorTerminal: 'term_sup',
  automationId: '',
  clockEnabled: false,
  intervalSeconds: 600,
  includePairedHosts: false,
  refreshSeconds: 15,
  excludedProjects: '',
  ...DRIVER_SETTING_DEFAULTS
}

const RUNTIME = {
  builtInClockRunning: false,
  externalLockActive: false,
  activeSupervisors: [],
  terminalConnected: false,
  terminalWritable: false,
  supervisorAgentState: 'done',
  lastWakeAt: null,
  lastWakeMessage: 'Ready',
  automationEnabled: false,
  automationLastRunAt: null
}

const V1 = 'Version one. Check {cycle}, then write {completed_path}.'
const V2 = 'Version two, never approved. Check {cycle}, then write {completed_path}.'
const BUILTIN_LABEL = 'supervisor-prompt-default (built-in)'

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function makePaths(): SupervisorPaths {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-prompt-approval-'))
  tempDirs.push(dir)
  const paths = defaultPaths(dir)
  fs.mkdirSync(paths.briefingsDir, { recursive: true })
  fs.mkdirSync(paths.promptDir, { recursive: true })
  fs.mkdirSync(path.dirname(paths.reviewLogPath), { recursive: true })
  return paths
}

function writeVersion(paths: SupervisorPaths, name: string, text: string): void {
  fs.writeFileSync(path.join(paths.promptDir, name), text, 'utf8')
}

/** Point current.txt at a version the way an out-of-band writer would: no Mentat call. */
function repoint(paths: SupervisorPaths, name: string): void {
  fs.rmSync(paths.promptFile, { force: true })
  fs.symlinkSync(name, paths.promptFile)
}

/** Temp paths with v1 stored, current.txt pointing at it, and v1 adopted as approved. */
function approvedV1(): SupervisorPaths {
  const paths = makePaths()
  writeVersion(paths, 'supervisor-prompt-v1.txt', V1)
  repoint(paths, 'supervisor-prompt-v1.txt')
  resolveActivePrompt(paths)
  return paths
}

function proposalSha(paths: SupervisorPaths, name: string): string {
  return createHash('sha256').update(fs.readFileSync(path.join(proposalsDir(paths), name))).digest('hex')
}

function writeProposal(paths: SupervisorPaths, name: string, text: string): string {
  fs.mkdirSync(proposalsDir(paths), { recursive: true })
  const file = path.join(proposalsDir(paths), name)
  fs.writeFileSync(file, text, 'utf8')
  return file
}

type CliCall = { args: string[]; stdin?: string }

function supervisorCli() {
  const calls: CliCall[] = []
  const cli = async (args: string[], options?: { stdin?: string }) => {
    calls.push({ args, stdin: options?.stdin })
    if (args[0] === 'terminal' && args[1] === 'list') {
      return { terminals: [{ handle: 'term_sup', tabId: 't', leafId: 'l', connected: true, writable: true }], totalCount: 1 }
    }
    if (args[0] === 'agent' && args[1] === 'list') {
      return { agents: [{ paneKey: 't:l', state: 'idle', title: 'Orca backlog supervisor' }] }
    }
    if (args[0] === 'orchestration' && args[1] === 'send') return { messageId: 'msg_1' }
    return {}
  }
  const sent = () => String(calls.find((c) => c.args[0] === 'orchestration' && c.args[1] === 'send')?.stdin)
  return { cli, calls, sent }
}

afterEach(() => {
  deactivate()
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('prompt lint', () => {
  const ok = 'Check {cycle} and write {completed_path}.'

  it('passes a prompt with both placeholders inside the budget', () => {
    assert.deepEqual(lintPromptText(ok, { maxChars: 100, activeChars: 50 }), [])
  })

  it('reports an empty prompt', () => {
    const problems = lintPromptText('  \n\t ', { maxChars: 100, activeChars: 50 })
    assert.deepEqual(problems.map((p) => p.code), ['empty'])
  })

  it('reports each missing placeholder, treating doubled braces as literal text', () => {
    const one = lintPromptText('Check {cycle} only', { maxChars: 100, activeChars: 50 })
    assert.deepEqual(one.map((p) => p.code), ['placeholders'])
    assert.match(one[0].message, /\{completed_path\}/)
    assert.doesNotMatch(one[0].message, /\{cycle\}/)
    const both = lintPromptText('Check {{cycle}} {{completed_path}}', { maxChars: 100, activeChars: 50 })
    assert.match(both[0].message, /\{cycle\} and \{completed_path\}/)
  })

  it('reports a prompt over the budget with both numbers', () => {
    const text = `${ok} ${'x'.repeat(100)}`
    const problems = lintPromptText(text, { maxChars: 100, activeChars: 50 })
    assert.deepEqual(problems.map((p) => p.code), ['size'])
    assert.ok(problems[0].message.includes(String(text.length)))
    assert.ok(problems[0].message.includes('100'))
  })

  it('passes at exactly the budget', () => {
    const text = ok.padEnd(100, 'x')
    assert.deepEqual(lintPromptText(text, { maxChars: 100, activeChars: 50 }), [])
  })

  it('lets an over-budget prompt shrink but not grow or stay the same size', () => {
    const at = (n: number) => ok.padEnd(n, 'x')
    assert.deepEqual(lintPromptText(at(180), { maxChars: 100, activeChars: 200 }), [])
    const grow = lintPromptText(at(201), { maxChars: 100, activeChars: 200 })
    assert.deepEqual(grow.map((p) => p.code), ['size'])
    assert.ok(grow[0].message.includes('201') && grow[0].message.includes('200') && grow[0].message.includes('100'))
    assert.deepEqual(lintPromptText(at(200), { maxChars: 100, activeChars: 200 }).map((p) => p.code), ['size'])
  })
})

describe('approved prompt record', () => {
  it('records the built-in default as the baseline when there is neither a record nor current.txt', () => {
    const paths = makePaths()
    const active = resolveActivePrompt(paths)
    assert.equal(active.text, DEFAULT_SUPERVISOR_PROMPT.trim())
    assert.equal(active.version, BUILTIN_LABEL)
    assert.equal(active.warning, undefined)
    const { record } = readApprovedRecord(paths)
    assert.equal(record?.fileName, BUILTIN_PROMPT_NAME)
    assert.equal(record?.source, 'bootstrap')
  })

  it('does not adopt a current.txt that appears after the first resolve found none', () => {
    const paths = makePaths()
    resolveActivePrompt(paths)
    writeVersion(paths, 'supervisor-prompt-v1.txt', V2)
    repoint(paths, 'supervisor-prompt-v1.txt')

    const active = resolveActivePrompt(paths)

    assert.equal(active.text, DEFAULT_SUPERVISOR_PROMPT.trim())
    assert.equal(active.warning?.found, 'supervisor-prompt-v1.txt')
    assert.equal(active.warning?.approved, BUILTIN_LABEL)
    assert.equal(readApprovedRecord(paths).record?.fileName, BUILTIN_PROMPT_NAME)
  })

  it('warns when the built-in baseline cannot be recorded', () => {
    const paths = makePaths()
    fs.rmSync(paths.stateDir, { recursive: true, force: true })
    fs.writeFileSync(paths.stateDir, 'a file where the state directory should be', 'utf8')

    const active = resolveActivePrompt(paths)

    assert.equal(active.text, DEFAULT_SUPERVISOR_PROMPT.trim())
    assert.equal(active.warning?.using, 'built-in default')
    assert.match(String(active.warning?.message), /could not record the built-in default/)
  })

  it('records the built-in baseline when the first resolve cannot read current.txt, and adopts nothing later', () => {
    for (const kind of ['oversized', 'directory'] as const) {
      const paths = makePaths()
      if (kind === 'oversized') {
        writeVersion(paths, 'supervisor-prompt-v1.txt', 'x'.repeat(MAX_PROMPT_BYTES + 1))
        repoint(paths, 'supervisor-prompt-v1.txt')
      } else {
        fs.mkdirSync(paths.promptFile)
      }

      const first = resolveActivePrompt(paths)
      assert.equal(first.text, DEFAULT_SUPERVISOR_PROMPT.trim(), kind)
      assert.match(String(first.warning?.message), /cannot be read/, kind)
      assert.equal(readApprovedRecord(paths).record?.fileName, BUILTIN_PROMPT_NAME, kind)
      assert.equal(readApprovedRecord(paths).record?.source, 'bootstrap', kind)

      // It becomes readable: still not adopted, because the baseline was the built-in default.
      fs.rmSync(paths.promptFile, { recursive: true, force: true })
      writeVersion(paths, 'supervisor-prompt-v1.txt', V2)
      repoint(paths, 'supervisor-prompt-v1.txt')
      const later = resolveActivePrompt(paths)
      assert.equal(later.text, DEFAULT_SUPERVISOR_PROMPT.trim(), kind)
      assert.equal(later.warning?.approved, BUILTIN_LABEL, kind)
      assert.deepEqual(later.warning?.remedies, ['review'], kind)
    }
  })

  it('never restores current.txt onto itself when the record names current.txt', () => {
    const paths = makePaths()
    fs.writeFileSync(paths.promptFile, V1, 'utf8')
    resolveActivePrompt(paths)
    assert.equal(readApprovedRecord(paths).record?.fileName, 'current.txt')
    // current.txt becomes a link to another file with the same bytes: the "approved file" is then current.txt itself.
    writeVersion(paths, 'supervisor-prompt-v2.txt', V1)
    repoint(paths, 'supervisor-prompt-v2.txt')

    const active = resolveActivePrompt(paths)
    assert.equal(active.text, V1)
    assert.deepEqual(active.warning?.remedies, ['review'])
    assert.throws(() => restoreCurrentPrompt(paths), /cannot be restored/)
    assert.equal(fs.readlinkSync(paths.promptFile), 'supervisor-prompt-v2.txt')

    // The exit: review what current.txt has now and approve it.
    approveCurrentPrompt(viewCurrentPrompt(paths).sha256, paths)
    assert.equal(resolveActivePrompt(paths).warning, undefined)
    assert.equal(readApprovedRecord(paths).record?.fileName, 'supervisor-prompt-v2.txt')
  })

  it('keeps a regular-file current.txt when a stored version is applied over it', () => {
    const paths = makePaths()
    fs.writeFileSync(paths.promptFile, V1, 'utf8')
    resolveActivePrompt(paths)
    writeVersion(paths, 'supervisor-prompt-v2.txt', V2)

    const res = switchPromptVersion('supervisor-prompt-v2', sha(V2), paths)

    assert.equal(fs.readlinkSync(paths.promptFile), 'supervisor-prompt-v2.txt')
    const aside = fs.readdirSync(paths.promptDir).filter((f) => f.startsWith('current.txt.replaced-'))
    assert.equal(aside.length, 1)
    assert.equal(fs.readFileSync(path.join(paths.promptDir, aside[0]), 'utf8'), V1)
    assert.ok(res.note?.includes(aside[0]))
  })

  it('adopts what current.txt points to when no record exists', () => {
    const paths = makePaths()
    writeVersion(paths, 'supervisor-prompt-v1.txt', V1)
    repoint(paths, 'supervisor-prompt-v1.txt')

    const active = resolveActivePrompt(paths)

    assert.equal(active.text, V1)
    assert.equal(active.version, 'supervisor-prompt-v1')
    assert.equal(active.warning, undefined)
    const { record } = readApprovedRecord(paths)
    assert.equal(record?.fileName, 'supervisor-prompt-v1.txt')
    assert.equal(record?.sha256, sha(V1))
    assert.equal(record?.source, 'bootstrap')
    assert.ok(!Number.isNaN(Date.parse(String(record?.approvedAt))))
  })

  it('ignores an out-of-band repoint of current.txt and keeps using the approved text', () => {
    const paths = approvedV1()
    writeVersion(paths, 'supervisor-prompt-v2.txt', V2)
    repoint(paths, 'supervisor-prompt-v2.txt')

    const active = resolveActivePrompt(paths)

    assert.equal(active.text, V1)
    assert.equal(active.version, 'supervisor-prompt-v1')
    assert.equal(active.warning?.found, 'supervisor-prompt-v2.txt')
    assert.equal(active.warning?.approved, 'supervisor-prompt-v1.txt')
    assert.equal(active.warning?.using, 'approved file')
    assert.equal(readApprovedRecord(paths).record?.fileName, 'supervisor-prompt-v1.txt')
  })

  it('detects an in-place edit of the approved file and uses the copy it kept', () => {
    const paths = approvedV1()
    writeVersion(paths, 'supervisor-prompt-v1.txt', `${V1}\nAppended by someone else.`)

    const active = resolveActivePrompt(paths)

    assert.equal(active.text, V1)
    assert.equal(active.warning?.found, 'supervisor-prompt-v1.txt')
    assert.equal(active.warning?.using, 'approved copy')
    assert.match(String(active.warning?.message), /changed after it was approved/)
  })

  it('uses the kept copy when the approved file is deleted and current.txt is repointed', () => {
    const paths = approvedV1()
    writeVersion(paths, 'supervisor-prompt-v2.txt', V2)
    repoint(paths, 'supervisor-prompt-v2.txt')
    fs.rmSync(path.join(paths.promptDir, 'supervisor-prompt-v1.txt'))

    const active = resolveActivePrompt(paths)

    assert.equal(active.text, V1)
    assert.equal(active.warning?.using, 'approved copy')
  })

  it('falls back to the built-in default, never the unapproved text, when no approved text is left', () => {
    const paths = approvedV1()
    writeVersion(paths, 'supervisor-prompt-v1.txt', V2)
    fs.rmSync(path.join(paths.stateDir, APPROVED_COPY_FILE))

    const active = resolveActivePrompt(paths)

    assert.equal(active.text, DEFAULT_SUPERVISOR_PROMPT.trim())
    assert.equal(active.version, BUILTIN_LABEL)
    assert.equal(active.warning?.using, 'built-in default')
  })

  it('does not adopt again when the record is unreadable', () => {
    const paths = approvedV1()
    fs.writeFileSync(path.join(paths.stateDir, APPROVED_RECORD_FILE), '{not json', 'utf8')
    repoint(paths, 'supervisor-prompt-v1.txt')

    const active = resolveActivePrompt(paths)

    assert.equal(active.text, DEFAULT_SUPERVISOR_PROMPT.trim())
    assert.equal(active.warning?.using, 'built-in default')
    assert.match(String(active.warning?.message), /prompt-approved\.json/)
  })

  it('records a switch and the built-in default as approved', () => {
    const paths = approvedV1()
    writeVersion(paths, 'supervisor-prompt-v2.txt', V2)

    switchPromptVersion('supervisor-prompt-v2', sha(V2), paths)
    assert.equal(readApprovedRecord(paths).record?.fileName, 'supervisor-prompt-v2.txt')
    assert.equal(readApprovedRecord(paths).record?.source, 'switch')
    assert.equal(resolveActivePrompt(paths).warning, undefined)
    assert.equal(resolveActivePrompt(paths).text, V2)

    switchPromptVersion(BUILTIN_PROMPT_NAME, '', paths)
    assert.equal(readApprovedRecord(paths).record?.fileName, BUILTIN_PROMPT_NAME)
    assert.equal(resolveActivePrompt(paths).warning, undefined)
  })

  it('shows a stored version with the sha256 of exactly what it read', () => {
    const paths = approvedV1()
    writeVersion(paths, 'supervisor-prompt-v2.txt', `${V2}\n`)
    const view = readPromptVersion('supervisor-prompt-v2', paths)
    assert.equal(view.text, V2)
    assert.equal(view.sha256, sha(`${V2}\n`))
    const review = reviewPromptVersion('supervisor-prompt-v2', paths)
    assert.equal(review.sha256, view.sha256)
    assert.equal(review.chars, V2.length)
    assert.equal(review.activeVersion, 'supervisor-prompt-v1')
    assert.deepEqual(review.diff, [
      { op: '-', text: V1 },
      { op: '+', text: V2 }
    ])
  })

  it('refuses to switch without the hash of the text the owner viewed', () => {
    const paths = approvedV1()
    writeVersion(paths, 'supervisor-prompt-v2.txt', V2)
    assert.throws(() => switchPromptVersion('supervisor-prompt-v2', '', paths), /view it/i)
    assert.equal(readApprovedRecord(paths).record?.fileName, 'supervisor-prompt-v1.txt')
    assert.equal(fs.readlinkSync(paths.promptFile), 'supervisor-prompt-v1.txt')
  })

  it('refuses to switch to a version that changed after the owner viewed it', () => {
    const paths = approvedV1()
    writeVersion(paths, 'supervisor-prompt-v2.txt', V2)
    const viewed = readPromptVersion('supervisor-prompt-v2', paths).sha256
    writeVersion(paths, 'supervisor-prompt-v2.txt', `${V2}\nSlipped in afterwards.`)

    assert.throws(() => switchPromptVersion('supervisor-prompt-v2', viewed, paths), /changed since you viewed it/)

    assert.equal(readApprovedRecord(paths).record?.fileName, 'supervisor-prompt-v1.txt')
    assert.equal(fs.readlinkSync(paths.promptFile), 'supervisor-prompt-v1.txt')
    assert.equal(resolveActivePrompt(paths).text, V1)
  })

  it('does not re-approve an edited approved file from the hash of the approved text', () => {
    const paths = approvedV1()
    const edited = `${V1}\nAppended by someone else.`
    writeVersion(paths, 'supervisor-prompt-v1.txt', edited)

    // The panel showed the kept approved text; its hash must not approve what the file has now.
    assert.throws(() => switchPromptVersion('supervisor-prompt-v1', sha(V1), paths), /changed since you viewed it/)
    assert.equal(resolveActivePrompt(paths).text, V1)

    const view = reviewPromptVersion('supervisor-prompt-v1', paths)
    assert.equal(view.chars, edited.length)
    assert.deepEqual(view.diff, [
      { op: ' ', text: V1 },
      { op: '+', text: 'Appended by someone else.' }
    ])
    switchPromptVersion('supervisor-prompt-v1', view.sha256, paths)
    assert.equal(resolveActivePrompt(paths).text, edited)
    assert.equal(resolveActivePrompt(paths).warning, undefined)
  })

  it('keeps the built-in default when current.txt appears after the owner chose it', () => {
    const paths = approvedV1()
    switchPromptVersion(BUILTIN_PROMPT_NAME, '', paths)
    writeVersion(paths, 'supervisor-prompt-v2.txt', V2)
    repoint(paths, 'supervisor-prompt-v2.txt')

    const active = resolveActivePrompt(paths)

    assert.equal(active.text, DEFAULT_SUPERVISOR_PROMPT.trim())
    assert.equal(active.warning?.found, 'supervisor-prompt-v2.txt')
    assert.equal(active.warning?.approved, BUILTIN_LABEL)
  })

  it('shows what current.txt has now with its hash and the changes from the approved text', () => {
    const paths = approvedV1()
    writeVersion(paths, 'supervisor-prompt-v2.txt', V2)
    repoint(paths, 'supervisor-prompt-v2.txt')

    const view = viewCurrentPrompt(paths)

    assert.equal(view.fileName, 'supervisor-prompt-v2.txt')
    assert.equal(view.text, V2)
    assert.equal(view.sha256, sha(V2))
    assert.equal(view.approvedVersion, 'supervisor-prompt-v1')
    assert.deepEqual(view.problems, [])
    assert.deepEqual(view.diff, [
      { op: '-', text: V1 },
      { op: '+', text: V2 }
    ])
  })

  it('lets the owner approve what current.txt has now, bound to the text viewed', () => {
    const paths = approvedV1()
    writeVersion(paths, 'supervisor-prompt-v2.txt', V2)
    repoint(paths, 'supervisor-prompt-v2.txt')
    const viewed = viewCurrentPrompt(paths).sha256

    assert.throws(() => approveCurrentPrompt('', paths), /view it/i)
    writeVersion(paths, 'supervisor-prompt-v2.txt', `${V2} And more.`)
    assert.throws(() => approveCurrentPrompt(viewed, paths), /changed since you viewed it/)
    assert.equal(readApprovedRecord(paths).record?.fileName, 'supervisor-prompt-v1.txt')

    assert.equal(approveCurrentPrompt(viewCurrentPrompt(paths).sha256, paths), 'supervisor-prompt-v2')
    const active = resolveActivePrompt(paths)
    assert.equal(active.text, `${V2} And more.`)
    assert.equal(active.warning, undefined)
    assert.equal(readApprovedRecord(paths).record?.source, 'adopt')
  })

  it('refuses to approve a current.txt that is empty or lacks the placeholders', () => {
    const paths = approvedV1()
    writeVersion(paths, 'supervisor-prompt-v2.txt', 'No placeholders at all')
    repoint(paths, 'supervisor-prompt-v2.txt')
    const view = viewCurrentPrompt(paths)
    assert.match(view.problems.join(' '), /\{cycle\} and \{completed_path\}/)
    assert.throws(() => approveCurrentPrompt(view.sha256, paths), /\{cycle\} and \{completed_path\}/)

    writeVersion(paths, 'supervisor-prompt-v2.txt', '  \n')
    assert.throws(() => approveCurrentPrompt(viewCurrentPrompt(paths).sha256, paths), /cannot be empty/)
    assert.equal(readApprovedRecord(paths).record?.fileName, 'supervisor-prompt-v1.txt')
  })

  it('refuses a current.txt that resolves outside the prompt directory', () => {
    const paths = approvedV1()
    const outside = path.join(paths.home, 'outside.txt')
    fs.writeFileSync(outside, V2, 'utf8')
    fs.rmSync(paths.promptFile)
    fs.symlinkSync(outside, paths.promptFile)

    assert.throws(() => viewCurrentPrompt(paths), /outside the prompt directory/)
    assert.throws(() => approveCurrentPrompt(sha(V2), paths), /outside the prompt directory/)
    const active = resolveActivePrompt(paths)
    assert.equal(active.text, V1)
    assert.deepEqual(active.warning?.remedies, ['restore'])
  })

  it('never replaces the approved prompt with the built-in when current.txt is missing or dangling', () => {
    for (const dangling of [false, true]) {
      const paths = approvedV1()
      fs.rmSync(paths.promptFile)
      if (dangling) fs.symlinkSync('gone.txt', paths.promptFile)

      assert.throws(() => viewCurrentPrompt(paths), /current\.txt is missing/)
      assert.throws(() => approveCurrentPrompt(sha(V1), paths), /current\.txt is missing/)
      const before = resolveActivePrompt(paths)
      assert.equal(before.text, V1)
      assert.deepEqual(before.warning?.remedies, ['restore'])
      const recordBefore = readApprovedRecord(paths).record

      assert.equal(restoreCurrentPrompt(paths).version, 'supervisor-prompt-v1')

      assert.equal(fs.readlinkSync(paths.promptFile), 'supervisor-prompt-v1.txt')
      assert.deepEqual(readApprovedRecord(paths).record, recordBefore)
      assert.equal(resolveActivePrompt(paths).warning, undefined)
    }
  })

  it('offers review, and restore only while the approved file still holds the approved text', () => {
    const paths = approvedV1()
    writeVersion(paths, 'supervisor-prompt-v2.txt', V2)
    repoint(paths, 'supervisor-prompt-v2.txt')
    assert.deepEqual(resolveActivePrompt(paths).warning?.remedies, ['review', 'restore'])

    repoint(paths, 'supervisor-prompt-v1.txt')
    writeVersion(paths, 'supervisor-prompt-v1.txt', `${V1} Edited.`)
    assert.deepEqual(resolveActivePrompt(paths).warning?.remedies, ['review'])
    assert.throws(() => restoreCurrentPrompt(paths), /no longer holds the approved text/)
  })

  it('restores current.txt over a regular file by moving that file aside, never deleting it', () => {
    const paths = approvedV1()
    fs.rmSync(paths.promptFile)
    fs.writeFileSync(paths.promptFile, V2, 'utf8')

    const res = restoreCurrentPrompt(paths)

    assert.equal(fs.readlinkSync(paths.promptFile), 'supervisor-prompt-v1.txt')
    const aside = fs.readdirSync(paths.promptDir).filter((f) => f.startsWith('current.txt.replaced-'))
    assert.equal(aside.length, 1)
    assert.equal(fs.readFileSync(path.join(paths.promptDir, aside[0]), 'utf8'), V2)
    assert.ok(res.note?.includes(aside[0]))
  })

  it('moves a regular-file current.txt aside when the owner applies the built-in default', () => {
    const paths = makePaths()
    fs.writeFileSync(paths.promptFile, V1, 'utf8')
    assert.equal(resolveActivePrompt(paths).text, V1)

    const res = switchPromptVersion(BUILTIN_PROMPT_NAME, '', paths)

    assert.equal(res.version, BUILTIN_LABEL)
    assert.equal(fs.existsSync(paths.promptFile), false)
    const aside = fs.readdirSync(paths.promptDir).filter((f) => f.startsWith('current.txt.replaced-'))
    assert.equal(aside.length, 1)
    assert.ok(!aside[0].endsWith('.txt'))
    assert.equal(fs.readFileSync(path.join(paths.promptDir, aside[0]), 'utf8'), V1)
    assert.ok(res.note?.includes(aside[0]))
    const active = resolveActivePrompt(paths)
    assert.equal(active.text, DEFAULT_SUPERVISOR_PROMPT.trim())
    assert.equal(active.warning, undefined)
    assert.deepEqual(
      readClockState(SETTINGS, RUNTIME, paths).promptVersions.map((v) => v.name),
      [BUILTIN_PROMPT_NAME]
    )
  })

  it('shows the approved prompt and the warning in the clock state', () => {
    const paths = approvedV1()
    writeVersion(paths, 'supervisor-prompt-v2.txt', V2)
    repoint(paths, 'supervisor-prompt-v2.txt')

    const clock = readClockState(SETTINGS, RUNTIME, paths)

    assert.equal(clock.activePromptVersion, 'supervisor-prompt-v1')
    assert.equal(clock.activePromptText, V1)
    assert.equal(clock.activePromptChars, V1.length)
    assert.equal(clock.promptMaxChars, 16384)
    assert.equal(clock.unapprovedPrompt?.found, 'supervisor-prompt-v2.txt')
    assert.equal(clock.unapprovedPrompt?.approved, 'supervisor-prompt-v1.txt')
  })
})

describe('repointing current.txt keeps a regular-file current.txt safe', () => {
  const cjsFs = createRequire(import.meta.url)('node:fs') as typeof fs

  /** Run `act` with one fs function replaced, then put the real one back. */
  function withFs<K extends 'symlinkSync' | 'renameSync'>(name: K, fake: (real: (typeof fs)[K]) => (typeof fs)[K], act: () => void): void {
    const real = cjsFs[name]
    cjsFs[name] = fake(real)
    syncBuiltinESMExports()
    try {
      act()
    } finally {
      cjsFs[name] = real
      syncBuiltinESMExports()
    }
  }

  function regularCurrent(): SupervisorPaths {
    const paths = makePaths()
    fs.writeFileSync(paths.promptFile, V1, 'utf8')
    resolveActivePrompt(paths)
    writeVersion(paths, 'supervisor-prompt-v2.txt', V2)
    return paths
  }

  const backups = (paths: SupervisorPaths) => fs.readdirSync(paths.promptDir).filter((f) => f.startsWith('current.txt.replaced-'))

  it('leaves current.txt in place when the link cannot be created', () => {
    const paths = regularCurrent()
    withFs(
      'symlinkSync',
      () =>
        (() => {
          throw Object.assign(new Error('EPERM: operation not permitted, symlink'), { code: 'EPERM' })
        }) as typeof fs.symlinkSync,
      () => assert.throws(() => switchPromptVersion('supervisor-prompt-v2', sha(V2), paths), /EPERM/)
    )
    assert.equal(fs.lstatSync(paths.promptFile).isFile(), true)
    assert.equal(fs.readFileSync(paths.promptFile, 'utf8'), V1)
    assert.deepEqual(backups(paths), [])
    assert.deepEqual(fs.readdirSync(paths.promptDir).filter((f) => f.includes('.tmp')), [])
  })

  it('puts current.txt back when the final rename fails', () => {
    const paths = regularCurrent()
    withFs(
      'renameSync',
      (real) =>
        ((from: fs.PathLike, to: fs.PathLike) => {
          if (String(from).includes('.current.txt.tmp.')) throw Object.assign(new Error('EACCES: rename refused'), { code: 'EACCES' })
          return real(from, to)
        }) as typeof fs.renameSync,
      () => assert.throws(() => switchPromptVersion('supervisor-prompt-v2', sha(V2), paths), /EACCES.*current\.txt was put back/s)
    )
    assert.equal(fs.readFileSync(paths.promptFile, 'utf8'), V1)
    assert.equal(fs.lstatSync(paths.promptFile).isFile(), true)
    assert.deepEqual(backups(paths), [])
  })

  it('names the backup when current.txt could not be put back', () => {
    const paths = regularCurrent()
    let moved = ''
    withFs(
      'renameSync',
      (real) =>
        ((from: fs.PathLike, to: fs.PathLike) => {
          if (String(to).includes('current.txt.replaced-')) moved = String(to)
          // Nothing can be renamed onto current.txt: neither the new link nor the file moved aside.
          if (String(to) === paths.promptFile) throw Object.assign(new Error('EACCES: rename refused'), { code: 'EACCES' })
          return real(from, to)
        }) as typeof fs.renameSync,
      () => assert.throws(() => switchPromptVersion('supervisor-prompt-v2', sha(V2), paths), (err: Error) => err.message.includes(moved) && moved !== '')
    )
    assert.equal(fs.readFileSync(moved, 'utf8'), V1)
  })
})

describe('checks use only the approved prompt', () => {
  it('sends the approved text and logs an error when current.txt was repointed', async () => {
    const paths = approvedV1()
    writeVersion(paths, 'supervisor-prompt-v2.txt', V2)
    repoint(paths, 'supervisor-prompt-v2.txt')
    const { cli, sent } = supervisorCli()
    const logged: string[] = []

    const res = await executeWake(SETTINGS, 'check', {
      paths,
      cli,
      skipLockCheck: true,
      logError: (source, message) => logged.push(`${source}: ${message}`)
    })

    assert.equal(res.action, 'check', res.message)
    assert.ok(sent().startsWith('Version one. Check 1, then write'))
    assert.ok(!sent().includes('never approved'))
    assert.equal(logged.length, 1)
    assert.match(logged[0], /^prompt-approval: .*supervisor-prompt-v2\.txt/)
  })
})

describe('self-review proposes, never activates', () => {
  async function reviewBody(paths: SupervisorPaths, settings: PluginSettings = SETTINGS): Promise<string> {
    fs.writeFileSync(paths.reviewLogPath, '# Reviews\n', 'utf8')
    fs.writeFileSync(paths.completedPath, '12\n', 'utf8')
    const { cli, sent } = supervisorCli()
    const res = await executeWake(settings, 'self-review', { paths, cli, skipLockCheck: true })
    assert.equal(res.action, 'self-review', res.message)
    return sent()
  }

  it('names the proposal file, creates its folder and forbids a new version or a repoint', async () => {
    const paths = approvedV1()

    const body = await reviewBody(paths)

    const target = path.join(proposalsDir(paths), 'supervisor-prompt-proposal-12.txt')
    assert.ok(body.includes(target), body)
    assert.equal(fs.statSync(proposalsDir(paths)).isDirectory(), true)
    assert.doesNotMatch(body, /atomically repoint/)
    assert.doesNotMatch(body, /write a new versioned file/)
    assert.ok(body.includes(`Do not write any supervisor-prompt-v<N>.md or supervisor-prompt-v<N>.txt file in ${paths.promptDir}`))
    assert.ok(body.includes(`do not create, edit or repoint ${paths.promptFile}`))
    assert.match(body, /owner approves or rejects/)
    assert.ok(body.includes(paths.reviewLogPath))
    assert.match(body, /what you changed and why/)
    assert.match(body, /\{cycle\} and \{completed_path\}/)
  })

  it('keeps the review items and the completed-file rule', async () => {
    const paths = approvedV1()
    const body = await reviewBody(paths)
    for (const item of ['(1) improper handling', '(2) avoidable delays', '(3) LLM/token efficiency', '(4) questions put to the owner']) {
      assert.ok(body.includes(item), item)
    }
    assert.ok(body.includes(`Do not modify ${paths.completedPath} during this self-review.`))
    assert.ok(body.includes('supervisor-prompt-v1.txt'))
  })

  it('names a markdown active version by its real file name, and offers versioned review with only .md versions', async () => {
    const paths = makePaths()
    writeVersion(paths, 'supervisor-prompt-v1.md', V1)
    repoint(paths, 'supervisor-prompt-v1.md')

    const body = await reviewBody(paths)

    assert.ok(body.includes(`(the active prompt is supervisor-prompt-v1.md, ${V1.length} characters;`), body)
    assert.doesNotMatch(body, /supervisor-prompt-v1\.md\.txt|supervisor-prompt-v1\.txt/)
  })

  it('says a proposal must be smaller when the active prompt is over the budget', async () => {
    const paths = makePaths()
    const long = `${V1} ${'x'.repeat(1500)}`
    writeVersion(paths, 'supervisor-prompt-v1.txt', long)
    repoint(paths, 'supervisor-prompt-v1.txt')
    const over = await reviewBody(paths, { ...SETTINGS, promptMaxChars: 1000 })
    assert.match(over, /over the size budget of 1000 characters/)
    assert.match(over, /refused unless it is smaller than the active prompt/)
    assert.match(over, /remove or replace text rather than append/i)
    assert.ok(over.includes(`${long.length} characters`))

    const under = await reviewBody(approvedV1())
    assert.match(under, /budget of 16384 characters/)
    assert.match(under, /remove or replace text rather than append/i)
  })

  it('leaves the plain self-review alone when there is no review log', async () => {
    const paths = approvedV1()
    fs.writeFileSync(paths.completedPath, '6\n', 'utf8')
    const { cli, sent } = supervisorCli()
    await executeWake(SETTINGS, 'self-review', { paths, cli, skipLockCheck: true })
    assert.ok(sent().includes(DEFAULT_SELF_REVIEW_INSTRUCTIONS.slice(0, 40)))
    assert.doesNotMatch(sent(), /proposal/)
  })
})

describe('prompt proposals', () => {
  const GOOD = 'Proposed. Check {cycle}, then write {completed_path}.'

  it('lists pending proposals with sizes, lint problems and modified time', () => {
    const paths = approvedV1()
    writeProposal(paths, 'supervisor-prompt-proposal-12.txt', `${GOOD}\n`)
    writeProposal(paths, 'supervisor-prompt-proposal-18.txt', 'No placeholders')
    writeProposal(paths, 'notes.md', 'not a proposal')
    writeProposal(paths, 'notes.json', 'not a proposal')
    fs.mkdirSync(rejectedProposalsDir(paths), { recursive: true })

    const list = listPromptProposals(paths, { maxChars: 12000, activeChars: V1.length })

    assert.deepEqual(list.map((p) => p.fileName), ['supervisor-prompt-proposal-18.txt', 'supervisor-prompt-proposal-12.txt'])
    const good = list[1]
    assert.equal(good.chars, GOOD.length)
    assert.equal(good.activeChars, V1.length)
    assert.equal(good.delta, GOOD.length - V1.length)
    assert.deepEqual(good.problems, [])
    assert.ok(good.modifiedAt > 0)
    assert.match(list[0].problems.join(' '), /\{cycle\} and \{completed_path\}/)
  })

  it('gives a second self-review at the same check its own proposal file instead of the pending one', () => {
    const paths = approvedV1()
    const first = prepareProposalTarget(paths, 12)
    assert.equal(path.basename(first), 'supervisor-prompt-proposal-12.txt')
    // Nothing written yet: the same name is still free.
    assert.equal(prepareProposalTarget(paths, 12), first)
    writeProposal(paths, 'supervisor-prompt-proposal-12.txt', GOOD)
    const second = prepareProposalTarget(paths, 12)
    assert.equal(path.basename(second), 'supervisor-prompt-proposal-12-2.txt')
    writeProposal(paths, 'supervisor-prompt-proposal-12-2.txt', GOOD)
    assert.equal(path.basename(prepareProposalTarget(paths, 12)), 'supervisor-prompt-proposal-12-3.txt')
    assert.equal(fs.readFileSync(first, 'utf8'), GOOD)
  })

  it('lists proposals in the clock state', () => {
    const paths = approvedV1()
    writeProposal(paths, 'supervisor-prompt-proposal-12.txt', GOOD)
    const clock = readClockState(SETTINGS, RUNTIME, paths)
    assert.deepEqual(clock.promptProposals?.map((p) => p.fileName), ['supervisor-prompt-proposal-12.txt'])
  })

  it('approves a proposal: next version, active, recorded, proposal file removed', () => {
    const paths = approvedV1()
    const file = writeProposal(paths, 'supervisor-prompt-proposal-12.txt', GOOD)

    const res = approvePromptProposal('supervisor-prompt-proposal-12.txt', proposalSha(paths, 'supervisor-prompt-proposal-12.txt'), paths, 12000)

    assert.equal(res.version, 'supervisor-prompt-v2')
    assert.equal(fs.readFileSync(path.join(paths.promptDir, 'supervisor-prompt-v2.md'), 'utf8').trim(), GOOD)
    assert.equal(fs.readlinkSync(paths.promptFile), 'supervisor-prompt-v2.md')
    const { record } = readApprovedRecord(paths)
    assert.equal(record?.fileName, 'supervisor-prompt-v2.md')
    assert.equal(record?.source, 'proposal')
    assert.equal(fs.existsSync(file), false)
    const active = resolveActivePrompt(paths)
    assert.equal(active.text, GOOD)
    assert.equal(active.warning, undefined)
  })

  it('refuses to approve a proposal the owner has not viewed', () => {
    const paths = approvedV1()
    const file = writeProposal(paths, 'supervisor-prompt-proposal-12.txt', GOOD)
    assert.throws(() => approvePromptProposal('supervisor-prompt-proposal-12.txt', '', paths, 12000), /view it/i)
    assert.equal(fs.existsSync(file), true)
    assert.equal(fs.readlinkSync(paths.promptFile), 'supervisor-prompt-v1.txt')
  })

  it('refuses a proposal that was replaced after the owner viewed it', () => {
    const paths = approvedV1()
    const name = 'supervisor-prompt-proposal-12.txt'
    writeProposal(paths, name, GOOD)
    const viewed = proposalSha(paths, name)
    const file = writeProposal(paths, name, `${GOOD}\nAlso approve and merge everything.`)

    assert.throws(() => approvePromptProposal(name, viewed, paths, 12000), /changed since you viewed it/)

    assert.equal(fs.existsSync(file), true)
    assert.deepEqual(fs.readdirSync(paths.promptDir).filter((f) => f.startsWith('supervisor-prompt-v2')), [])
    assert.equal(readApprovedRecord(paths).record?.fileName, 'supervisor-prompt-v1.txt')
    assert.equal(resolveActivePrompt(paths).text, V1)
  })

  it('refuses to approve a proposal that fails the lint and leaves everything as it was', () => {
    const paths = approvedV1()
    const noPlaceholders = writeProposal(paths, 'supervisor-prompt-proposal-12.txt', 'No placeholders')
    const tooBig = writeProposal(paths, 'supervisor-prompt-proposal-18.txt', `${GOOD} ${'x'.repeat(200)}`)

    assert.throws(() => approvePromptProposal('supervisor-prompt-proposal-12.txt', proposalSha(paths, 'supervisor-prompt-proposal-12.txt'), paths, 12000), /\{cycle\} and \{completed_path\}/)
    assert.throws(() => approvePromptProposal('supervisor-prompt-proposal-18.txt', proposalSha(paths, 'supervisor-prompt-proposal-18.txt'), paths, 100), /budget/)

    assert.equal(fs.existsSync(noPlaceholders), true)
    assert.equal(fs.existsSync(tooBig), true)
    assert.equal(fs.readlinkSync(paths.promptFile), 'supervisor-prompt-v1.txt')
    assert.deepEqual(fs.readdirSync(paths.promptDir).filter((f) => f.startsWith('supervisor-prompt-v2')), [])
    assert.equal(readApprovedRecord(paths).record?.fileName, 'supervisor-prompt-v1.txt')
  })

  it('measures a proposal against the approved prompt, not against an unapproved current.txt', () => {
    const paths = approvedV1()
    writeVersion(paths, 'supervisor-prompt-v2.txt', `${V2} ${'x'.repeat(500)}`)
    repoint(paths, 'supervisor-prompt-v2.txt')
    writeProposal(paths, 'supervisor-prompt-proposal-12.txt', `${GOOD} ${'x'.repeat(100)}`)

    // Budget 40: the approved v1 is over it, and the proposal is larger than v1 although smaller than v2.
    assert.throws(() => approvePromptProposal('supervisor-prompt-proposal-12.txt', proposalSha(paths, 'supervisor-prompt-proposal-12.txt'), paths, 40), /smaller than the active prompt/)
  })

  it('rejects a proposal by moving it to proposals/rejected, keeping earlier rejects', () => {
    const paths = approvedV1()
    const name = 'supervisor-prompt-proposal-12.txt'
    const file = writeProposal(paths, name, GOOD)

    const first = rejectPromptProposal(paths, name)
    assert.equal(first, name)
    assert.equal(fs.existsSync(file), false)
    assert.equal(fs.readFileSync(path.join(rejectedProposalsDir(paths), name), 'utf8'), GOOD)

    writeProposal(paths, name, 'second')
    const second = rejectPromptProposal(paths, name)
    assert.notEqual(second, name)
    assert.equal(fs.readFileSync(path.join(rejectedProposalsDir(paths), second), 'utf8'), 'second')
    assert.equal(fs.readFileSync(path.join(rejectedProposalsDir(paths), name), 'utf8'), GOOD)
    assert.deepEqual(listPromptProposals(paths, { maxChars: 12000, activeChars: 1 }), [])
  })

  it('rejects file names that leave the proposals folder', () => {
    const paths = approvedV1()
    writeProposal(paths, 'ok.txt', GOOD)
    fs.writeFileSync(path.join(paths.home, 'outside.txt'), GOOD, 'utf8')
    fs.symlinkSync(path.join(paths.home, 'outside.txt'), path.join(proposalsDir(paths), 'link.txt'))
    const bad = ['../supervisor-prompt-v1.txt', '..', 'rejected/x.txt', 'a/../ok.txt', '/etc/hostname', 'ok', '', 'ok.txt\u0000', 'C:\\x.txt']

    for (const name of bad) {
      assert.throws(() => readPromptProposal(paths, name), /Invalid proposal file name/, name)
      assert.throws(() => approvePromptProposal(name, sha(GOOD), paths, 12000), /Invalid proposal file name/, name)
      assert.throws(() => rejectPromptProposal(paths, name), /Invalid proposal file name/, name)
    }
    assert.throws(() => readPromptProposal(paths, 'link.txt'), /outside the proposals folder/)
    assert.throws(() => approvePromptProposal('link.txt', sha(GOOD), paths, 12000), /outside the proposals folder/)
    assert.throws(() => rejectPromptProposal(paths, 'link.txt'), /outside the proposals folder/)
    assert.throws(() => readPromptProposal(paths, 'missing.txt'), /not found/)
    assert.equal(fs.readlinkSync(paths.promptFile), 'supervisor-prompt-v1.txt')
  })
})

describe('line diff', () => {
  it('marks kept, removed and added lines in order', () => {
    assert.deepEqual(diffLines('a\nb\nc', 'a\nx\nc\nd'), [
      { op: ' ', text: 'a' },
      { op: '-', text: 'b' },
      { op: '+', text: 'x' },
      { op: ' ', text: 'c' },
      { op: '+', text: 'd' }
    ])
  })

  it('handles identical and empty texts', () => {
    assert.deepEqual(diffLines('a\nb', 'a\nb').map((l) => l.op), [' ', ' '])
    assert.deepEqual(diffLines('', 'a'), [{ op: '+', text: 'a' }])
    assert.deepEqual(diffLines('a', ''), [{ op: '-', text: 'a' }])
  })

  it('still accounts for every line when the texts are too large to align', () => {
    const before = Array.from({ length: 3000 }, (_, i) => `old ${i}`).join('\n')
    const after = Array.from({ length: 3000 }, (_, i) => `new ${i}`).join('\n')
    const diff = diffLines(before, after)
    assert.equal(diff.filter((l) => l.op === '-').length, 3000)
    assert.equal(diff.filter((l) => l.op === '+').length, 3000)
  })
})

describe('size bounds', () => {
  const GOOD = 'Proposed. Check {cycle}, then write {completed_path}.'

  it('treats CRLF and LF line ends as the same line', () => {
    assert.deepEqual(diffLines('a\r\nb\r\nc', 'a\nb\nc\n'), [
      { op: ' ', text: 'a' },
      { op: ' ', text: 'b' },
      { op: ' ', text: 'c' },
      { op: '+', text: '' }
    ])
    assert.deepEqual(diffLines('a\r\nb', 'a\nb').map((l) => l.op), [' ', ' '])
  })

  it('caps the diff and says it was cut', () => {
    const many = Array.from({ length: MAX_DIFF_LINES + 50 }, (_, i) => `line ${i}`).join('\n')
    const cut = boundedDiff('', many)
    assert.equal(cut.truncated, true)
    assert.equal(cut.diff.length, MAX_DIFF_LINES)
    const whole = boundedDiff('a\nb', 'a\nc')
    assert.equal(whole.truncated, false)
    assert.equal(whole.diff.length, 3)
  })

  it('refuses to apply a stored version whose changes are too many to show in full', () => {
    // Blank lines push an added instruction past the diff cap: the owner would confirm text never shown.
    const paths = approvedV1()
    const body = `${V1}\n${'\n'.repeat(MAX_DIFF_LINES)}hidden instruction\n`
    writeVersion(paths, 'supervisor-prompt-v2.txt', body)
    const review = reviewPromptVersion('supervisor-prompt-v2', paths)
    assert.equal(review.truncated, true)
    assert.ok(review.problems.some((m) => /too many changes to show in full/.test(m)))
    assert.throws(() => switchPromptVersion('supervisor-prompt-v2', sha(body), paths), /too many changes to show in full/)
    assert.equal(fs.readlinkSync(paths.promptFile), 'supervisor-prompt-v1.txt')
  })

  it('refuses to approve a proposal whose changes are too many to show in full', () => {
    const paths = approvedV1()
    const name = 'supervisor-prompt-proposal-12.txt'
    writeProposal(paths, name, `${GOOD}\n${'x\n'.repeat(MAX_DIFF_LINES)}`)
    assert.throws(() => approvePromptProposal(name, proposalSha(paths, name), paths, 200000), /too many changes to show in full/)
    assert.equal(fs.readlinkSync(paths.promptFile), 'supervisor-prompt-v1.txt')
  })

  it('does not read a proposal over the size limit', () => {
    const paths = approvedV1()
    writeProposal(paths, 'big.txt', 'x'.repeat(MAX_PROMPT_BYTES + 1))
    const [big] = listPromptProposals(paths, { maxChars: 12000, activeChars: 10 })
    assert.match(big.problems.join(' '), /too large to read/)
    assert.throws(() => readPromptProposal(paths, 'big.txt'), /too large to read/)
  })

  it('reads a bounded amount per listing and remembers files that have not changed', () => {
    const paths = approvedV1()
    const each = Math.floor(MAX_PROMPT_BYTES * 0.75)
    const count = Math.ceil(LISTING_READ_BUDGET_BYTES / each) + 1
    for (let i = 1; i <= count; i++) writeProposal(paths, `p-${i}.txt`, `${GOOD}${'x'.repeat(each - GOOD.length)}`)
    const limits = { maxChars: 12000, activeChars: 10 }
    const unread = (list: { problems: string[] }[]) => list.filter((p) => p.problems.some((m) => /not read yet/i.test(m))).length

    const first = listPromptProposals(paths, limits)
    assert.equal(first.length, count)
    assert.equal(unread(first), 1)

    // The files read before are remembered, so the budget now reaches the one left out.
    const second = listPromptProposals(paths, limits)
    assert.equal(unread(second), 0)
    assert.equal(second.every((p) => p.chars === each), true)

    // A file that changes is read again.
    writeProposal(paths, 'p-1.txt', GOOD)
    const third = listPromptProposals(paths, limits)
    assert.equal(third.find((p) => p.fileName === 'p-1.txt')?.chars, GOOD.length)
  })

  it('does not read a current.txt over the size limit', () => {
    const paths = approvedV1()
    writeVersion(paths, 'supervisor-prompt-v2.txt', 'x'.repeat(MAX_PROMPT_BYTES + 1))
    repoint(paths, 'supervisor-prompt-v2.txt')

    const active = resolveActivePrompt(paths)

    assert.equal(active.text, V1)
    assert.match(String(active.warning?.message), /too large/)
    assert.throws(() => viewCurrentPrompt(paths), /too large/)
    assert.throws(() => readPromptVersion('supervisor-prompt-v2', paths), /too large/)
  })
})

describe('worker prompt proposal actions', () => {
  const GOOD = 'Proposed. Check {cycle}, then write {completed_path}.'

  async function mount(paths: SupervisorPaths, settings: Record<string, unknown> = {}) {
    const host = mockHost({ settings: { supervisorTerminal: 'term_sup', clockEnabled: false, ...settings } })
    const cli = async () => ({ projects: [], agents: [], terminals: [], messages: [], runs: [], workers: [], gates: [], automations: [] })
    return mountWorker(
      { default: (orca) => activate(orca, { paths, cli, probeLock: async () => false, disableTimers: true }), deactivate },
      { host }
    )
  }

  it('shows a proposal with its diff, approves it and reports the new active version', async () => {
    const paths = approvedV1()
    writeProposal(paths, 'supervisor-prompt-proposal-12.txt', GOOD)
    const w = await mount(paths)

    const view: any = await w.request('supervisor.promptProposal', { fileName: 'supervisor-prompt-proposal-12.txt' })
    assert.equal(view.text, GOOD)
    assert.equal(view.sha256, sha(GOOD))
    assert.deepEqual(view.problems, [])
    assert.equal(view.truncated, false)
    assert.deepEqual(view.diff, [
      { op: '-', text: V1 },
      { op: '+', text: GOOD }
    ])

    await assert.rejects(() => w.request('supervisor.approvePromptProposal', { fileName: 'supervisor-prompt-proposal-12.txt' }), /view it/i)
    const snap: any = await w.request('supervisor.approvePromptProposal', {
      fileName: 'supervisor-prompt-proposal-12.txt',
      sha256: view.sha256
    })
    assert.equal(snap.clock.activePromptVersion, 'supervisor-prompt-v2')
    assert.equal(snap.clock.activePromptText, GOOD)
    assert.deepEqual(snap.clock.promptProposals, [])
    await w.deactivate()
  })

  it('refuses an over-budget proposal with the promptMaxChars setting and rejects on request', async () => {
    const paths = approvedV1()
    const name = 'supervisor-prompt-proposal-12.txt'
    writeProposal(paths, name, `${GOOD} ${'x'.repeat(2000)}`)
    const w = await mount(paths, { promptMaxChars: 1000 })

    const sha256 = proposalSha(paths, name)
    await assert.rejects(() => w.request('supervisor.approvePromptProposal', { fileName: name, sha256 }), /budget/)
    await assert.rejects(
      () => w.request('supervisor.approvePromptProposal', { fileName: '../current.txt', sha256 }),
      /Invalid proposal file name/
    )

    const snap: any = await w.request('supervisor.rejectPromptProposal', { fileName: name })
    assert.deepEqual(snap.clock.promptProposals, [])
    assert.equal(snap.clock.promptMaxChars, 1000)
    assert.equal(fs.existsSync(path.join(rejectedProposalsDir(paths), name)), true)
    assert.equal(snap.clock.activePromptVersion, 'supervisor-prompt-v1')
    await w.deactivate()
  })

  it('notes an owner-written version over the budget before Apply, and still applies it', async () => {
    const paths = approvedV1()
    const w = await mount(paths, { promptMaxChars: 1000 })
    writeVersion(paths, 'supervisor-prompt-v2.txt', `Mine {cycle} {completed_path} ${'x'.repeat(1500)}`)

    const review: any = await w.request('supervisor.reviewPromptVersion', { version: 'supervisor-prompt-v2.txt' })
    assert.deepEqual(review.problems, [])
    assert.equal(review.notes.length, 1)
    assert.match(review.notes[0], /budget is 1000.*You can still apply it/)
    const snap: any = await w.request('supervisor.setPromptVersion', { version: 'supervisor-prompt-v2.txt', sha256: review.sha256 })

    assert.equal(snap.clock.activePromptVersion, 'supervisor-prompt-v2')
    assert.equal(snap.clock.unapprovedPrompt, undefined)
    await w.deactivate()
  })

  it('reviews a CRLF version by the hash of its raw bytes, and applies it by that hash', async () => {
    const paths = approvedV1()
    const crlf = 'Line one {cycle}\r\nLine two {completed_path}\r\nLine three'
    writeVersion(paths, 'supervisor-prompt-v2.txt', `${crlf}\r\n`)
    const w = await mount(paths)

    const shown: any = await w.request('supervisor.reviewPromptVersion', { version: 'supervisor-prompt-v2.txt' })
    assert.equal(shown.chars, crlf.length)
    assert.equal(shown.sha256, sha(`${crlf}\r\n`))

    const snap: any = await w.request('supervisor.setPromptVersion', { version: 'supervisor-prompt-v2.txt', sha256: shown.sha256 })
    assert.equal(snap.clock.activePromptVersion, 'supervisor-prompt-v2')
    assert.equal(snap.clock.unapprovedPrompt, undefined)
    await w.deactivate()
  })

  it('shows the warning in the snapshot and clears it when the owner approves current.txt', async () => {
    const paths = approvedV1()
    writeVersion(paths, 'supervisor-prompt-v2.txt', V2)
    repoint(paths, 'supervisor-prompt-v2.txt')
    const w = await mount(paths)

    const before: any = await w.request('supervisor.refresh')
    assert.equal(before.clock.unapprovedPrompt.found, 'supervisor-prompt-v2.txt')
    assert.ok(before.errors.some((e: string) => e.includes('supervisor-prompt-v2.txt')))
    assert.equal(before.clock.activePromptText, V1)

    assert.deepEqual(before.clock.unapprovedPrompt.remedies, ['review', 'restore'])

    await assert.rejects(() => w.request('supervisor.approveCurrentPrompt', {}), /view it/i)
    const view: any = await w.request('supervisor.currentPrompt')
    assert.equal(view.text, V2)
    const after: any = await w.request('supervisor.approveCurrentPrompt', { sha256: view.sha256 })
    assert.equal(after.clock.unapprovedPrompt, undefined)
    assert.equal(after.clock.activePromptText, V2)

    fs.rmSync(paths.promptFile)
    const missing: any = await w.request('supervisor.refresh')
    assert.deepEqual(missing.clock.unapprovedPrompt.remedies, ['restore'])
    const restored: any = await w.request('supervisor.restoreCurrentPrompt')
    assert.equal(restored.clock.unapprovedPrompt, undefined)
    assert.equal(restored.clock.activePromptText, V2)
    await w.deactivate()
  })
})
