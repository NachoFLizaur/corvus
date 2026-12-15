import { z } from "zod"
import type { SessionInstructions } from "./types"

/**
 * Corvus-owned session instruction entry key. The host accepts keys matching
 * `^[a-z0-9][a-z0-9._-]*$` and namespaces them under `api/<key>`; one dedicated
 * key preserves every unrelated instruction entry in the session.
 */
export const PHASE_STATE_KEY = "corvus.phase-state"

export const phaseStateArgs = {
  op: z.enum(["get", "set", "clear"]),
  phase: z.string().min(1).optional(),
  task: z.string().min(1).optional(),
  planPath: z.string().min(1).optional(),
  requirements: z.array(z.string().min(1)).optional(),
}

const phaseStateInput = z.strictObject(phaseStateArgs)
const phaseStateValue = z.strictObject({
  phase: z.string().min(1),
  task: z.string().min(1),
  planPath: z.string().min(1),
  requirements: z.array(z.string().min(1)),
})

export interface PhaseState {
  readonly phase: string
  readonly task: string
  readonly planPath: string
  readonly requirements: readonly string[]
}

export interface PhaseStateResult {
  readonly persisted: boolean
  readonly state: PhaseState | null
  readonly reason?: string
}

export type InstructionsProvider = () => SessionInstructions | undefined

const unavailable = (reason: string): PhaseStateResult => ({ persisted: false, state: null, reason })

/**
 * Build the phase-state executor. The instructions API is read through
 * `getInstructions` on every call so a host without the experimental API (or a
 * call that throws) degrades to `persisted: false` without failing the
 * orchestrator. The tool never parses PLAN.md; callers reconstruct state from
 * the plan and pass it in. No argument or option disables the caller check or
 * the unavailable-API degradation.
 */
export function createPhaseStateExecutor(getInstructions: InstructionsProvider) {
  const resolveApi = () => {
    try {
      return getInstructions()?.entry
    } catch {
      return undefined
    }
  }
  return async (args: unknown, sessionID: string | undefined): Promise<PhaseStateResult> => {
    const parsed = phaseStateInput.safeParse(args)
    if (!parsed.success) return unavailable("invalid-arguments")
    const input = parsed.data
    if (input.op === "set") {
      const state = phaseStateValue.safeParse({
        phase: input.phase,
        task: input.task,
        planPath: input.planPath,
        requirements: input.requirements,
      })
      if (!state.success) return unavailable("invalid-arguments")
      if (typeof sessionID !== "string" || sessionID.length === 0) return unavailable("missing-session")
      const api = resolveApi()
      if (!api) return unavailable("instructions-unavailable")
      try {
        await api.put({ sessionID, key: PHASE_STATE_KEY, value: state.data })
        return { persisted: true, state: state.data }
      } catch {
        return unavailable("instructions-unavailable")
      }
    }
    if (typeof sessionID !== "string" || sessionID.length === 0) return unavailable("missing-session")
    const api = resolveApi()
    if (!api) return unavailable("instructions-unavailable")
    try {
      if (input.op === "get") {
        const entries = await api.list({ sessionID })
        const entry = entries.find((item) => item.key === PHASE_STATE_KEY)
        if (!entry) return { persisted: true, state: null }
        const state = phaseStateValue.safeParse(entry.value)
        return state.success ? { persisted: true, state: state.data } : { persisted: true, state: null, reason: "invalid-stored-state" }
      }
      await api.remove({ sessionID, key: PHASE_STATE_KEY })
      return { persisted: true, state: null }
    } catch {
      return unavailable("instructions-unavailable")
    }
  }
}
