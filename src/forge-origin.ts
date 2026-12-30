/**
 * Which forge the repository of a work tree lies on, told from `origin` and the settings and from nothing
 * else: github.com, reached with `gh`, or the one Forgejo (or Gitea) forge whose API address the owner has
 * set. Every other origin is refused (docs/tickets-and-prs.md). Node runs this without Orca's loader.
 */
import fs from 'node:fs'
import { createForgeApi, readLogin, type ForgeApi, type ForgeOutcome, type HttpFetch } from './forge-api.ts'
import { githubRepoOf } from './github-cli.ts'
import type { PrOpenSettings } from './pr-review-open-settings.ts'
import { readPrReviewConfig, readTokenFile } from './pr-review.ts'
import { forgeRepositoryId, hostOf, originUrl, ownerRepoOf, repositoryIdOf, type GitRunner } from './pr-review-work-git.ts'
import { publicText } from './public-text.ts'
import { TaskRefused } from './task-store.ts'

export interface ForgeSettings {
  /** `prReviewForgeApiUrl` as its validator gives it, with a final slash; '' when none is set or it is invalid. */
  apiUrl: string
  /** `prReviewTokenFile`; '' when none is set or it is invalid. */
  tokenFile: string
  prOpen: PrOpenSettings
}

export interface ForgeIo {
  settings: () => ForgeSettings
  /** Only tests give one. */
  fetch?: HttpFetch
}

/** The forge settings Mentat keeps in the file the server was started with. */
export function forgeSettingsOf(configPath: string): ForgeSettings {
  if (!fs.existsSync(configPath)) return { apiUrl: '', tokenFile: '', prOpen: { forgeUser: '', maxOpenPrs: 0, problems: [] } }
  try {
    const { forgeApiUrl, tokenFile, prOpen } = readPrReviewConfig(configPath).config
    return { apiUrl: forgeApiUrl, tokenFile, prOpen }
  } catch (err) {
    throw new TaskRefused(`the forge settings cannot be read, so nothing was sent: ${publicText((err as Error).message)}`)
  }
}

export interface ForgejoTarget {
  forge: 'forgejo'
  /** `OWNER/REPO`. */
  repo: string
  /** As `repositoryIdOf` writes it. */
  repository: string
  /** Host, and port where it has one, of the API address. */
  host: string
  /** The address of the forge's pages, with a final slash. */
  webUrl: string
  api: ForgeApi
  limits: PrOpenSettings
}

export type PublishTarget = { forge: 'github'; repo: string; repository: string } | ForgejoTarget

/** Whether a web address of `origin` names another port than the API: two forges can share a host. SSH has a port of its own. */
function isOtherPort(url: string, api: URL): boolean {
  try {
    const { protocol, port } = new URL(url)
    return protocol === api.protocol && port !== api.port
  } catch {
    return false
  }
}

/** The repository `origin` names and how its forge is reached. A refusal names hosts and settings, never the URL, which may hold a password. */
export async function publishTarget(git: GitRunner, root: string, tool: string, forge: ForgeIo): Promise<PublishTarget> {
  const url = await originUrl(git, root)
  if (!url) throw new TaskRefused(`${tool} needs a repository on github.com or on the forge in the setting prReviewForgeApiUrl, and this work tree has no readable origin. Nothing was sent.`)
  const onGithub = githubRepoOf(url)
  if (onGithub) return { forge: 'github', repo: onGithub, repository: `github.com/${onGithub}`.toLowerCase() }
  const { apiUrl, tokenFile, prOpen } = forge.settings()
  const where = `${tool} works with github.com and with the Forgejo forge whose API address the owner has put into the setting prReviewForgeApiUrl. origin is on ${hostOf(url) ?? 'no host that could be read'}`
  if (!apiUrl) throw new TaskRefused(`${where}, and that setting is empty or not valid. Nothing was sent: the owner sets it, and prReviewTokenFile, in Mentat's settings.`)
  const api = new URL(apiUrl)
  const repo = ownerRepoOf(url)
  const repository = repositoryIdOf(url)
  if (!repo || !repository || forgeRepositoryId(apiUrl, repo) !== repository || isOtherPort(url, api)) throw new TaskRefused(`${where}, and that setting names ${api.host}${api.pathname}. Nothing was sent: they must be the same host, with the API at /api/v1 of it.`)
  if (!tokenFile) throw new TaskRefused(`${tool} needs the token of the forge, and the setting prReviewTokenFile is empty or not valid. Nothing was sent.`)
  if (prOpen.problems.length > 0) throw new TaskRefused(`${tool} sends nothing to the forge while a setting that limits it cannot be used: ${prOpen.problems.join('; ')}.`)
  let token: string
  try {
    token = readTokenFile(tokenFile)
  } catch (err) {
    throw new TaskRefused(`${tool} has no token for the forge, so nothing was sent: ${publicText((err as Error).message)}`)
  }
  return { forge: 'forgejo', repo, repository, host: api.host, webUrl: new URL('../../', apiUrl).toString(), api: createForgeApi(apiUrl, token, forge.fetch), limits: prOpen }
}

/**
 * Refuses unless the token belongs to the account in `prOpenForgeUser`, where one is set. `call` makes the
 * request, so that each tool keeps its own time. `lead` starts the refusal.
 */
export async function requireAccount({ limits }: ForgejoTarget, call: () => Promise<ForgeOutcome>, lead: string): Promise<void> {
  if (limits.forgeUser === '') return
  const login = await readLogin(call, lead)
  if (login !== limits.forgeUser) throw new TaskRefused(`${lead}: the token in prReviewTokenFile belongs to the account ${JSON.stringify(login.slice(0, 100))}, and the setting prOpenForgeUser asks for ${JSON.stringify(limits.forgeUser)}.`)
}

