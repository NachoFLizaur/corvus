import type { Plugin } from "@opencode/plugin"

/**
 * Narrow local types for the OpenCode v2 entry.
 *
 * The stable SDK (`@opencode/plugin`, pinned exactly) has its type surface
 * confined to this module and `src/server.ts`. Every registrar imports from here
 * instead of the SDK, keeping dependency changes localized while derived types
 * still expose upstream contract changes to the type checker.
 */

/**
 * A host permission rule. Ordered and last-match-wins when evaluated.
 *
 * `action` is deliberately a free string: the corvus corpus carries actions
 * that have no v2 tool (`list`, `todowrite`, `todoread`, `codesearch`, `lsp`,
 * `doom_loop`), and the host accepts them harmlessly.
 */
export interface Rule {
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "deny" | "ask"
}

/**
 * Teardown for one registration step. Structural mirror of the SDK's
 * `Plugin.Cleanup`.
 */
export type Cleanup = () => Promise<void> | void

/** The context the host passes to `setup`, and through it to every registrar. */
export type SetupContext = Plugin.Context

/**
 * Narrow alias for the host's experimental session instructions entry API.
 * Derived from the pinned SDK so an upstream rename breaks compilation here.
 */
export type SessionInstructions = SetupContext["session"]["instructions"]

/**
 * Narrow alias for the host's session form API. Derived from the pinned SDK so
 * an upstream rename breaks compilation here.
 */
export type SessionForm = SetupContext["session"]["form"]

/**
 * Narrow alias for the host's event subscription API. Derived from the pinned
 * SDK so an upstream rename breaks compilation here.
 */
export type HostEvents = SetupContext["event"]

/**
 * Narrow alias for the host's tool hook API. Derived from the pinned SDK so an
 * upstream rename breaks compilation here.
 */
export type ToolHooks = SetupContext["tool"]["hook"]

/**
 * Specialize the generic tool hook by NAME so the before/after event shapes
 * stay distinct. Type-only; introduces no SDK runtime import.
 */
declare const toolHook: SetupContext["tool"]["hook"]
export type ToolBeforeEvent = Parameters<Parameters<typeof toolHook<"execute.before">>[1]>[0]
export type ToolAfterEvent = Parameters<Parameters<typeof toolHook<"execute.after">>[1]>[0]

/**
 * Performs one category of host registration and returns the cleanup that
 * undoes it, or nothing when there is nothing to undo.
 *
 * Registrars must be idempotent: the host replays plugin transforms on config
 * reload, so a second run must not duplicate what the first one registered.
 */
export type Registrar = (ctx: SetupContext) => Promise<Cleanup | void>
