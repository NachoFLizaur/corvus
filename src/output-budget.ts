/**
 * Keep host-omitted output limits unset for OpenAI and Copilot GPT models.
 * These backends can reject max_output_tokens, so Corvus must not re-add it.
 * Callers read host model IDs before mutation; true bypasses the default,
 * false retains it, and no configuration toggle disables this rule.
 */
export function hostOmitsOutputLimit({ providerID, modelID }: {
  providerID: string
  modelID: string
}): boolean {
  return providerID === "openai" || (providerID.includes("github-copilot") && modelID.includes("gpt"))
}

/**
 * Leave a defined hook-visible output budget unchanged; otherwise use the smaller
 * of the model output limit and 32,000, falling back to 32,000 without a limit.
 *
 * Invariant: callers read the current value and available model limit before
 * mutating the request. A defined current value disables this default,
 * even above 32,000; an absent limit uses the fallback, not a proven model
 * ceiling. v2 exposes neither resolved limits nor route/model defaults, so the
 * fallback can replace a larger hidden default.
 */
export function resolveOutputBudget({ current, modelLimit }: {
  current?: number
  modelLimit?: number
}): number | undefined {
  if (current !== undefined) return undefined
  return Math.min(modelLimit ?? 32_000, 32_000)
}
