import type { CandidateRequest } from "../../review-payload"
import { measure } from "../../review-payload"
import { fullReviewPresentation, stripReviewProvenance } from "../../review-presentation"

export const dimensions = ["architecture", "correctness", "conventions", "security"] as const
export const axes = ["standards", "spec"] as const
export type Dimension = typeof dimensions[number]
export type Axis = typeof axes[number]
export type PassStyle = "plain" | "v3"
export const counts = () => ({ blocker: 0, critical: 0, major: 0, minor: 0, nitpick: 0, praise: 0, thought: 0, note: 0 })
export function dualFinding(axis: Axis, pass_style: PassStyle, dimension: Dimension, label: keyof ReturnType<typeof counts> = "minor") {
  const unit = pass_style === "plain" ? axis === "spec" || dimension === "security" ? "sec" : "std"
    : dimension === "security" ? "security" : axis === "spec" ? "q001" : "m001"
  const kind = pass_style === "plain" ? "whole_diff" : dimension === "security" ? "security" : axis === "spec" ? "requirement" : "module"
  const prefix = { architecture: "arch", correctness: "logic", conventions: "conv", security: "sec" }[dimension]
  return { id: `${prefix}-${axis}-${pass_style}-${unit}-001`, axis, dimension, pass: dimension, pass_style, tier: "production",
    origin: "pr-code", label, severity: { blocker: 5, critical: 4, major: 3, minor: 2, nitpick: 1, praise: 0, thought: 0, note: 0 }[label],
    file: "src/example.ts", line_start: 1, line_end: null, title: "Validate the input",
    body: `[pass:${pass_style}][unit:${kind}:${unit}]${pass_style === "v3" ? "[tier:production]" : ""} Evidence of the defect.`,
    suggestion: null, confidence: 0.9, related_to: [] as string[], suppressed: false }
}
export type FixtureFinding = ReturnType<typeof dualFinding>
export const tupleKey = (pass: PassStyle, unit: string, axis: Axis, dimension: Dimension) => JSON.stringify([pass, unit, axis, dimension])
type Options = { head: string; root: string; owner?: string; repo?: string; pr?: number | null; branch?: string;
  round?: number; findings?: FixtureFinding[]; sparse?: boolean; failed?: { pass_style: PassStyle; axis: Axis; dimension: Dimension } }
function controlDocument(options: Options) {
  const findings = options.findings ?? [], unit_results: Record<string, { status: "completed" | "error" | "skipped"; reason: string }> = {}
  for (const axis of axes) for (const dimension of dimensions) for (const pass of ["plain", "v3"] as const) {
    const failed = options.failed?.axis === axis && options.failed.dimension === dimension && options.failed.pass_style === pass
    const items = findings.filter(item => item.axis === axis && item.dimension === dimension && item.pass_style === pass)
    if ((pass === "v3" || options.sparse) && !items.length && !failed) continue
    const unit = pass === "plain" ? axis === "spec" || dimension === "security" ? "sec" : "std"
      : dimension === "security" ? "security" : axis === "spec" ? "q001" : "m001"
    unit_results[tupleKey(pass, unit, axis, dimension)] = { status: failed ? "error" : "completed", reason: failed ? "unit failed" : "reviewed" }
  }
  return {
    synthesis_controls: { ...(options.pr === null ? { mode: "local", repo: options.repo ?? "project", pr_number: null, branch: options.branch ?? "topic" }
      : { owner: options.owner ?? "example", repo: options.repo ?? "project", pr_number: options.pr ?? 42 }),
      code_head: options.head, head_sha: options.head, base_sha: "b".repeat(40), series_round: options.round ?? 1, coverage_complete: !options.failed && !options.sparse, candidate_sha256: "" },
    review_context: { delta: { available: false }, coverage_gaps: options.failed ? ["Required unit failed"] : [] as string[] },
    unit_results, coverage_warning: options.failed ? "Required unit failed" : options.sparse ? "Unassigned dimensions skipped" : null,
    action: "COMMENT_ONLY", verdict: "not_converged",
  }
}
export function dualPassDocument(options: Options) {
  const document = controlDocument(options)
  bindCandidate(document, candidateFor(document, options.root, options.findings))
  return document
}
export function bindCandidate(document: ReturnType<typeof controlDocument>, candidate: CandidateRequest): void {
  const result = measure(fullReviewPresentation(candidate))
  if ("reason" in result) throw new Error("Invalid fixture candidate")
  document.synthesis_controls.candidate_sha256 = result.sha256
}
export function candidateFor(document: ReturnType<typeof controlDocument>, root: string, findings: FixtureFinding[] = []): CandidateRequest {
  const controls = document.synthesis_controls
  const markerRoot = /^(?:tasks|reviews)\//.test(root) ? `.corvus/${root}` : root
  return { commit_id: controls.code_head, event: "COMMENT", comments: [], body:
    `<!-- corvus-review v2 path=${markerRoot} head=${controls.code_head} round=${controls.series_round} -->\nSmoke review — ✓\n`
    + findings.filter(item => !item.suppressed).map(item => `**${item.label}** (${item.axis}/${item.dimension}, ${item.id}): ${item.title}\n${stripReviewProvenance(item.body)}`).join("\n\n") }
}
export function dualPassRound(options: Options) {
  const document = dualPassDocument(options)
  return { document, candidate: candidateFor(document, options.root, options.findings) }
}
