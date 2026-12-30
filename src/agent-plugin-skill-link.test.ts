/**
 * The link from Hermes' skills folder to the copy's skills: where it is, when it is made, and that
 * only a link into the stable copy is ever replaced or removed. The file view is a fake, but for
 * one test of the real one in a temporary folder.
 */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { makeSkillLink, nodeLinkFs, removeSkillLink, skillLinkPath, skillLinkTarget, type LinkFs, type SkillLinkIo } from './agent-plugin-skill-link'

const p = path.posix
const STABLE = '/state/agent-plugin'
const TARGET = '/state/agent-plugin/mentat/skills'
const LINK = '/home/u/.hermes/skills/mentat'
type Entry = { kind: 'link'; to: string } | { kind: 'folder' } | { kind: 'other' }

function fake(start: Record<string, Entry>, fails: { link?: string; unlink?: string; linkTo?: string } = {}) {
  const entries = new Map(Object.entries(start))
  const acts: string[] = []
  const view: LinkFs = {
    look: (at) => entries.get(at) ?? { kind: 'missing' },
    isFolder: (at) => {
      const entry = entries.get(at)
      return entry?.kind === 'folder' || (entry?.kind === 'link' && entries.get(p.resolve(p.dirname(at), entry.to))?.kind === 'folder')
    },
    link: (to, at) => {
      if (fails.link) throw new Error(fails.link)
      if (fails.linkTo === to) throw new Error('EPERM: operation not permitted, symlink')
      if (entries.has(at)) throw new Error(`EEXIST: ${at}`)
      acts.push(`link ${at} -> ${to}`)
      entries.set(at, { kind: 'link', to })
    },
    unlink: (at) => {
      if (fails.unlink) throw new Error(fails.unlink)
      acts.push(`unlink ${at}`)
      entries.delete(at)
    }
  }
  const io: SkillLinkIo = { fs: view, place: { env: {}, home: '/home/u', pathApi: p } }
  return { io, acts, entries }
}
const HOME_READY: Record<string, Entry> = { '/home/u/.hermes/skills': { kind: 'folder' }, [TARGET]: { kind: 'folder' } }

describe('skill link: where', () => {
  it('is skills/mentat in HERMES_HOME, or in ~/.hermes, and leads to the skills of the copy', () => {
    assert.equal(skillLinkPath({ env: {}, home: '/home/u', pathApi: p }), LINK)
    assert.equal(skillLinkPath({ env: { HERMES_HOME: '/acct/h' }, home: '/home/u', pathApi: p }), '/acct/h/skills/mentat')
    assert.equal(skillLinkPath({ env: { HERMES_HOME: 'relative' }, home: '/home/u', pathApi: p }), '')
    assert.equal(skillLinkTarget(STABLE, p), TARGET)
  })
})

describe('skill link: made', () => {
  it('makes the link where there is none, and nothing the second time', () => {
    const f = fake(HOME_READY)
    assert.deepEqual(makeSkillLink(f.io, STABLE), { problem: '', made: true })
    assert.deepEqual(f.acts, [`link ${LINK} -> ${TARGET}`])
    assert.deepEqual(makeSkillLink(f.io, STABLE), { problem: '', made: false }, 'the link that was there is not this call\'s to take back')
    assert.equal(f.acts.length, 1)
  })

  it('replaces a link that leads elsewhere into the stable copy', () => {
    const f = fake({ ...HOME_READY, [LINK]: { kind: 'link', to: '/state/agent-plugin/old/skills' } })
    assert.deepEqual(makeSkillLink(f.io, STABLE), { problem: '', made: false }, 'a link of Mentat\'s was there before')
    assert.deepEqual(f.acts, [`unlink ${LINK}`, `link ${LINK} -> ${TARGET}`])
  })

  it("leaves the owner's folder, file or link of that name, and says what is in the way", () => {
    const owners: Entry[] = [{ kind: 'folder' }, { kind: 'other' }, { kind: 'link', to: '/home/u/my-skills' }, { kind: 'link', to: '../../elsewhere' }, { kind: 'link', to: '/state/agent-plugin-old/mentat/skills' }, { kind: 'link', to: '/state/agent-plugin/../secrets' }]
    for (const entry of owners) {
      const f = fake({ ...HOME_READY, [LINK]: entry })
      const { problem, made } = makeSkillLink(f.io, STABLE)
      assert.equal(made, false)
      assert.match(problem, /is not a link Mentat made/, JSON.stringify(entry))
      assert.ok(problem.includes(LINK))
      assert.deepEqual(f.acts, [])
    }
  })

  it('makes no folder: without the skills folder of Hermes, or of the copy, it says so', () => {
    const noHome = fake({ [TARGET]: { kind: 'folder' } })
    assert.match(makeSkillLink(noHome.io, STABLE).problem, /Hermes has no skills folder \(\/home\/u\/\.hermes\/skills\)/)
    const noCopy = fake({ '/home/u/.hermes/skills': { kind: 'folder' } })
    assert.match(makeSkillLink(noCopy.io, STABLE).problem, /the copy has no skills folder/)
    assert.deepEqual([...noHome.acts, ...noCopy.acts], [])
  })

  it('never throws: a link that cannot be made is a reason, as on Windows without the right to make one', () => {
    const f = fake(HOME_READY, { link: 'EPERM: operation not permitted, symlink' })
    assert.match(makeSkillLink(f.io, STABLE).problem, /the link .* could not be made \(EPERM: operation not permitted, symlink\)/)
    const moved: SkillLinkIo = { ...f.io, place: { env: { HERMES_HOME: 'relative' }, home: '/home/u', pathApi: p } }
    assert.match(makeSkillLink(moved, STABLE).problem, /HERMES_HOME is not an absolute path/)
    const blind: SkillLinkIo = { ...f.io, fs: { ...f.io.fs, look: () => { throw new Error('EACCES') } } }
    assert.match(makeSkillLink(blind, STABLE).problem, /EACCES/)
  })
})

describe('skill link: a replacement that cannot be made', () => {
  const OLD = '/state/agent-plugin/old/skills'

  it('puts the link that was there back, and says so', () => {
    const f = fake({ ...HOME_READY, [LINK]: { kind: 'link', to: OLD } }, { linkTo: TARGET })
    const { problem, made } = makeSkillLink(f.io, STABLE)
    assert.match(problem, /could not be made \(EPERM: operation not permitted, symlink\); the link that was there is back/)
    assert.equal(made, false)
    assert.deepEqual(f.entries.get(LINK), { kind: 'link', to: OLD })
  })

  it('says both when the old link cannot be put back either', () => {
    const f = fake({ ...HOME_READY, [LINK]: { kind: 'link', to: OLD } }, { link: 'EPERM' })
    assert.match(makeSkillLink(f.io, STABLE).problem, /could not be made \(EPERM\), and the link that was there \(to \/state\/agent-plugin\/old\/skills\) could not be put back \(EPERM\)/)
  })
})

describe('skill link: removed', () => {
  it('removes the link Mentat made, also a relative one that leads into the copy', () => {
    for (const to of [TARGET, '/state/agent-plugin/old/skills', '../../../../state/agent-plugin/mentat/skills']) {
      const f = fake({ ...HOME_READY, [LINK]: { kind: 'link', to } })
      assert.equal(removeSkillLink(f.io, STABLE), '', to)
      assert.deepEqual(f.acts, [`unlink ${LINK}`])
    }
  })

  it('counts nothing there as done', () => {
    const f = fake({})
    assert.equal(removeSkillLink(f.io, STABLE), '')
    assert.deepEqual(f.acts, [])
  })

  it('never removes a real folder, a file, or a link that leads elsewhere', () => {
    const owners: Entry[] = [{ kind: 'folder' }, { kind: 'other' }, { kind: 'link', to: '/home/u/my-skills' }, { kind: 'link', to: '/state/agent-plugin-old/mentat/skills' }, { kind: 'link', to: '/state' }, { kind: 'link', to: '/state/agent-plugin/../x' }]
    for (const entry of owners) {
      const f = fake({ ...HOME_READY, [LINK]: entry })
      assert.equal(removeSkillLink(f.io, STABLE), '', 'what is not Mentat\'s is not Mentat\'s to remove')
      assert.deepEqual(f.acts, [])
      assert.deepEqual(f.entries.get(LINK), entry)
    }
  })

  it('never throws', () => {
    const f = fake({ ...HOME_READY, [LINK]: { kind: 'link', to: TARGET } }, { unlink: 'EBUSY' })
    assert.match(removeSkillLink(f.io, STABLE), /could not be removed \(EBUSY\)/)
    const moved: SkillLinkIo = { ...f.io, place: { env: { HERMES_HOME: 'relative' }, home: '/home/u', pathApi: p } }
    assert.match(removeSkillLink(moved, STABLE), /HERMES_HOME is not an absolute path/)
  })
})

describe('skill link: the real file view', { skip: process.platform === 'win32' }, () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
  })

  it('makes and removes a real link, and never what it leads to or a folder of that name', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-skill-link-'))
    dirs.push(root)
    const stable = path.join(root, 'state', 'agent-plugin')
    const skills = path.join(stable, 'mentat', 'skills')
    fs.mkdirSync(path.join(skills, 'tdd'), { recursive: true })
    fs.writeFileSync(path.join(skills, 'tdd', 'SKILL.md'), '# tdd\n')
    const hermes = path.join(root, 'hermes')
    fs.mkdirSync(path.join(hermes, 'skills'), { recursive: true })
    const io: SkillLinkIo = { fs: nodeLinkFs, place: { env: { HERMES_HOME: hermes }, home: root } }
    const link = path.join(hermes, 'skills', 'mentat')
    assert.deepEqual(makeSkillLink(io, stable), { problem: '', made: true })
    assert.equal(fs.readlinkSync(link), skills)
    assert.equal(fs.readFileSync(path.join(link, 'tdd', 'SKILL.md'), 'utf8'), '# tdd\n')
    assert.equal(removeSkillLink(io, stable), '')
    assert.equal(fs.lstatSync(link, { throwIfNoEntry: false }), undefined)
    assert.equal(fs.existsSync(path.join(skills, 'tdd', 'SKILL.md')), true, 'the copy stays')
    // A folder of the owner's under that name stays, with what it holds.
    fs.mkdirSync(link)
    fs.writeFileSync(path.join(link, 'mine.md'), 'mine')
    assert.match(makeSkillLink(io, stable).problem, /is not a link Mentat made/)
    assert.equal(removeSkillLink(io, stable), '')
    assert.equal(fs.readFileSync(path.join(link, 'mine.md'), 'utf8'), 'mine')
    assert.throws(() => nodeLinkFs.unlink(link), 'the view itself removes no folder')
  })
})
