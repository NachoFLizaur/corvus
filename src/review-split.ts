import { createHash } from "node:crypto"
import { scanReviewMarkdown } from "./review-markdown"
import { canonicalize, LIMITS, measure, roundDigestOf, type CandidateRequest } from "./review-payload"
import { parseReviewMarker } from "./review-pr"

const MARKER_MAX = 512, FRAMING_BYTES = 160 // Room for one key line and one "Part 1 of 3" line, whatever the part count.
const HEADING = /^ {0,3}#{1,6}(?:[ \t\r]|$)/
/** GitHub changes line endings and trailing space, so posted text is compared without them. */
export const plain = (text: string) => text.replace(/\r\n/g, "\n").trimEnd()
/** Bytes that a text needs inside canonical JSON. UTF-8 bytes are never fewer than characters, so they alone decide. */
const jsonBytes = (text: string) => Buffer.byteLength(JSON.stringify(text)) - 2

/** Prefers a cut before a heading or after a blank line outside code blocks, then between lines, then between characters. Drops nothing. */
function cutText(text: string, room: number): string[] {
  const parts: string[] = [], { lines } = scanReviewMarkdown(text)
  let part: string[] = [], used = 0, safe = 0
  const cut = (count: number) => { parts.push(part.splice(0, count).join("")); used = jsonBytes(part.join("")); safe = 0 }
  lines.forEach(({ text: line, eligible }, index) => {
    const whole = index < lines.length - 1 ? line + "\n" : line
    if (eligible && HEADING.test(line)) safe = part.length
    for (const piece of jsonBytes(whole) > room ? whole : [whole]) {
      const bytes = jsonBytes(piece)
      while (used + bytes > room) cut(safe || part.length)
      part.push(piece); used += bytes
    }
    if (eligible && !line.trim() && !HEADING.test(lines[index - 1]?.text ?? "")) safe = part.length // A heading stays with its text.
  })
  cut(part.length)
  return parts
}

/** The posts that carry one delivered review, in reading order; one within the limit stays as it is. Freeze, preview, post and proof share this
 * function, so what was previewed is what is sent. The round marker and digest lines open the last part, so a marker on GitHub means that
 * the whole review arrived. Every other part opens with a key that a retry can recognise. A comment that fits no post moves to the body. */
export function splitReview(request: CandidateRequest): CandidateRequest[] {
  const measured = measure(request)
  if (measured.ok || !("canonical" in measured)) return [request]
  const { commit_id, event, body, comments }: CandidateRequest = JSON.parse(measured.canonical) // Ordered fields keep part keys stable.
  const lines = body.split("\n"), marker = lines[0].length <= MARKER_MAX ? parseReviewMarker(body)?.marker : undefined
  const opening = lines.splice(0, marker ? roundDigestOf(body) ? 2 : 1 : 0).map(line => line + "\n").join("")
  const bytes = (comments: CandidateRequest["comments"]) => Buffer.byteLength(canonicalize({ commit_id, event: "REQUEST_CHANGES", body: "x", comments }))
  const empty = bytes([]), room = LIMITS.total - empty - FRAMING_BYTES - jsonBytes(opening)
  const place = (text: string) => cutText(text, room).map(text => ({ text, comments: [] as typeof comments, used: jsonBytes(text) }))
  const parts = place(lines.join("\n"))
  for (const comment of comments) {
    const { path, start_line, line, side } = comment, used = bytes([comment]) - empty
    if (used > room) parts.push(...place(`\`${path}:${start_line ? `${start_line}-` : ""}${line}\` (${side})\n\n${comment.body}`))
    else if (parts.at(-1)!.used + used <= room) { parts.at(-1)!.comments.push(comment); parts.at(-1)!.used += used }
    else parts.push({ text: "", comments: [comment], used })
  }
  return parts.map(({ text, comments }, index) => {
    // The position keeps equal parts apart. The last part stands for the whole review, so its key covers everything.
    const last = index === parts.length - 1, content = JSON.stringify([marker, index, last ? measured.canonical : [text, comments]])
    const first = last && opening || `<!-- corvus-review part=${createHash("sha256").update(content).digest("hex")} -->\n`
    return { commit_id, event: last ? event : "COMMENT", body: `${first}**Part ${index + 1} of ${parts.length}**\n\n${text}`, comments }
  })
}
