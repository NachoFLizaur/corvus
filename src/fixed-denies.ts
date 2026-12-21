import { execFileSync } from "node:child_process"
import { realpathSync } from "node:fs"
import { resolve } from "node:path"
import { compileRules, type RuleEvaluator } from "./evaluate-rules"
import { loadAgents } from "./load-agents"
import { agentDir } from "./paths"
import { renameAction, toV2Permissions } from "./to-v2-permissions"
import { lightReviewRoots } from "./review-worktree"
import type { Rule } from "./v2/types"

type PlainObject = Record<string, unknown>
type Corpus = ReturnType<typeof loadAgents>

/** Identities with a fixed capability policy, not whole-object protection. */
export const FIXED_DENY_AGENTS = ["corvus-review-light"] as const

export interface FixedDenyPolicy {
  /** Capability boundary in v2 action names. */
  readonly rules: readonly Rule[]
}

function isPlainObject(value: unknown): value is PlainObject {
  if (value === null || typeof value !== "object") return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * Fixed-deny oracle: packaged frontmatter, read before v2 hook registration,
 * never merged user config. Every pattern is derived from the authored block.
 * Missing/invalid default-deny, question/edit/write/patch or closed bash/task maps
 * abort loading, fail-closed; write/patch translate to edit.
 * Every action/resource needs an authored allow; host denies/asks are never relaxed.
 * Metacharacter denies are checked independently. Host scanners may split compounds,
 * so each resource must satisfy the boundary; removed separators are invisible.
 * The command predicate also rejects literal expansions that wildcard maps cannot express.
 * Unknown tools remain denied. No config bypass; teardown disposes the enforcing hooks.
 */
export function buildFixedDenyPolicies(corpus: Corpus = loadAgents(agentDir)): ReadonlyMap<string, FixedDenyPolicy> {
  return new Map(FIXED_DENY_AGENTS.map((agent): [string, FixedDenyPolicy] => {
    const authored = corpus[agent]?.permission
    // Validate the complete block before extracting denies, including its allows.
    toV2Permissions(authored)
    if (!isPlainObject(authored) || authored["*"] !== "deny" || Object.keys(authored)[0] !== "*"
      || ["question", "edit", "write", "patch"].some(action => authored[action] !== "deny")
      || ["bash", "task"].some(action => !isPlainObject(authored[action]) || authored[action]["*"] !== "deny"
        || !Object.values(authored[action]).includes("allow") || Object.values(authored[action]).includes("ask")))
      throw new Error(`corvus: refusing to load without the fixed-deny boundary for "${agent}" — missing default-deny, question/edit/write/patch or closed bash/task policy`)

    const permission: Record<string, "allow" | "deny" | Readonly<Record<string, "allow" | "deny">>> = {}
    for (const [action, value] of Object.entries(authored)) {
      if (value === "deny" || value === "allow") permission[action] = value
      else if (isPlainObject(value)) {
        const fixed = Object.fromEntries(Object.entries(value)) as Record<string, "allow" | "deny">
        if (Object.keys(fixed).length > 0) permission[action] = Object.freeze(fixed)
      }
    }
    const rules = toV2Permissions(permission)
    if (!rules.some((rule) => rule.action === "shell"))
      throw new Error(`corvus: refusing to load without the fixed-deny boundary for "${agent}" — no bash denies`)
    const policy: FixedDenyPolicy = {
      rules: Object.freeze(rules.map((rule) => Object.freeze(rule))),
    }
    indexes.set(policy, buildIndex(policy.rules))
    return [agent, policy]
  }))
}

interface IndexedFixedPolicy {
  readonly closed: ReadonlyMap<string, RuleEvaluator>
  readonly evaluate: RuleEvaluator
}

const CLOSED_ACTIONS = ["shell", "subagent"] as const
const indexes = new WeakMap<FixedDenyPolicy, IndexedFixedPolicy>()

function buildIndex(rules: readonly Rule[]): IndexedFixedPolicy {
  const closed = new Map(CLOSED_ACTIONS.map((action): [string, RuleEvaluator] => {
    const own = rules.filter(rule => rule.action === action)
    return [action, compileRules([
      ...own.filter(rule => rule.effect === "allow"),
      ...own.filter(rule => rule.effect === "deny" && rule.resource !== "*"),
    ])]
  }))
  return { closed, evaluate: compileRules(rules) }
}

/** Every action needs an authored allow; closed maps also reject explicit denies. */
export function isFixedDenied(policy: FixedDenyPolicy, action: string, resources: readonly string[]): boolean {
  const normalized = renameAction(action)
  const index = indexes.get(policy) ?? buildIndex(policy.rules)
  const closed = index.closed.get(normalized)
  if (closed !== undefined) {
    if (resources.length === 0) return true
    return resources.some(resource => normalized === "shell" && !isLightReadOnlyShell(resource)
      || closed(normalized, resource) !== "allow")
  }
  // Action-wide denies also hold for requests with no resources.
  return (resources.length === 0 ? ["*"] : resources)
    .some((resource) => index.evaluate(normalized, resource) !== "allow")
}

/** Session/top-level discovery and live tool receipts are the workdir oracle,
 * read before each shell execution. Missing Git discovery still permits the
 * session directory; unknown roots deny. Owned trees permit utilities and ONLY
 * git rev-parse HEAD, avoiding clean filters on their unstatted index. Status
 * requires a located repo. No config bypass; unload removes the hook. Canonical
 * checks do not prevent external concurrent directory replacement. */
export function createLightShellWorkdirGuard(sessionDirectory: unknown): (workdir: unknown, command?: string) => boolean {
  let initialized = false, root: string | undefined, session: string | undefined
  return (workdir, command) => {
    if (!initialized) {
      initialized = true
      try {
        if (typeof sessionDirectory !== "string" || !sessionDirectory) return false
        session = realpathSync(sessionDirectory)
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")))
        root = realpathSync(execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"], {
          cwd: session, env, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"],
        }).trim())
      } catch { /* Non-repository sessions remain valid read-only workdirs. */ }
    }
    if (!session || workdir !== undefined && (typeof workdir !== "string" || !workdir)) return false
    try {
      const path = realpathSync(workdir === undefined ? session : resolve(session, workdir as string))
      const receipts = lightReviewRoots(session)
      if (receipts.worktrees.includes(path)) return typeof command === "string" && isLightReadOnlyShell(command)
        && (!command.startsWith("git ") || command === "git rev-parse HEAD")
      if (/^git status\b/.test(command ?? "") && !receipts.repos.includes(path)) return false
      return path === session || path === root || receipts.repos.includes(path)
    }
    catch { return false }
  }
}

/** Literal command-text oracle, checked before v2 executes a light shell
 * request. Only an entire exact cat-file shape with a lowercase SHA may contain
 * the ^{commit} suffix; remove that one literal before rejecting expansions.
 * Quotes do not disable rejection: no other brace/caret/glob/substitution form
 * is permitted. Unknown command shapes fail through the closed allowlist;
 * no config bypass. */
export function hasLightShellExpansion(command: string): boolean {
  const exactCommit = /^git cat-file -e (?:[a-f0-9]{40}\^\{commit\}|'[a-f0-9]{40}\^\{commit\}'|"[a-f0-9]{40}\^\{commit\}")$/.test(command)
  const remaining = exactCommit ? command.replace("^{commit}", "") : command
  return /[{}()*?\[\]!^\\~;&|<>`$\n\r\t]/.test(remaining) || /(?:^|\s)["']?=/.test(remaining)
}

/** Closed command grammar, read by v2 hooks and the checker before execution. Tokens
 * are literal (balanced whole-token quotes only); command writers, helper/pager
 * options and find's output/actions reject even under an authored wildcard allow.
 * Unknown verbs/options with execution/output semantics fail toward deny. This
 * supplements host scanners, not a shell interpreter; no model/config bypass. */
export function isLightReadOnlyShell(command: string): boolean {
  if (!command || hasLightShellExpansion(command)) return false
  const tokens: string[] = []
  let rest = command
  while (rest) {
    const match = /^(?:"([^"\n]*)"|'([^'\n]*)'|([^\s"']+))(?: +|$)/.exec(rest)
    if (!match) return false
    tokens.push(match[1] ?? match[2] ?? match[3]); rest = rest.slice(match[0].length)
  }
  const [verb, sub, ...args] = tokens
  if (verb === "git") {
    if (!["log", "show", "diff", "rev-parse", "ls-files", "remote", "merge-base", "cat-file", "status"].includes(sub)) return false
    if (tokens.some(token => /^(?:--(?:output|ext-diff|textconv|exec-path|git-dir|work-tree|paginate|open-files-in-pager)(?:=|$)|-C|-c|-o)/.test(token))) return false
    if (sub === "remote") return args.length === 0 || args.length === 1 && ["-v", "--verbose"].includes(args[0])
      || args[0] === "get-url" && args.length === 2 && /^(?![-.])[A-Za-z0-9._-]+$/.test(args[1])
    if (sub === "cat-file") return args.length === 2 && ["-e", "-t", "-p"].includes(args[0]) && !args[1].startsWith("-")
    if (sub === "status") return args.length === 1 && args[0] === "--porcelain"
    return true
  }
  if (verb === "date") return tokens.slice(1).every(token => token === "-u" || /^\+[^\s]+$/.test(token))
  if (!["ls", "cat", "head", "tail", "wc", "rg", "grep", "find"].includes(verb)) return false
  if (verb === "find" && tokens.some(token => /^-(?:exec(?:dir)?|delete|ok(?:dir)?|fprint.*|fls)$/.test(token))) return false
  if (verb === "rg" && tokens.some(token => /^--(?:pre(?:-glob)?|search-zip|hostname-bin)(?:=|$)/.test(token) || token === "-z")) return false
  return true
}
