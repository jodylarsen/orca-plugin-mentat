/**
 * Reading a file that something else may have tampered with: never wait for a pipe nobody writes to, only a regular file, and only up to
 * a limit (and, when asked, with no second name). Plain `node:fs`; the open is non-blocking where the platform has `O_NONBLOCK`.
 */
import fs from 'node:fs'

/** The text of a regular file of at most `maxBytes`; `''` when there is no such file; null when it is something else, too large or unreadable. */
export function readRegularText(file: string, maxBytes: number, options: { singleLink?: boolean } = {}): string | null {
  let fd: number
  try {
    // A link is no file here: it could lead to another one that says what the real one should.
    if (fs.lstatSync(file).isSymbolicLink()) return null
    // O_NONBLOCK: opening a pipe nobody writes to must not wait for ever. O_NOFOLLOW: not a link made since the check.
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0))
  } catch (err: any) {
    return err?.code === 'ENOENT' ? '' : null
  }
  try {
    const st = fs.fstatSync(fd)
    if (!st.isFile() || st.size > maxBytes) return null
    // A second name for the file: what is read may be a file that something else holds and changes.
    if (options.singleLink === true && st.nlink !== 1) return null
    return fs.readFileSync(fd, 'utf8')
  } catch {
    return null
  } finally {
    fs.closeSync(fd)
  }
}
