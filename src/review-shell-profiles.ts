import { execFileSync } from "node:child_process"
import { realpathSync } from "node:fs"
import { join, resolve } from "node:path"
import { hasLightShellExpansion } from "./fixed-denies"
import { listRepositoryWorkspaces } from "./review-run-area"

export const EVIDENCE_READER_AGENTS = ["pr-context-gatherer", "pr-code-reviewer", "security-reviewer"] as const
export const REVIEW_ORCHESTRATOR_AGENTS = ["corvus-review", "corvus-review-auto"] as const
export type ShellProfile = "evidence-reader" | "review-orchestrator"
export type ShellLocation = "snapshot" | "repository"

export function shellProfileOf(agent: string): ShellProfile | undefined {
  if (EVIDENCE_READER_AGENTS.some(id => id === agent)) return "evidence-reader"
  if (REVIEW_ORCHESTRATOR_AGENTS.some(id => id === agent)) return "review-orchestrator"
}

function tokenize(command: string): string[] | undefined {
  if (!command || hasLightShellExpansion(command) || /[\x00-\x1f\x7f]/.test(command)) return
  const tokens: string[] = []
  let rest = command
  while (rest) {
    const match = /^(?:"([^"\n]*)"|'([^'\n]*)'|([^\s"']+))(?: +|$)/.exec(rest)
    if (!match) return
    tokens.push(match[1] ?? match[2] ?? match[3]); rest = rest.slice(match[0].length)
  }
  if (command !== tokens[0] && !command.startsWith(`${tokens[0]} `)) return
  return tokens
}

const utilityFlags: Record<string, { short: string; long: readonly string[] }> = {
  ls: { short: "aAlhldpRrtS1", long: ["--all", "--almost-all", "--human-readable", "--directory", "--recursive", "--reverse"] },
  cat: { short: "benstuvAET", long: ["--show-all", "--number", "--number-nonblank", "--squeeze-blank", "--show-ends", "--show-tabs", "--show-nonprinting"] },
  head: { short: "qv", long: ["--quiet", "--silent", "--verbose"] },
  tail: { short: "qv", long: ["--quiet", "--silent", "--verbose"] },
  wc: { short: "clmwL", long: ["--bytes", "--chars", "--lines", "--words", "--max-line-length"] },
  grep: { short: "nrRHhIiwvclLFEsxoqab", long: ["--line-number", "--recursive", "--ignore-case", "--word-regexp", "--fixed-strings", "--extended-regexp", "--invert-match", "--count", "--files-with-matches", "--files-without-match", "--no-filename", "--with-filename", "--only-matching", "--quiet"] },
  rg: { short: "niwFlcvshuHaqxoSN", long: ["--line-number", "--ignore-case", "--word-regexp", "--fixed-strings", "--files-with-matches", "--files-without-match", "--count", "--invert-match", "--hidden", "--no-ignore", "--no-ignore-vcs", "--no-ignore-parent", "--no-ignore-global", "--files", "--follow", "--text", "--only-matching", "--smart-case", "--no-heading", "--with-filename", "--no-filename", "--quiet"] },
}

function utilityArguments(verb: string, args: string[]): boolean {
  const flags = Object.hasOwn(utilityFlags, verb) ? utilityFlags[verb] : undefined
  if (!flags) return false
  const limited = verb === "head" || verb === "tail"
  const numeric = limited ? ["-n", "-c", "--lines", "--bytes"] : verb === "rg" || verb === "grep" ? ["-A", "-B", "-C", "-m", "--after-context", "--before-context", "--context", "--max-count"] : []
  const words = verb === "rg" || verb === "grep" ? ["-e", "--regexp"] : []
  for (let index = 0; index < args.length; index++) {
    const token = args[index]
    if (token === "--") return true
    if (!token.startsWith("-") || token === "-") continue
    if (flags.long.includes(token)) continue
    const equal = token.indexOf("="), name = equal < 0 ? token : token.slice(0, equal)
    if (numeric.includes(name) || words.includes(name)) {
      const value = equal < 0 ? args[++index] : token.slice(equal + 1)
      if (!value || value.startsWith("-") || numeric.includes(name) && !/^\+?\d+$/.test(value)) return false
      continue
    }
    if (numeric.some(option => option.length === 2 && token.startsWith(option) && /^\+?\d+$/.test(token.slice(2)))) continue
    if (limited && /^-\d+$/.test(token)) continue
    if (/^-[A-Za-z0-9]+$/.test(token) && [...token.slice(1)].every(flag => flags.short.includes(flag))) continue
    return false
  }
  return true
}

function findArguments(args: string[]): boolean {
  for (let index = 0; index < args.length; index++) {
    const token = args[index]
    if (!token.startsWith("-")) continue
    if (["-H", "-L", "-P", "-E", "-X", "-d", "-x", "-print", "-print0", "-ls", "-a", "-o", "-not"].includes(token)) continue
    const numeric = ["-maxdepth", "-mindepth", "-mtime", "-mmin", "-size"].includes(token)
    if (numeric || ["-name", "-iname", "-path", "-ipath", "-type"].includes(token)) {
      const value = args[++index]
      if (!value || value.startsWith("-") || numeric && !/^\+?\d+[bcwkMG]?$/.test(value)) return false
      continue
    }
    return false
  }
  return true
}

/** Literal tokens and closed utility options precede both hook decisions; unknown forms deny without a config bypass.
 * Ripgrep must disable inherited configuration before any other argument; Git object reads belong to hardened tools. */
export function isReaderShellCommand(command: string, where: ShellLocation): boolean {
  if (where !== "snapshot" && where !== "repository") return false
  const tokens = tokenize(command)
  if (!tokens) return false
  const [verb, ...args] = tokens
  if (verb === "git") return command === "git rev-parse HEAD"
  if (verb === "date") return args.every(token => token === "-u" || /^\+[^\s]+$/.test(token))
  if (verb === "find") return findArguments(args)
  if (verb === "rg") return (command === "rg --no-config" || command.startsWith("rg --no-config "))
    && utilityArguments(verb, args.slice(1))
  return utilityArguments(verb, args)
}

/** Closed procedure forms are read by both hooks before execution; everything else denies, without a config bypass. */
export function isOrchestratorShellCommand(command: string): boolean {
  const tokens = tokenize(command)
  if (!tokens) return false
  if (["gh auth status", "git rev-parse HEAD", "date -u +%Y-%m-%dT%H:%M:%SZ"].includes(command)) return true
  const [verb, algorithm, bits, path] = tokens
  return command.startsWith("shasum -a 256 ") && tokens.length === 4 && verb === "shasum" && algorithm === "-a" && bits === "256"
    && !path.startsWith("-") && path.endsWith("/post-request.json") && !path.split("/").some(part => part === "." || part === "..")
}

export function evaluateShellProfile(profile: ShellProfile, command: string, where: ShellLocation): boolean {
  return profile === "evidence-reader" ? isReaderShellCommand(command, where) : where === "repository" && isOrchestratorShellCommand(command)
}

/** Permission resources have no workdir; execution supplies an exact root. Both layers reject unknown command forms. */
export function isShellProfileDenied(profile: ShellProfile, resources: readonly string[], where?: ShellLocation): boolean {
  return resources.length === 0 || resources.some(command => !(where ? [where] : ["snapshot", "repository"] as const)
    .some(location => evaluateShellProfile(profile, command, location)))
}

/** Explains an already-denied request without echoing its command or paths; admission decisions remain separate. */
export function shellProfileDenialMessage(profile: ShellProfile, resources: readonly unknown[], exactRoot = true): string {
  let cause = "command form not in the profile"
  if (!exactRoot) cause = "working directory not an exact workspace or session root"
  else for (const command of resources) {
    if (typeof command !== "string") continue
    if (hasLightShellExpansion(command)) { cause = "argument with a pattern or expansion character"; break }
    const tokens = tokenize(command)
    if (!tokens || profile !== "evidence-reader") continue
    const [verb, ...args] = tokens
    if (verb === "find" && !findArguments(args) || verb === "rg" && command.startsWith("rg --no-config ") && !utilityArguments(verb, args.slice(1))
      || Object.hasOwn(utilityFlags, verb) && verb !== "rg" && !utilityArguments(verb, args)) { cause = "option outside the closed set"; break }
  }
  const allowed = profile === "evidence-reader" ? "literal ls/cat/head/tail/wc/grep/find/date, rg --no-config first (closed options), git rev-parse HEAD"
    : "gh auth status; git rev-parse HEAD; date -u +%Y-%m-%dT%H:%M:%SZ; shasum -a 256 <review_root>/post-request.json"
  return `shell denied by ${profile} boundary: ${cause}; allowed: ${allowed}.`
}

export interface ShellWorkdirOptions {
  stateDirectory?: () => string
  env?: NodeJS.ProcessEnv
}

/** Cached host roots and live bounded receipt scans precede execution; unknown roots deny, with no config bypass.
 * Realpaths must equal exact roots; in-place records stay repositories. External replacement races remain possible. */
export function createShellWorkdirOracle(sessionDirectory: unknown, options: ShellWorkdirOptions = {}): (workdir: unknown) => { kind: ShellLocation } | undefined {
  let initialized = false, root: string | undefined, session: string | undefined
  return workdir => {
    if (!initialized) {
      initialized = true
      try {
        if (typeof sessionDirectory !== "string" || !sessionDirectory) return
        session = realpathSync(sessionDirectory)
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")))
        root = realpathSync(execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"], {
          cwd: session, env, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"],
        }).trim())
      } catch {}
    }
    if (!session || workdir !== undefined && (typeof workdir !== "string" || !workdir)) return
    try {
      const path = realpathSync(workdir === undefined ? session : resolve(session, workdir as string))
      const state = options.stateDirectory?.()
      if (state) {
        const workspace = listRepositoryWorkspaces(state, options.env).find(({ area, registration, storeGitDir }) => storeGitDir !== null && registration.path === path
          && (registration.kind === "in-place" || path === join(area.root, "snapshots", registration.id)))
        if (workspace) return { kind: workspace.registration.kind === "snapshot" ? "snapshot" : "repository" }
      }
      if (path === session || path === root) return { kind: "repository" }
    } catch {}
  }
}
