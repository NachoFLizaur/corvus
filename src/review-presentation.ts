import { scanReviewMarkdown } from "./review-markdown"

const PROVENANCE = /^\[pass:(?:plain|v3)\]\[unit:[a-z][a-z0-9_]*:[a-z0-9]+(?:-[a-z0-9]+)*\](?:\[tier:[a-z][a-z0-9_]*\])?[ \t]*/

/** Full-review bodies are projected before measurement or writes; only column-zero provenance is removed.
 * The scanner protects examples and unfinished blocks; light callers bypass projection. */
export function stripReviewProvenance(body: string): string {
  return scanReviewMarkdown(body, { unbalanced: "protect-rest", project: line => line.replace(PROVENANCE, "") })
    .lines.map(line => line.text).join("\n")
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
const bodyProjection = (value: Record<string, unknown>) => typeof value.body === "string" ? { ...value, body: stripReviewProvenance(value.body) } : value

/** Persistence and the offline audit project decoded bodies before measuring; invalid fields remain for validation. */
export function fullReviewPresentation(candidate: unknown): unknown {
  if (!record(candidate)) return candidate
  const presented = bodyProjection(candidate)
  return Array.isArray(candidate.comments) ? { ...presented, comments: candidate.comments.map(comment => record(comment) ? bodyProjection(comment) : comment) } : presented
}
