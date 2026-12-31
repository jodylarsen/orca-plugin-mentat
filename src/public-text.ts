/**
 * Text of an agent on its way to a place other people read: an issue, a pull request, a ticket file.
 * The driver has the same step in driver-scrub.ts, which the MCP server cannot import. The home folder
 * and terminal codes are taken out; what looks like a secret is refused, never cut out, because a text
 * that held one needs its author's eyes. Node runs this without Orca's loader.
 */
import fs from 'node:fs'
import { publicText } from './pr-review-public-text.ts'
import { readPrReviewConfig, readTokenFile } from './pr-review.ts'
import { secretReason } from './pr-review-result.ts'
import { TaskRefused } from './task-store.ts'

export { publicText } from './pr-review-public-text.ts'

/** Throws `TaskRefused` when `text` holds what looks like a secret, naming the kind and never the match. Checks the cleaned text, where nothing splits one. */
export function refuseSecrets(text: string, what: string, knownSecrets: readonly string[]): void {
  const reason = secretReason(text, knownSecrets)
  if (reason) throw new TaskRefused(`${what} is not sent out or stored: ${reason}. Take it out and call again.`)
}

/**
 * The configured forge token, as a secret to look for and nothing else; none when none is configured. One
 * that is configured and cannot be read is refused: the text could not be checked for it.
 */
export function forgeTokenOf(configPath: string): string[] {
  if (!fs.existsSync(configPath)) return []
  try {
    const { config } = readPrReviewConfig(configPath)
    if (config.tokenFileInvalid) throw new Error('prReviewTokenFile is no usable path')
    return config.tokenFile ? [readTokenFile(config.tokenFile)] : []
  } catch (err) {
    throw new TaskRefused(`the text cannot be checked for the forge token, so it is not sent out or stored: ${publicText((err as Error).message)}`)
  }
}
