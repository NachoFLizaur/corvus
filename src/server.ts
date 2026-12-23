import type { Plugin } from "@opencode/plugin"
import { enforceProtected } from "./v2/enforce-protected"
import { registerAgents } from "./v2/register-agents"
import { registerCommands } from "./v2/register-commands"
import { registerHooks } from "./v2/register-hooks"
import { registerSkills } from "./v2/register-skills"
import { registerTools } from "./v2/register-tools"
import { registerWebSearch } from "./v2/register-websearch"
import type { Cleanup, Registrar } from "./v2/types"

/**
 * Registration order — FIXED by convention, not by a data dependency.
 *
 * No registrar consumes another's output. In particular `enforceProtected` does
 * NOT read the draft `registerAgents` populates: it re-reads the packaged
 * `agent/*.md` corpus itself (`v2/enforce-protected.ts`), deliberately, since
 * a policy oracle taken from the user-writable draft could already carry a
 * widened policy. Agents therefore need not precede it for correctness. Commands,
 * skills, tools, hooks, and web search are likewise independent of everything else. The order below is
 * frozen anyway so registration and unwind (LIFO) sequences stay reproducible
 * across runs.
 */
const REGISTRARS: readonly Registrar[] = [
  registerAgents,
  enforceProtected,
  registerCommands,
  registerSkills,
  registerTools,
  registerHooks,
  registerWebSearch,
]

/**
 * OpenCode v2 entry `{ id, setup }`, built to `dist/server.js` for the package root and `./server`.
 * SDK imports stay type-only: `@opencode/plugin` is dev-only, not a runtime or peer dependency.
 * The bundle must have zero runtime `@opencode/` or `@opencode-ai/` imports,
 * so the host need not supply the SDK to load it.
 *
 * INVARIANT — all-or-nothing registration.
 * `setup` runs `REGISTRARS` in the fixed order declared above and collects the
 * cleanup each one returns. The oracle for "this step is registered" is the
 * registrar resolving normally; a cleanup is recorded only AFTER its registrar
 * resolves, so the unwind list is read strictly after the mutations it covers
 * and never contains a registrar that failed mid-mutation. On any throw, the
 * cleanups collected so far run in reverse (LIFO) order and the original error
 * is rethrown. Fail direction per consumer: the HOST sees a failed plugin load
 * rather than a half-registered corpus, and the USER gets no corvus
 * agents/commands/skills at all rather than an arbitrary subset. If a cleanup
 * itself throws while unwinding, that error propagates in place of the original
 * and the remaining cleanups are skipped — registrars must therefore keep their
 * cleanups non-throwing. Nothing disables this control: it is unconditional in
 * `setup`, has no flag or environment switch, and an empty `REGISTRARS` list
 * degrades to a no-op cleanup. The host replays plugin transforms on config
 * reload, so every registrar must additionally be idempotent.
 */
const plugin = {
  id: "corvus" as const,
  setup: async (ctx: Plugin.Context): Promise<Plugin.Cleanup> => {
    const cleanups: Cleanup[] = []

    // Copy before reversing: mutating `cleanups` in place would corrupt the
    // LIFO order if the returned cleanup were ever invoked twice.
    const unwind = async () => {
      for (const cleanup of [...cleanups].reverse()) await cleanup()
    }

    try {
      for (const register of REGISTRARS) {
        const cleanup = await register(ctx)
        if (cleanup) cleanups.push(cleanup)
      }
    } catch (error) {
      await unwind()
      throw error
    }

    return unwind
  },
} satisfies Plugin.Plugin

// Mirror every member added to `plugin` here; it is the published type of the default export.
// Method syntax keeps `setup(context: object)` assignable from the SDK-typed handler.
interface CorvusPlugin {
  readonly id: "corvus"
  setup(context: object): Promise<() => Promise<void> | void>
}

/** OpenCode 2 plugin entry `{ id, setup }`, typed locally so consumers need no SDK. */
const publicPlugin: CorvusPlugin = plugin

export default publicPlugin
