const PROVENANCE = /^\[pass:(?:plain|v3)\]\[unit:[a-z][a-z0-9_]*:[a-z0-9]+(?:-[a-z0-9]+)*\](?:\[tier:[a-z][a-z0-9_]*\])?[ \t]*/

/** Local body lines are the presentation oracle, read before candidate measurement
 * or writes. Only column-zero pass/unit prefixes (and their optional tier and
 * separator) are removed; fenced examples and mid-line evidence remain literal.
 * Unclosed fences protect the remaining text. Callers select full-review roots;
 * light bypasses this projection. This is not a content/security sanitizer and
 * never changes finding identities, anchors, checkpoints or frozen artifacts.
 */
export function stripReviewProvenance(body: string): string {
  let fence = ""
  return body.split("\n").map(line => {
    if (fence) {
      const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(line)
      if (closing && closing[1][0] === fence[0] && closing[1].length >= fence.length) fence = ""
      return line
    }
    const presented = line.replace(PROVENANCE, "")
    const opening = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(presented)
    if (opening && (opening[1][0] !== "`" || !opening[2].includes("`"))) fence = opening[1]
    return presented
  }).join("\n")
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
const bodyProjection = (value: Record<string, unknown>) => typeof value.body === "string" ? { ...value, body: stripReviewProvenance(value.body) } : value

/** Persistence and the offline audit share this decoded-body projection before
 * measuring their respective snapshotted/JSON inputs. Unknown keys, invalid field
 * types and array order survive so normal schema validation still rejects them;
 * this helper grants no validity or posting authority and mutates no source data.
 */
export function fullReviewPresentation(candidate: unknown): unknown {
  if (!record(candidate)) return candidate
  const presented = bodyProjection(candidate)
  return Array.isArray(candidate.comments) ? { ...presented, comments: candidate.comments.map(comment => record(comment) ? bodyProjection(comment) : comment) } : presented
}
