/**
 * The link through which Hermes reads the plugin's skills: `<HERMES_HOME or ~/.hermes>/skills/mentat`
 * leads to the `skills` folder of the stable copy, so the skills are current whenever the copy is
 * (Hermes 0.22.5 lists them under the category `mentat`; `docs/agent-plugins.md`). Both ends are
 * worked out here from the tool's configuration folder and the state folder; nothing comes from
 * the panel or from a setting.
 *
 * The name in Hermes' folder may be the owner's. Mentat makes the link only where nothing is,
 * replaces and removes only a link that leads into the stable copy, makes no folder, and never
 * removes a folder, a file or a link that leads elsewhere. Neither function throws: what could not
 * be done is the reason returned, which the installer puts into a `failed` record.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { AGENT_PLUGIN_NAME } from './agent-plugin-copy'
import { configHomeProblem, toolConfigHome, type ToolRecordPlace } from './agent-plugin-records'

export type LinkLook = { kind: 'missing' } | { kind: 'link'; to: string } | { kind: 'folder' } | { kind: 'other' }

export interface LinkFs {
  /** What is under a name, a link not followed; `to` is the link's target as it is written. */
  look(at: string): LinkLook
  /** Whether a name leads to a folder, links followed. */
  isFolder(at: string): boolean
  /** Makes a link to a folder under a name that is free. Throws when it cannot. */
  link(to: string, at: string): void
  /** Removes a link. Never a folder, and never what a link leads to. */
  unlink(at: string): void
}

export interface SkillLinkIo {
  fs: LinkFs
  /** The environment and home folder the agent tools run with: `HERMES_HOME` moves Hermes' configuration. */
  place: ToolRecordPlace
}

type PathApi = Pick<typeof path, 'join' | 'resolve' | 'dirname' | 'relative' | 'isAbsolute'>
const apiOf = (place: ToolRecordPlace): PathApi => (place.pathApi ?? path) as PathApi

/** Where the link is; '' when `HERMES_HOME` names a folder that is not absolute. */
export function skillLinkPath(place: ToolRecordPlace): string {
  const home = toolConfigHome('hermes', place)
  return home ? (place.pathApi ?? path).join(home, 'skills', AGENT_PLUGIN_NAME) : ''
}

/** What the link leads to: the skills of the plugin in the stable copy. */
export const skillLinkTarget = (stableDir: string, pathApi: Pick<typeof path, 'join'> = path): string => pathApi.join(stableDir, AGENT_PLUGIN_NAME, 'skills')

/** Whether a link under `at` that is written `to` leads into the stable copy, by its text: nothing is followed. */
function leadsIntoCopy(p: PathApi, at: string, to: string, stableDir: string): boolean {
  const rel = p.relative(p.resolve(stableDir), p.resolve(p.dirname(at), to))
  return rel !== '' && !rel.startsWith('..') && !p.isAbsolute(rel)
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const notMine = (at: string): string => `${at} is there and is not a link Mentat made, so Mentat left it. Move it away to have the skills in Hermes`

/** `problem`: '' or why the skills are not in Hermes. `made`: this call put a link where nothing was, which a failed install takes back. */
export interface MadeLink {
  problem: string
  made: boolean
}
const notMade = (problem: string): MadeLink => ({ problem, made: false })

function make(io: SkillLinkIo, stableDir: string): MadeLink {
  const p = apiOf(io.place)
  const at = skillLinkPath(io.place)
  if (!at) return notMade(configHomeProblem('hermes'))
  const to = skillLinkTarget(stableDir, p)
  if (!io.fs.isFolder(to)) return notMade(`the copy has no skills folder (${to})`)
  const folder = p.dirname(at)
  if (!io.fs.isFolder(folder)) return notMade(`Hermes has no skills folder (${folder}) yet, and Mentat does not create one. Start Hermes once`)
  const seen = io.fs.look(at)
  if (seen.kind === 'link' && p.resolve(folder, seen.to) === p.resolve(to)) return notMade('')
  if (seen.kind !== 'missing' && !(seen.kind === 'link' && leadsIntoCopy(p, at, seen.to, stableDir))) return notMade(notMine(at))
  try {
    if (seen.kind === 'link') io.fs.unlink(at)
  } catch (err: unknown) {
    return notMade(`the link ${at} could not be made (${errorText(err)})`)
  }
  try {
    io.fs.link(to, at)
    return { problem: '', made: seen.kind === 'missing' }
  } catch (err: unknown) {
    const why = `the link ${at} could not be made (${errorText(err)})`
    if (seen.kind !== 'link') return notMade(why)
    // The link of Mentat's that was taken out for the new one goes back: the skills stay as they were.
    try {
      io.fs.link(seen.to, at)
      return notMade(`${why}; the link that was there is back`)
    } catch (again: unknown) {
      return notMade(`${why}, and the link that was there (to ${seen.to}) could not be put back (${errorText(again)})`)
    }
  }
}

/** Makes the link, or leaves the one that is right. Never throws. */
export function makeSkillLink(io: SkillLinkIo, stableDir: string): MadeLink {
  try {
    return make(io, stableDir)
  } catch (err: unknown) {
    return notMade(`the skills folder of Hermes could not be looked at (${errorText(err)})`)
  }
}

/** How a row starts that says the skills are not in Hermes while the plugin counts as installed. */
export const SKILLS_NOT_LINKED = 'The skills of the plugin are not linked into Hermes: '

/**
 * At a start that runs no command for a tool that has this tree: a link that is missing is made
 * again, and what else is under its name is left (`makeSkillLink`). `pluginSeen`: asked only for a
 * link that would be made or replaced, whether the tool's own record still shows Mentat's own
 * plugin; when it does not, the owner may have taken the plugin out there, and nothing is written. `note`: '' or what the row says.
 */
export function keptSkillLink(io: SkillLinkIo | undefined, stableDir: string, pluginSeen: () => boolean): { note: string; made: boolean } {
  if (!io) return { note: '', made: false }
  const p = apiOf(io.place)
  const at = skillLinkPath(io.place)
  let seen: LinkLook | null = null
  try {
    seen = at ? io.fs.look(at) : null
  } catch {
    // What cannot be looked at is told by `makeSkillLink`.
  }
  // The link that is right is left as it is: nothing is written, whatever the server is.
  if (seen?.kind === 'link' && p.resolve(p.dirname(at), seen.to) === p.resolve(skillLinkTarget(stableDir, p))) return { note: '', made: false }
  // Making a link and replacing one of Mentat's that leads elsewhere in the copy both write: only beside Mentat's own plugin. Anything else under the name is left by `makeSkillLink` without a write.
  const writes = seen?.kind === 'missing' || (seen?.kind === 'link' && leadsIntoCopy(p, at, seen.to, stableDir))
  if (writes && !pluginSeen()) {
    const what = seen?.kind === 'missing' ? 'is gone' : 'leads to a folder of the copy that is not its skills'
    return { note: `${SKILLS_NOT_LINKED}the link ${at} ${what} and Mentat does not see its own server mentat in Hermes' configuration, so it cannot tell whether you took the plugin out there, and left the link as it is. Press Reinstall to have the plugin in Hermes, or Remove to leave it out`, made: false }
  }
  const done = makeSkillLink(io, stableDir)
  return { note: done.problem ? `${SKILLS_NOT_LINKED}${done.problem}` : '', made: done.made }
}

/** Whether anything is under the link's name; true when that cannot be told. */
export function skillLinkThere(io: SkillLinkIo | undefined): boolean {
  try {
    const at = io ? skillLinkPath(io.place) : ''
    return !io || !at || io.fs.look(at).kind !== 'missing'
  } catch {
    return true
  }
}

/**
 * Removes the link when it is one that leads into the stable copy. Anything else under the name is
 * the owner's: it stays, and that counts as done. Returns '' or why the link is still there. Never throws.
 */
export function removeSkillLink(io: SkillLinkIo, stableDir: string): string {
  let at = ''
  try {
    at = skillLinkPath(io.place)
    if (!at) return configHomeProblem('hermes')
    const seen = io.fs.look(at)
    if (seen.kind !== 'link' || !leadsIntoCopy(apiOf(io.place), at, seen.to, stableDir)) return ''
    io.fs.unlink(at)
    return ''
  } catch (err: unknown) {
    return `the link ${at} could not be removed (${errorText(err)})`
  }
}

/** The real files. A junction on Windows, which needs no right to make links; elsewhere a symbolic link. */
export const nodeLinkFs: LinkFs = {
  look: (at) => {
    const stat = fs.lstatSync(at, { throwIfNoEntry: false })
    if (!stat) return { kind: 'missing' }
    if (stat.isSymbolicLink()) return { kind: 'link', to: fs.readlinkSync(at) }
    return stat.isDirectory() ? { kind: 'folder' } : { kind: 'other' }
  },
  isFolder: (at) => fs.statSync(at, { throwIfNoEntry: false })?.isDirectory() === true,
  link: (to, at) => fs.symlinkSync(to, at, 'junction'),
  // `unlink` fails on a folder; on Windows a junction is removed as the empty folder it is, never with what it leads to.
  unlink: (at) => {
    if (!fs.lstatSync(at).isSymbolicLink()) throw new Error(`${at} is not a link`)
    if (process.platform === 'win32') fs.rmdirSync(at)
    else fs.unlinkSync(at)
  }
}
