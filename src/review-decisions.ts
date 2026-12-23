import { isDeepStrictEqual } from "node:util"

export const DROP_REASONS = ["low-confidence", "below-threshold", "suppressed", "previously-reported", "not-confirmed", "removed-by-user"] as const
type DropReason = typeof DROP_REASONS[number]
export type Decisions = { present?: string[]; merge?: { into: string; ids: string[] }[]; drop?: { reason: DropReason; ids: string[]; note?: string }[] }
/** `into` is set for a merged finding and for one that was dropped with the finding it was merged into. */
export type Outcome = { decision: "none" | "presented" | "merged" | "dropped"; into?: string; reason?: DropReason; note?: string }
/** One call as it is stored: one outcome for every finding that it decides. A merge says nothing about its target. */
export type SettledCall = [id: string, outcome: Outcome][]
type Finding = { id: string; finding: Record<string, unknown> }

/** Findings that are equal in every field are one finding, under the id of the first one in the given order. */
function firstCopies(findings: Finding[]) {
  const groups = Map.groupBy(findings, ({ finding }) =>
    JSON.stringify(Object.entries({ ...finding, line_end: finding.line_end ?? finding.line_start, suggestion: finding.suggestion ?? null }).sort()))
  return new Map([...groups.values()].flatMap(group => group.map(row => [row.id, group[0].id] as const)))
}

/**
 * What became of every finding: the newest decision wins, and a merged finding shares the fate of the final one. A final finding without a decision of
 * its own is presented while something is merged into it. `cycles` names findings without a final one.
 */
export function resolveDecisions(findings: Finding[], calls: SettledCall[]) {
  const first = firstCopies(findings), groupOf = (id: string) => first.get(id)!, own = new Map(calls.flat().map(([id, outcome]) => [groupOf(id), outcome]))
  const targets = new Set([...own.values()].flatMap(({ into }) => into ? [groupOf(into)] : []))
  const outcomes = new Map<string, Outcome>(), cycles: string[] = []
  for (const { id } of findings) {
    const path = new Set<string>()
    let final = groupOf(id)
    for (let next = own.get(final)?.into; next && !path.has(final); next = own.get(final)?.into) { path.add(final); final = groupOf(next) }
    if (path.has(final)) cycles.push(id)
    const outcome = own.get(final) ?? { decision: targets.has(final) ? "presented" : "none" }
    outcomes.set(id, final === id ? outcome : { ...outcome.decision === "dropped" ? outcome : { decision: "merged" }, into: final })
  }
  return { outcomes, cycles, groupOf }
}

/** Turns a call into its stored form. `conflicts` names findings that no reader could resolve, and dropped ones that a merge would bring back. */
export function settleCall(findings: Finding[], calls: SettledCall[], { present, merge, drop }: Required<Decisions>) {
  const { groupOf, outcomes } = resolveDecisions(findings, calls), settled = new Map<string, Outcome>(), conflicts: string[] = []
  const settle = (id: string, outcome: Outcome) => {
    const group = groupOf(id)
    if (outcome.into === group) return // The tool merged these exact duplicates already.
    if (settled.has(group) && !isDeepStrictEqual(settled.get(group), outcome)) conflicts.push(id)
    settled.set(group, outcome)
  }
  for (const id of present) settle(id, { decision: "presented" })
  for (const { ids, ...why } of drop) for (const id of ids) settle(id, { decision: "dropped", ...why })
  for (const { into, ids } of merge) for (const id of ids) {
    if (id === into) conflicts.push(id)
    settle(id, { decision: "merged", into: groupOf(into) })
  }
  const call = [...settled], after = resolveDecisions(findings, [...calls, call])
  // Only `present` brings a dropped finding back, so a merge that would do it is a conflict.
  const revived = merge.flatMap(({ ids }) => ids)
    .filter(id => outcomes.get(id)!.decision === "dropped" && after.outcomes.get(id)!.decision !== "dropped")
  return { settled: call, conflicts: [...new Set([...conflicts, ...after.cycles, ...revived])] }
}
