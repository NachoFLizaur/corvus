// Shared decoded checkpoints: these are data fixtures, not detector execution.
export const dimensions = ["architecture", "correctness", "conventions", "security"] as const
export const axes = ["standards", "spec"] as const
export type Dimension = typeof dimensions[number]
export type Axis = typeof axes[number]
export type PassStyle = "plain" | "v3"
export const counts = () => ({ blocker: 0, critical: 0, major: 0, minor: 0, nitpick: 0, praise: 0, thought: 0, note: 0 })
export function dualFinding(axis: Axis, pass_style: PassStyle, dimension: Dimension, label: "minor" | "major" = "minor") {
  const unit = pass_style === "plain" ? axis === "spec" || dimension === "security" ? "sec" : "std"
    : dimension === "security" ? "security" : axis === "spec" ? "q001" : "m001"
  const kind = pass_style === "plain" ? "whole_diff" : dimension === "security" ? "security" : axis === "spec" ? "requirement" : "module"
  const prefix = { architecture: "arch", correctness: "logic", conventions: "conv", security: "sec" }[dimension]
  return { id: `${prefix}-${axis}-${pass_style}-${unit}-001`, axis, dimension, pass: dimension, pass_style, tier: "production",
    origin: "pr-code", label, severity: label === "major" ? 3 : 2, file: "src/example.ts", line_start: 1, line_end: null,
    title: "Validate the input", body: `[pass:${pass_style}][unit:${kind}:${unit}]${pass_style === "v3" ? "[tier:production]" : ""} Evidence of the defect.`,
    suggestion: null, confidence: 0.9, related_to: [] as string[], suppressed: false }
}
type Finding = ReturnType<typeof dualFinding>
type Result = { status: "completed" | "skipped" | "error"; reason: string; summary: string; findings: Finding[] }
type Unit = Omit<Result, "findings"> & { finding_ids: string[]; report_id: string; attempt: number; supersedes: null }
export const tupleKey = (pass: PassStyle, unit: string, axis: Axis, dimension: Dimension) => JSON.stringify([pass, unit, axis, dimension])
const stats = (values: ReturnType<typeof counts>) => ({ total_findings: Object.values(values).reduce((a, b) => a + b, 0), blockers: values.blocker,
  criticals: values.critical, majors: values.major, minors: values.minor, nits_shown: values.nitpick, nits_suppressed: 0, praises: values.praise,
  thoughts: values.thought, notes: values.note, actionable: values.blocker + values.critical + values.major + values.minor, suppressed: 0 })

export function dualPassDocument(options: { head: string; root: string; owner?: string; repo?: string; pr?: number | null; branch?: string;
  round?: number; findings?: Finding[]; sparse?: boolean; failed?: { pass_style: PassStyle; axis: Axis; dimension: Dimension } }) {
  const findings = options.findings ?? [], unit_results: Record<string, Unit> = {}
  const result = (status: Result["status"], findings: Finding[] = []): Result => ({ status, reason: status === "error" ? "unit failed" : "reviewed", summary: "scope accounted for", findings })
  const axis_results = Object.fromEntries(axes.map(axis => [axis, Object.fromEntries(dimensions.map(dimension => {
    const plainUnit = axis === "spec" || dimension === "security" ? "sec" : "std"
    const v3Unit = dimension === "security" ? "security" : axis === "spec" ? "q001" : "m001"
    const siblings = (["plain", "v3"] as const).map(pass_style => {
      const items = findings.filter(item => item.axis === axis && item.dimension === dimension && item.pass_style === pass_style)
      const failed = options.failed?.axis === axis && options.failed.dimension === dimension && options.failed.pass_style === pass_style
      // Every plain slot is explicit; v3 fixtures add only the unit under test.
      if ((pass_style === "v3" || options.sparse) && !items.length && !failed) return undefined
      const key = tupleKey(pass_style, pass_style === "plain" ? plainUnit : v3Unit, axis, dimension)
      const status = failed ? "error" : "completed"
      const unit: Unit = { status, reason: failed ? "unit failed" : "reviewed", summary: "scope accounted for", finding_ids: failed ? [] : items.map(item => item.id),
        report_id: `r${Object.keys(unit_results).length}`, attempt: 1, supersedes: null }
      unit_results[key] = unit
      return { status: unit.status, findings: failed ? [] : items }
    }).filter((item): item is { status: Result["status"]; findings: Finding[] } => !!item)
    return [dimension, result(siblings.some(item => item.status === "error") ? "error" : siblings.length ? "completed" : "skipped", siblings.filter(item => item.status === "completed").flatMap(item => item.findings))]
  }))])) as Record<Axis, Record<Dimension, Result>>
  const pass_results = Object.fromEntries(dimensions.map(dimension => {
    const siblings = axes.map(axis => axis_results[axis][dimension]), error = siblings.some(item => item.status === "error")
    return [dimension, { status: error ? "error" : siblings.some(item => item.status === "completed") ? "completed" : "skipped", reason: "axis reduction", summary: "scope accounted for" }]
  })) as Record<Dimension, Omit<Result, "findings"> & { findings?: Finding[] }>
  const totals = counts(), byAxis = { standards: counts(), spec: counts() }
  for (const item of findings) { totals[item.label]++; byAxis[item.axis][item.label]++ }
  const markerRoot = /^(?:tasks|reviews)\//.test(options.root) ? `.corvus/${options.root}` : options.root
  const round = options.round ?? 1, body = `<!-- corvus-review v2 path=${markerRoot} head=${options.head} round=${round} -->\nReview limits\n${options.failed ? "Required unit failed; coverage incomplete." : options.sparse ? "Unassigned dimensions skipped." : "No coverage gaps."}`
  return {
    synthesis_controls: { ...(options.pr === null ? { mode: "local", repo: options.repo ?? "project", pr_number: null, branch: options.branch ?? "topic" }
      : { owner: options.owner ?? "example", repo: options.repo ?? "project", pr_number: options.pr ?? 42 }),
      code_head: options.head, head_sha: options.head, base_sha: "b".repeat(40), series_round: round, coverage_complete: !options.failed && !options.sparse },
    source_findings: { axis_results, pass_results, totals },
    review_context: { module_map: { unit_results, coverage_ledger: [], raw_reports: [] }, ledger_condensed: false,
      ledger_limitation: "", coverage_gaps: options.failed ? ["Required unit failed"] : [] as string[] },
    reviewability: options.failed || options.sparse ? "partial" : "complete", verdict: "not_converged", coverage_warning: options.failed ? "Required unit failed" : options.sparse ? "Unassigned dimensions skipped" : null,
    state_notices: [], summary: { title: "Fixture review", body: "Axis-local assessment", stats: stats(totals), by_axis: {
      standards: { stats: stats(byAxis.standards), key_concern: "fixture concern", assessment: "reviewed" },
      spec: { stats: stats(byAxis.spec), key_concern: "fixture concern", assessment: "reviewed" } } },
    action: "COMMENT_ONLY", action_reasoning: "Configured action and coverage cap", findings, inline_comments: [], review_body: body,
    overflow: false, overflow_log: [], dedup_log: [], filtered_log: [], edit_history: [] as object[],
  }
}
