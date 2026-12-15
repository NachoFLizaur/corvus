import type { Rule } from "./v2/types"

/**
 * Local mirror of the host's permission rule evaluation. Pure: no I/O, no draft
 * access, no console.
 *
 * INVARIANT — this module is a MIRROR, not a policy.
 *
 * Stable hook contract: `@opencode/plugin@2.0.20`,
 * `dist/promise/permission.d.ts:6-17`, supplies a decision, not its ruleset.
 * The matcher oracle is separate host source: wildcard compilation
 * `core/src/util/wildcard.ts:3-13` and rule evaluation
 * `core/src/permission.ts:87-97` (`rulesets.flat().findLast(...)`). Those are
 * historical source references, not files shipped in the stable SDK; its type
 * declarations do not verify matcher semantics. The hook re-evaluates corvus's
 * OWN protected-agent policy at hook time by running this matcher over its rules.
 *
 * Read timing relative to mutations: none of the inputs are owned by this module.
 * `rules` is a snapshot the caller passes in, and evaluation happens strictly
 * after the caller has assembled it. The only cross-call state is a bounded memo
 * from `(flags, pattern)` to its compiled `RegExp`: the regex has no `g`/`y`
 * flag, so `.test()` is stateless and a cache hit cannot change a result.
 *
 * Fail direction per consumer: NO MATCH returns `undefined` rather than the
 * host's `{ effect: "ask" }` fallback, so "no rule spoke" stays distinguishable
 * from "a rule said ask". The caller decides. The protected-agent hook
 * (`src/v2/enforce-protected.ts`) must therefore treat `undefined` as "corvus has
 * no opinion" and leave the host's own decision untouched — it may only tighten,
 * never write `"allow"`.
 *
 * What disables this control: nothing at runtime — there is no flag or
 * environment switch, and an empty `rules` array degrades to `undefined` (the
 * caller keeps the host decision). What CAN break it is upstream drift: if the
 * host changes its matcher or its last-match-wins order, this mirror silently
 * disagrees with the real evaluation (risk R2). That divergence is pinned by the
 * dense table-driven tests owned by task `corvus-opencode-v2-09`, including the
 * `" .*"` trailing-argument case and the real `pr-comment-writer` shell
 * allowlist patterns; re-verify them against the host source on every SDK bump.
 */

/** Regex metacharacters the host escapes before expanding `*` and `?`. */
const REGEX_SPECIALS = /[.+^${}()|[\]\\]/g

/**
 * Wildcard match, byte-faithful to `Wildcard.match(input, pattern)`
 * (`core/src/util/wildcard.ts:3-13`).
 *
 * Backslashes are normalized to `/` on both sides, regex specials are escaped,
 * then `*` becomes `.*` and `?` becomes `.`. The compiled pattern is anchored and
 * matched with the `s` flag (`si` on win32, so pattern matching is
 * case-insensitive there and case-sensitive everywhere else — dormant on darwin
 * but kept so the mirror does not diverge on Windows).
 *
 * SPECIAL CASE (`:11`): a pattern that compiles to a trailing `" .*"` becomes
 * `"( .*)?"`, which makes the trailing argument list optional. So the corpus
 * pattern `"ls *"` (`agent/code-explorer.md:13`) compiles to `ls( .*)?` and
 * matches both `ls src` and the bare `ls`; without the special case the bare
 * command would not match.
 */
export function matchWildcard(input: string, pattern: string): boolean {
  return pattern === "*" || compileWildcard(pattern).test(normalizeInput(input))
}

const MAX_COMPILED_PATTERNS = 1024
const compiledPatterns = new Map<string, RegExp>()

function normalizeInput(input: string): string {
  return input.includes("\\") ? input.replaceAll("\\", "/") : input
}

function compileWildcard(pattern: string): RegExp {
  const flags = process.platform === "win32" ? "si" : "s"
  const key = `${flags}\0${pattern}`
  const cached = compiledPatterns.get(key)
  if (cached !== undefined) return cached

  const compiled = pattern
    .replaceAll("\\", "/")
    .replace(REGEX_SPECIALS, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")
  const escaped = compiled.endsWith(" .*") ? compiled.slice(0, -3) + "( .*)?" : compiled
  const regex = new RegExp("^" + escaped + "$", flags)

  if (compiledPatterns.size >= MAX_COMPILED_PATTERNS) compiledPatterns.delete(compiledPatterns.keys().next().value!)
  compiledPatterns.set(key, regex)
  return regex
}

export type RuleEvaluator = (action: string, resource: string) => Rule["effect"] | undefined

export function compileRules(rules: readonly Rule[]): RuleEvaluator {
  const compiled = rules.map((rule) => ({
    action: compileWildcard(rule.action),
    resource: compileWildcard(rule.resource),
    effect: rule.effect,
  }))
  return (action, resource) => {
    const a = normalizeInput(action)
    const r = normalizeInput(resource)
    for (let i = compiled.length - 1; i >= 0; i--) {
      const rule = compiled[i]
      if (rule.action.test(a) && rule.resource.test(r)) return rule.effect
    }
    return undefined
  }
}

/**
 * Resolve `action` + `resource` against an ordered ruleset.
 *
 * LAST matching rule wins, mirroring the host's `findLast`
 * (`core/src/permission.ts:87-97`) — rule order is the whole precedence model, so
 * callers must preserve the order `toV2Permissions` produced.
 *
 * @returns the winning effect, or `undefined` when no rule matches (see the
 * fail-direction note in the module docblock).
 */
export function evaluateRules(
  rules: readonly Rule[],
  action: string,
  resource: string,
): Rule["effect"] | undefined {
  const a = normalizeInput(action)
  const r = normalizeInput(resource)
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i]
    if (compileWildcard(rule.action).test(a) && compileWildcard(rule.resource).test(r)) return rule.effect
  }
  return undefined
}
