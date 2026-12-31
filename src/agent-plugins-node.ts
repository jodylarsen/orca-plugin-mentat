/**
 * The real I/O of the agent-plugin installer (`agent-plugins.ts`): where an agent tool's command is
 * on PATH, and how it is run. Every run is an argument array without a shell, with a time limit,
 * bounded output and no terminal. Tests never use `nodeAgentPluginIo`: they inject their own.
 */
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { nodeTreeFs } from './agent-plugin-copy'
import { isCmdLauncher, launcherProblem } from './agent-plugin-launcher'
import { nodeSettingsFiles } from './agent-plugin-allow-rule'
import { nodeLinkFs } from './agent-plugin-skill-link'
import { readToolRecord } from './agent-plugin-records'
import type { AgentPluginIo, RunResult } from './agent-plugins'
import { envValue, machinePaths, noTrustedFolder, trustedEnvironment, type Environment } from './driver-trusted-path'
import { killProcessTree } from './pr-lifecycle-test'

/** The extensions tried for a command on Windows, in this order, whatever PATHEXT says. */
const WINDOWS_EXTENSIONS = ['.exe', '.cmd', '.bat', '.com']
/** How much of each output stream is kept. */
export const MAX_OUTPUT_BYTES = 64 * 1024
/** How long the output of a program that has ended is waited for, when something it started still holds the pipes. */
const PIPE_GRACE_MS = 2000

export interface ExecutableLookup {
  pathEnv: string | undefined
  platform: NodeJS.Platform
  pathApi: Pick<typeof path, 'join' | 'isAbsolute' | 'delimiter'>
  /** The file exists and may be run. */
  isFile: (file: string) => boolean
}

/**
 * The first file on PATH that a bare command name means. A PATH entry that is empty or relative is
 * skipped: it would mean a folder that depends on where the worker happens to run.
 */
export function findExecutable(command: string, how: ExecutableLookup): string | null {
  if (!/^[\w.-]+$/.test(command)) return null
  const names = how.platform === 'win32' ? WINDOWS_EXTENSIONS.map((ext) => command + ext) : [command]
  for (const dir of (how.pathEnv ?? '').split(how.pathApi.delimiter)) {
    if (!dir || !how.pathApi.isAbsolute(dir)) continue
    for (const name of names) {
      const file = how.pathApi.join(dir, name)
      if (how.isFile(file)) return file
    }
  }
  return null
}

function isRunnableFile(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false
    fs.accessSync(file, fs.constants.X_OK) // on Windows this only checks that the file exists
    return true
  } catch {
    return false // missing or unreadable: not a candidate
  }
}

export type SpawnPlan = { file: string; args: string[]; verbatim: boolean } | { problem: string }

/**
 * What to start for an executable and its arguments. Windows cannot start a `.cmd` or `.bat`
 * launcher directly: it goes through `cmd.exe /d /s /c` with every part in double quotes and the
 * line passed on as written. Inside double quotes cmd.exe still expands `%NAME%` and ends the quote
 * at `"`, so an argument with either is refused instead of being run as something else
 * (`launcherProblem`, which the installer also asks before it runs a plan).
 */
export function spawnPlan(executable: string, args: readonly string[], platform: NodeJS.Platform, comSpec: string | undefined): SpawnPlan {
  if (platform !== 'win32' || !isCmdLauncher(executable)) return { file: executable, args: [...args], verbatim: false }
  const problem = launcherProblem(executable, args)
  if (problem) return { problem }
  const parts = [executable, ...args]
  // /d: no AutoRun commands; /v:off: no `!NAME!` expansion, whatever the machine's default is.
  return { file: comSpec || 'cmd.exe', args: ['/d', '/v:off', '/s', '/c', `"${parts.map((part) => `"${part}"`).join(' ')}"`], verbatim: true }
}

/** The environment an agent tool runs in: the worker's own, without colour and without a pager. */
function runEnvironment(env: Environment): NodeJS.ProcessEnv {
  return { ...env, NO_COLOR: '1', FORCE_COLOR: undefined, TERM: 'dumb', PAGER: undefined }
}

/** Runs one program to its end or to the time limit. Never throws and never rejects. */
export function runProcess(executable: string, args: string[], options: { timeoutMs: number; cwd: string; env?: Environment }): Promise<RunResult> {
  return new Promise<RunResult>((resolve) => {
    const env = options.env ?? process.env
    const plan = spawnPlan(executable, args, process.platform, env.ComSpec)
    if ('problem' in plan) {
      resolve({ code: null, stdout: '', stderr: '', timedOut: false, error: plan.problem })
      return
    }
    const out = { stdout: '', stderr: '' }
    let timedOut = false
    let settled = false
    let grace: ReturnType<typeof setTimeout> | undefined
    const finish = (result: RunResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(grace)
      // Whatever still holds the pipes must not keep them open in the worker.
      child?.stdout?.destroy()
      child?.stderr?.destroy()
      resolve(result)
    }
    let child: ReturnType<typeof spawn> | undefined
    try {
      child = spawn(plan.file, plan.args, {
        cwd: options.cwd,
        env: runEnvironment(env),
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        // A process group of its own on POSIX, so that the time limit can end everything the tool started.
        detached: process.platform !== 'win32',
        windowsHide: true,
        windowsVerbatimArguments: plan.verbatim
      })
    } catch (err: unknown) {
      resolve({ code: null, stdout: '', stderr: '', timedOut: false, error: err instanceof Error ? err.message : String(err) })
      return
    }
    const running = child
    const timer = setTimeout(() => {
      timedOut = true
      // The whole tree: an agent tool starts helpers (a Node under a launcher, an MCP server) that would live on.
      if (running.pid !== undefined) killProcessTree(running.pid, 'hard')
      else running.kill('SIGKILL')
      // A child of the tool may keep the pipes open: do not wait for them.
      finish({ code: null, ...out, timedOut: true })
    }, options.timeoutMs)
    timer.unref?.()
    const collect = (name: 'stdout' | 'stderr') => (chunk: Buffer) => {
      if (out[name].length < MAX_OUTPUT_BYTES) out[name] = (out[name] + chunk.toString('utf8')).slice(0, MAX_OUTPUT_BYTES)
    }
    running.stdout?.on('data', collect('stdout'))
    running.stderr?.on('data', collect('stderr'))
    running.on('error', (err) => finish({ code: null, ...out, timedOut, error: err.message }))
    running.on('close', (code) => finish({ code, ...out, timedOut }))
    // The program ended: its output normally ends with it. A helper it left behind may hold the pipes for ever.
    running.on('exit', (code) => {
      grace = setTimeout(() => finish({ code, ...out, timedOut }), PIPE_GRACE_MS)
      grace.unref?.()
    })
  })
}

/**
 * The installer's I/O on this machine. `env` is the worker's environment. The agent tools are
 * looked up on, and run with, only the PATH folders `trustedEnvironment` keeps (absolute, existing;
 * on Windows the current folder is switched off as a place for programs): a relative or empty
 * entry would mean the state folder, which is where they run. With no such folder nothing is
 * found and nothing is run.
 */
export function nodeAgentPluginIo(env: Environment = process.env, platform: NodeJS.Platform = process.platform): AgentPluginIo {
  // The home folder the tools themselves will see, which is the worker's own unless the environment says otherwise.
  const toolHome = (platform === 'win32' ? env.USERPROFILE : env.HOME) || os.homedir()
  const trusted = (): Environment | null => trustedEnvironment(env, { ...machinePaths(env, platform), worktree: null })
  return {
    fs: nodeTreeFs,
    which: (command) => {
      const safe = trusted()
      return safe ? findExecutable(command, { pathEnv: envValue(safe, 'PATH', platform), platform, pathApi: path, isFile: isRunnableFile }) : null
    },
    run: async (executable, args, options) => {
      const safe = trusted()
      if (!safe) return { code: null, stdout: '', stderr: '', timedOut: false, error: noTrustedFolder('an agent tool') }
      return runProcess(executable, args, { ...options, env: safe })
    },
    pluginRecord: (id) => readToolRecord(id, { env, home: toolHome }),
    allowRule: { files: nodeSettingsFiles, place: { env, home: toolHome } },
    links: { fs: nodeLinkFs, place: { env, home: toolHome } },
    place: { env, home: toolHome },
    now: () => Date.now(),
    home: os.homedir()
  }
}
