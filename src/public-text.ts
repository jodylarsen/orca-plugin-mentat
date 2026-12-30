/**
 * Text of an agent on its way to a place other people read: an issue, a pull request, a ticket file.
 * The driver has the same step in driver-scrub.ts, which the MCP server cannot import. The home folder
 * and terminal codes are taken out; what looks like a secret is refused, never cut out, because a text
 * that held one needs its author's eyes. Node runs this without Orca's loader.
 */
import fs from 'node:fs'
import os from 'node:os'
import { readPrReviewConfig, readTokenFile } from './pr-review.ts'
import { secretReason } from './pr-review-result.ts'
import { TaskRefused } from './task-store.ts'

/** Terminal sequences: OSC up to its end, then CSI, then the two-character ones. */
const ANSI_RE = /\u001b\][^\u0007\u001b\n]*(?:\u0007|\u001b\\)?|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/g
/** Control characters other than tab and line feed. */
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g
const MIN_HOME_CHARS = 4

export function publicText(text: string, home: string = os.homedir()): string {
  const plain = text.replace(ANSI_RE, '').replace(/\r\n?/g, '\n').replace(CONTROL_RE, '')
  if (home.length < MIN_HOME_CHARS) return plain
  const escaped = home.replace(/[\\/]+$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return plain.replace(new RegExp(`${escaped}(?![\\w.-])`, 'g'), '~')
}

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
