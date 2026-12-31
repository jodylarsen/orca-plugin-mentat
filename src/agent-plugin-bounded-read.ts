/**
 * A regular file of bounded size, read through one descriptor: opened once, looked at through
 * what was opened (`fstat`), and read from it to at most the limit. A look by name followed by a
 * read by name would read whatever took the name in between, and wait for ever at a FIFO.
 *
 * The open does not wait (`O_NONBLOCK`) and, where asked, does not go through a link
 * (`O_NOFOLLOW`). Windows has neither flag, and Node leaves both out of `fs.constants` there: the
 * open is then a plain one, which cannot meet a FIFO (Windows has none in the file system; its
 * named pipes live under `\\.\pipe\`), and what was opened is still judged by its `fstat`.
 */
import * as fs from 'node:fs'

export type BoundedReadApi = Pick<typeof fs, 'openSync' | 'fstatSync' | 'readSync' | 'closeSync'>

const CHUNK_BYTES = 64 * 1024

/** The file's bytes. Throws when it is missing (the system's error, `ENOENT`), no regular file, or larger than `limit`. */
export function readRegularFile(file: string, limit: number, how: { follow: boolean }, api: BoundedReadApi = fs): Buffer {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (how.follow ? 0 : (fs.constants.O_NOFOLLOW ?? 0))
  const fd = api.openSync(file, flags)
  try {
    const stat = api.fstatSync(fd)
    if (!stat.isFile()) throw new Error('it is not a regular file')
    if (stat.size > limit) throw new Error('it is too large')
    const chunks: Buffer[] = []
    for (let total = 0; ; ) {
      const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, limit + 1 - total))
      const got = api.readSync(fd, chunk, 0, chunk.length, null)
      if (got === 0) return Buffer.concat(chunks)
      total += got
      // It grew after the look.
      if (total > limit) throw new Error('it is too large')
      chunks.push(chunk.subarray(0, got))
    }
  } finally {
    api.closeSync(fd)
  }
}
