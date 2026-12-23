import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { posix, resolve } from "node:path"
import { parseFrontmatter } from "../parse-frontmatter"
import { root } from "../paths"
import { FINDING_SHAPE } from "../review-detection"
import { unitKind } from "../review-document-shape"
import { REVIEW_INPUT_FIELDS, REVIEW_INPUT_SCHEMA, validateReviewInput } from "../review-input-schema"
import { scanReviewMarkdown } from "../review-markdown"
import { parseReviewMarker } from "../review-pr"
import { axes, dimensions } from "./fixtures/review-dual-pass"

type Corpus = Record<string, string>
const extras = "skill/corvus-review-extras/"
const shared = `${extras}dual-pass.md`, reviewing = `${extras}reviewing.md`, schema = `${extras}schemas.md`, state = `${extras}state.md`
const r1 = "skill/corvus-review-r1/SKILL.md", r2 = "skill/corvus-review-r2/SKILL.md", r3 = "skill/corvus-review-r3/SKILL.md"
const r0 = "skill/corvus-review-r0/SKILL.md", r4 = "skill/corvus-review-r4/SKILL.md", r5 = "skill/corvus-review-r5/SKILL.md"
const gatherer = "agent/pr-context-gatherer.md", standards = "agent/pr-code-reviewer.md", specialist = "agent/security-reviewer.md"
const normalize = (text: string) => text.replace(/<!--[^]*?-->/g, "").replace(/[`*]/g, "").replace(/\s+/g, " ").trim()
const read = (path: string) => readFileSync(resolve(root, path), "utf8")

function corpus(prefix = ""): Corpus {
  return Object.fromEntries(readdirSync(resolve(root, prefix), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((entry): [string, string][] => {
    if (!prefix && !["agent", "skill", "command", "AGENTS.md", "README.md"].includes(entry.name)) return []
    const path = posix.join(prefix, entry.name)
    if (entry.isSymbolicLink()) throw new Error(`Symlink in shipped corpus: ${path}`)
    return entry.isDirectory() ? Object.entries(corpus(path)) : path.endsWith(".md") ? [[path, read(path)]] : []
  }))
}

// Like prompt-structure's section reader, ignore fenced headings and retain children.
function section(text: string, title: string): string {
  const rows = text.replace(/\r\n/g, "\n").split("\n"), headings: { title: string; level: number; row: number }[] = []
  let fence = ""
  rows.forEach((row, index) => {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(row)
    if (marker) {
      if (!fence) fence = marker[1]
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && row.trim() === marker[1]) fence = ""
    } else if (!fence) {
      const heading = /^(#{1,6})\s+(.+?)\s*#*$/.exec(row)
      if (heading) headings.push({ title: heading[2], level: heading[1].length, row: index })
    }
  })
  const found = headings.filter(heading => heading.title === title)
  expect(found, title).toHaveLength(1)
  const heading = found[0]
  return rows.slice(heading.row, headings.find(next => next.row > heading.row && next.level <= heading.level)?.row ?? rows.length).join("\n")
}

const block = (text: string, language: string) => {
  const found = [...text.matchAll(new RegExp("```" + language + "\\n([^]*?)\\n```", "g"))]
  expect(found, language).toHaveLength(1)
  return found[0][1]
}
const table = (text: string) => text.split("\n").filter(line => /^\|/.test(line) && !/^\|[- ]+\|/.test(line))
  .slice(1).map(line => line.slice(1, -1).split(/(?<!\\)\|/).map(cell => cell.trim()))
const fieldNames = (text: string) => [...text.matchAll(/(?:^|[,{])\s*([a-z_]+):/gm)].map(match => match[1]).sort()

type Pin = { name: string; path: string; heading: string; pattern: RegExp }
const pins: Pin[] = [
  { name: "default PR and LOCAL", path: `${extras}SKILL.md`, heading: "Default Full Review", pattern: /Both full-review entry points use dual-pass detection in PR and LOCAL: an independent plain pair plus module\/contract units.*one distinct-defect synthesis and one publication flow/ },
  { name: "no dispatch model", path: r2, heading: "Axis and Child Mapping", pattern: /Dispatches set no model; both passes inherit the user's configured model for their identity/ },
  { name: "LOCAL source provenance", path: r1, heading: "Context-Gatherer Brief", pattern: /LOCAL supplies captured.*primary disk capture plus staged_capture.*no PR reads or GitHub fallback.*both LOCAL views have capture-qualified coordinates or a disclosed omitted-view gap/ },
  { name: "executable tiers", path: gatherer, heading: "File Triage", pattern: /Any executable implementation logic is production code-tier regardless of path.*Mixed implementation\/assertion\/data files default full/ },
  { name: "mixed hunk split covers both sides", path: shared, heading: "Coordinate Selectors", pattern: /For a mixed hunk, cover both sides: L slices covering the full base range and R slices covering the full head range, or assign the whole hunk path#n/ },
  { name: "producer chain", path: gatherer, heading: "Module Map", pattern: /Read actual changed and unchanged input-value producer definitions.*producer → transformation → consuming decision → downstream consumer/ },
  { name: "resolved contracts and consumers", path: gatherer, heading: "Module Map", pattern: /version-pinned repository contracts\/consumer expectations.*resolver\/pin → selected version\/blob → exact obligation\/condition → producers\/implementation\/consumers\/tests.*Keep source quotations\/pointers separate from q\/unit\/probe assignments/ },
  { name: "merge identity", path: r3, heading: "Merge Across Passes Within Each Axis", pattern: /Merge the same normalized path, overlapping evidenced line ranges and equivalent defect and fix: matching trigger\/preconditions, violated obligation, observable failure and compatible correction/ },
  { name: "cross-dimension merging", path: r3, heading: "Merge Across Passes Within Each Axis", pattern: /Union both passes within each axis before configured filters, across dimensions as well as passes/ },
  { name: "producer consumer proof", path: r3, heading: "Merge Across Passes Within Each Axis", pattern: /Producer\/consumer copies on different paths merge only when one explicitly names the other's location, or both cite the same trigger and the same fix; require the same defect\/fix equivalence in either case/ },
  { name: "non-transitive merge", path: r3, heading: "Merge Across Passes Within Each Axis", pattern: /Compare each candidate directly to its retained representative, not a transitive cluster/ },
  { name: "singletons and ambiguous pairs", path: r3, heading: "Merge Across Passes Within Each Axis", pattern: /Similar titles, nearby lines or a shared root cause alone are insufficient; retain singletons and distinct defects, and retain ambiguous pairs linked by related_to/ },
  { name: "sharing after filters", path: r3, heading: "Share Across Axes", pattern: /After each axis's own filters and suppressions, share a Standards\/Spec pair only under the same non-transitive defect\/location\/fix rule above, including cross-dimension and evidenced producer\/consumer pairs/ },
  { name: "cross-axis primary and context", path: r3, heading: "Share Across Axes", pattern: /Choose the higher-severity original as primary; ties choose Standards.*Also breaks \(Spec\): <requirement quote>.*Also breaks \(Standards\): <cited obligation quote>.*Render once under the primary axis using unchanged <label> \(<axis>\/<dimension>, <id>\) grammar, never light's standards\+spec label/ },
  { name: "primary-axis counts and shared headlines", path: r3, heading: "Share Across Axes", pattern: /Count each shared defect once in its primary axis's stats and actionable totals; the other axis's headline adds \(\+k shared\).*summary\.by_axis\.<axis>\.shared, outside stats.*grand total counts distinct defects and per-axis stats equal verdict per-axis counts/ },
  { name: "aliases preserve suppression", path: r3, heading: "Merge Across Passes Within Each Axis", pattern: /Resolve earlier-feedback and suppression matches through merge-log aliases and original members' locations\/title\/body: an applicable suppression of any member suppresses its representative/ },
   { name: "candidate first for both modes", path: r3, heading: "Render and Persist", pattern: /facts → candidate → seal once, PR and LOCAL alike, before measurement/ },
  { name: "bounded save corrections", path: state, heading: "Save Repair", pattern: /allow one corrective action per trigger, then disclose unresolved diagnostics in Review limits under the Delivery Principle, without blocking delivery/ },
   { name: "revision inherits analysis", path: state, heading: "Stage Candidate", pattern: /intent: "revision", runId, round, base_generation.*no fresh decision arguments or attempt_id.*Revisions inherit plan\/evidence\/analysis and cannot gain identities; presentation is derived from the candidate/ },
   { name: "marker round corrective handshake", path: state, heading: "Save Repair", pattern: /For marker-round-mismatch, use the returned allocated round for one marker re-render, restage the candidate, and compute again with the same pending attempt/ },
   { name: "opening correction is one revision", path: state, heading: "Save Repair", pattern: /For presentation_agreement.ok === false, make one corrective revision: correct the opening to computed_converged, stage a seeded candidate.*the tool derives presentation from the candidate.*Remaining disagreement is disclosed and the delivered review claims no convergence/ },
   { name: "retries recover the same attempt", path: state, heading: "Persist at R3", pattern: /A lost\/failed response or indeterminate durability is retried with identical arguments and the same pending attempt, without another history call, so the tool recovers its own round/ },
  { name: "save failure remains best effort", path: r3, heading: "Render and Persist", pattern: /Hand off the generation result or exact failure with the in-memory synthesis; persistence remains best effort, never a posting prerequisite/ },
  { name: "candidate warnings share repair allowance", path: state, heading: "Save Repair", pattern: /Candidate write\/finalize warnings duplicate-finding or unbalanced-markdown trigger one repair\/restage before sealing; the same sealing rejection consumes that trigger's allowance rather than starting another loop/ },
   { name: "single sealing owner", path: state, heading: "Persist at R3", pattern: /R3 owns sealing: call corvus_review_verdict once with \{op: "compute", reviewRoot, code_head, intent: "fresh", runId/ },
  { name: "generation receipt after success", path: state, heading: "Persist at R3", pattern: /Retain state: published \| recovered \| reused, round, revision, generation_id, manifest_digest.*never describe a failed save as saved/ },
  { name: "R4 reuses sealed result", path: r4, heading: "Preflight", pattern: /Reuse R3's sealing result or diagnostic for the current candidate under \[Persist at R3\].*\[Save Repair\].*freeze status below detects later restaging.*An unchanged failed save is not another attempt/ },
  { name: "unchanged verdict is not retry", path: `${extras}SKILL.md`, heading: "Delivery Principle", pattern: /Reuse the sealing result for unchanged inputs; identical sealed inputs and history are reused by the tool, not a progress-making retry.*Lost\/failed responses follow \[Persist at R3\].*same attempt identity/ },
  { name: "orchestrator exact shell forms", path: `${extras}SKILL.md`, heading: "Operating Rules", pattern: /Full-review orchestrator shell forms are exactly gh auth status, git rev-parse HEAD, date -u \+%Y-%m-%dT%H:%M:%SZ, and shasum -a 256 <review_root>\/post-request\.json, with validated substitutions only/ },
  { name: "metadata before file inventory", path: r0, heading: "Fetch Immutable Metadata", pattern: /Call corvus_review_pr op files with \{owner, name, pr, paginate: true, include_corvus: true, names_only: true\} immediately after metadata validation for the unfiltered layout inventory; require complete_pagination/ },
  { name: "R4 exact writer rail", path: r4, heading: "Autonomous Route", pattern: /If the host does not expose the writer, record writer_capability_not_exposed in rails_applied, retain the observed inventory/ },
  { name: "R5 exact writer rail", path: r5, heading: "Dispatch One Artifact", pattern: /If the writer is absent from host inventory, record writer_capability_not_exposed in rails_applied/ },
  { name: "terminal named operation and diagnostic", path: r5, heading: "Complete Locally or Remotely", pattern: /For every failed or unavailable operation, emit the literal terminal template <Operation> failed: "<exact diagnostic>" or <Operation> failed: no diagnostic exists/ },
  { name: "unavailable history terminal", path: r5, heading: "Complete Locally or Remotely", pattern: /Even when compute succeeds with history_source: unavailable, emit History verdict failed: "<history_diagnostic\.reason>"/ },
   { name: "history source", path: state, heading: "Verdict History", pattern: /history_source: fetched \| local \| unavailable.*history_diagnostic: \{reason, http_status\?, api_calls, code\?\}.*Retain them unchanged in-session for disclosures; the tool derives controls provenance from its own history.*Render the history-source line in Review limits only when the source is not fetched \(local, unavailable or unknown\)/ },
  { name: "no history relay", path: state, heading: "Verdict History", pattern: /omit priorReviews from verdict calls: the tool fetches complete PR history itself and supplies empty LOCAL history/ },
  { name: "run identity survives failed lock admission", path: r0, heading: "Phase R0: Intake and Triage", pattern: /orchestrator generates a fresh invocation-unique nonempty runId, independently of any lock response.*retain it unchanged for capture\/acquire\/release and lock attempts, never adopt another holder's run_id/ },
  { name: "captured head never substituted", path: r0, heading: "Capture and Workspace", pattern: /Later head\/base movement never substitutes evidence.*restart fresh R0 after terminal cleanup.*discarding findings\/authorization and recapturing validated metadata/ },
  { name: "workspace mode validation", path: `${extras}config.md`, heading: "Defaults and Validation", pattern: /workspace_mode \| auto \| auto, isolated; base config and trusted invocation may set it; invalid → auto with a warning/ },
  { name: "workspace record and notice", path: state, heading: "Workspace Lifecycle", pattern: /op: "acquire", runId, evidence_id, mode: <effective workspace_mode>.*workspace: \{kind: "in-place" \| "snapshot" \| "none", path, reason, notice, drift\}.*notice verbatim/ },
  { name: "workspace drift rechecks", path: state, heading: "Workspace Lifecycle", pattern: /Re-run acquire before detection dispatch and at synthesis.*On in-place drift.*mode isolated for the same evidence_id.*detect, not prevent/ },
  { name: "LOCAL conflicts reach capture without changed names", path: r0, heading: "LOCAL Intake", pattern: /If local fails on an unmerged index without changed names, still call capture in local mode.*unmerged-index refusal supplies the conflicted paths.*Show those refused paths.*LOCAL state cannot be saved for this case/ },
  { name: "no repository workspace route", path: r0, heading: "Capture and Workspace", pattern: /Without a local repository, use a store-backed snapshot or kind none, never unrelated disk context/ },
  { name: "paged capture inventory", path: gatherer, heading: "1. Fetch Captured Evidence", pattern: /op: "inventory", capture.*opaque next as cursor.*complete: true.*reviewable_files.*exclusions with reasons.*excluded review-state records without mapping them/ },
  { name: "capture-qualified map references", path: gatherer, heading: "1. Fetch Captured Evidence", pattern: /Build selectors under \[Coordinate Selectors\].*op: "evidence", capture, coordinates:.*resolve_only: true.*32,768 bytes.*capture-qualified coordinates \{capture, coordinates: \[\.\.\.\]\} groups, not pasted hunks/ },
  { name: "bounded history frequency", path: gatherer, heading: "3. Trace the Dependency Neighborhood", pattern: /op: "history", capture, path, limit: 20.*30-day frequency: 0 low, 1–5 medium, ≥6 high.*history-shallow\/limit-reached.*otherwise unknown/ },
  { name: "lineage owns delta ancestry", path: gatherer, heading: "5. Resolve Prior-Review Delta When Present", pattern: /op: "lineage", capture, reviewed_head:.*relation same\/ancestor, commits_after and changed ranges.*delta\.available:false.*Ancestry is never inferred from dates, subjects or API listings/ },
  { name: "context unavailable outcomes remain gaps", path: gatherer, heading: "5. Resolve Prior-Review Delta When Present", pattern: /Report every unavailable outcome verbatim, including reviewed-object-unavailable, history-incomplete, history-shallow, limit-reached, api-bracketed, read-limit and line-exceeds-limit.*coverage_gaps/ },
  { name: "independent anchor eligibility", path: r3, heading: "Render and Persist", pattern: /Inline eligibility stays the existing files \+ anchors check, never derived from capture coordinates/ },
  { name: "R1 context precedes unit planning", path: r1, heading: "Dispatch in Parallel", pattern: /Before requirement and decomposition work, read the artifact at capture's context.path, pass it as context_path to the gatherer, and take linked-issue requirements from it.*unavailable issue sections are requirement gaps/ },
  { name: "researcher external-only brief", path: r1, heading: "Researcher Brief", pattern: /Run no shell or Git command in the reviewed checkout and read no repository files: use web tools for external research only, because the checkout must stay untouched/ },
  { name: "LOCAL disclosures prevent no-work exit", path: r0, heading: "Validate the Locator", pattern: /Never take this no-work exit while disclosures is non-empty or dirty is true; show the disclosed paths/ },
]

/** Oracle: authored owner sections, read before in-memory omission/duplication probes.
 * Missing, duplicated or changed contracts fail in every mode; comments cannot satisfy
 * them and no rollout flag disables them. This is static contract evidence, not a
 * demonstration that a model follows the prompt. No test mutates the source corpus. */
describe("full review dual-pass contract", () => {
  test("literal marker and finding templates agree with the production parsers", () => {
    const paths = [state, schema, shared, r0, r3]
    const head = "a".repeat(40)
    const markers = paths.flatMap(path => [...read(path).matchAll(/<!-- corvus-review v2 path=[^\n]*? -->/g)].map(match => match[0]))
    expect(markers.length).toBeGreaterThan(0)
    for (const template of markers) {
      const literal = template.replace("<root>", ".corvus/reviews/pr42").replace("<code_head>", head).replace("<n>", "3")
      expect(parseReviewMarker(literal)).toEqual({ head, path: ".corvus/reviews/pr42", round: 3, marker: literal })
      expect(parseReviewMarker(literal.replace("round=3", "round=0"))).toBeUndefined()
    }
    const identities = paths.flatMap(path => read(path).split("\n").filter(line => /^\*\*(?:blocker|critical|major|minor|nitpick|praise|thought|note)\*\* \(/.test(line)))
    expect(identities).toHaveLength(1)
    for (const literal of identities) {
      const scanned = scanReviewMarkdown(literal)
      expect(scanned.ok).toBe(true)
      expect(scanned.duplicates).toEqual([])
      expect(scanned.identities).toMatchObject([{ label: "major", axis: "standards", dimension: "correctness", finding_id: "logic-standards-plain-std-001" }])
      expect(scanReviewMarkdown("> " + literal).identities).toEqual([])
      expect(scanReviewMarkdown("```markdown\n" + literal + "\n```").identities).toEqual([])
    }
  })

  test("saved-state owners write neither head-format records nor document operations", () => {
    const full = Object.entries(corpus()).filter(([path]) => /^skill\/corvus-review-r[0-5]\/SKILL\.md$/.test(path)
      || path.startsWith(extras) || ["agent/corvus-review.md", "agent/corvus-review-auto.md"].includes(path))
    const retired = /REVIEW_DOCUMENT\.md|\bmeta\.yaml\b|\bverdict\.yaml\b|\b(?:read_document|write_document)\b/
    for (const [path, text] of full) {
      expect(text, path).not.toMatch(retired)
      for (const seed of ["REVIEW_DOCUMENT.md", "meta.yaml", "verdict.yaml", "read_document", "write_document"])
        expect(text + "\n" + seed).toMatch(retired)
      const calls = [...text.matchAll(/\{op: "compute",[^}]+\}/g)].map(match => match[0])
      for (const call of calls) expect(call).toMatch(/intent: "(?:history|fresh|revision)"/)
      for (const call of text.matchAll(/\{op: "write_meta",[^}]+\}/g)) expect(call[0]).toContain('name: "unit-plan.yaml"')
    }
    expect(full.flatMap(([, text]) => [...text.matchAll(/\{op: "compute",/g)]).length).toBeGreaterThan(0)
  })

  test.each(pins)("$name", ({ path, heading, pattern }) => {
    const text = normalize(section(read(path), heading))
    const once = new RegExp(pattern.source.replace(/\.\*(?!\?)/g, ".*?"), "g")
    const matches = [...text.matchAll(once)]
    expect(matches, `${path}: ${heading}`).toHaveLength(1)
    expect(text.replace(matches[0][0], "removed contract")).not.toMatch(pattern)
    expect([...`${text} ${matches[0][0]}`.matchAll(once)]).toHaveLength(2)
  })

  test("shared shapes have one owner and linked producers/consumers", () => {
    const shipped = corpus()
    for (const [heading, owner] of [["Triage", shared], ["Decomposition Map", shared], ["Unit Contributions", shared], ["Cross-Pass Merge Log", shared], ["Named Invariant Probes", reviewing], ["Origin", reviewing]]) {
      const definitions = Object.entries(shipped).filter(([, text]) => text.split("\n").includes(`## ${heading}`)).map(([path]) => path)
      expect(definitions, heading).toEqual([owner])
    }
    for (const path of [schema, `${extras}SKILL.md`, r1, r2, r3, gatherer]) {
      const links = [...read(path).matchAll(/\]\(([^\s)]+\.md)(?:#([^\s)]+))?\)/g)]
        .filter(match => posix.normalize(posix.join(posix.dirname(path), match[1])) === shared)
      expect(links.length, `${path} consumes the shared owner`).toBeGreaterThan(0)
      for (const link of links) if (link[2]) {
        const headings = [...read(shared).matchAll(/^#{1,6} (.+)$/gm)].map(match => match[1].toLowerCase().replaceAll(" ", "-"))
        expect(headings).toContain(link[2])
      }
    }
    const fields = /contains (.+?)\. Empty inventories/.exec(section(read(shared), "Decomposition Map"))?.[1].match(/`([a-z_]+)`/g)?.map(value => value.slice(1, -1))
    expect(fields).toEqual(["chunks", "requirements", "boundaries", "units", "producer_contexts", "spec_sources", "probe_tasks", "gaps"])
    const probes = [...section(read(reviewing), "Named Invariant Probes").matchAll(/^- \*\*(.+?):\*\*/gm)].map(match => match[1])
    expect(probes).toEqual(["Contract completeness", "Temporal and causal order", "One-sided and absent inputs"])
  })

  test("Finding fields agree between the schema, R2 and the report tool", () => {
    const fields = block(section(read(schema), "Finding"), "yaml")
    const stored = [...fields.matchAll(/^([a-z_]+):/gm)].map(match => match[1]).filter(name => !["related_to", "suppressed"].includes(name)).sort()
    expect(fieldNames(block(section(read(r2), "Detection and Report Contract"), "text"))).toEqual(stored)
    expect(stored.filter(name => !["id", "severity"].includes(name))).toEqual(Object.keys(FINDING_SHAPE.properties!).sort())
    for (const name of ["axis", "dimension", "origin", "label"])
      expect(new RegExp(`^${name}: "([^"\n]+)"`, "m").exec(fields)?.[1].split(" | "), name).toEqual([...FINDING_SHAPE.properties![name].enum!])
  })

  test("R1 returned fields and merge records agree at their consumers", () => {
    const contextFields = table(section(read(schema), "REVIEW_CONTEXT — R1")).flatMap(([cell]) => cell.split(/[,;]/).map(field => field.trim()))
    const returned = [...block(section(read(r1), "Context-Gatherer Brief"), "text").matchAll(/^([a-z_]+):/gm)].map(match => match[1])
    expect(returned).toEqual(["file_map", "git_history", "evidence", "workspace", "inventory", "coverage_gaps", "dependency_graph", "conventions", "test_coverage", "delta", "prior_review"])
    for (const field of returned) expect(contextFields).toContain(field)
    const objectFields = (heading: string) => /\{([^}]+)\}/.exec(section(read(shared), heading))?.[1].split(",").map(field => field.trim())
    expect(objectFields("Cross-Pass Merge Log")).toEqual(["axes", "kind", "finding_ids", "disposition", "retained_id", "reason"])
    expect(normalize(section(read(shared), "Cross-Pass Merge Log"))).toContain("kind is same_axis | cross_axis")
    const names = Object.values(corpus()).map(normalize).join("\n")
    expect([...names.matchAll(/Mysterious Name → clarify\/rename/g)]).toHaveLength(1)
  })

  test("routed unit kinds and names agree with the tool, and both agents have a method for each kind they get", () => {
    const routed = table(section(read(r2), "V3 Unit Routing")).map(row => row.map(cell => cell.replaceAll("`", "")))
    expect(routed).toHaveLength(9)
    for (const [kind, id] of routed) {
      expect(unitKind("v3", id.replace("NNN", "001")), id).toBe(kind)
      const agent = ["requirement", "security"].includes(kind) ? specialist : standards
      expect(section(read(agent), "Review Workflow"), kind).toMatch(new RegExp(`(?:\\| |\\*\\*)${kind}(?: \\||\\*\\*)`))
    }
  })
})

const v3Only = /\b(?:unit_evidence|unit_plan|module_map|triage|packet(?:s|_assignments)?|producer_contexts|probe(?:s|_tasks|_planning)?|receipts?|brief_measurements|coverage_ledger|unit_results|raw_reports|current.pass.findings)\b|\bassigned (?:unit|q|task)s?\b/i
function commonInputFields(): string[] {
  return table(section(read(schema), "REVIEW_INPUT — R2 Children")).flatMap(([cell]) => cell === "REVIEW_INPUT-file" ? [] : cell.split(/[,;]/).map(field => field.trim()))
}

/** Oracle: the schema's closed transport fields, read
 * before mode-specific serialization and contamination probes. This models the authored
 * transport contract, not a production sanitizer. Missing fields or nested planning
 * annotations fail both modes.
 * Source quotations/prior findings remain evidence; only planning structure is excluded.
 * No fallback/mode disables isolation and these probes do not write review state. */
describe("plain-facing transport isolation", () => {
  test("truthful checkpoint aborts are explicit without a premature size failure", () => {
    const persistence = normalize(section(read(state), "Persist at R3"))
    expect(persistence).toContain("Content longer than 6,000 characters is normal and is split into ordered parts. Abort only after a rejection that repeats, never before the first append")
    expect(persistence).toMatch(/Abort\/status return target, appended_parts.*missing.*checkpoint_failed\.failed_op.*actual tool responses and the call trace.*none-attempted.*operation that failed and its exact diagnostic/)
    expect(persistence).toContain("Zero accepted parts alone does not erase a rejected append attempt")
    expect(normalize(section(read(r3), "Render and Persist"))).toMatch(/reference owns bounded corvus_review_persist staging, attempt identity, repairs, truthful abort diagnostics and failure disclosure/)
  })

  test.each(["pr", "local"] as const)("%s review input holds only common source fields", mode => {
    const fields = commonInputFields()
    expect(new Set(fields).size).toBe(fields.length)
    expect(fields).toEqual(Object.keys(REVIEW_INPUT_FIELDS))
    expect(fields.join(" ")).not.toMatch(v3Only)
    const common: Record<string, unknown> = Object.fromEntries(fields.map(key => [key, []]))
    Object.assign(common, { pr_number: mode === "pr" ? 42 : null, pr_url: mode === "pr" ? "https://github.com/example/project/pull/42" : null,
      schema: REVIEW_INPUT_SCHEMA, mode, repo: "project", evidence: { unavailable: "objects-unavailable" },
      description: mode === "pr" ? { source: "pr-body", text: "Preserve `result.value` source semantics" } : { source: "local" },
      ci_status: "none", flags: {}, file_notes: [{ path: "src/example.ts", origin_ranges: [], callers: [], test_files: [] }],
      prior_review: { findings: [], dispositions: [] }, delta: { available: false } })
    const decoded = JSON.parse(JSON.stringify(common, null, 2))
    expect(decoded).toEqual(common)
    expect(validateReviewInput(decoded)).toEqual({ ok: true })
    expect(JSON.stringify(decoded)).not.toMatch(v3Only)
    const parentPlan = { unit_plan: [["plain", "std", "standards", "correctness"], ["v3", "m001", "standards", "correctness"]] }
    // The entire advertised file is source-only; scheduling state is a separate head-scoped record.
    expect(JSON.stringify(parentPlan)).toMatch(v3Only)
    expect(decoded).not.toHaveProperty("unit_plan")
    for (const seed of ["unit_evidence", "module_map", "probe_tasks", "receipts", "unit_results"]) {
      const contaminated = structuredClone(decoded)
      contaminated.file_notes[0][seed] = [{ finding: "must not reach plain" }]
      expect(JSON.stringify(contaminated)).toMatch(v3Only)
    }
    const v3 = { unit_id: "m001", probe_tasks: [], assigned: [{ capture: "disk-capture", coordinates: ["src/example.ts#1"] }] }
    expect(JSON.stringify(v3)).toMatch(v3Only)
    expect(validateReviewInput({ ...common, ...v3 }).ok).toBe(false)
    expect(common).not.toHaveProperty("unit_evidence")
  })

  test("default entry points use shared R2 and dispatch templates contain no model override", () => {
    for (const path of ["agent/corvus-review.md", "agent/corvus-review-auto.md"]) {
      const body = parseFrontmatter(read(path)).body
      expect(body).toContain("corvus-review-extras")
      expect(body).toContain("corvus-review-r2")
    }
    for (const path of [standards, specialist]) expect(parseFrontmatter(read(path)).frontmatter).not.toHaveProperty("model")
    const dispatches = [r1, r2].flatMap(path => [...read(path).matchAll(/```(?:text|json|yaml)\n([^]*?)\n```/g)].map(match => match[1]))
    expect(dispatches.length).toBeGreaterThan(0)
    for (const brief of dispatches) expect(brief).not.toMatch(/\bmodel\s*[:=]|#(?:xhigh|high)\b/)
    for (const path of ["skill/corvus-review-r0/SKILL.md", "skill/corvus-review-r4/SKILL.md"]) {
      expect(read(path)).toContain("Verdict History")
      expect(read(path)).not.toMatch(/\bpriorReviews\s*:/)
    }
  })
})

// Baseline 96bbe3e: exactly these two immutable light lines contain the otherwise
// forbidden word. Match file + line number + complete bytes, and consume each once;
// neither another occurrence on the same line nor an added line is exempt.
const cutoffExemptions = [
  { path: "agent/pr-light-reviewer.md", line: 30, text: '1. Validate controls and inventory evidence. Require axis: standards | spec_security; apply enabled dimensions/exclusions within that brief. `standards` inspects architecture, correctness and conventions, without independent security hunting; `spec_security` inspects stated-intent/Spec coverage across eligible dimensions plus independent security even without a spec. Apply [R2 Axis and Child Mapping](../skill/corvus-review-r2/SKILL.md#axis-and-child-mapping) for attribution, including independent vulnerabilities as axis: standards, dimension: security; missing spec disables only Spec. Accept large_pr_threshold/large_pr_strategy only as labelled advice, never a cutoff, forced omission or no-post rule. Invalid controls produce an error with gaps, not invented scope. Done when target, axis brief, enabled dimensions/exclusions, advice and unavailable controls are explicit.' },
  { path: "skill/corvus-review-light/SKILL.md", line: 44, text: "PR op `config` with `{owner, name, ref: base_sha}`: defaults → valid base values → valid trusted invocation values → fixed light mode/sync and presentation caps. large_pr_threshold/large_pr_strategy are labelled advisory size settings for the detector only: never a cutoff, forced omission or no-post rule; full-pipeline semantics stay unchanged. Reuse resolved config within the same base; on a moved base reload and reapply this chain. Read [config](../corvus-review-extras/config.md) only for unresolved value-validation/provenance edge cases, not mere file presence. Preserve field/retrieval fallbacks and provenance; unavailable is not 404. LOCAL skips repository config, uses defaults/trusted values." },
] as const
const evaluationPatterns = [
  { name: "evaluation PR", pattern: /\b(?:eval(?:uation)?|benchmark|shadow[- ]audit)\b[^\n]{0,160}(?:\bPR\s*#?\s*\d+|\/pulls?\/\d+)|(?:\bPR\s*#?\s*\d+|\/pulls?\/\d+)[^\n]{0,160}\b(?:eval(?:uation)?|benchmark|shadow[- ]audit)\b/i, seed: "evaluation PR #123" },
  { name: "private fixture", pattern: /fake-factory-api/i, seed: "apps/frontend/test/fake-factory-api/**" },
  { name: "analysis harness", pattern: /\bnormalise_set\b|\banalysis[\\/]lib\.mjs\b/i, seed: "normalise_set analysis/lib.mjs" },
  { name: "review-input harness", pattern: /\breview-input\.(?:m?js|jsonl)\b|\breview-input(?:[-_.][\w-]+)+\.(?:m?js|jsonl?)\b/i, seed: "review-input-harness.json" },
  { name: "evaluation variants", pattern: /\b(?:module-map|module-tiered|module-v3-hybrid|module-v3|v3-hybrid|pr-critical-reviewer)\b/i, seed: "module-map module-tiered module-v3 module-v3-hybrid v3-hybrid pr-critical-reviewer" },
  { name: "evaluation threshold wording", pattern: /\bcutoff\b/i, seed: "cutoff" },
  { name: "evaluation PR numbers", pattern: /\b(?:#|PR\s*#?|pulls?\/)(?:625|627|634|644|512|519|540|819|821|966)\b/i, seed: "PR #625" },
  // A word boundary before '#' alone misses a bare reference at start/after whitespace.
  { name: "bare evaluation PR numbers", pattern: /(?:^|[^\w])#(?:625|627|634|644|512|519|540|819|821|966)\b/i, seed: "#625" },
]

/** Oracle: the shipped corpus and test-owned baseline exceptions are read before
 * scanning. Unavailable files or any unconsumed/changed exception fail closed; no
 * directory, mode or final flag disables the deny-list. Only the two exact baseline
 * occurrences are removed from the scan copy; source files are never mutated. */
describe("shipped evaluation deny-list", () => {
  test("contains no evaluation-only instructions outside two exact baseline light occurrences", () => {
    const shipped = corpus(), scan = { ...shipped }
    for (const exemption of cutoffExemptions) {
      const rows = scan[exemption.path].split("\n")
      expect(rows[exemption.line - 1]).toBe(exemption.text)
      expect(rows[exemption.line - 1].match(/\bcutoff\b/gi)).toHaveLength(1)
      rows[exemption.line - 1] = rows[exemption.line - 1].replace(/\bcutoff\b/, "baseline-advice")
      scan[exemption.path] = rows.join("\n")
    }
    for (const [path, text] of Object.entries(scan)) for (const { name, pattern } of evaluationPatterns) expect(text, `${path}: ${name}`).not.toMatch(pattern)
    for (const { pattern, seed } of evaluationPatterns) expect(seed).toMatch(pattern)
    for (const variant of ["module-map", "module-tiered", "module-v3", "module-v3-hybrid", "v3-hybrid", "pr-critical-reviewer"]) expect(variant).toMatch(evaluationPatterns[4].pattern)
    const prNumbers = evaluationPatterns.filter(({ name }) => name === "evaluation PR numbers" || name === "bare evaluation PR numbers")
    for (const number of [625, 627, 634, 644, 512, 519, 540, 819, 821, 966]) {
      for (const prefix of ["#", "see #", "PR", "PR #", "pull/", "pulls/"]) expect(prNumbers.some(({ pattern }) => pattern.test(`${prefix}${number}`))).toBe(true)
      for (const nearMiss of [String(number), `PR #${number}0`, `PR #${number}x`]) expect(prNumbers.some(({ pattern }) => pattern.test(nearMiss))).toBe(false)
    }
    expect(prNumbers.some(({ pattern }) => pattern.test("PR #123"))).toBe(false)
    for (const harness of ["review-input.mjs", "review-input.js", "review-input.jsonl", "review-input-plain.json"]) expect(harness).toMatch(evaluationPatterns[3].pattern)
    expect("review-input.json").not.toMatch(evaluationPatterns[3].pattern)
    expect("Review PR #123").not.toMatch(evaluationPatterns[0].pattern)
    for (const exemption of cutoffExemptions) {
      expect(scan[exemption.path] + "\ncutoff").toMatch(evaluationPatterns[5].pattern)
      expect(exemption.text + " cutoff").not.toBe(exemption.text)
    }
  })
})
