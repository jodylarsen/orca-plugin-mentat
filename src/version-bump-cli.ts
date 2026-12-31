/** Shell entry of the version bump: `node src/version-bump-cli.ts --part minor [--steps <n>] [--root <dir>]` prints the new version. */
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyBump, BUMP_PART, BumpError, isBumpPart } from './version-bump.ts'

function argument(name: string, fallback: string): string {
  const index = process.argv.indexOf(name)
  if (index < 0) return fallback
  const value = process.argv[index + 1]
  if (value === undefined || value.startsWith('--')) {
    console.error(`${name} needs a value`)
    process.exit(2)
  }
  return value
}

const part = argument('--part', BUMP_PART)
if (!isBumpPart(part)) {
  console.error(`--part must be major, minor or patch, not ${JSON.stringify(part)}`)
  process.exit(2)
}
const steps = Number(argument('--steps', '1'))
const root = resolve(argument('--root', join(dirname(fileURLToPath(import.meta.url)), '..')))
try {
  console.log(applyBump(root, part, undefined, undefined, steps).to)
} catch (error) {
  console.error(error instanceof BumpError ? error.message : `bump failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
