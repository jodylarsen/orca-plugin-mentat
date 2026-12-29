/**
 * Which files of a repository say what an approved gate does (docs/session-driver.md section 5.3).
 * The owner approves a gate's command; a branch that changes the script or the build file behind it
 * changes the gate without a new approval, so the diff guards report it. Pure, and it only finds what
 * a command names itself: a script that calls another file is not followed.
 */
import * as path from 'node:path'
import type { GateDef } from './driver-types'

/** Programs that take their commands from the `scripts` of a package.json. */
const PACKAGE_RUNNERS: ReadonlySet<string> = new Set(['npm', 'pnpm', 'yarn', 'bun'])
const MAKE_PROGRAMS: ReadonlySet<string> = new Set(['make', 'gmake'])
const MAKE_FILE = /(?:^|\/)(?:GNUmakefile|makefile|[^/]+\.mk)$/i
const PACKAGE_FILE = /(?:^|\/)package\.json$/i

/**
 * The files that tell a common tool what to check, whichever gate starts it: the guards report a change
 * to one also when no gate names it. Left out are files that change with every dependency
 * (`Cargo.toml`, `go.mod`, `pyproject.toml`, `package.json` but for its scripts). Here and below the
 * case of a name does not count: on macOS and Windows a tool opens the file whatever its case.
 */
export const TOOL_CONFIG_FILES: ReadonlyArray<{ tools: string; file: RegExp }> = [
  { tools: 'forge workflows', file: /^\.(?:github|forgejo|gitea)\/workflows\//i },
  { tools: 'JavaScript linters and compilers', file: /(?:^|\/)(?:\.eslintrc[^/]*|eslint\.config\.[^/]+|biome\.json[^/]*|tsconfig[^/]*\.json)$/i },
  {
    tools: 'JavaScript test runners',
    file: /(?:^|\/)(?:(?:jest|vitest|playwright|cypress|ava)(?:\.[\w-]+)?\.config(?:\.[\w-]+)?\.(?:[cm]?[jt]s|json)|vitest\.workspace\.(?:[cm]?[jt]s|json)|karma\.conf\.[cm]?[jt]s|\.mocharc\.(?:[cm]?js|jsonc?|ya?ml))$/i
  },
  // They can name the shell a script runs in (`script-shell`), the package manager itself (`yarnPath`) or code it loads.
  { tools: 'JavaScript package managers', file: /(?:^|\/)(?:\.npmrc|\.yarnrc(?:\.yml)?|\.pnpmfile\.[cm]?js|pnpm-workspace\.yaml|bunfig\.toml)$/i },
  { tools: 'Cargo and Rust tools', file: /(?:^|\/)(?:\.cargo\/config(?:\.toml)?|\.config\/nextest\.toml|rust-toolchain(?:\.toml)?|\.?clippy\.toml|\.?rustfmt\.toml|deny\.toml)$/i },
  { tools: 'Go tools', file: /(?:^|\/)\.golangci\.(?:ya?ml|toml|json)$/i },
  { tools: 'Python tools', file: /(?:^|\/)(?:\.?pytest\.ini|tox\.ini|\.?ruff\.toml|conftest\.py)$/i },
  { tools: 'other checks', file: /(?:^|\/)(?:\.gitleaks\.toml|typos\.toml|\.pre-commit-config\.yaml|\.ansible-lint|\.shellcheckrc|\.gitattributes)$/i }
]

export const isToolConfig = (file: string): boolean => TOOL_CONFIG_FILES.some((row) => row.file.test(file))

/** The arguments, also the parts of a joined one (`--config=x`, a command line behind `sh -c`). */
const wordsOf = ({ argv }: GateDef): string[] => argv.flatMap((arg) => [arg, ...arg.split(/[\s=;&|"'()]+/)]).filter(Boolean)

const programName = (word: string): string => word.replace(/^.*[\\/]/, '').replace(/\.(?:cmd|exe|bat)$/i, '')
const runsOneOf = (gate: GateDef, programs: ReadonlySet<string>): boolean => wordsOf(gate).some((word) => programs.has(programName(word)))

/** Whether the command names this file, from the folder the gate runs in. A bare first word is a program on PATH, not a file. */
function namesFile(gate: GateDef, file: string): boolean {
  const words = /[\\/]/.test(gate.argv[0] ?? '') ? wordsOf(gate) : wordsOf({ ...gate, argv: gate.argv.slice(1) })
  return words.some((word) => path.posix.join(gate.cwd || '.', word.replaceAll('\\', '/')).toLowerCase() === file.toLowerCase())
}

export const isPackageFile = (file: string): boolean => PACKAGE_FILE.test(file)
/** `node --run <script>` takes its command from package.json as well. */
const runsNodeScript = (gate: GateDef): boolean => runsOneOf(gate, new Set(['node'])) && wordsOf(gate).includes('--run')
export const runsPackageScripts = (gate: GateDef): boolean => runsOneOf(gate, PACKAGE_RUNNERS) || runsNodeScript(gate)

/** The gates for which this file says what they do. `scriptsChanged`: the `scripts` of a package.json differ. */
export function gatesDefinedBy(file: string, gates: readonly GateDef[], scriptsChanged: boolean): string[] {
  const defines = (gate: GateDef): boolean =>
    namesFile(gate, file) || (scriptsChanged && isPackageFile(file) && runsPackageScripts(gate)) || (MAKE_FILE.test(file) && runsOneOf(gate, MAKE_PROGRAMS))
  return gates.filter(defines).map((gate) => gate.id)
}

/** The `scripts` of a package.json in one spelling: '' when there are none, null when the text is no such file. */
function scriptsOf(text: string | null): string | null {
  if (text === null) return ''
  try {
    const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/, ''))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const { scripts } = parsed as { scripts?: unknown }
    if (scripts === undefined) return ''
    if (typeof scripts !== 'object' || scripts === null || Array.isArray(scripts)) return JSON.stringify(scripts)
    const entries = Object.entries(scripts).sort(([a], [b]) => (a < b ? -1 : 1))
    return entries.length === 0 ? '' : JSON.stringify(entries)
  } catch {
    return null // not JSON: what it says is not known, and the caller takes that as a change
  }
}

/** Whether the `scripts` differ between two versions of a package.json (null: no such file). What cannot be read counts as a change. */
export function scriptsDiffer(before: string | null, after: string | null): boolean {
  const [old, now] = [scriptsOf(before), scriptsOf(after)]
  return old === null || now === null || old !== now
}
