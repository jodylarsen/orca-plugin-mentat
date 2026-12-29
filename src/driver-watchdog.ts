/**
 * Notices a pass that does not end (docs/session-driver.md section 7). A pass waits for answers from
 * Orca, git and the forge; one that never comes would stop the driver without a word. The watchdog
 * ends nothing: it says how long the pass has run and what it is doing.
 */

/** A pass longer than this is reported. */
export const LONG_PASS_MS = 10 * 60_000
const MINUTE_MS = 60_000

export interface PassWatchdogDeps {
  now: () => number
  setTimer: (task: () => void, ms: number) => unknown
  clearTimer: (timer: unknown) => void
  /** Called once per pass, when it has run too long. `isNews` is false when the pass before was too long as well. */
  onHung: (text: string, isNews: boolean) => void
}

export interface PassWatchdog {
  begin(): void
  /** What the pass does from now on, in words that follow "it is". */
  step(doing: string): void
  end(): void
  /** What is wrong with the pass that runs, or undefined. */
  problem(): string | undefined
  /** Settles when the pass that runs has taken too long. */
  hung(): Promise<void>
}

export function createPassWatchdog(deps: PassWatchdogDeps): PassWatchdog {
  let pass: { began: number; doing: string; timer: unknown; late: boolean; hung: Promise<void> } | null = null
  let lastWasLate = false

  const problem = (): string | undefined => {
    if (!pass?.late) return undefined
    const minutes = Math.floor((deps.now() - pass.began) / MINUTE_MS)
    return `The pass has been running for ${minutes} minutes and has not ended; it is ${pass.doing}. Nothing else is done until it ends.`
  }

  const end = (): void => {
    if (pass) {
      deps.clearTimer(pass.timer)
      lastWasLate = pass.late
    }
    pass = null
  }

  return {
    begin(): void {
      end()
      let tell = (): void => {}
      const hung = new Promise<void>((resolve) => (tell = resolve))
      const timer = deps.setTimer(() => {
        if (!pass) return
        pass.late = true
        tell()
        deps.onHung(problem() ?? '', !lastWasLate)
      }, LONG_PASS_MS)
      pass = { began: deps.now(), doing: 'starting', timer, late: false, hung }
    },
    step(doing: string): void {
      if (pass) pass.doing = doing
    },
    end,
    problem,
    hung: () => pass?.hung ?? Promise.resolve()
  }
}
