import { isCorvusTool, isToolCallerAllowed } from "../caller-policy"
import type { Registrar, ToolHooks } from "./types"

/**
 * Code-Mode-aware caller-policy dispatch for Corvus tools.
 *
 * INVARIANT — hook-time authorization, fail closed.
 *
 * Oracle: the shared predicates in `src/caller-policy.ts`, read from the live
 * `execute.before` event on every call. The event's `tool`, `input`, `agent`,
 * and `codemode` are read at hook time, never cached at setup: an earlier
 * mutable before-hook may rename the tool or rewrite its input, so the hook
 * authorizes the FINAL target it is handed. The host fires `execute.before` for
 * direct calls, nested Code Mode calls, and durable Code Mode calls alike
 * (`codemode: true` for the latter two), and it fires before the target tool's
 * own permission evaluation and execution. `permission.hook("evaluate")` in
 * `v2/enforce-protected.ts` remains the authoritative security boundary; this
 * hook adds caller-policy dispatch and never relaxes a permission decision.
 *
 * Read timing relative to mutations: the hook callback is pure over the event
 * it receives — no I/O, no captured mutable state — so a config reload cannot
 * change what it enforces. Authorized events are returned untouched (no
 * mutation of `tool`, `input`, or any other field). Non-Corvus tools are left
 * untouched so other plugins' tools are never affected.
 *
 * Fail direction per consumer: a Corvus tool call with a missing, non-string,
 * or unknown caller identity, or with an operation outside that caller's
 * subset, THROWS a plain `Error`. The promise adapter wraps a thrown error into
 * `Tool.Error` (`dist/promise/adapter.js:189-215,559-561`), which is the host's
 * failure channel for `execute.before`; the call fails before the target tool
 * executes, so no side effects occur. The hook throws a plain `Error` rather
 * than importing `Tool.Error` at runtime, keeping `dist/server.js` free of
 * runtime `@opencode` imports. `execute.after` is observational only:
 * it never mutates `result` or `error`, and the adapter gives it no failure
 * channel (`Effect.promise`). Invocation-time checks in the tool wrappers and
 * executors remain in place, so a later mutable before-hook cannot bypass the
 * caller policy either.
 *
 * What disables this control: only plugin teardown — the returned cleanup
 * disposes both hook registrations (plugin unload, or `server.ts` unwinding a
 * failed `setup()`). There is no flag, environment switch, or config key that
 * turns it off, and no code path that skips it for a Corvus tool. If the second
 * hook registration fails, the first is disposed before the error propagates so
 * a partial setup leaves no live hook behind.
 */

/** Handle returned by `tool.hook`, whose `dispose` unregisters it. */
type Registration = Awaited<ReturnType<ToolHooks>>

/**
 * Dispose without throwing: `server.ts` unwinds cleanups LIFO and requires them
 * not to throw, since a failed disposal would otherwise mask the original error.
 */
async function release(registration: Registration, label: string): Promise<void> {
  try {
    await registration.dispose()
  } catch (e) {
    console.error(`corvus: failed to remove the tool-policy ${label} hook — ${(e as Error).message}`)
  }
}

export const enforceToolPolicy: Registrar = async (ctx) => {
  const before = await ctx.tool.hook("execute.before", (event) => {
    const tool = event.tool
    if (!isCorvusTool(tool)) return

    if (!isToolCallerAllowed(tool, event.agent, event.input)) {
      const caller = typeof event.agent === "string" && event.agent.length > 0 ? event.agent : "unknown"
      throw new Error(
        `corvus: caller "${caller}" is not allowed to call ${tool}${event.codemode ? " from Code Mode" : ""}`,
      )
    }
  })

  let after: Registration
  try {
    after = await ctx.tool.hook("execute.after", () => {
      // Observational only: never mutate result/error.
    })
  } catch (error) {
    await release(before, "execute.before")
    throw error
  }

  return async () => {
    await release(after, "execute.after")
    await release(before, "execute.before")
  }
}
