import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { DRIVER_SETTING_DEFAULTS } from './driver-settings'
import {
  isPromptVersionFile,
  listPromptProposals,
  promptVersionLabel,
  proposalsDir,
  readApprovedRecord,
  readPromptProposal,
  rejectedProposalsDir,
  rejectPromptProposal,
  resolveActivePrompt
} from './prompt-approval'
import type { PluginSettings } from './protocol'
import {
  approveCurrentPrompt,
  approvePromptProposal,
  createDraftPromptVersion,
  promptVersionFile,
  readPromptVersion,
  readPromptVersionText,
  restoreCurrentPrompt,
  reviewPromptVersion,
  switchPromptVersion
} from './prompt-versions'
import { defaultPaths, readClockState, type SupervisorPaths } from './supervisor-state'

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

const body = (n: number | string): string => `Version ${n}. Check {cycle}, then write {completed_path}.`

function sha(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex')
}

function makePaths(): SupervisorPaths {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-prompt-versions-'))
  tempDirs.push(dir)
  const paths = defaultPaths(dir)
  fs.mkdirSync(paths.briefingsDir, { recursive: true })
  fs.mkdirSync(paths.promptDir, { recursive: true })
  return paths
}

function writeVersion(paths: SupervisorPaths, name: string, text: string): void {
  fs.writeFileSync(path.join(paths.promptDir, name), text, 'utf8')
}

function writeProposal(paths: SupervisorPaths, name: string, text: string): string {
  fs.mkdirSync(proposalsDir(paths), { recursive: true })
  const file = path.join(proposalsDir(paths), name)
  fs.writeFileSync(file, text, 'utf8')
  return file
}

/** Temp paths with `name` stored, current.txt pointing at it, and it adopted as approved. */
function approved(name: string, text: string): SupervisorPaths {
  const paths = makePaths()
  writeVersion(paths, name, text)
  fs.symlinkSync(name, paths.promptFile)
  resolveActivePrompt(paths)
  return paths
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('prompt version file names', () => {
  it('strips .md and .txt from a version label, and nothing else', () => {
    assert.equal(promptVersionLabel('supervisor-prompt-v3.md'), 'supervisor-prompt-v3')
    assert.equal(promptVersionLabel('supervisor-prompt-v3.txt'), 'supervisor-prompt-v3')
    assert.equal(promptVersionLabel('supervisor-prompt-v3.MD'), 'supervisor-prompt-v3')
    assert.equal(promptVersionLabel('supervisor-prompt-v3.bak'), 'supervisor-prompt-v3.bak')
    assert.equal(promptVersionLabel('notes.md.txt'), 'notes.md')
  })

  it('takes .md and .txt files as versions, never the pointer, temp files or other files', () => {
    for (const name of ['supervisor-prompt-v1.md', 'supervisor-prompt-v1.txt', 'supervisor-prompt-mine.MD', 'v3.md', 'mine.txt', 'v2.TXT']) {
      assert.equal(isPromptVersionFile(name), true, name)
    }
    // Notes kept beside the prompts are markdown too: only a prompt-named .md is a version.
    for (const name of ['README.md', 'notes.md', 'publisher-brief.md', 'mine.MD']) {
      assert.equal(isPromptVersionFile(name), false, name)
    }
    for (const name of ['current.txt', 'CURRENT.TXT', 'supervisor-prompt-v2.md.tmp.1', '.custom-prompt.tmp.1.2', 'current.txt.replaced-x.bak', 'v1.json', 'md']) {
      assert.equal(isPromptVersionFile(name), false, name)
    }
  })
})

describe('new prompt versions are markdown files', () => {
  it('New version writes supervisor-prompt-v<N>.md', () => {
    const paths = approved('supervisor-prompt-v1.txt', body(1))

    const created = createDraftPromptVersion(paths)

    assert.equal(created, 'supervisor-prompt-v2.md')
    assert.equal(fs.readFileSync(path.join(paths.promptDir, created), 'utf8').trim(), body(1))
    assert.equal(fs.existsSync(path.join(paths.promptDir, 'supervisor-prompt-v2.txt')), false)
  })

  it('numbers versions across both extensions', () => {
    const paths = makePaths()
    writeVersion(paths, 'supervisor-prompt-v0.txt', body(0))
    writeVersion(paths, 'supervisor-prompt-v1.md', body(1))
    assert.equal(createDraftPromptVersion(paths), 'supervisor-prompt-v2.md')

    writeVersion(paths, 'supervisor-prompt-v7.txt', body(7))
    assert.equal(createDraftPromptVersion(paths), 'supervisor-prompt-v8.md')

    writeVersion(paths, 'supervisor-prompt-v11.MD', body(11))
    assert.equal(createDraftPromptVersion(paths), 'supervisor-prompt-v12.md')
  })

  it('never has the same number under both extensions after a run of new versions', () => {
    const paths = makePaths()
    writeVersion(paths, 'supervisor-prompt-v1.txt', body(1))
    writeVersion(paths, 'supervisor-prompt-v2.txt', body(2))
    for (let i = 0; i < 3; i++) createDraftPromptVersion(paths)

    const numbers = fs
      .readdirSync(paths.promptDir)
      .filter(isPromptVersionFile)
      .map((f) => promptVersionLabel(f))
    assert.deepEqual(numbers.sort(), [1, 2, 3, 4, 5].map((n) => `supervisor-prompt-v${n}`))
    assert.equal(new Set(numbers).size, numbers.length)
  })
})

describe('a version name resolves to the file that exists', () => {
  it('prefers .md, then .txt, for a name without an extension', () => {
    const paths = makePaths()
    writeVersion(paths, 'supervisor-prompt-v1.txt', body('one txt'))
    writeVersion(paths, 'supervisor-prompt-v2.md', body('two md'))
    writeVersion(paths, 'supervisor-prompt-v3.md', body('three md'))
    writeVersion(paths, 'supervisor-prompt-v3.txt', body('three txt'))

    assert.equal(readPromptVersionText('supervisor-prompt-v1', paths), body('one txt'))
    assert.equal(readPromptVersionText('supervisor-prompt-v2', paths), body('two md'))
    assert.equal(readPromptVersionText('supervisor-prompt-v3', paths), body('three md'))
    assert.equal(path.basename(promptVersionFile('supervisor-prompt-v1', paths) || ''), 'supervisor-prompt-v1.txt')
    assert.equal(path.basename(promptVersionFile('supervisor-prompt-v2', paths) || ''), 'supervisor-prompt-v2.md')
  })

  it('takes a name with an extension as that exact file', () => {
    const paths = makePaths()
    writeVersion(paths, 'supervisor-prompt-v3.md', body('three md'))
    writeVersion(paths, 'supervisor-prompt-v3.txt', body('three txt'))
    writeVersion(paths, 'supervisor-prompt-v4.md', body('four md'))

    assert.equal(readPromptVersionText('supervisor-prompt-v3.txt', paths), body('three txt'))
    assert.equal(readPromptVersionText('supervisor-prompt-v3.md', paths), body('three md'))
    assert.throws(() => readPromptVersionText('supervisor-prompt-v4.txt', paths), /Prompt version not found: supervisor-prompt-v4\.txt/)
  })

  it('says clearly when neither file exists', () => {
    const paths = makePaths()
    assert.throws(
      () => readPromptVersionText('supervisor-prompt-v9', paths),
      /Prompt version not found: supervisor-prompt-v9 \(no supervisor-prompt-v9\.md or supervisor-prompt-v9\.txt/
    )
    assert.throws(() => reviewPromptVersion('supervisor-prompt-v9', paths), /Prompt version not found/)
    assert.throws(() => switchPromptVersion('supervisor-prompt-v9', sha('x'), paths), /Prompt version not found/)
  })

  it('still refuses traversal, odd names and the pointer itself', () => {
    const paths = makePaths()
    writeVersion(paths, 'supervisor-prompt-v1.md', body(1))
    fs.symlinkSync('supervisor-prompt-v1.md', paths.promptFile)
    fs.writeFileSync(path.join(paths.home, 'secret.md'), 'secret')
    fs.symlinkSync(path.join(paths.home, 'secret.md'), path.join(paths.promptDir, 'sneaky.md'))

    for (const bad of ['../secret', '../secret.md', 'a/b.md', '..', '', 'x y.md', 'C:\\x.md']) {
      assert.throws(() => readPromptVersionText(bad, paths), /Invalid prompt version name/, bad)
    }
    for (const pointer of ['current', 'current.txt', 'CURRENT.TXT']) {
      assert.throws(() => readPromptVersionText(pointer, paths), /current\.txt/, pointer)
      assert.throws(() => switchPromptVersion(pointer, sha(body(1)), paths), /current\.txt/, pointer)
    }
    assert.throws(() => readPromptVersionText('sneaky', paths), /outside the prompt directory/)
    assert.throws(() => readPromptVersionText('sneaky.md', paths), /outside the prompt directory/)
  })
})

describe('applying a version of either extension', () => {
  it('applies a .md version: current.txt points at it and the record names the .md file', () => {
    const paths = approved('supervisor-prompt-v1.txt', body(1))
    writeVersion(paths, 'supervisor-prompt-v2.md', body(2))
    const review = reviewPromptVersion('supervisor-prompt-v2.md', paths)
    assert.deepEqual(review.problems, [])

    const res = switchPromptVersion('supervisor-prompt-v2.md', review.sha256, paths)

    assert.equal(res.version, 'supervisor-prompt-v2')
    assert.equal(path.basename(paths.promptFile), 'current.txt')
    assert.equal(fs.readlinkSync(paths.promptFile), 'supervisor-prompt-v2.md')
    const { record } = readApprovedRecord(paths)
    assert.equal(record?.fileName, 'supervisor-prompt-v2.md')
    assert.equal(record?.sha256, sha(body(2)))
    assert.equal(record?.source, 'switch')
    const active = resolveActivePrompt(paths)
    assert.equal(active.version, 'supervisor-prompt-v2')
    assert.equal(active.text, body(2))
    assert.equal(active.warning, undefined)
  })

  it('applies a .md version named without its extension', () => {
    const paths = approved('supervisor-prompt-v1.txt', body(1))
    writeVersion(paths, 'supervisor-prompt-v2.md', body(2))

    const res = switchPromptVersion('supervisor-prompt-v2', readPromptVersion('supervisor-prompt-v2', paths).sha256, paths)

    assert.equal(res.version, 'supervisor-prompt-v2')
    assert.equal(readApprovedRecord(paths).record?.fileName, 'supervisor-prompt-v2.md')
  })

  it('keeps a record that names a .txt version valid, and can switch back to one', () => {
    const paths = approved('supervisor-prompt-v1.txt', body(1))
    const before = readApprovedRecord(paths).record
    assert.equal(before?.fileName, 'supervisor-prompt-v1.txt')
    assert.equal(resolveActivePrompt(paths).warning, undefined)
    assert.equal(resolveActivePrompt(paths).version, 'supervisor-prompt-v1')

    writeVersion(paths, 'supervisor-prompt-v2.md', body(2))
    switchPromptVersion('supervisor-prompt-v2.md', sha(body(2)), paths)
    const back = switchPromptVersion('supervisor-prompt-v1.txt', sha(body(1)), paths)

    assert.equal(back.version, 'supervisor-prompt-v1')
    assert.equal(fs.readlinkSync(paths.promptFile), 'supervisor-prompt-v1.txt')
    assert.equal(readApprovedRecord(paths).record?.fileName, 'supervisor-prompt-v1.txt')
    assert.equal(resolveActivePrompt(paths).warning, undefined)
  })

  it('keeps the safety checks for a .md version: hash, placeholders, empty text', () => {
    const paths = approved('supervisor-prompt-v1.txt', body(1))
    writeVersion(paths, 'supervisor-prompt-v2.md', body(2))
    writeVersion(paths, 'supervisor-prompt-v3.md', 'No placeholders')
    writeVersion(paths, 'supervisor-prompt-v4.md', '  \n')

    assert.throws(() => switchPromptVersion('supervisor-prompt-v2.md', '', paths), /view it/i)
    assert.throws(() => switchPromptVersion('supervisor-prompt-v2.md', sha('other'), paths), /changed since you viewed it/)
    assert.throws(() => switchPromptVersion('supervisor-prompt-v3.md', sha('No placeholders'), paths), /\{cycle\} and \{completed_path\}/)
    assert.throws(() => switchPromptVersion('supervisor-prompt-v4.md', sha('  \n'), paths), /cannot be applied/)
    assert.equal(readApprovedRecord(paths).record?.fileName, 'supervisor-prompt-v1.txt')
    assert.equal(fs.readlinkSync(paths.promptFile), 'supervisor-prompt-v1.txt')
  })

  it('labels a reviewed, approved and restored .md prompt without its extension', () => {
    const paths = approved('supervisor-prompt-v1.md', body(1))
    writeVersion(paths, 'supervisor-prompt-v2.md', body(2))
    fs.rmSync(paths.promptFile)
    fs.symlinkSync('supervisor-prompt-v2.md', paths.promptFile)

    const warned = resolveActivePrompt(paths)
    assert.equal(warned.version, 'supervisor-prompt-v1')
    assert.equal(warned.warning?.found, 'supervisor-prompt-v2.md')
    assert.equal(restoreCurrentPrompt(paths).version, 'supervisor-prompt-v1')
    assert.equal(fs.readlinkSync(paths.promptFile), 'supervisor-prompt-v1.md')

    fs.rmSync(paths.promptFile)
    fs.symlinkSync('supervisor-prompt-v2.md', paths.promptFile)
    assert.equal(approveCurrentPrompt(sha(body(2)), paths), 'supervisor-prompt-v2')
    assert.equal(readApprovedRecord(paths).record?.fileName, 'supervisor-prompt-v2.md')
  })
})

describe('the version list', () => {
  it('lists .md and .txt versions with the extension stripped from the label', () => {
    const paths = approved('supervisor-prompt-v2.md', body(2))
    writeVersion(paths, 'supervisor-prompt-v1.txt', body(1))
    writeVersion(paths, 'supervisor-prompt-v10.md', body(10))
    writeVersion(paths, 'supervisor-prompt-v2.md.tmp.1', 'Ignore tmp')
    writeVersion(paths, 'notes.json', 'not a version')

    const clock = readClockState(SETTINGS, RUNTIME, paths)

    assert.deepEqual(
      clock.promptVersions.map((v) => [v.name, v.label]),
      [
        ['supervisor-prompt-v10.md', 'supervisor-prompt-v10'],
        ['supervisor-prompt-v2.md', 'supervisor-prompt-v2'],
        ['supervisor-prompt-v1.txt', 'supervisor-prompt-v1'],
        ['__builtin__', 'supervisor-prompt-default (built-in)']
      ]
    )
    assert.equal(clock.activePromptVersion, 'supervisor-prompt-v2')
    assert.equal(clock.unapprovedPrompt, undefined)
  })
})

describe('proposals of either extension', () => {
  const GOOD = 'Proposed. Check {cycle}, then write {completed_path}.'

  it('lists and reads .md and .txt proposals', () => {
    const paths = approved('supervisor-prompt-v1.txt', body(1))
    writeProposal(paths, 'supervisor-prompt-proposal-12.txt', GOOD)
    writeProposal(paths, 'supervisor-prompt-proposal-18.md', `${GOOD} More.`)
    writeProposal(paths, 'supervisor-prompt-proposal-20.md.tmp.1', GOOD)
    writeProposal(paths, 'notes.json', GOOD)

    const list = listPromptProposals(paths, { maxChars: 12000, activeChars: body(1).length })

    assert.deepEqual(list.map((p) => p.fileName), ['supervisor-prompt-proposal-18.md', 'supervisor-prompt-proposal-12.txt'])
    assert.equal(readPromptProposal(paths, 'supervisor-prompt-proposal-18.md'), `${GOOD} More.`)
    assert.throws(() => readPromptProposal(paths, '../supervisor-prompt-v1.md'), /Invalid proposal file name/)
    assert.throws(() => readPromptProposal(paths, 'supervisor-prompt-proposal-18'), /Invalid proposal file name/)
  })

  for (const ext of ['.md', '.txt']) {
    it(`approves a ${ext} proposal as the next .md version`, () => {
      const paths = approved('supervisor-prompt-v1.txt', body(1))
      const name = `supervisor-prompt-proposal-12${ext}`
      const file = writeProposal(paths, name, GOOD)

      const res = approvePromptProposal(name, sha(GOOD), paths, 12000)

      assert.equal(res.version, 'supervisor-prompt-v2')
      assert.equal(res.cleanupError, undefined)
      assert.equal(fs.readFileSync(path.join(paths.promptDir, 'supervisor-prompt-v2.md'), 'utf8').trim(), GOOD)
      assert.equal(fs.existsSync(path.join(paths.promptDir, 'supervisor-prompt-v2.txt')), false)
      assert.equal(fs.readlinkSync(paths.promptFile), 'supervisor-prompt-v2.md')
      const { record } = readApprovedRecord(paths)
      assert.equal(record?.fileName, 'supervisor-prompt-v2.md')
      assert.equal(record?.source, 'proposal')
      assert.equal(fs.existsSync(file), false)
      assert.equal(resolveActivePrompt(paths).warning, undefined)
    })
  }

  it('keeps the extension of a rejected proposal, also when the name is taken', () => {
    const paths = approved('supervisor-prompt-v1.txt', body(1))
    const name = 'supervisor-prompt-proposal-12.md'
    writeProposal(paths, name, GOOD)
    assert.equal(rejectPromptProposal(paths, name), name)
    writeProposal(paths, name, `${GOOD} Again.`)
    assert.equal(rejectPromptProposal(paths, name), 'supervisor-prompt-proposal-12.2.md')
    assert.deepEqual(fs.readdirSync(rejectedProposalsDir(paths)).sort(), ['supervisor-prompt-proposal-12.2.md', name])
  })
})
