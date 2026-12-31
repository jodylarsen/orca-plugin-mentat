import os from 'node:os'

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
