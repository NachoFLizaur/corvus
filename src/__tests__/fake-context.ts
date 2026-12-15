import type { Rule, SetupContext, ToolAfterEvent, ToolBeforeEvent } from "../v2/types"

/**
 * Hand-written host double for the OpenCode v2 `setup` context.
 *
 * WHY HAND-WRITTEN: the point of these tests is to catch the two mistakes the
 * real host punishes and a naive stub hides — assigning `permissions` instead of
 * appending to it, and replacing `request.body` instead of writing into it. Both
 * are only observable if the draft an agent starts from already carries the
 * host's OWN baseline. So `defaultInfo` reproduces the host seeding exactly:
 * `Agent.Info.default(id)`'s four rules (`@opencode/schema@2.5.1`
 * `dist/agent.js:35-48`, rules at `:41-46`) — the four rules that an array
 * assignment would destroy. 2.5.1's agent service seeds no additional
 * `external_directory` rules (`core/src/agent.ts:80-85`).
 *
 * FIDELITY BOUNDARY: `ctx` is cast to `SetupContext` because the real
 * `Plugin.Context` carries more domains than this fake implements.
 * The cast is the ONLY place fidelity is asserted rather than checked, and it is
 * deliberately narrow: everything the registrars actually touch (`location`,
 * `agent.transform`, `command.transform`, `skill.transform`, `mcp.transform`, `tool.transform`,
 * `tool.hook`, `permission.hook`, `session.hook`, `session.switchAgent`,
 * `session.switchModel`, `session.prompt`, `session.instructions.entry.{list,put,remove}`,
 * `session.form.{list,create,get,reply,cancel}`, `event.subscribe`, `shell.hook`) is implemented with
 * types DERIVED from `SetupContext`, so an upstream rename breaks compilation
 * here rather than silently passing.
 *
 * TOOL HOOK FAILURE CHANNEL: `execute.before` callbacks receive a shallow copy
 * of the event and their `tool`/`input` mutations are copied back only after
 * the callback resolves, mirroring the promise adapter
 * (`dist/promise/adapter.js:189-215`). A thrown error is wrapped into the
 * `Tool.Error` shape (`_tag: "Tool.Error"`, `message`, optional `error`) and
 * rejects the call before the target `run` executes. `execute.after` has no
 * failure channel and its result/error mutations are copied back only when the
 * status matches, mirroring the adapter.
 *
 * DRAFT KEYING AND CLONING mirror the host container-for-container, because the
 * reload replay below is only a meaningful idempotency oracle if a second
 * application collides with the first exactly where the host would collide:
 *   - agents: `Map` keyed by id, upserted (`core/src/agent.ts:80-85`).
 *   - commands: `Map` keyed by NAME, stored by reference
 *     (`core/src/command.ts:62-67`).
 *   - skills: `Map` keyed by id, storing a shallow COPY
 *     (`core/src/skill.ts:250-252`).
 *   - mcp: `Map` keyed by name, storing a `structuredClone`
 *     (`core/src/mcp/index.ts:204`, `:1322-1325`).
 * An array-backed command or skill recorder would report 8 commands and 36 skills
 * after one replay and call it a pass.
 *
 * REPLAY: the host re-runs plugin transforms whenever config reloads. `transform`
 * therefore both applies its callback immediately AND records it, and `replay()`
 * re-applies every still-registered transform against the CURRENT draft — which
 * is what makes reload idempotency testable at all.
 *
 * Reused by the Phase 4 command/skill/MCP tests; extend the recorders here rather
 * than reaching into production code.
 */

/* ------------------------------------------------------------------ *
 * Types derived from the real host contract (no SDK subpath imports)  *
 * ------------------------------------------------------------------ */

/** The `AgentEditor` the host hands to an `agent.transform` callback. */
export type AgentDraft = Parameters<Parameters<SetupContext["agent"]["transform"]>[0]>[0]

/** One draft agent as `AgentEditor.update` exposes it — a deeply mutable `Agent.Info`. */
export type DraftAgent = Parameters<Parameters<AgentDraft["update"]>[1]>[0]

type CommandDraft = Parameters<Parameters<SetupContext["command"]["transform"]>[0]>[0]
export type CommandDefinition = Parameters<CommandDraft["add"]>[0]

/** The per-invocation input the host hands to a command's `execute`. */
export type CommandInvocation = Parameters<CommandDefinition["execute"]>[0]

type SkillDraft = Parameters<Parameters<SetupContext["skill"]["transform"]>[0]>[0]
/**
 * The MUTABLE skill shape the editor reads back. `add` takes the readonly
 * `Skill.Info`, so stored entries are widened on the way in — mirroring the host,
 * which owns the draft copy.
 */
export type SkillDefinition = ReturnType<SkillDraft["list"]>[number]

type McpDraft = Parameters<Parameters<SetupContext["mcp"]["transform"]>[0]>[0]
/** Likewise the mutable server config `get`/`list` hand back. */
export type McpServerConfig = NonNullable<ReturnType<McpDraft["get"]>>

type ToolDraft = Parameters<Parameters<SetupContext["tool"]["transform"]>[0]>[0]
export type ToolDefinition = ReturnType<ToolDraft["list"]>[number]

/** Input for driving `tool.hook("execute.before")`. */
export interface ToolCallInput {
  readonly tool: string
  readonly input?: unknown
  readonly agent?: unknown
  readonly codemode?: boolean
  readonly sessionID?: string
  readonly messageID?: string
  readonly id?: string
}

/** Input for driving `tool.hook("execute.after")`. */
export interface ToolAfterCallInput extends ToolCallInput {
  readonly status: "completed" | "error"
  readonly result?: unknown
  readonly error?: unknown
}

/** Result of a full fake tool execution through before/after hooks. */
export interface ToolExecutionResult {
  readonly tool: string
  readonly input: unknown
  readonly status: "completed" | "error"
  readonly result?: unknown
  readonly error?: unknown
}

/** The promise adapter's `Tool.Error` shape, modeled without an SDK runtime import. */
export interface FakeToolError extends Error {
  readonly _tag: "Tool.Error"
  readonly error?: unknown
  readonly metadata?: Record<string, unknown>
}

class ToolError extends Error implements FakeToolError {
  readonly _tag = "Tool.Error" as const
  readonly error?: unknown
  readonly metadata?: Record<string, unknown>
  constructor(options: { message: string; error?: unknown; metadata?: Record<string, unknown> }) {
    super(options.message)
    this.name = "Tool.Error"
    this.error = options.error
    this.metadata = options.metadata
  }
}

const toolError = (error: unknown): FakeToolError =>
  error instanceof ToolError
    ? error
    : new ToolError({
        message: error instanceof Error ? error.message : String(error),
        error,
      })

type InstructionsApi = SetupContext["session"]["instructions"]
type InstructionListInput = Parameters<InstructionsApi["entry"]["list"]>[0]
type InstructionPutInput = Parameters<InstructionsApi["entry"]["put"]>[0]
type InstructionRemoveInput = Parameters<InstructionsApi["entry"]["remove"]>[0]

type FormApi = SetupContext["session"]["form"]
type FormListInput = Parameters<FormApi["list"]>[0]
type FormCreateInput = Parameters<FormApi["create"]>[0]
type FormGetInput = Parameters<FormApi["get"]>[0]
type FormReplyInput = Parameters<FormApi["reply"]>[0]
type FormCancelInput = Parameters<FormApi["cancel"]>[0]
type EventApi = SetupContext["event"]
type EventSubscribeOptions = Parameters<EventApi["subscribe"]>[0]

/** The handle every `transform`/`hook` resolves to. */
type Registration = Awaited<ReturnType<SetupContext["agent"]["transform"]>>

/** The mutable decision object the host hands to `permission.hook("evaluate")`. */
export type PermissionEvaluation = Parameters<Parameters<SetupContext["permission"]["hook"]>[1]>[0]

/**
 * Specialize the generic hook by NAME: context, title, compaction and generate
 * all carry system/options on stable v2, so a field-based Extract is ambiguous.
 * This declaration is type-only and introduces no SDK runtime import.
 */
declare const sessionHook: SetupContext["session"]["hook"]
export type SessionContextInput = Parameters<Parameters<typeof sessionHook<"context">>[1]>[0]
declare const toolHook: SetupContext["tool"]["hook"]
export type ToolBeforeInput = Parameters<Parameters<typeof toolHook<"execute.before">>[1]>[0]

export type SystemPart = SessionContextInput["system"][number]

/* ------------------------------------------------------------------ *
 * Session call recorders                                             *
 * ------------------------------------------------------------------ */

export type SwitchAgentInput = Parameters<SetupContext["session"]["switchAgent"]>[0]
export type SwitchModelInput = Parameters<SetupContext["session"]["switchModel"]>[0]
export type SessionPromptInput = Parameters<SetupContext["session"]["prompt"]>[0]

/**
 * One recorded `ctx.session` call.
 *
 * A single ORDERED list rather than three per-method arrays, because the contract
 * `register-commands.ts` has to honour is a sequence — any agent switch, then any
 * model switch, then exactly one prompt — and three arrays cannot express which
 * came first.
 */
export type SessionCall =
  | { readonly method: "switchAgent"; readonly input: SwitchAgentInput }
  | { readonly method: "switchModel"; readonly input: SwitchModelInput }
  | { readonly method: "prompt"; readonly input: SessionPromptInput }

/* ------------------------------------------------------------------ *
 * Host baseline mirror                                               *
 * ------------------------------------------------------------------ */

/**
 * What the fake host reports as `ctx.location.directory` — the cwd
 * `register-commands.ts` roots its shell runner at. Absolute, because the real
 * field is a branded `AbsolutePath`, and never a real directory on disk: nothing
 * in these tests may spawn a process, so a path that cannot be entered is a
 * feature.
 */
export const FAKE_DIRECTORY = "/fake/workspace"

/** `Agent.Info.default(id).permissions` (`@opencode/schema@2.5.1` `dist/agent.js:41-46`). */
export const INFO_DEFAULT_RULES: readonly Rule[] = [
  { action: "*", resource: "*", effect: "allow" },
  { action: "read", resource: "*.env", effect: "ask" },
  { action: "read", resource: "*.env.*", effect: "ask" },
  { action: "read", resource: "*.env.example", effect: "allow" },
]

/** The four rules a freshly seeded draft agent starts with. */
export const BASELINE_RULES: readonly Rule[] = [...INFO_DEFAULT_RULES]

/**
 * A freshly seeded draft agent, mirroring `core/src/agent.ts:80-85`. Rules are
 * COPIED so no two calls (and therefore no two tests) share mutable state.
 *
 * `request` carries the host's `settings`/`headers`/`body` triple so a registrar
 * that replaces `request.body` wholesale is observable; `mode` is present because
 * the host requires it and seeds `"primary"`.
 */
export function defaultInfo(id: string): DraftAgent {
  return {
    id,
    name: id,
    request: { settings: {}, headers: {}, body: {} },
    mode: "primary",
    hidden: false,
    permissions: BASELINE_RULES.map((rule) => ({ ...rule })),
  } as unknown as DraftAgent
}

/* ------------------------------------------------------------------ *
 * Recorders                                                          *
 * ------------------------------------------------------------------ */

/** One handed-out registration and whether its `dispose()` has been awaited. */
export interface FakeRegistration {
  readonly kind: string
  disposed: boolean
}

/** Input for driving `permission.hook("evaluate")`. */
export interface EvaluationInput {
  readonly action: string
  readonly resources: readonly string[]
  /**
   * The host's own decision at hook time. Only `allow` and `ask` are reachable:
   * a host `deny` returns before the hook is triggered
   * (`core/src/permission.ts:251-252`), which is exactly why the hook can only
   * tighten.
   */
  readonly effect: "allow" | "ask"
  /** Absent models a request the host reports without an agent id. */
  readonly agent?: string
}

/** Input for driving `session.hook("context")`. Strings become text parts. */
export interface ContextInput {
  readonly agent: string
  readonly model?: { readonly providerID: string; readonly id: string }
  readonly system?: readonly string[]
  readonly options?: SessionContextInput["options"]
}

export interface FakeContextOptions {
  /** Set false to omit the experimental session instructions API. */
  readonly instructions?: boolean
  /** Set false to omit the session form API. */
  readonly forms?: boolean
  /** Set false to omit the event subscription API. */
  readonly events?: boolean
}

/** One host form stored by the fake, including its mutable state. */
export interface FakeForm {
  readonly id: string
  readonly sessionID: string
  readonly title: string
  readonly metadata?: Record<string, unknown>
  readonly fields: readonly unknown[]
  state:
    | { status: "pending" }
    | { status: "answered"; answer: Record<string, unknown> }
    | { status: "cancelled"; message?: string }
}

/** One recorded `ctx.session.form` call. */
export type FormCall =
  | { readonly method: "list"; readonly input: FormListInput }
  | { readonly method: "create"; readonly input: FormCreateInput }
  | { readonly method: "get"; readonly input: FormGetInput }
  | { readonly method: "reply"; readonly input: FormReplyInput }
  | { readonly method: "cancel"; readonly input: FormCancelInput }

/** One recorded `ctx.event.subscribe` call. */
export interface FakeEventSubscription {
  readonly types?: readonly string[]
  readonly signal?: AbortSignal
  closed: boolean
}

export interface FakeContext {
  /** Pass this to a registrar. */
  readonly ctx: SetupContext
  /** The agent draft, keyed by id, seeded like the host on first `update`. */
  readonly agents: Map<string, DraftAgent>
  /** The command draft, keyed by name — the host's own `Map` semantics. */
  readonly commands: Map<string, CommandDefinition>
  /** The skill draft, keyed by id, each entry a copy of what was added. */
  readonly skills: Map<string, SkillDefinition>
  /** Servers written through `mcp.transform`, each a deep clone of what was set. */
  readonly mcp: Map<string, McpServerConfig>
  readonly tools: Map<string, ToolDefinition>
  /** Every `session.switchAgent`/`switchModel`/`prompt` call, in order. */
  readonly sessionCalls: SessionCall[]
  /** Instruction entries per sessionID, keyed by entry key. */
  readonly instructionEntries: Map<string, Map<string, unknown>>
  /** Host forms keyed by form id. */
  readonly forms: Map<string, FakeForm>
  /** Every `session.form` call, in order. */
  readonly formCalls: FormCall[]
  /** Every `event.subscribe` call, in order. */
  readonly eventSubscriptions: FakeEventSubscription[]
  /** Mutable host state that is not a draft. */
  readonly state: {
    defaultAgent: string | undefined
    /** When false, `ctx.session.instructions` is absent. */
    instructionsAvailable: boolean
    /** When true, instruction API calls reject. */
    instructionsFail: boolean
    /** When false, `ctx.session.form` is absent. */
    formsAvailable: boolean
    /** When true, form API calls reject. */
    formsFail: boolean
    /** When false, `ctx.event` is absent. */
    eventsAvailable: boolean
    /** When true, `ctx.event.subscribe` throws. */
    eventsFail: boolean
    /** When true, reply/cancel update form state without emitting events. */
    suppressFormEvents: boolean
    /** Optional hook invoked after a form is created, before create resolves. */
    onFormCreate?: (form: FakeForm) => void
  }
  /** Every registration handed out, in order. */
  readonly registrations: FakeRegistration[]
  /** Re-apply every still-registered transform — the host's reload replay. */
  replay(): void
  /** Drive one `permission.evaluate` through every live hook; returns the mutated decision. */
  evaluate(input: EvaluationInput): Promise<PermissionEvaluation>
  /** Drive one `session.context` through every live hook; returns the mutated context. */
  context(input: ContextInput): Promise<SessionContextInput>
  beforeTool(input: Pick<ToolBeforeInput, "agent" | "tool" | "input">): Promise<void>
  /** Drive one `tool.hook("execute.before")` through every live hook; returns the mutated event. */
  toolBefore(input: ToolCallInput): Promise<ToolBeforeEvent>
  /** Drive one `tool.hook("execute.after")` through every live hook; returns the mutated event. */
  toolAfter(input: ToolAfterCallInput): Promise<ToolAfterEvent>
  /** Drive a full tool call through before hooks, the target run, and after hooks. */
  executeTool(input: ToolCallInput & { readonly run?: (tool: string, input: unknown) => Promise<unknown> | unknown }): Promise<ToolExecutionResult>
  /** Deliver one event to every live subscription whose `types` filter accepts it. */
  emitEvent(event: unknown): void
  /** Reply to a stored form through the fake form API. */
  replyForm(formID: string, answer: Record<string, unknown>): Promise<void>
  /** Cancel a stored form through the fake form API. */
  cancelForm(formID: string, message?: string): Promise<void>
}

export function createFakeContext(directory = FAKE_DIRECTORY, options: FakeContextOptions = {}): FakeContext {
  const agents = new Map<string, DraftAgent>()
  const commands = new Map<string, CommandDefinition>()
  const skills = new Map<string, SkillDefinition>()
  const mcp = new Map<string, McpServerConfig>()
  const tools = new Map<string, ToolDefinition>()
  const sessionCalls: SessionCall[] = []
  const instructionEntries = new Map<string, Map<string, unknown>>()
  const forms = new Map<string, FakeForm>()
  const formCalls: FormCall[] = []
  const eventSubscriptions: (FakeEventSubscription & { push(event: unknown): void })[] = []
  const state: FakeContext["state"] = {
    defaultAgent: undefined,
    instructionsAvailable: options.instructions !== false,
    instructionsFail: false,
    formsAvailable: options.forms !== false,
    formsFail: false,
    eventsAvailable: options.events !== false,
    eventsFail: false,
    suppressFormEvents: false,
    onFormCreate: undefined,
  }
  const registrations: FakeRegistration[] = []
  const transforms: { readonly registration: FakeRegistration; readonly apply: () => void }[] = []
  const hooks: {
    readonly registration: FakeRegistration
    readonly name: string
    readonly callback: (input: unknown) => Promise<void> | void
  }[] = []

  const register = (kind: string): FakeRegistration => {
    const registration: FakeRegistration = { kind, disposed: false }
    registrations.push(registration)
    return registration
  }

  const handle = (registration: FakeRegistration): Registration => ({
    dispose: async () => {
      registration.disposed = true
    },
  })

  /** Record a transform, apply it once (as the host does), and hand back its handle. */
  const recordTransform = async <Draft>(kind: string, draft: Draft, callback: (draft: Draft) => void) => {
    const registration = register(kind)
    const apply = () => callback(draft)
    transforms.push({ registration, apply })
    apply()
    return handle(registration)
  }

  const recordHook = async (kind: string, name: unknown, callback: unknown) => {
    const registration = register(kind)
    hooks.push({
      registration,
      name: String(name),
      callback: callback as (input: unknown) => Promise<void> | void,
    })
    return handle(registration)
  }

  const drive = async (kind: string, name: string, input: unknown): Promise<void> => {
    for (const entry of hooks)
      if (entry.registration.kind === kind && entry.name === name && !entry.registration.disposed)
        await entry.callback(input)
  }

  const buildToolBeforeEvent = (input: ToolCallInput): ToolBeforeEvent => ({
    tool: input.tool,
    codemode: input.codemode === true,
    sessionID: input.sessionID ?? "ses_fake",
    ...(input.agent === undefined ? {} : { agent: input.agent }),
    messageID: input.messageID ?? "msg_fake",
    id: input.id ?? "call_fake",
    input: input.input,
  }) as unknown as ToolBeforeEvent

  const buildToolAfterEvent = (input: ToolAfterCallInput): ToolAfterEvent => ({
    tool: input.tool,
    codemode: input.codemode === true,
    sessionID: input.sessionID ?? "ses_fake",
    ...(input.agent === undefined ? {} : { agent: input.agent }),
    messageID: input.messageID ?? "msg_fake",
    id: input.id ?? "call_fake",
    input: input.input,
    ...(input.status === "completed"
      ? { status: "completed", result: input.result }
      : { status: "error", error: input.error }),
  }) as unknown as ToolAfterEvent

  const driveToolBefore = async (event: ToolBeforeEvent): Promise<void> => {
    for (const entry of hooks) {
      if (entry.registration.kind !== "tool.hook" || entry.name !== "execute.before" || entry.registration.disposed) continue
      const adapted = { ...event } as ToolBeforeEvent
      try {
        await entry.callback(adapted)
      } catch (error) {
        throw toolError(error)
      }
      event.tool = adapted.tool
      event.input = adapted.input
    }
  }

  const driveToolAfter = async (event: ToolAfterEvent): Promise<void> => {
    for (const entry of hooks) {
      if (entry.registration.kind !== "tool.hook" || entry.name !== "execute.after" || entry.registration.disposed) continue
      const adapted = { ...event } as ToolAfterEvent
      await entry.callback(adapted)
      if (event.status === "completed" && adapted.status === "completed") event.result = adapted.result
      if (event.status === "error" && adapted.status === "error") event.error = adapted.error
    }
  }

  // Mirrors `core/src/agent.ts:80-85`: `update` UPSERTS — it seeds `Info.default`
  // (four rules) on an absent id, lets the caller mutate that object, then
  // reasserts the id.
  const agentDraft: AgentDraft = {
    list: () => [...agents.values()],
    get: (id) => agents.get(id),
    default: (id) => {
      state.defaultAgent = id
    },
    update: (id, update) => {
      const current = agents.get(id) ?? defaultInfo(id)
      if (!agents.has(id)) agents.set(id, current)
      update(current)
      // `Agent.ID` is a branded string; the double cast is the brand, not a shape change.
      current.id = id as unknown as DraftAgent["id"]
    },
    remove: (id) => {
      agents.delete(id)
    },
  }

  // Mirrors `core/src/command.ts:62-67`: a `Map` keyed by NAME, storing the
  // definition by reference. Re-adding the same name overwrites, which is the
  // whole reason a command replay cannot duplicate.
  const commandDraft: CommandDraft = {
    add: (definition) => {
      commands.set(definition.name, definition)
    },
  }

  // Mirrors `core/src/skill.ts:250-252`: keyed by id, storing a SHALLOW COPY, and
  // `update` reasserts the id after mutation.
  const skillDraft: SkillDraft = {
    list: () => [...skills.values()],
    get: (id) => skills.get(id),
    add: (skill) => {
      skills.set(String(skill.id), { ...skill } as SkillDefinition)
    },
    update: (id, update) => {
      const existing = skills.get(id)
      if (existing === undefined) return
      update(existing)
      existing.id = id as unknown as SkillDefinition["id"]
    },
    remove: (id) => {
      skills.delete(id)
    },
  }

  const mcpDraft: McpDraft = {
    list: () => [...mcp.entries()],
    get: (name) => mcp.get(name),
    // The host stores `cloneConfig(config)` = `structuredClone`
    // (`core/src/mcp/index.ts:204`, `:1325`), so a registrar cannot keep a handle
    // on what it contributed and mutate the draft through it later.
    set: (name, config) => {
      mcp.set(name, structuredClone(config) as McpServerConfig)
    },
    update: (name, update) => {
      const existing = mcp.get(name)
      if (existing !== undefined) update(existing)
    },
    remove: (name) => {
      mcp.delete(name)
    },
  }

  const toolDraft: ToolDraft = {
    list: () => [...tools.values()],
    get: (id) => tools.get(id),
    namespace: () => { throw new Error("Corvus tool fake does not support namespaces") },
    add: (tool) => {
      const id = tool.name
      tools.set(id, { ...tool, id, options: tool.options && { ...tool.options } })
    },
    update: (id, update) => {
      const current = tools.get(id)
      if (!current) return
      const tool = { ...current, options: current.options && { ...current.options } }
      update(tool)
      tools.set(id, { ...tool, id, name: current.name })
    },
    remove: (id) => { tools.delete(id) },
  }

  const instructionsApi = {
    entry: {
      list: async (input: InstructionListInput) => {
        if (state.instructionsFail) throw new Error("corvus-test: instructions unavailable")
        const entries = instructionEntries.get(input.sessionID)
        return entries ? [...entries.entries()].map(([key, value]) => ({ key, value: structuredClone(value) })) : []
      },
      put: async (input: InstructionPutInput) => {
        if (state.instructionsFail) throw new Error("corvus-test: instructions unavailable")
        const entries = instructionEntries.get(input.sessionID) ?? new Map<string, unknown>()
        entries.set(input.key, structuredClone(input.value))
        instructionEntries.set(input.sessionID, entries)
      },
      remove: async (input: InstructionRemoveInput) => {
        if (state.instructionsFail) throw new Error("corvus-test: instructions unavailable")
        instructionEntries.get(input.sessionID)?.delete(input.key)
      },
    },
  }

  const emitEvent = (event: unknown) => {
    for (const subscription of eventSubscriptions) subscription.push(event)
  }

  let formCounter = 0
  const formInfo = (form: FakeForm) => ({
    id: form.id,
    sessionID: form.sessionID,
    title: form.title,
    ...(form.metadata === undefined ? {} : { metadata: structuredClone(form.metadata) }),
    fields: form.fields,
  })
  const formApi = {
    list: async (input: FormListInput) => {
      formCalls.push({ method: "list", input })
      if (state.formsFail) throw new Error("corvus-test: forms unavailable")
      return [...forms.values()].filter((form) => form.sessionID === input.sessionID).map(formInfo)
    },
    create: async (input: FormCreateInput) => {
      formCalls.push({ method: "create", input })
      if (state.formsFail) throw new Error("corvus-test: forms unavailable")
      const id = input.id ?? `form_${++formCounter}`
      const form: FakeForm = {
        id,
        sessionID: input.sessionID,
        title: input.title,
        ...(input.metadata === undefined ? {} : { metadata: structuredClone(input.metadata) as Record<string, unknown> }),
        fields: input.fields,
        state: { status: "pending" },
      }
      forms.set(id, form)
      state.onFormCreate?.(form)
      return formInfo(form)
    },
    get: async (input: FormGetInput) => {
      formCalls.push({ method: "get", input })
      if (state.formsFail) throw new Error("corvus-test: forms unavailable")
      const form = forms.get(input.formID)
      if (!form || form.sessionID !== input.sessionID) throw new Error("corvus-test: form not found")
      return { ...formInfo(form), state: structuredClone(form.state) }
    },
    reply: async (input: FormReplyInput) => {
      formCalls.push({ method: "reply", input })
      if (state.formsFail) throw new Error("corvus-test: forms unavailable")
      const form = forms.get(input.formID)
      if (!form || form.sessionID !== input.sessionID) throw new Error("corvus-test: form not found")
      form.state = { status: "answered", answer: structuredClone(input.answer) as Record<string, unknown> }
      if (!state.suppressFormEvents) emitEvent({ type: "form.replied", data: { id: form.id, sessionID: form.sessionID, answer: structuredClone(input.answer) } })
    },
    cancel: async (input: FormCancelInput) => {
      formCalls.push({ method: "cancel", input })
      if (state.formsFail) throw new Error("corvus-test: forms unavailable")
      const form = forms.get(input.formID)
      if (!form || form.sessionID !== input.sessionID) throw new Error("corvus-test: form not found")
      form.state = { status: "cancelled", ...(input.message === undefined ? {} : { message: input.message }) }
      if (!state.suppressFormEvents) emitEvent({ type: "form.cancelled", data: { id: form.id, sessionID: form.sessionID } })
    },
  }

  const eventApi = {
    subscribe: (options?: EventSubscribeOptions) => {
      if (state.eventsFail) throw new Error("corvus-test: events unavailable")
      const queue: unknown[] = []
      let waiter: (() => void) | undefined
      let closed = false
      const record: FakeEventSubscription & { push(event: unknown): void } = {
        types: options?.types,
        signal: options?.signal,
        closed: false,
        push: (event) => {
          if (closed) return
          const type = event !== null && typeof event === "object" ? (event as { type?: unknown }).type : undefined
          if (record.types && (typeof type !== "string" || !record.types.includes(type))) return
          queue.push(event)
          const current = waiter
          waiter = undefined
          current?.()
        },
      }
      const close = () => {
        if (closed) return
        closed = true
        record.closed = true
        const current = waiter
        waiter = undefined
        current?.()
      }
      options?.signal?.addEventListener("abort", close, { once: true })
      if (options?.signal?.aborted) close()
      eventSubscriptions.push(record)
      const iterable: AsyncIterable<unknown> = {
        [Symbol.asyncIterator]() {
          return {
            next: async () => {
              while (true) {
                if (queue.length > 0) return { value: queue.shift(), done: false }
                if (closed) return { value: undefined, done: true }
                await new Promise<void>((resolve) => {
                  waiter = resolve
                })
              }
            },
            return: async () => {
              close()
              return { value: undefined, done: true }
            },
          }
        },
      }
      return iterable
    },
  }

  const ctx = {
    location: {
      directory,
      project: { id: "prj_fake", directory, canonical: directory },
    },
    agent: { transform: (callback: (draft: AgentDraft) => void) => recordTransform("agent.transform", agentDraft, callback) },
    command: {
      transform: (callback: (draft: CommandDraft) => void) => recordTransform("command.transform", commandDraft, callback),
    },
    skill: { transform: (callback: (draft: SkillDraft) => void) => recordTransform("skill.transform", skillDraft, callback) },
    mcp: { transform: (callback: (draft: McpDraft) => void) => recordTransform("mcp.transform", mcpDraft, callback) },
    tool: {
      transform: (callback: (draft: ToolDraft) => void) => recordTransform("tool.transform", toolDraft, callback),
      hook: (name: unknown, callback: unknown) => recordHook("tool.hook", name, callback),
    },
    permission: { hook: (name: unknown, callback: unknown) => recordHook("permission.hook", name, callback) },
    session: {
      hook: (name: unknown, callback: unknown) => recordHook("session.hook", name, callback),
      switchAgent: async (input: SwitchAgentInput) => {
        sessionCalls.push({ method: "switchAgent", input })
      },
      switchModel: async (input: SwitchModelInput) => {
        sessionCalls.push({ method: "switchModel", input })
      },
      prompt: async (input: SessionPromptInput) => {
        sessionCalls.push({ method: "prompt", input })
      },
      get instructions() {
        return state.instructionsAvailable ? instructionsApi : undefined
      },
      get form() {
        return state.formsAvailable ? formApi : undefined
      },
    },
    get event() {
      return state.eventsAvailable ? eventApi : undefined
    },
    shell: { hook: (name: unknown, callback: unknown) => recordHook("shell.hook", name, callback) },
  } as unknown as SetupContext

  return {
    ctx,
    agents,
    commands,
    skills,
    mcp,
    tools,
    sessionCalls,
    instructionEntries,
    forms,
    formCalls,
    eventSubscriptions,
    state,
    registrations,
    replay: () => {
      for (const entry of transforms) if (!entry.registration.disposed) entry.apply()
    },
    evaluate: async (input) => {
      const evaluation = {
        sessionID: "ses_fake",
        ...(input.agent === undefined ? {} : { agent: input.agent }),
        action: input.action,
        resources: [...input.resources],
        effect: input.effect,
      } as unknown as PermissionEvaluation
      await drive("permission.hook", "evaluate", evaluation)
      return evaluation
    },
    context: async (input) => {
      // Only fixture IDs need nominal string brands; check the entire request
      // shape structurally so a future SDK field change cannot hide in a cast.
      const value: SessionContextInput = {
        sessionID: "ses_fake" as SessionContextInput["sessionID"],
        agent: input.agent as SessionContextInput["agent"],
        model: {
          providerID: (input.model?.providerID ?? "fake") as SessionContextInput["model"]["providerID"],
          id: (input.model?.id ?? "fake-model") as SessionContextInput["model"]["id"],
        },
        system: (input.system ?? []).map((text) => ({ type: "text", text })),
        messages: [],
        tools: {},
        options: { ...input.options },
      }
      await drive("session.hook", "context", value)
      return value
    },
    beforeTool: async input => {
      const value: ToolBeforeInput = { ...input, codemode: false, sessionID: "ses_fake" as ToolBeforeInput["sessionID"],
        messageID: "msg_fake" as ToolBeforeInput["messageID"], id: "call_fake" as ToolBeforeInput["id"] }
      await drive("tool.hook", "execute.before", value)
    },
    toolBefore: async (input) => {
      const event = buildToolBeforeEvent(input)
      await driveToolBefore(event)
      return event
    },
    toolAfter: async (input) => {
      const event = buildToolAfterEvent(input)
      await driveToolAfter(event)
      return event
    },
    executeTool: async (input) => {
      const event = buildToolBeforeEvent(input)
      await driveToolBefore(event)
      let status: "completed" | "error" = "completed"
      let result: unknown
      let error: unknown
      try {
        result = await input.run?.(event.tool, event.input)
      } catch (cause) {
        status = "error"
        error = toolError(cause)
      }
      const afterEvent = buildToolAfterEvent({
        tool: event.tool,
        input: event.input,
        agent: event.agent,
        codemode: event.codemode,
        sessionID: event.sessionID,
        messageID: event.messageID,
        id: event.id,
        status,
        ...(status === "completed" ? { result } : { error }),
      })
      await driveToolAfter(afterEvent)
      return {
        tool: afterEvent.tool,
        input: afterEvent.input,
        status: afterEvent.status,
        result: afterEvent.status === "completed" ? afterEvent.result : undefined,
        error: afterEvent.status === "error" ? afterEvent.error : undefined,
      }
    },
    emitEvent,
    replyForm: async (formID, answer) => {
      const form = forms.get(formID)
      if (!form) throw new Error(`corvus-test: unknown form ${formID}`)
      await formApi.reply({ sessionID: form.sessionID, formID, answer: answer as never })
    },
    cancelForm: async (formID, message) => {
      const form = forms.get(formID)
      if (!form) throw new Error(`corvus-test: unknown form ${formID}`)
      await formApi.cancel({ sessionID: form.sessionID, formID, ...(message === undefined ? {} : { message }) })
    },
  }
}
