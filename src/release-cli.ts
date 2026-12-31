/** Shell entry of `make release`: `node src/release-cli.ts [--part minor|major|patch]`. See src/release.ts. */
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { ReleaseError, release, type ReleaseIo } from './release.ts'
import { BUMP_PART, BumpError, isBumpPart } from './version-bump.ts'

const args = process.argv.slice(2)
if (!(args.length === 0 || (args.length === 2 && args[0] === '--part'))) {
  console.error('usage: node src/release-cli.ts [--part major|minor|patch]')
  process.exit(2)
}
const part = args.length === 0 ? BUMP_PART : args[1]
if (!isBumpPart(part)) {
  console.error('--part must be major, minor or patch')
  process.exit(2)
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const io: ReleaseIo = {
  run: (command, args, cwd, timeoutMs = 120_000) => {
    const r = spawnSync(command, [...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs })
    return { code: r.error ? 1 : (r.status ?? 1), stdout: r.stdout ?? '', stderr: r.error ? String(r.error.message) : (r.stderr ?? '') }
  },
  ask: async (question) => {
    if (!process.stdin.isTTY) return false
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
      return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim())
    } finally {
      rl.close()
    }
  },
  say: (line) => console.log(line),
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  tempPath: () => mkdtempSync(join(tmpdir(), 'mentat-release-'))
}

try {
  await release(io, root, part)
} catch (error) {
  console.error(error instanceof ReleaseError || error instanceof BumpError ? error.message : `release failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
