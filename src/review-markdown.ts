import { findingIdsInText, parseFindingIdentityPrefix } from "./review-finding-id"

export type MarkdownBlockIssue = { kind: "fence" | "html-comment" | "html-block"; line: number }
export type PresentedFindingIdentity = NonNullable<ReturnType<typeof parseFindingIdentityPrefix>> & { line: number }
export type MarkdownScanOptions = { unbalanced?: "reject" | "protect-rest"; project?: (line: string) => string }
export type ReviewCandidateWarning = "duplicate-finding" | "unbalanced-markdown"
type Fence = { marker: string; line: number }
type HtmlBlock = { end: RegExp | "blank"; kind: "html-comment" | "html-block"; line: number }
type BlockState = { fence?: Fence; html?: HtmlBlock; paragraph: boolean }

const BLOCK_TAGS = "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|"
  + "form|frame|frameset|h1|h2|h3|h4|h5|h6|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|"
  + "summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul"
const BLOCK_TAG = new RegExp(`^ {0,3}</?(?:${BLOCK_TAGS})(?=[\\t />]|$)`, "i")
const ATTRIBUTE = String.raw`[a-zA-Z_:][a-zA-Z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^ \t\n\r"'=<>\x60]+|'[^']*'|"[^"]*"))?`
const COMPLETE_TAG = new RegExp(String.raw`^ {0,3}(?:<[a-zA-Z][a-zA-Z0-9-]*(?:[ \t]+${ATTRIBUTE})*[ \t]*/?>|</[a-zA-Z][a-zA-Z0-9-]*[ \t]*>)[ \t]*$`)
const blank = (line: string): boolean => /^[ \t]*$/.test(line)
const indented = (line: string): boolean => /^(?: {4}| {0,3}\t)/.test(line)
const heading = (line: string): boolean => /^ {0,3}#{1,6}(?:[ \t]|$)/.test(line)
const thematic = (line: string): boolean => /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line)
const setext = (line: string): boolean => /^ {0,3}(?:=+|-+)[ \t]*$/.test(line)
const quote = (line: string): boolean => /^ {0,3}>/.test(line)
const list = (line: string): RegExpExecArray | null => thematic(line) ? null : /^ {0,3}(?:[-+*]|[0-9]{1,9}[.)])(?:[ \t]+|$)/.exec(line)

function listIndent(item: RegExpExecArray): number {
  const spaces = /[ \t]+$/.exec(item[0])?.[0].length ?? 0
  return item[0].length - (spaces > 4 ? spaces - 1 : 0)
}

function openingFence(line: string): string | undefined {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
  return match && (match[1][0] !== "`" || !match[2].includes("`")) ? match[1] : undefined
}

function openingHtml(line: string, paragraph: boolean, number: number): HtmlBlock | undefined {
  let end: HtmlBlock["end"] | undefined
  let kind: HtmlBlock["kind"] = "html-block"
  if (/^ {0,3}<(?:script|pre|style|textarea)(?=[\t >]|$)/i.test(line)) end = /<\/(?:script|pre|style|textarea)>/i
  else if (/^ {0,3}<!--/.test(line)) { end = /-->/; kind = "html-comment" }
  else if (/^ {0,3}<\?/.test(line)) end = /\?>/
  else if (/^ {0,3}<![A-Z]/.test(line)) end = />/
  else if (/^ {0,3}<!\[CDATA\[/.test(line)) end = /\]\]>/
  else if (BLOCK_TAG.test(line) || (!paragraph && COMPLETE_TAG.test(line))) end = "blank"
  return end ? { end, kind, line: number } : undefined
}

function interrupts(line: string): boolean {
  const item = list(line)
  return blank(line) || heading(line) || thematic(line) || quote(line) || !!openingFence(line)
    || !!openingHtml(line, true, 0) || !!(item && /^ {0,3}(?:[-+*]|1[.)])[ \t]+\S/.test(line))
}

function consumeBlock(state: BlockState, line: string): boolean {
  if (state.fence) {
    const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
    if (closing && closing[1][0] === state.fence.marker[0] && closing[1].length >= state.fence.marker.length) state.fence = undefined
    return true
  }
  if (state.html) {
    if (state.html.end === "blank" ? blank(line) : state.html.end.test(line)) state.html = undefined
    return true
  }
  return false
}

function startBlock(state: BlockState, line: string, number: number): boolean {
  const fence = openingFence(line)
  const html = openingHtml(line, state.paragraph, number)
  if (fence) state.fence = { marker: fence, line: number }
  else if (html) {
    state.html = html
    if (html.end !== "blank" && html.end.test(line)) state.html = undefined
  } else {
    state.paragraph = !blank(line) && !heading(line) && !thematic(line) && !(state.paragraph && setext(line)) && (!indented(line) || state.paragraph)
    return indented(line)
  }
  state.paragraph = false
  return true
}

function unfinished(state: BlockState): MarkdownBlockIssue[] {
  if (state.fence) return [{ kind: "fence", line: state.fence.line }]
  return state.html && state.html.end !== "blank" ? [{ kind: state.html.kind, line: state.html.line }] : []
}

function duplicates(identities: readonly { finding_id: string }[]): string[] {
  const seen = new Set<string>(), repeated = new Set<string>()
  for (const { finding_id } of identities) {
    if (seen.has(finding_id)) repeated.add(finding_id)
    seen.add(finding_id)
  }
  return [...repeated]
}

/** CommonMark-style block state is read before projection or identity parsing; unclosed blocks invalidate counting.
 * Explicit protect-rest mode keeps earlier identities and leaves unfinished examples literal. */
export function scanReviewMarkdown(body: string, options: MarkdownScanOptions = {}) {
  const root: BlockState = { paragraph: false }
  let container: BlockState | undefined
  let containerIndent = 0, quotedContainer = false
  const unbalanced: MarkdownBlockIssue[] = [], found: PresentedFindingIdentity[] = []
  const lines = body.split("\n").map((original, index) => {
    const number = index + 1
    let text = original, line = text.replace(/\r$/, "")
    if (consumeBlock(root, line)) return { text, line: number, eligible: false, block: true }
    if (container && !quotedContainer && (blank(line) || (containerIndent > 0 && line.startsWith(" ".repeat(containerIndent))))) {
      const content = line.slice(containerIndent)
      if (!consumeBlock(container, content)) startBlock(container, content, number)
      return { text, line: number, eligible: false }
    }
    if (container && !quote(line)) {
      if (container.paragraph && !interrupts(line)) return { text, line: number, eligible: false }
      unbalanced.push(...unfinished(container))
      container = undefined
      containerIndent = 0
    }
    if (!container && !indented(line)) {
      text = options.project?.(text) ?? text
      line = text.replace(/\r$/, "")
    }
    const rootItem = list(line)
    if (quote(line) || (rootItem && (!root.paragraph || interrupts(line)))) {
      if (!container) quotedContainer = quote(line)
      container ??= { paragraph: false }
      root.paragraph = false
      let content = line
      while (quote(content)) content = content.replace(/^ {0,3}>[ \t]?/, "")
      if (quotedContainer && containerIndent > 0 && content.startsWith(" ".repeat(containerIndent))) content = content.slice(containerIndent)
      const item = list(content)
      if (item && !container.fence && !container.html && (!container.paragraph || interrupts(content))) {
        containerIndent = listIndent(item)
        content = content.slice(containerIndent)
      }
      if (!consumeBlock(container, content)) startBlock(container, content, number)
      return { text, line: number, eligible: false }
    }
    const eligible = !startBlock(root, line, number)
    const identity = eligible ? parseFindingIdentityPrefix(line) : undefined
    if (identity) found.push({ ...identity, line: number })
    return { text, line: number, eligible, paragraph: root.paragraph }
  })
  unbalanced.push(...unfinished(root), ...(container ? unfinished(container) : []))
  return { ok: unbalanced.length === 0, lines, identities: unbalanced.length && options.unbalanced !== "protect-rest" ? [] : found,
    duplicates: duplicates(found), unbalanced }
}

/** The path stays as it is. In a title an id would count as a finding of its own, and a bare `<` could hide words as HTML. */
function reportedLine({ finding: { file, line_start, line_end, title } }: { finding: Record<string, unknown> }): string {
  const place = `${file}:${line_start}${line_end && line_end !== line_start ? `-${line_end}` : ""}`, space = place.startsWith("`") ? " " : ""
  const fence = "`".repeat(1 + Math.max(0, ...(place.match(/`+/g) ?? []).map(run => run.length)))
  const words = String(title).replace(/\s+/g, " ").trim(), code = /\\.|(`+)(?!`).*?(?<!`)\1(?!`)|`+|</g
  const plain = findingIdsInText(words).reduce((text, id) => text.replaceAll(id, "another finding"), words)
  return `- ${fence}${space}${place}${space}${fence}: ${plain.replace(code, part => part === "<" ? "&lt;" : part)}`
}

/** The findings that the text marks as older than the change: the origin line is the first text below the identity line, and no HTML or open code span up to there can hide it. */
export function findingsShownOnBase({ body, comments }: { body: string; comments: readonly { body: string }[] }): Set<string> {
  return new Set([body, ...comments.map(comment => comment.body)].flatMap(text => {
    const { lines, identities } = scanReviewMarkdown(text)
    return identities.filter(({ line }) => {
      let start = line - 1
      while (lines[start - 1]?.paragraph) start--
      if (/`|<[a-z/!?]/i.test(lines.slice(start, line).map(row => row.text).join("\n").replace(/\\.|(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/gs, ""))) return false
      const next = lines.slice(line).find(row => !blank(row.text.replace(/\r$/, "")))
      return next?.eligible && /^ {0,3}Origin: already on the base[ \t]*\r?$/.test(next.text)
    }).map(({ finding_id }) => finding_id)
  }))
}

/** Lists the merged findings at the end of each finding's own text, which the next finding, heading or rule ends. Existing text stays as it is. */
export function addReported(body: string, reported?: ReadonlyMap<string, { finding: Record<string, unknown> }[]>): string {
  if (!reported?.size) return body
  const { lines, identities } = scanReviewMarkdown(body), text = lines.map(line => line.text), plain = text.map(line => line.replace(/\r$/, ""))
  const ends = plain.flatMap((line, index) => {
    let start = index
    if (setext(line)) while (lines[start - 1]?.paragraph) start--
    return start < index || lines[index].eligible && (heading(line) || thematic(line)) ? [start] : []
  }).concat(identities.map(row => row.line - 1)).sort((a, b) => a - b)
  for (const { finding_id, line } of identities.filter(row => reported.has(row.finding_id)).toReversed()) {
    const next = ends.find(index => index >= line)
    let end = next ?? plain.length
    while (blank(plain[end - 1])) end--
    // Readers do not see a row in a comment, HTML block or fence as part of the text.
    const own = plain.slice(line, end).filter((_, offset) => !lines[line + offset].block)
    const added = [...new Set(reported.get(finding_id)!.map(reportedLine))].filter(row => !own.includes(row))
    if (added.length) text.splice(end, 0, "", "Also reported:", ...added, ...(end === next ? [""] : []))
  }
  return text.join("\n")
}

/** Document zero is the review body; subsequent documents are inline bodies, scanned independently before counting. */
export function candidateFindingIdentities(candidate: { body: string; comments: readonly { body: string }[] }) {
  const documents = [candidate.body, ...candidate.comments.map(comment => comment.body)].map(body => scanReviewMarkdown(body, { unbalanced: "protect-rest" }))
  const found = documents.flatMap((document, index) => document.identities.map(identity => ({ ...identity, document: index })))
  const unbalanced = documents.flatMap((document, index) => document.unbalanced.map(issue => ({ ...issue, document: index })))
  return { ok: unbalanced.length === 0, identities: unbalanced.length ? [] : found, duplicates: duplicates(found), unbalanced }
}

export function candidateMarkdownWarnings(candidate: { body: string; comments: readonly { body: string }[] }): ReviewCandidateWarning[] {
  const scanned = candidateFindingIdentities(candidate)
  return [...(scanned.duplicates.length ? ["duplicate-finding" as const] : []), ...(scanned.unbalanced.length ? ["unbalanced-markdown" as const] : [])]
}
