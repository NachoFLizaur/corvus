import type { Rule } from "./v2/types"

/**
 * Local mirror of the host's permission rule evaluation. Pure: no I/O, no draft
 * access, no console.
 *
 * INVARIANT — this module is a MIRROR, not a policy.
 *
 * Stable hook contract: `@opencode/plugin@2.5.1`,
 * `dist/promise/permission.d.ts:7-16`, supplies a decision, not its ruleset.
 * The matcher oracle is separate host source: wildcard compilation
 * `core/src/util/wildcard.ts:4-15` and rule evaluation
 * `core/src/permission/policy.ts:104-112` (`rules.findLast(...)` in `matchLast`,
 * with the no-match `ask` fallback at `:133-135`). Those are historical source
 * references, not files shipped in the stable SDK; its type declarations do not
 * verify matcher semantics. The hook re-evaluates corvus's OWN protected-agent
 * policy at hook time by running this matcher over its rules.
 *
 * Scope: this mirror models `Wildcard.match`'s default case rule and
 * `matchLast`'s last-match-wins order, plus 2.5.1's explicit-action exception
 * (`core/src/permission/policy.ts:62-67`). It does not model the host's
 * path-action case-insensitivity (`:20-43`); corvus's protected policies use
 * wildcard/deny rules whose outcomes are unchanged by it.
 *
 * Read timing relative to mutations: none of the inputs are owned by this module.
 * `rules` is a snapshot the caller passes in, and evaluation happens strictly
 * after the caller has assembled it; nothing here mutates `rules`, compiles
 * state, or caches across calls, so two calls with equal arguments always agree.
 *
 * Fail direction per consumer: NO MATCH returns `undefined` rather than the
 * host's `{ effect: "ask" }` fallback, so "no rule spoke" stays distinguishable
 * from "a rule said ask". The caller decides. The protected-agent hook
 * (`src/v2/enforce-protected.ts`) must therefore treat `undefined` as "corvus has
 * no opinion" and leave the host's own decision untouched — it may only tighten,
 * never write `"allow"`.
 *
 * What disables this control: nothing at runtime — there is no flag, cache, or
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
 * Wildcard match, byte-faithful to `Wildcard.match(input, pattern)` with its
 * default `ignoreCase` (`core/src/util/wildcard.ts:4-15`).
 *
 * Backslashes are normalized to `/` on both sides, regex specials are escaped,
 * then `*` becomes `.*` and `?` becomes `.`. The compiled pattern is anchored and
 * matched with the `s` flag (`si` on win32, so pattern matching is
 * case-insensitive there and case-sensitive everywhere else — dormant on darwin
 * but kept so the mirror does not diverge on Windows).
 *
 * SPECIAL CASE (`:12`): a pattern that compiles to a trailing `" .*"` becomes
 * `"( .*)?"`, which makes the trailing argument list optional. So the corpus
 * pattern `"ls *"` (`agent/code-explorer.md:13`) compiles to `ls( .*)?` and
 * matches both `ls src` and the bare `ls`; without the special case the bare
 * command would not match.
 */
export function matchWildcard(input: string, pattern: string): boolean {
  const normalized = input.replaceAll("\\", "/")

  const compiled = pattern
    .replaceAll("\\", "/")
    .replace(REGEX_SPECIALS, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")

  const escaped = compiled.endsWith(" .*") ? compiled.slice(0, -3) + "( .*)?" : compiled

  return new RegExp("^" + escaped + "$", process.platform === "win32" ? "si" : "s").test(normalized)
}

/** Actions only an explicit allow rule naming them grants (`core/src/permission/policy.ts:62-67`). */
const EXPLICIT_ACTIONS = ["artifact_publish"]

/** Mirror of the host's `matchesAction` (`core/src/permission/policy.ts:64-67`). */
function matchesAction(rule: Rule, action: string): boolean {
  if (rule.effect === "allow" && rule.action !== action && EXPLICIT_ACTIONS.includes(action)) return false
  return matchWildcard(action, rule.action)
}

/**
 * Resolve `action` + `resource` against an ordered ruleset.
 *
 * LAST matching rule wins, mirroring the host's `findLast`
 * (`core/src/permission/policy.ts:104-112`) — rule order is the whole precedence
 * model, so callers must preserve the order `toV2Permissions` produced.
 *
 * @returns the winning effect, or `undefined` when no rule matches (see the
 * fail-direction note in the module docblock).
 */
export function evaluateRules(
  rules: readonly Rule[],
  action: string,
  resource: string,
): Rule["effect"] | undefined {
  return rules.findLast((rule) => matchesAction(rule, action) && matchWildcard(resource, rule.resource))?.effect
}
