import { z } from "zod"
import type { HostEvents, SessionForm } from "./types"

/**
 * Corvus Phase 0/3 gate tool. `ask` routes a representable interactive gate
 * through host forms and observes only `form.replied`/`form.cancelled` for the
 * current session and form; `decide` is the pure authorization rule shared by
 * both orchestrators. The host does not auto-pause a session for plugin-created
 * forms, so the subscription is established before creation and form state is
 * polled to reconcile missed events. No argument or option disables the caller
 * check, answer validation, or the fail-closed fallback.
 */

const whenSchema = z.strictObject({
  key: z.string().min(1),
  op: z.enum(["eq", "neq"]),
  value: z.union([z.string(), z.number(), z.boolean()]),
})

const optionSchema = z.strictObject({
  value: z.string(),
  label: z.string(),
  description: z.string().optional(),
})

const formFieldSchema = z.strictObject({
  key: z.string().min(1),
  type: z.enum(["string", "number", "integer", "boolean", "multiselect", "external"]),
  title: z.string().optional(),
  description: z.string().optional(),
  required: z.boolean().optional(),
  hidden: z.boolean().optional(),
  when: z.array(whenSchema).optional(),
  format: z.enum(["email", "uri", "date", "date-time"]).optional(),
  minLength: z.number().int().optional(),
  maxLength: z.number().int().optional(),
  pattern: z.string().optional(),
  placeholder: z.string().optional(),
  default: z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]).optional(),
  options: z.array(optionSchema).optional(),
  custom: z.boolean().optional(),
  minItems: z.number().int().optional(),
  maxItems: z.number().int().optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  url: z.string().optional(),
})

export const formGateArgs = {
  op: z.enum(["ask", "decide"]),
  title: z.string().min(1).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  fields: z.array(formFieldSchema).min(1).optional(),
  mode: z.enum(["interactive", "autonomous"]).optional(),
  reviewStatus: z.enum(["OK", "REJECT", "STALLED"]).optional(),
  answer: z.string().min(1).optional(),
}

const formGateInput = z.strictObject(formGateArgs)

export type GateField = z.infer<typeof formFieldSchema>
export type GateWhen = z.infer<typeof whenSchema>
export type FormAnswerValue = string | number | boolean | string[]

export type GateAskStatus = "answered" | "cancelled" | "invalid" | "fallback" | "unavailable"

export interface GateAskResult {
  readonly status: GateAskStatus
  readonly answers?: Record<string, FormAnswerValue>
  readonly reason?: string
}

export interface GateDecideResult {
  readonly authorize: boolean
  readonly reason: string
}

export interface FormGateHost {
  readonly getFormApi: () => SessionForm | undefined
  readonly getEventApi: () => HostEvents | undefined
  /** Poll interval for missed-event reconciliation; tests may shorten it. */
  readonly pollIntervalMs?: number
}

export interface FormGateExecutor {
  ask(args: unknown, sessionID: string | undefined): Promise<GateAskResult>
  decide(args: unknown): GateDecideResult
  dispose(): void
}

export const formGateDescription = "Route representable Phase 0/3 gates through host forms. Ops: ask (interactive corvus only; creates a host form, subscribes narrowly to form.replied/form.cancelled before creation, correlates replies by session and form identity, validates answers, reconciles missed events by polling form state, and returns { status: answered|cancelled|invalid|fallback|unavailable, answers?, reason? }; fallback signals question() fallback), decide (pure gate decision for corvus and corvus-auto; inputs mode interactive|autonomous, reviewStatus OK|REJECT|STALLED, optional answer start|changes|override; returns { authorize, reason }). Interactive requires explicit Start Implementation only for an OK review; autonomous never prompts and auto-approves OK reviews only; cancellation, invalid answers, and stalled reviews never authorize implementation."

const unavailable = (reason: string): GateAskResult => ({ status: "unavailable", reason })
const fallback = (reason: string): GateAskResult => ({ status: "fallback", reason })
const denied = (reason: string): GateDecideResult => ({ authorize: false, reason })

function validWhen(when: GateWhen, target: GateField): boolean {
  if (target.type === "boolean") return typeof when.value === "boolean"
  if (target.type === "number" || target.type === "integer") return typeof when.value === "number"
  if (typeof when.value !== "string") return false
  const closed = target.type === "multiselect" ? !target.custom : target.options !== undefined && !target.custom
  if (closed && !target.options?.some((option) => option.value === when.value)) return false
  return true
}

function validFields(fields: readonly GateField[]): boolean {
  if (fields.length === 0) return false
  const earlier = new Map<string, GateField>()
  const keys = new Set<string>()
  for (const field of fields) {
    if (keys.has(field.key)) return false
    keys.add(field.key)
    if (field.type === "multiselect" && field.options === undefined) return false
    if (field.type === "external" && !field.url) return false
    if (field.type === "external") continue
    for (const when of field.when ?? []) {
      const target = earlier.get(when.key)
      if (!target) return false
      if (!validWhen(when, target)) return false
    }
    earlier.set(field.key, field)
  }
  return true
}

function matches(when: GateWhen, value: unknown): boolean {
  if (value === undefined) return false
  const hit = Array.isArray(value) ? value.some((item) => item === when.value) : value === when.value
  return when.op === "eq" ? hit : !hit
}

function isActive(field: GateField, answer: Record<string, unknown>): boolean {
  if (!field.when) return true
  return field.when.every((when) => matches(when, answer[when.key]))
}

function isDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

function isDateTime(value: string): boolean {
  return !Number.isNaN(new Date(value).getTime())
}

function validValue(field: GateField, value: unknown): boolean {
  switch (field.type) {
    case "string": {
      if (typeof value !== "string") return false
      if (field.required && value.length === 0) return false
      if (field.minLength !== undefined && value.length < field.minLength) return false
      if (field.maxLength !== undefined && value.length > field.maxLength) return false
      if (field.pattern !== undefined) {
        try {
          if (!new RegExp(field.pattern).test(value)) return false
        } catch {
          return false
        }
      }
      if (field.format === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return false
      if (field.format === "uri" && !URL.canParse(value)) return false
      if (field.format === "date" && !isDate(value)) return false
      if (field.format === "date-time" && !isDateTime(value)) return false
      if (field.options && !field.custom && !field.options.some((option) => option.value === value)) return false
      return true
    }
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) return false
      if (field.minimum !== undefined && value < field.minimum) return false
      if (field.maximum !== undefined && value > field.maximum) return false
      return true
    }
    case "integer": {
      if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) return false
      if (field.minimum !== undefined && value < field.minimum) return false
      if (field.maximum !== undefined && value > field.maximum) return false
      return true
    }
    case "boolean":
      return typeof value === "boolean"
    case "multiselect": {
      if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return false
      if (field.required && value.length === 0) return false
      if (field.minItems !== undefined && value.length < field.minItems) return false
      if (field.maxItems !== undefined && value.length > field.maxItems) return false
      if (!field.custom && field.options && value.some((item) => !field.options!.some((option) => option.value === item))) return false
      return true
    }
    case "external":
      return value === true
  }
}

/**
 * Validate a host answer against the form fields using the host's
 * `validateAnswer` semantics: reject unknown fields, unacknowledged external
 * fields, inactive fields, missing required active fields, and wrong value
 * types. Hidden fields are active and validated normally. Returns only the
 * validated answers.
 */
export function validateGateAnswers(fields: readonly GateField[], raw: unknown): Record<string, FormAnswerValue> | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const answer = raw as Record<string, unknown>
  const byKey = new Map(fields.map((field) => [field.key, field]))
  for (const key of Object.keys(answer)) {
    if (!byKey.has(key)) return undefined
  }
  for (const field of fields) {
    const value = answer[field.key]
    if (field.type === "external") {
      if (value !== true) return undefined
      continue
    }
    const active = isActive(field, answer)
    if (value === undefined) {
      if (field.required && active) return undefined
      continue
    }
    if (!active) return undefined
    if (!validValue(field, value)) return undefined
  }
  const normalized: Record<string, FormAnswerValue> = {}
  for (const field of fields) {
    const value = answer[field.key]
    if (value === undefined) continue
    normalized[field.key] = Array.isArray(value) ? [...value] as string[] : value as FormAnswerValue
  }
  return normalized
}

function answerReason(answer: string): string {
  if (answer === "changes") return "changes-requested"
  if (answer === "override") return "depth-override"
  if (answer === "cancelled" || answer === "cancel") return "cancelled"
  return "invalid-answer"
}

export function createFormGateExecutor(host: FormGateHost): FormGateExecutor {
  const pollIntervalMs = host.pollIntervalMs ?? 100
  const activeStops = new Set<() => void>()
  let disposed = false

  const resolveFormApi = () => {
    try {
      return host.getFormApi()
    } catch {
      return undefined
    }
  }
  const resolveEventApi = () => {
    try {
      return host.getEventApi()
    } catch {
      return undefined
    }
  }

  const decide = (args: unknown): GateDecideResult => {
    const parsed = formGateInput.safeParse(args)
    if (!parsed.success) return denied("invalid-arguments")
    const input = parsed.data
    if (input.op !== "decide") return denied("invalid-arguments")
    if (input.title !== undefined || input.fields !== undefined || input.metadata !== undefined) return denied("invalid-arguments")
    if (!input.mode || !input.reviewStatus) return denied("invalid-arguments")
    if (input.reviewStatus === "STALLED") return denied("stalled-review")
    if (input.reviewStatus === "REJECT") return denied("review-rejected")
    if (input.mode === "autonomous") {
      if (input.answer === undefined || input.answer === "start") return { authorize: true, reason: "autonomous-ok" }
      return denied(answerReason(input.answer))
    }
    if (input.answer === "start") return { authorize: true, reason: "explicit-start" }
    if (input.answer === undefined) return denied("approval-required")
    return denied(answerReason(input.answer))
  }

  const ask = async (args: unknown, sessionID: string | undefined): Promise<GateAskResult> => {
    const parsed = formGateInput.safeParse(args)
    if (!parsed.success) return unavailable("invalid-arguments")
    const input = parsed.data
    if (input.op !== "ask") return unavailable("invalid-arguments")
    if (input.mode !== undefined || input.reviewStatus !== undefined || input.answer !== undefined) return unavailable("invalid-arguments")
    if (!input.title || !input.fields) return unavailable("invalid-arguments")
    if (!validFields(input.fields)) return unavailable("invalid-arguments")
    if (typeof sessionID !== "string" || sessionID.length === 0) return unavailable("missing-session")
    if (disposed) return unavailable("disposed")
    const formApi = resolveFormApi()
    if (!formApi || typeof formApi.create !== "function" || typeof formApi.get !== "function") return fallback("forms-unavailable")
    const eventApi = resolveEventApi()
    if (!eventApi || typeof eventApi.subscribe !== "function") return fallback("events-unavailable")

    const controller = new AbortController()
    let iterator: AsyncIterator<unknown> | undefined
    let pump: Promise<void> | undefined
    const pending: ({ type: "replied"; id: string; answer: unknown } | { type: "cancelled"; id: string })[] = []
    let wake: (() => void) | undefined
    const notify = () => {
      const current = wake
      wake = undefined
      current?.()
    }
    const stop = () => {
      try {
        controller.abort()
      } catch {
        // Abort is best-effort; the iterator return below still closes the stream.
      }
      notify()
    }
    activeStops.add(stop)

    const waitForChange = (ms: number) => new Promise<void>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = () => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        if (wake === finish) wake = undefined
        resolve()
      }
      timer = setTimeout(finish, ms)
      wake = finish
    })

    const cleanup = async () => {
      activeStops.delete(stop)
      try {
        controller.abort()
      } catch {
        // Best-effort abort.
      }
      try {
        await iterator?.return?.()
      } catch {
        // Stream already closed.
      }
      try {
        await pump
      } catch {
        // Pump errors are already contained.
      }
    }

    try {
      let iterable: AsyncIterable<unknown>
      try {
        iterable = eventApi.subscribe({ types: ["form.replied", "form.cancelled"], signal: controller.signal })
      } catch {
        return fallback("events-unavailable")
      }
      try {
        iterator = iterable[Symbol.asyncIterator]()
      } catch {
        return fallback("events-unavailable")
      }
      pump = (async () => {
        try {
          while (!controller.signal.aborted) {
            const next = await iterator!.next()
            if (next.done) break
            const event = next.value as { type?: unknown; data?: { id?: unknown; sessionID?: unknown; answer?: unknown } }
            if (event?.type === "form.replied" && event.data?.sessionID === sessionID) {
              pending.push({ type: "replied", id: String(event.data.id), answer: event.data.answer })
              notify()
            } else if (event?.type === "form.cancelled" && event.data?.sessionID === sessionID) {
              pending.push({ type: "cancelled", id: String(event.data.id) })
              notify()
            }
          }
        } catch {
          // Stream ended or aborted; polling still reconciles form state.
        }
        notify()
      })()

      let form: { id?: unknown } | undefined
      try {
        form = await formApi.create({
          sessionID,
          title: input.title,
          ...(input.metadata === undefined ? {} : { metadata: input.metadata as never }),
          fields: input.fields as never,
        })
      } catch {
        return fallback("form-create-failed")
      }
      const formID = form && form.id !== undefined && form.id !== null ? String(form.id) : ""
      if (!formID) return fallback("form-create-failed")

      const check = async (): Promise<GateAskResult | undefined> => {
        if (disposed) return unavailable("disposed")
        const index = pending.findIndex((event) => event.id === formID)
        if (index >= 0) {
          const event = pending.splice(index, 1)[0]
          if (event.type === "cancelled") return { status: "cancelled", reason: "form-cancelled" }
          const answers = validateGateAnswers(input.fields!, event.answer)
          return answers ? { status: "answered", answers } : { status: "invalid", reason: "invalid-answers" }
        }
        try {
          const detail = await formApi.get({ sessionID, formID })
          const state = detail?.state
          if (state?.status === "answered") {
            const answers = validateGateAnswers(input.fields!, state.answer)
            return answers ? { status: "answered", answers } : { status: "invalid", reason: "invalid-answers" }
          }
          if (state?.status === "cancelled") return { status: "cancelled", reason: "form-cancelled" }
        } catch {
          return fallback("forms-unavailable")
        }
        return undefined
      }

      const immediate = await check()
      if (immediate) return immediate
      while (!disposed && !controller.signal.aborted) {
        await waitForChange(pollIntervalMs)
        const result = await check()
        if (result) return result
      }
      return unavailable("disposed")
    } finally {
      await cleanup()
    }
  }

  return {
    ask,
    decide,
    dispose: () => {
      disposed = true
      for (const stop of [...activeStops]) stop()
    },
  }
}
