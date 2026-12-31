/**
 * The guard on a Windows `.cmd` or `.bat` launcher, in one place: the process runner refuses a
 * command by it (`spawnPlan` in `agent-plugins-node.ts`), and the installer asks it about every
 * command of a plan before the first one runs (`launcherBlocked` in `agent-plugin-run.ts`), so that
 * a plan is run whole or not at all. Pure.
 */

/** A launcher Windows starts through cmd.exe. Only Windows finds a command under such a name (`findExecutable`). */
export const isCmdLauncher = (executable: string): boolean => /\.(cmd|bat)$/i.test(executable)

/**
 * '' or why the launcher cannot be given these arguments: inside double quotes cmd.exe still
 * expands `%NAME%` and ends the quote at `"`, and a line break ends the command, so a part with any
 * of them would be run as something else.
 */
export function launcherProblem(executable: string, args: readonly string[]): string {
  if (!isCmdLauncher(executable)) return ''
  const bad = [executable, ...args].find((part) => /["%\r\n]/.test(part))
  return bad === undefined ? '' : `"${bad}" cannot be passed to a .cmd launcher safely`
}
