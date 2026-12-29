/**
 * Shell entry point for the self-serve PR review. Mentat writes a shim at
 * ~/.local/state/orca-supervisor/bin/mentat-pr-review that runs this file with
 * Node (22.18+ / 23.6+, which strips types natively) with --use-system-ca, so
 * forges behind an internal CA in the OS trust store work, and passes --config.
 */
import os from 'node:os'
import path from 'node:path'
import { readPrReviewConfig, readTokenFile, PR_REVIEW_CONFIG_FILE } from './pr-review.ts'
import { applyReviewProcess, readReviewProcessFile } from './pr-review-process.ts'
import { EXIT, USAGE, describeError, parseRunArgs, runPrReview } from './pr-review-run.ts'

async function main(argv: string[]): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE + '\n')
    return EXIT.clean
  }
  let args: ReturnType<typeof parseRunArgs>
  try {
    args = parseRunArgs(argv)
  } catch (err: any) {
    process.stderr.write(`${err?.message || err}\n\n${USAGE}\n`)
    return EXIT.cannotRun
  }
  const configPath = args.configPath ?? path.join(os.homedir(), '.local/state/orca-supervisor', PR_REVIEW_CONFIG_FILE)
  let loaded: ReturnType<typeof readPrReviewConfig>
  try {
    loaded = readPrReviewConfig(configPath)
  } catch (err: any) {
    process.stderr.write(`cannot review: ${err?.message || err}\n`)
    return EXIT.cannotRun
  }
  for (const e of loaded.errors) process.stderr.write(`setting: ${e}\n`)
  const stateDir = path.dirname(configPath)
  const stored = readReviewProcessFile(stateDir)
  if (stored.errors.length) {
    // A rule the owner set may be the part that cannot be read: reviewing under the defaults could be looser than what they chose.
    for (const e of stored.errors) process.stderr.write(`review process: ${e}\n`)
    process.stderr.write('cannot review: the stored review process has the problems above. Open the Review tab in Mentat, check it and save it.\n')
    return EXIT.cannotRun
  }
  const config = applyReviewProcess(loaded.config, stored.process)
  const result = await runPrReview(args, {
    config,
    readToken: () => readTokenFile(config.tokenFile),
    fetch: (url, init) => fetch(url, init),
    now: Date.now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    print: (line) => process.stdout.write(line + '\n'),
    stateDir
  })
  return result.exitCode
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`cannot review: ${describeError(err)}\n`)
    process.exit(EXIT.cannotRun)
  }
)
