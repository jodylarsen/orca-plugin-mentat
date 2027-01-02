/**
 * Shell entry point for the self-serve PR review. Mentat writes a shim at
 * ~/.local/state/orca-supervisor/bin/mentat-pr-review that runs this file with
 * Node (22.18+ / 23.6+, which strips types natively) with --use-system-ca, so
 * forges behind an internal CA in the OS trust store work, and passes --config.
 */
import { createForgeApi } from './forge-api.ts'
import os from 'node:os'
import path from 'node:path'
import { readPrReviewConfig, readTokenFile, PR_REVIEW_CONFIG_FILE } from './pr-review.ts'
import { applyReviewProcess, readReviewProcessFile } from './pr-review-process.ts'
import { clearQueueNote, writeQueueNote } from './pr-review-queue.ts'
import { clearWaitNote, writeWaitNote } from './pr-review-wait.ts'
import { clearResultFile, finishResult, resultFileArg, resultOf, startHeartbeat, writeReviewedHead, type FinishedRun } from './pr-review-result.ts'
import { EXIT, USAGE, describeError, parseRunArgs, runPrReview } from './pr-review-run.ts'

/** How a run ended, for the exit code and the result file. */
type Outcome = FinishedRun

async function run(argv: string[], resultFile: string | undefined): Promise<Outcome> {
  const stop = (text: string, usage = false): Outcome => {
    process.stderr.write(usage ? `${text}\n\n${USAGE}\n` : `cannot review: ${text}\n`)
    return { exitCode: EXIT.cannotRun, detail: text }
  }
  let args: ReturnType<typeof parseRunArgs>
  try {
    args = parseRunArgs(argv)
  } catch (err: any) {
    return stop(String(err?.message || err), true)
  }
  const configPath = args.configPath ?? path.join(os.homedir(), '.local/state/orca-supervisor', PR_REVIEW_CONFIG_FILE)
  let loaded: ReturnType<typeof readPrReviewConfig>
  try {
    loaded = readPrReviewConfig(configPath)
  } catch (err: any) {
    return stop(String(err?.message || err))
  }
  for (const e of loaded.errors) process.stderr.write(`setting: ${e}\n`)
  const stateDir = path.dirname(configPath)
  const stored = readReviewProcessFile(stateDir)
  if (stored.errors.length) {
    // A rule the owner set may be the part that cannot be read: reviewing under the defaults could be looser than what they chose.
    for (const e of stored.errors) process.stderr.write(`review process: ${e}\n`)
    return stop('the stored review process has problems (the lines above name them). Open the Review tab in Mentat, check it and save it.')
  }
  const config = applyReviewProcess(loaded.config, stored.process)
  return runPrReview(args, {
    config,
    followUpApi: process.env.MENTAT_REVIEW_PUBLISH === 'yes' ? createForgeApi : undefined,
    readToken: () => readTokenFile(config.tokenFile),
    fetch: (url, init) => fetch(url, init),
    now: Date.now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    print: (line) => process.stdout.write(line + '\n'),
    stateDir,
    onQueued: (note) => {
      if (!resultFile) return
      if (note) writeQueueNote(resultFile, note)
      else clearQueueNote(resultFile)
    },
    onWaiting: (note) => {
      if (!resultFile) return
      if (note) writeWaitNote(resultFile, note)
      else clearWaitNote(resultFile)
    },
    onReview: (head) => {
      if (resultFile) writeReviewedHead(resultFile, head)
    }
  })
}

/** Run, and leave the result file (`--result-file`) however the run ends. A result that cannot be written turns a review into exit 4: its reader would never learn of it. */
async function main(argv: string[]): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE + '\n')
    return EXIT.clean
  }
  const resultFile = resultFileArg(argv)
  if (resultFile) {
    // Before anything else: whoever reads the file while this run goes on, or after it was killed, must not find an earlier run's result.
    try {
      clearResultFile(resultFile)
    } catch (err) {
      process.stderr.write(`cannot remove the earlier --result-file ${resultFile}, so this run could not be told from that one: ${describeError(err)}\n`)
      return EXIT.cannotRun
    }
  }
  if (resultFile) {
    // Notes of an earlier run are help only: one that cannot be removed never stops this run.
    try {
      clearWaitNote(resultFile)
      clearQueueNote(resultFile)
    } catch {
      // the notes are read only while a run is alive
    }
  }
  const stopHeartbeat = resultFile ? startHeartbeat(resultFile) : () => {}
  let outcome: Outcome
  try {
    outcome = await run(argv, resultFile)
  } catch (err) {
    process.stderr.write(`cannot review: ${describeError(err)}\n`)
    outcome = { exitCode: EXIT.cannotRun, detail: describeError(err) }
  }
  stopHeartbeat()
  if (!resultFile) return outcome.exitCode
  try {
    finishResult(resultFile, resultOf(outcome), Date.now(), (text) => process.stderr.write(`${text}\n`))
    return outcome.exitCode
  } catch (err) {
    process.stderr.write(`cannot write --result-file ${resultFile}: ${describeError(err)}\n`)
    return EXIT.cannotRun
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`cannot review: ${describeError(err)}\n`)
    process.exit(EXIT.cannotRun)
  }
)
