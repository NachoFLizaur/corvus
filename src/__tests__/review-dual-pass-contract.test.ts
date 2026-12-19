import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { posix, resolve } from "node:path"
import { parseFrontmatter } from "../parse-frontmatter"
import { root } from "../paths"
import { parseFindingId } from "../review-finding-id"
import { axes, dimensions, dualFinding, tupleKey } from "./fixtures/review-dual-pass"

type Corpus = Record<string, string>
const extras = "skill/corvus-review-extras/"
const shared = `${extras}dual-pass.md`, schema = `${extras}schemas.md`, state = `${extras}state.md`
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
  { name: "single initial batch", path: r2, heading: "Prepare the Dispatch", pattern: /launch the plain Standards\/Spec-security pair and every v3 unit in one initial concurrent batch, PR and LOCAL alike.*never wait for one pass's findings to plan the other/ },
  { name: "no dispatch model", path: r2, heading: "Axis and Child Mapping", pattern: /Dispatches set no model; both passes inherit the user's configured model for their identity/ },
  { name: "source-only allowlist", path: r2, heading: "Pass-Specific Evidence Views", pattern: /Create common source-only REVIEW_INPUT from the closed reference fields.*Strip decomposition annotations at every level/ },
  { name: "never persist mixed views", path: r2, heading: "Pass-Specific Evidence Views", pattern: /Persist only this common source view as review-input\.json, never overwrite it with a v3 view\. Plain receives only that file \(or the same source-only fallback\) and common controls\. The head-scoped unit-plan\.yaml is separate parent-only state: detectors never receive or read it/ },
  { name: "unit plan before batch", path: r2, heading: "Prepare the Dispatch", pattern: /Immediately before dispatch, write the parent-only \[unit_plan\]\([^)]*\) through corvus_review_persist with \{op: "write_meta", reviewRoot: review_root, name: "unit-plan\.yaml", headSha: code_head, meta: \{unit_plan: <complete tuple list>\}\}, including undispatched errors, then launch the plain Standards\/Spec-security pair and every v3 unit in one initial concurrent batch/ },
  { name: "v3-only sibling", path: r2, heading: "Pass-Specific Evidence Views", pattern: /Derive v3 views with unit_evidence listing Hunk Coordinates, preferring # and ranges; slices are encoded.*Keep unit\/triage\/context\/probe pointers beside assignments/ },
  { name: "identical trusted controls", path: r2, heading: "Pass-Specific Evidence Views", pattern: /Both passes receive identical trusted revision\/base, overall scope, dimensions, exclusions, evidence_mode, review_policy and prior-review controls/ },
  { name: "no detector result sharing", path: r2, heading: "Pass-Specific Evidence Views", pattern: /Neither view receives another detector's receipts\/findings/ },
  { name: "LOCAL isolation and retrieval", path: r2, heading: "Pass-Specific Evidence Views", pattern: /In LOCAL, fallback evidence uses R1's local provenance\/merge_base and read-only local retrieval, with no PR reads or fabricated PR description; apply view isolation identically/ },
  { name: "R1 separate snapshot", path: r1, heading: "Assemble and Recover", pattern: /Preserve one R1 snapshot with common source evidence separate from decomposition planning/ },
  { name: "LOCAL source provenance", path: r1, heading: "Context-Gatherer Brief", pattern: /LOCAL replaces PR retrieval.*no PR ops or GitHub fallback.*dirty evidence uses revision-fetch with worktree provenance/ },
  { name: "executable tiers", path: gatherer, heading: "File Triage", pattern: /Any executable implementation logic is production code-tier regardless of path.*Mixed implementation\/assertion\/data files default full/ },
  { name: "packet measurements", path: gatherer, heading: "Module Map", pattern: /Target 300–800 added\+deleted executable lines per code packet.*1,800 physical evidence lines and 100,000 UTF-8 bytes.*measured justified isolated-small\/indivisible-large exceptions/ },
  { name: "producer chain", path: gatherer, heading: "Module Map", pattern: /Read actual changed and unchanged input-value producer definitions.*producer → transformation → consuming decision → downstream consumer/ },
  { name: "resolved contracts and consumers", path: gatherer, heading: "Module Map", pattern: /version-pinned repository contracts\/consumer expectations.*resolver\/pin → selected version\/blob → exact obligation\/condition → producers\/implementation\/consumers\/tests.*Keep source quotations\/pointers separate from q\/unit\/probe assignments/ },
  { name: "Spec source obligations", path: specialist, heading: "Spec Analysis", pattern: /resolved repository-contract\/consumer requirement.*source\/version\/blob\/lines.*Conditional contract prose and consumer expectations can impose obligations beyond schema-optional fields/ },
  { name: "security follows executable content", path: specialist, heading: "File and Data-Flow Coverage", pattern: /Classify security surfaces by content\/use.*not directory labels.*executable implementation or documentation code examples applicable security inspection/ },
  { name: "independent security unit", path: r2, heading: "V3 Unit Routing", pattern: /security \| security-reviewer \| One independent Standards\/security unit.*security_baseline true, spec_dimensions \[\]/ },
  { name: "role-owned Fowler", path: standards, heading: "Fowler Baseline", pattern: /Apply to plain and full code-tier Standards work: Mysterious Name → clarify\/rename.*Refused Bequest → composition/ },
  { name: "brief points at Fowler", path: r2, heading: "Standards Brief", pattern: /Apply your role-owned Fowler baseline/ },
  { name: "plain independently derives tier", path: standards, heading: "Report Format", pattern: /for plain derive it independently using only.*content-classification rules.*not R1 assignments/ },
  { name: "Spec independently derives tier", path: specialist, heading: "Report Format", pattern: /plain derives it independently from the content rule, not R1 assignments/ },
  { name: "pass and unit namespaces", path: shared, heading: "Pass Provenance", pattern: /Plain kind is whole_diff with unit IDs std \(Standards\) and sec \(Spec\/security\); v3 kinds\/namespaces are module\/mNNN.*security\/security/ },
  { name: "ID identity", path: shared, heading: "Pass Provenance", pattern: /Use IDs <dimension-prefix>-<axis>-<pass_style>-<unit_id>-NNN.*prefixes arch\/logic\/conv\/sec.*collision-free sequences across attempts/ },
  { name: "body provenance", path: shared, heading: "Pass Provenance", pattern: /Each original body starts \[pass:<pass_style>\]\[unit:<kind>:<unit_id>\]; v3 additionally records \[tier:<tier>\]/ },
  { name: "provenance survives rendering", path: shared, heading: "Pass Provenance", pattern: /Structural pass_style\/tier and these labels survive local synthesis, relocation and merge audits; candidate presentation follows the \[POST_REQUEST mapping\]/ },
  { name: "full-only body projection", path: schema, heading: "POST_REQUEST and POST_RESULT — R5/Writer", pattern: /For full-review roots only, persistence mechanically strips line-start \[pass:plain\|v3\]\[unit:<kind>:<id>\] plus optional \[tier:<tier>\] and following horizontal separators from review and inline bodies before measure; fenced blocks and mid-line text stay literal\. Light bypasses this projection/ },
  { name: "single and staged mapping parity", path: schema, heading: "POST_REQUEST and POST_RESULT — R5/Writer", pattern: /Both single-call and staged production apply that same body projection; mapping validation and presentation recovery compare against the transformed synthesis, preserving all other decoded values and array order/ },
  { name: "preflight transformed projection", path: state, heading: "Freeze at R4", pattern: /validate the \[POST_REQUEST mapping\]\([^)]*\) against the current synthesis's mechanically transformed body projection and the unchanged staged\/measured candidate, not the labelled checkpoint strings\. Presentation recovery uses that same projection; identities, anchors and other fields stay exact, and light mapping stays unchanged/ },
  { name: "closed required Finding fields", path: r2, heading: "Detection and Report Contract", pattern: /Append this closed finding shape to each brief.*Every field is required, including origin/ },
  { name: "Standards trusted pass style", path: standards, heading: "Trust and Capability Boundary", pattern: /trusted pass_style: plain \| v3/ },
  { name: "Spec trusted pass style", path: specialist, heading: "Trust and Capability Boundary", pattern: /Validate trusted pass_style: plain \| v3/ },
  { name: "unit contribution records", path: shared, heading: "Unit Contributions", pattern: /Top-level unit_results stores one row per planned tuple.*pass_style, unit_id, axis, dimension.*only \{status, reason\}.*finding IDs stay in-session, not in these rows/ },
  { name: "candidate identities require completed units", path: shared, heading: "Unit Contributions", pattern: /Every presented ID must resolve to a completed planned unit with matching pass\/unit\/axis\/dimension; otherwise invalid-finding-provenance\. Repeated IDs yield duplicate-finding/ },
  { name: "undispatched unit errors", path: shared, heading: "Unit Contributions", pattern: /Undispatched control-gap or failed-separation tuples remain planned as error rows with the actual reason/ },
  { name: "unit plan completeness", path: shared, heading: "Unit Contributions", pattern: /Immediately before each batch, R2 writes unit_plan, an array of \[pass_style, unit_id, axis, dimension\] tuples, to <review_root>\/<code_head>\/unit-plan\.yaml via write_meta.*Include dispatched contributions and undispatched errors; recovery\/rerun units extend the complete list before dispatch\. This file is parent-only: detectors never receive or read it, and shared detector input remains byte-unchanged\. For the current head, the verdict requires a row for every planned tuple: a missing tuple yields missing-unit-contributions; an unplanned row or bad reference yields invalid-unit-contributions/ },
  { name: "single-call unit plan budget", path: shared, heading: "Unit Contributions", pattern: /Write the complete plan in a single write_meta call whose entire serialized arguments, including JSON escaping, are ≤6,000 characters\. If it does not fit, treat it as a failed plan write under the coverage-gap rule below and disclose the size limitation, preserving the full tuple list/ },
  { name: "recovery extends unit plan", path: r2, heading: "Progress-Based Recovery", pattern: /Before dispatching recovery or rerun units, rewrite unit-plan\.yaml with the extended complete tuple list through Prepare the Dispatch, preserving untouched tuples/ },
  { name: "plan failure reduces coverage", path: shared, heading: "Unit Contributions", pattern: /On a rejected plan write, correct the named tuple or field.*retry once with the complete plan\. Only if that corrected retry also fails, R2 or R3 adds a non-empty review_context\.coverage_gaps entry.*coverage is not full.*Preserve this gap even when the verdict falls back to a document without plan evidence/ },
  { name: "JSON unit key encoding", path: shared, heading: "Unit Contributions", pattern: /JSON\.stringify\(\[pass_style, unit_id, axis, dimension\]\)/ },
  { name: "unit failure settlement", path: r2, heading: "Assemble and Hand Off", pattern: /Reduce each axis\/dimension: any required unit error → error; else any completed → completed; else skipped/ },
  { name: "sibling retention in error aggregate", path: r2, heading: "Assemble and Hand Off", pattern: /Axis findings retain independently validated successful-unit arrays from detector reports in stable plain-then-v3 unit order, even when the aggregate status is error/ },
  { name: "status-only projection", path: r2, heading: "Assemble and Hand Off", pattern: /Emit pass_results as status-only \{status, reason, summary\} with no findings key.*R3 persists only unit_results status\/reason rows and small controls; candidate identities supply verdict findings/ },
  { name: "totals count siblings once", path: r2, heading: "Assemble and Hand Off", pattern: /Totals count validated axis findings once, including successful siblings inside errors, in-session only/ },
  { name: "scoped replacement", path: r2, heading: "Assemble and Hand Off", pattern: /Only in the original session.*Replace only each rerun unit's authorized tuple\/dimension, not the whole aggregate; retain untouched contributions\/IDs byte-for-byte.*After resume refuse scoped reruns/ },
  { name: "narrowed recovery", path: r2, heading: "Progress-Based Recovery", pattern: /recover only the affected unit with an explicit narrowed-scope overlay.*Retain already validated receipts\/findings outside that overlay/ },
  { name: "R3 consumes error aggregate siblings", path: r3, heading: "Validate and Partition", pattern: /Read validated successful-unit findings from every axis_results entry, including error aggregates whose siblings succeeded/ },
  { name: "merge identity", path: r3, heading: "Merge Across Passes Within Each Axis", pattern: /Merge the same normalized path, overlapping evidenced line ranges and equivalent defect and fix: matching trigger\/preconditions, violated obligation, observable failure and compatible correction/ },
  { name: "cross-dimension merging", path: r3, heading: "Merge Across Passes Within Each Axis", pattern: /Union both passes within each axis before configured filters, across dimensions as well as passes/ },
  { name: "producer consumer proof", path: r3, heading: "Merge Across Passes Within Each Axis", pattern: /Producer\/consumer copies on different paths merge only when one explicitly names the other's location, or both cite the same trigger and the same fix; require the same defect\/fix equivalence in either case/ },
  { name: "non-transitive merge", path: r3, heading: "Merge Across Passes Within Each Axis", pattern: /Compare each candidate directly to its retained representative, not a transitive cluster/ },
  { name: "singletons and ambiguous pairs", path: r3, heading: "Merge Across Passes Within Each Axis", pattern: /Similar titles, nearby lines or a shared root cause alone are insufficient; retain singletons and distinct defects, and retain ambiguous pairs linked by related_to/ },
  { name: "higher severity and ID aliases", path: r3, heading: "Merge Across Passes Within Each Axis", pattern: /Keep the higher-severity original as the full representative; ties keep the first in stable R2 source order.*Preserve all its fields unchanged except append to its body an Also at: path:line, … line listing merged locations as plain text, with no finding IDs.*Keep originals and removed-ID aliases\/reasons in the in-session/ },
  { name: "filters after merge", path: r3, heading: "Merge Across Passes Within Each Axis", pattern: /Recompute totals once per representative, then apply the existing filters below with unchanged authority/ },
  { name: "sharing after filters before budgets", path: r3, heading: "Share Across Axes", pattern: /After each axis's own filters and suppressions, before budgets, share a Standards\/Spec pair only under the same non-transitive defect\/location\/fix rule above, including cross-dimension and evidenced producer\/consumer pairs/ },
  { name: "cross-axis primary and context", path: r3, heading: "Share Across Axes", pattern: /Choose the higher-severity original as primary; ties choose Standards.*Also breaks \(Spec\): <requirement quote>.*Also breaks \(Standards\): <cited obligation quote>.*Render once under the primary axis using unchanged <label> \(<axis>\/<dimension>, <id>\) grammar, never light's standards\+spec label/ },
  { name: "primary-axis counts and shared headlines", path: r3, heading: "Share Across Axes", pattern: /Count each shared defect once in its primary axis's stats and actionable totals; the other axis's headline adds \(\+k shared\).*summary\.by_axis\.<axis>\.shared, outside stats.*after budgets.*grand total counts distinct defects and per-axis stats equal verdict per-axis counts/ },
  { name: "local aliases only", path: shared, heading: "Cross-Pass Merge Log", pattern: /Record merged\/shared aliases here only, never in posted bodies.*Neither log nor originals are persisted or recoverable on resume/ },
  { name: "aliases preserve suppression", path: r3, heading: "Merge Across Passes Within Each Axis", pattern: /Resolve earlier-feedback and suppression matches through merge-log aliases and original members' locations\/title\/body: an applicable suppression of any member suppresses its representative/ },
  { name: "presentation-only ADR-0010", path: r3, heading: "Validate and Partition", pattern: /Keep detection and in-session axis_results lossless and axis-separated.*Merge\/share only presented findings under \[ADR-0010\].*\[ADR-0011\].*candidate the presented record and REVIEW_DOCUMENT controls only/ },
  { name: "small control unit rows", path: shared, heading: "Coverage Ledger", pattern: /Persist actual coverage gaps and one status\/reason row per planned tuple/ },
  { name: "explicit checkpoint records", path: shared, heading: "Coverage Ledger", pattern: /Use explicit unit records without YAML anchors, aliases or << merge keys; the JSON_SCHEMA decoder does not expand merge keys/ },
  { name: "session-only raw ledger", path: shared, heading: "Coverage Ledger", pattern: /Coverage-ledger rows, raw reports, probe receipts and measurements stay in-session only, not in REVIEW_DOCUMENT/ },
  { name: "presented record not completeness proof", path: shared, heading: "Coverage Ledger", pattern: /a candidate's finding count alone never establishes coverage/ },
  { name: "wrapped control document", path: shared, heading: "Document Shape", pattern: /one section headed REVIEW_DOCUMENT with one fenced yaml body containing the small control wrapper.*Only synthesis_controls, review_context delta\/coverage_gaps, unit_results status\/reason, coverage_warning, action and verdict are needed; other keys are ignored/ },
  { name: "shape check not a posting prerequisite", path: shared, heading: "Document Shape", pattern: /Shape validation is best-effort bookkeeping under the Delivery Principle, not an additional freeze or posting prerequisite/ },
  { name: "single bounded staged section", path: r3, heading: "Render and Persist", pattern: /Use one section\/expected_sections 1; append index 0 with small wrapped controls/ },
  { name: "single head-verdict settlement repair", path: r3, heading: "Checkpoint Repair", pattern: /If finalize returns any warnings entry, run the single repair attempt before head compute.*missing-candidate, invalid-candidate, invalid-finding-provenance, missing-unit-contributions, invalid-unit-contributions, invalid-document, invalid-coverage.*Both triggers share exactly one attempt per run, PR and LOCAL alike/ },
  { name: "repair rebuilds explicit settlements", path: r3, heading: "Checkpoint Repair", pattern: /Check candidate commit_id\/identities against completed planned units and control unit_results against unit_plan.*never recreate merged-away\/filtered originals or invent completion/ },
  { name: "repair uses new document staging", path: r3, heading: "Checkpoint Repair", pattern: /Re-stage candidate and\/or controls as needed, candidate first.*new begin target document\/headSha code_head\/expected_sections 1 → append → finalize.*Consumed staging_id cannot be reused/ },
  { name: "repair verifies changed checkpoint", path: r3, heading: "Checkpoint Repair", pattern: /Confirm changed candidate OR document bytes from tool receipts, not read_document display\. Unchanged pair reuses the previous verdict/ },
  { name: "repair records second verdict", path: r3, heading: "Checkpoint Repair", pattern: /Otherwise compute once more only after confirmed changed candidate or document bytes\. Record result\/diagnostic and history provenance with write_meta, never copied counts/ },
  { name: "first verdict after failed repair", path: r3, heading: "Checkpoint Repair", pattern: /if no head compute has run, compute once over the pair even after a failed warning repair/ },
  { name: "checkpoint repair remains best effort", path: r3, heading: "Checkpoint Repair", pattern: /Continue delivery under the Delivery Principle; this repair is not a posting prerequisite/ },
  { name: "persist warnings share single repair", path: r3, heading: "Checkpoint Repair", pattern: /Document write_document\/finalize return advisory warnings from the verdict's document validator without the unit-plan and invocation-identity checks, including invalid-coverage; saving remains non-blocking and finalize returns sha256\. Verdict-only diagnostics use the repair triggers listed below/ },
  { name: "single head-verdict owner", path: state, heading: "Persist at R3", pattern: /R3 is the single head-verdict owner\. After candidate staging and control finalize.*compute once over the on-disk pair.*only changed candidate or document bytes permit one recompute.*Re-staged identical bytes reuse the result/ },
  { name: "verdict pointer after success", path: state, heading: "Persist at R3", pattern: /Only after successful compute, the verdict tool persists verdict\.yaml.*On failure omit verdict_file and record exact diagnostic\/unknown counts/ },
  { name: "R4 reuses head verdict", path: r4, heading: "Preflight", pattern: /Reuse R3's head-verdict result or diagnostic bound to BOTH head candidate and control-document bytes; recompute only if either changed.*An unchanged failed pair is not another attempt/ },
  { name: "unchanged verdict is not retry", path: `${extras}SKILL.md`, heading: "Delivery Principle", pattern: /Do not re-run the verdict over unchanged candidate AND control-document bytes; reuse the recorded result\. Such a re-run is never a progress-making retry/ },
  { name: "orchestrator exact shell forms", path: `${extras}SKILL.md`, heading: "Operating Rules", pattern: /Full-review orchestrator shell forms are exactly gh auth status, gh pr checkout <pr_number> --repo <owner>\/<repo> --detach, git rev-parse HEAD, date -u \+%Y-%m-%dT%H:%M:%SZ, and shasum -a 256 <review_root>\/post-request\.json, with validated substitutions only/ },
  { name: "line disputes use tools", path: r3, heading: "Render and Persist", pattern: /Settle line and anchor disputes through corvus_review_pr paths\/anchors evidence or a continuation of the owning detector, never through orchestrator shell/ },
  { name: "metadata before file inventory", path: r0, heading: "Fetch Immutable Metadata", pattern: /Call corvus_review_pr op files with \{owner, name, pr, paginate: true, include_corvus: true, names_only: true\} immediately after metadata validation for the unfiltered layout inventory; require complete_pagination/ },
  { name: "R4 exact writer rail", path: r4, heading: "Autonomous Route", pattern: /If the host does not expose the writer, record writer_capability_not_exposed in rails_applied, retain the observed inventory/ },
  { name: "R5 exact writer rail", path: r5, heading: "Dispatch One Artifact", pattern: /If the writer is absent from host inventory, record writer_capability_not_exposed in rails_applied/ },
  { name: "terminal named operation and diagnostic", path: r5, heading: "Complete Locally or Remotely", pattern: /For every failed or unavailable operation, emit the literal terminal template <Operation> failed: "<exact diagnostic>" or <Operation> failed: no diagnostic exists\. Operation names are History verdict, Head verdict, Checkpoint <op>, Unit plan write \(write_meta unit-plan\.yaml\), Metadata write \(write_meta <file>\), Lock release and State sync\. Replace <file> with the actual metadata file, defaulting to meta\.yaml \(for example, Metadata write \(write_meta meta\.yaml\)\)\. Head-verdict failures must use Head verdict/ },
  { name: "unavailable history terminal", path: r5, heading: "Complete Locally or Remotely", pattern: /Even when compute succeeds with history_source: unavailable, emit History verdict failed: "<history_diagnostic\.reason>"/ },
  { name: "history source", path: state, heading: "Verdict History", pattern: /history_source: fetched \| local \| unavailable.*history_diagnostic: \{reason, http_status\?, api_calls\}.*Always record them unchanged in write_meta metadata.*Render the history-source line in Review limits only when the source is not fetched \(local, unavailable or unknown\)/ },
  { name: "no history relay", path: state, heading: "Verdict History", pattern: /omit priorReviews from verdict calls: the tool fetches complete PR history itself and supplies empty LOCAL history/ },
  { name: "reference-only closed input", path: schema, heading: "REVIEW_INPUT — R2 Children", pattern: /reference-only input of small facts.*checker rejects patch, hunk_lines, keys with a hunks word.*inputs over 64 KB\. No hunk inventory\/lookup list, bodies or bulky context is persisted/ },
  { name: "explicit v3 retrieval references", path: r2, heading: "Pass-Specific Evidence Views", pattern: /unit_evidence listing Hunk Coordinates, preferring # and ranges; slices are encoded/ },
  ...[standards, specialist].map(path => ({ name: `${path} self-fetches pinned patches`, path, heading: "Trust and Capability Boundary", pattern: /Fetch patches yourself with corvus_review_pr files, paginate true, paths \(≤50 per call\), expected_head = brief code_head.*review-state commit at the raw tip is not a head move.*expected_base = brief base_sha when the tool accepts it.*Check metadata code_head\/base_sha before and after retrieval.*head-moved\/base-moved.*local fallback/ })),
  { name: "small control size", path: r3, heading: "Render and Persist", pattern: /small wrapped controls \(about 2–6 KB\).*candidate is the round's presented record/ },
  { name: "resume presentation only", path: state, heading: "Resume at R0", pattern: /Read <review_root>\/<code_head>\/candidate\.json alongside controls.*verify the stored candidate_sha256 binding.*Restore body\/comments from this head candidate, not root candidate\.json.*merged\/shared membership and filtered originals are unavailable/ },
  { name: "candidate before controls before verdict", path: r3, heading: "Render and Persist", pattern: /Stage candidate FIRST.*Then ALWAYS stage the small controls.*begin target document → append → finalize → warning repair → one head verdict compute/ },
  { name: "head candidate snapshot", path: state, heading: "Stage Candidate", pattern: /Both producers write root candidate\.json and a byte-identical <review_root>\/<commit_id>\/candidate\.json snapshot tool-side; re-staging overwrites that head copy\. Light is unaffected/ },
  { name: "required facts write", path: state, heading: "Series Knowledge", pattern: /At R3, after synthesis and before candidate staging.*both roots confirmed absent, required even with no new facts.*Failed, unsafe or omitted writes must be disclosed/ },
  { name: "coordinate neutrality and no lookup list", path: r2, heading: "Pass-Specific Evidence Views", pattern: /persist small facts, not a hunk inventory.*neutral diff coordinates preserve plain isolation.*without a lookup list to retype/ },
  { name: "self-describing hunk grammar", path: shared, heading: "Hunk Coordinates", pattern: /Use <path>#<n> for the 1-based order of @@ hunk headers in that file's patch.*corvus_review_pr files with paths\/expected_head = code_head.*Clean LOCAL uses git diff <merge_base> <code_head> -- <path>.*Keep default context and worktree provenance/ },
  { name: "changed-file coverage done-when", path: r2, heading: "Assemble and Hand Off", pattern: /Done when every changed file appears in at least one unit's evidence, or in a logged tier\/skip row with a reason, checked against changed_files.*uncovered\/unresolved work retains explicit errors, not invented completion/ },
  ...[standards, specialist].map(path => ({ name: `${path} resolves hunk coordinates`, path, heading: "Trust and Capability Boundary", pattern: /parse each ID at the final #, fetch its path pinned to expected_head, then select the n-th @@ hunk or inclusive ordinal range from that returned patch.*Out-of-range n, malformed IDs or invalid slices are brief errors reported to R2 for corrected recovery.*Plain still reads the whole eligible diff in path batches/ })),
  { name: "required control round binding", path: schema, heading: "REVIEW_DOCUMENT — R3", pattern: /required identity, code_head, head_sha, base_sha, series_round, coverage_complete.*series_round must equal the candidate marker's round; coverage_complete is an explicit boolean.*missing fields receive advisory warnings/ },
  { name: "R3 validates control fields", path: r3, heading: "Render and Persist", pattern: /Require synthesis_controls identity, code_head\/head_sha, base_sha, series_round, coverage_complete and candidate_sha256.*series_round equals marker round/ },
  { name: "candidate part text ceiling", path: state, heading: "Stage Candidate", pattern: /Keep each part's text at or below 5,000 characters, leaving room for JSON escaping and the call envelope; verify the complete serialized call stays ≤6,000 and split further/ },
  ...[standards, specialist].map(path => ({ name: `${path} merge-base fallback`, path, heading: "Trust and Capability Boundary", pattern: /manual fallback runs git merge-base <base_sha> <code_head>, then git diff --no-ext-diff --no-textconv <merge_base> <code_head> -- <path>, leaving rename detection defaults unchanged\. Hunk ordinals come from that same diff/ })),
  { name: "dirty LOCAL coordinate evidence", path: shared, heading: "Hunk Coordinates", pattern: /dirty LOCAL uses git diff <merge_base> -- <path> \(staged plus unstaged\), and untracked # paths are read directly from the worktree/ },
  { name: "scoped reruns require originals", path: `${extras}interactive.md`, heading: "Dimension-Scoped Rerun", pattern: /In the original session.*preserve unselected contributions from in-session originals\/merge membership.*After resume refuse a scoped rerun and require fresh full detection/ },
  { name: "bounded convergence reconciliation", path: r3, heading: "Reconcile Convergence", pattern: /After a successful head compute, compare its converged with candidate opening\/convergence wording and controls\.verdict.*re-stage the candidate once.*re-stage controls with the returned candidate_sha256 and matching verdict, and recompute once.*one-pass reconciliation is separate from the single Checkpoint Repair/ },
  { name: "candidate digest receipt binding", path: r3, heading: "Render and Persist", pattern: /Set candidate_sha256 directly from candidate write_candidate\/finalize sha256; after ANY candidate re-stage, re-stage controls with that digest before the next compute.*never reuse a stale pair/ },
  { name: "whole-scope token restrictions", path: shared, heading: "Hunk Coordinates", pattern: /#!all is the whole-scope token: every eligible changed file, bound to code_head\/base_sha.*Allow it only for plain whole-diff passes and the single security unit; use it by default for that security unit/ },
  { name: "candidate-only anchor relocation", path: r5, heading: "Anchor Relocation", pattern: /against retained candidate\/preview comment records only, including after resume.*never require a REVIEW_DOCUMENT anchor record.*preserving each entire comment body, identity and suggestion unchanged/ },
  { name: "base-side coordinate slice", path: shared, heading: "Hunk Coordinates", pattern: /<path>#<n>:-<start>-<end> selects an inclusive base-line slice within the n-th hunk, including deleted-only lines/ },
  { name: "legacy facts before empty state", path: state, heading: "Series Knowledge", pattern: /On not-found, check the resolver's read-only legacy_root with read_facts before initializing or writing empty state.*Copy it forward through the NEW root's write_facts, never mutate legacy state\. Empty is allowed only when both roots have none/ },
  { name: "candidate-backed upgrade boundary", path: state, heading: "Verdict History", pattern: /Once candidate-backed rounds exist, delta and convergence use those rounds; earlier 0\.11 rounds are ignored, not recurring missing-history evidence/ },
  { name: "missing plan is not full", path: shared, heading: "Unit Contributions", pattern: /verdict enforces that an absent unit plan makes the round not full, even if every supplied row claims completed/ },
  { name: "required delta availability", path: schema, heading: "REVIEW_DOCUMENT — R3", pattern: /review_context: \{delta: \{available: <required boolean>.*Required review_context\.delta has available:boolean, including false for full scope/ },
  { name: "unknown candidate origins", path: r5, heading: "Complete Locally or Remotely", pattern: /When the verdict reports origin counts as unavailable.*breakdowns and per-origin trends unavailable for candidate-derived rounds; never present zeros as facts or infer origins from prose/ },
]

/** Oracle: authored owner sections, read before in-memory omission/duplication probes.
 * Missing, duplicated or changed contracts fail in every mode; comments cannot satisfy
 * them and no rollout flag disables them. This is static contract evidence, not a
 * demonstration that a model follows the prompt. No test mutates the source corpus. */
describe("full review dual-pass contract", () => {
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
    for (const heading of ["Triage", "Decomposition Map", "Hunk Coordinates", "Named Invariant Probes", "Coverage Ledger", "Unit Contributions", "Pass Provenance", "Cross-Pass Merge Log", "Document Shape"]) {
      const definitions = Object.entries(shipped).filter(([, text]) => text.split("\n").includes(`## ${heading}`)).map(([path]) => path)
      expect(definitions, heading).toEqual([shared])
    }
    for (const path of [schema, `${extras}SKILL.md`, r1, r2, r3, gatherer, standards, specialist]) {
      const links = [...read(path).matchAll(/\]\(([^\s)]+\.md)(?:#([^\s)]+))?\)/g)]
        .filter(match => posix.normalize(posix.join(posix.dirname(path), match[1])) === shared)
      expect(links.length, `${path} consumes the shared owner`).toBeGreaterThan(0)
      for (const link of links) if (link[2]) {
        const headings = [...read(shared).matchAll(/^#{1,6} (.+)$/gm)].map(match => match[1].toLowerCase().replaceAll(" ", "-"))
        expect(headings).toContain(link[2])
      }
    }
    const fields = /contains (.+?)\. Empty inventories/.exec(section(read(shared), "Decomposition Map"))?.[1].match(/`([a-z_]+)`/g)?.map(value => value.slice(1, -1))
    expect(fields).toEqual(["chunks", "requirements", "boundaries", "units", "producer_contexts", "spec_sources", "probe_tasks", "gaps", "coverage_ledger", "raw_reports", "brief_measurements"])
    const records = table(section(read(shared), "Decomposition Map")).map(row => row[0])
    expect(records).toEqual(["Hunk", "Chunk", "Measurements", "Unit", "Requirement", "Boundary", "Producer Context", "Spec Source", "Probe Task", "Brief Measurement"])
    const probes = [...section(read(shared), "Named Invariant Probes").matchAll(/^- \*\*(.+?):\*\*/gm)].map(match => match[1])
    expect(probes).toEqual(["Contract completeness", "Temporal and causal order", "One-sided and absent inputs"])
  })

  test("R2 Finding fields and enums agree with the schema and both detectors", () => {
    const fields = section(read(schema), "Finding"), shape = block(section(read(r2), "Detection and Report Contract"), "text")
    const schemaFields = [...block(fields, "yaml").matchAll(/^([a-z_]+):/gm)].map(match => match[1]).sort()
    expect(fieldNames(shape)).toEqual(schemaFields)
    expect(schemaFields).toEqual(["id", "axis", "origin", "tier", "pass_style", "dimension", "pass", "label", "severity", "file", "line_start", "line_end", "title", "body", "suggestion", "confidence", "related_to", "suppressed"].sort())
    const enumValues = (text: string, name: string) => new RegExp(`^${name}: "([^"\n]+)"`, "m").exec(text)?.[1].split(/\s*\|\s*/)
    expect(enumValues(block(fields, "yaml"), "dimension")).toEqual([...dimensions])
    expect(enumValues(block(fields, "yaml"), "axis")).toEqual([...axes])
    expect(enumValues(block(fields, "yaml"), "pass_style")).toEqual(["plain", "v3"])
    const tiers = enumValues(block(fields, "yaml"), "tier")!
    expect(tiers).toEqual(["production", "tests", "fixtures", "contracts", "config", "docs", "generated_vendor_data"])
    expect(normalize(section(read(shared), "Triage"))).toContain(`Tier values are ${tiers.join(", ")}`)
    for (const path of [standards, specialist]) {
      const report = section(read(path), "Report Format")
      expect(normalize(report)).toMatch(/R2's shared finding fields.*pass.*dimension.*origin/)
      expect(report).toContain("#pass-provenance")
      const reportFields = [...report.matchAll(/^\s+(findings|summary|files_reviewed|evidence_status|missing_evidence|error):/gm)].map(match => match[1])
      for (const key of ["findings", "summary", "files_reviewed", "evidence_status", "missing_evidence", "error"]) expect(reportFields).toContain(key)
    }
    expect(normalize(section(read(r3), "Validate and Partition"))).toMatch(/causal tier\/pass_style against source content and unit reports without overwriting originals/)
  })

  test("control document is small and candidate is the round's presented record", () => {
    const doc = section(read(schema), "REVIEW_DOCUMENT — R3"), shape = block(doc, "yaml")
    expect([...shape.matchAll(/^  ([a-z_]+):/gm)].map(match => match[1])).toEqual([
      "synthesis_controls", "review_context", "unit_results", "coverage_warning", "action", "verdict",
    ])
    expect(shape).not.toMatch(/findings|summary|pass_results|axis_status|merge_log|edit_history|inline_comments|review_body/)
    expect(normalize(doc)).toContain("Other keys are ignored, not additional persistence obligations")
    expect(normalize(doc)).toContain("about 2–6 KB, usually one append")
    for (const diagnostic of ["missing-candidate", "invalid-candidate", "duplicate-finding"]) expect(doc).toContain(diagnostic)
    const ownership = normalize(section(read(shared), "Unit Contributions"))
    for (const rule of ["Every presented ID must resolve to a completed planned unit", "Merged-away, filtered, deduped and suppressed originals are not checked against units", "no edit-history exception supplies provenance"]) expect(ownership).toContain(rule)
    for (const diagnostic of ["missing-candidate", "invalid-candidate", "invalid-finding-provenance", "missing-unit-contributions", "invalid-unit-contributions", "invalid-document", "invalid-coverage"]) expect(section(read(r3), "Checkpoint Repair")).toContain(diagnostic)
    expect(section(read(r3), "Checkpoint Repair")).not.toMatch(/invalid-source-counts|invalid-ledger-disclosure/)
    expect(section(read(r2), "Evidence Envelope")).not.toMatch(/changed_files ≤ 5|patch ≤ 2,000/)
  })

  test("self-describing coordinates have one grammar and no persisted lookup field", () => {
    const coordinates = section(read(shared), "Hunk Coordinates")
    for (const form of ["<path>#<n>", "<path>#<a>-<b>", "<path>#*", "<path>#<n>:<startLine>-<endLine>", "<path>#<n>:-<start>-<end>", "#!all"]) expect(coordinates).toContain(`\`${form}\``)
    expect(coordinates).toContain("Split at the final `#`")
    expect(coordinates).toContain("must use the final `#*` form only")
    expect(coordinates).toContain("src/a#b.ts#*")
    expect(coordinates).toContain("never mix their numbering")
    expect(coordinates).toContain("out-of-range ordinals or invalid slices are brief errors")
    expect(section(read(gatherer), "1. Fetch Changed-Content Evidence")).toContain("Number hunks from exactly that per-file patch's @@ headers")
    expect(section(read(gatherer), "Module Map")).toContain("Emit `<path>#<n>` IDs")
    const shipped = { ...corpus(), "docs/CORVUS-REVIEW-SKILL-SET.md": read("docs/CORVUS-REVIEW-SKILL-SET.md"),
      "docs/decisions/0011-compact-full-review-checkpoint.md": read("docs/decisions/0011-compact-full-review-checkpoint.md") }
    for (const [path, text] of Object.entries(shipped)) expect(text, path).not.toContain("hunk_index")
    expect(commonInputFields()).not.toContain("hunk_index")
    expect(normalize(section(read(r2), "Pass-Specific Evidence Views"))).toContain("Reconcile against changed_files: #!all covers every eligible path")
  })

  test("R1 returned fields, Result slots, ledger and merge records agree at their consumers", () => {
    const contextFields = table(section(read(schema), "REVIEW_CONTEXT — R1")).flatMap(([cell]) => cell.split(/[,;]/).map(field => field.trim()))
    const returned = [...block(section(read(r1), "Context-Gatherer Brief"), "text").matchAll(/^([a-z_]+):/gm)].map(match => match[1])
    expect(returned).toEqual(["file_map", "git_history", "worktree_head_accuracy", "dependency_graph", "conventions", "test_coverage", "head_excerpts", "delta", "prior_review"])
    for (const field of returned) expect(contextFields).toContain(field)
    const results = normalize(section(read(schema), "REVIEW_FINDINGS — R2"))
    expect(results).toContain(`Define DimensionMap as exactly ${dimensions.join(", ")}, each with an axis Result`)
    expect(results).toContain("StatusMap has the same four keys, each {status, reason, summary} only, with no findings key")
    expect(results).toContain("pass_results: <StatusMap>")
    expect(results).toMatch(/status: "completed \| skipped \| error".*reason:.*findings: \[<Finding>\].*summary:/)
    const objectFields = (heading: string) => /\{([^}]+)\}/.exec(section(read(shared), heading))?.[1].split(",").map(field => field.trim())
    expect(objectFields("Coverage Ledger")).toEqual(["pass_style", "tier", "path", "hunk_ids", "slice_ranges", "q_ids", "boundary_ids", "semantic_delta_ids", "unit_id", "kind", "axis", "dimension", "report_id", "attempt", "executed", "self_assessed_complete", "parent_checked", "coverage_mode", "evidence", "exclusions", "gaps"])
    expect(objectFields("Unit Contributions")).toEqual(["status", "reason"])
    expect(objectFields("Cross-Pass Merge Log")).toEqual(["kind", "axes", "finding_ids", "retained_id", "disposition", "reason"])
    expect(normalize(section(read(shared), "Cross-Pass Merge Log"))).toContain("kind is same_axis | cross_axis")
    expect(normalize(section(read(r3), "Validate and Partition"))).toMatch(/each with architecture\/correctness\/conventions\/security Result records, and the exact four-key pass_results projection/)
    const names = Object.values(corpus()).map(normalize).join("\n")
    expect([...names.matchAll(/Mysterious Name → clarify\/rename/g)]).toHaveLength(1)
    expect(section(read(r2), "Standards Brief")).not.toContain("Mysterious Name")
  })

  test("all routed kinds and runtime IDs use the shared namespaces and JSON tuple keys", () => {
    const routed = table(section(read(r2), "V3 Unit Routing"))
    expect(routed.map(row => row[0])).toEqual(["module", "requirement", "contract_diff", "contract_consumers", "boundary", "test_area", "config_docs", "inventory", "security"])
    const provenance = normalize(section(read(shared), "Pass Provenance"))
    for (const pair of ["module/mNNN", "requirement/qNNN", "contract_diff/cNNN", "contract_consumers/kNNN", "boundary/bNNN", "test_area/tNNN", "config_docs/xNNN", "inventory/iNNN", "security/security"]) expect(provenance).toContain(pair)
    expect(provenance).toContain("NNN means three or more decimal digits in every numbered namespace")
    for (const [kind, target] of routed) expect(target).toBe(["requirement", "security"].includes(kind) ? "security-reviewer" : "pr-code-reviewer")
    for (const axis of axes) for (const dimension of dimensions) for (const pass of ["plain", "v3"] as const) {
      const finding = dualFinding(axis, pass, dimension)
      const unit = pass === "plain" ? axis === "spec" || dimension === "security" ? "sec" : "std" : dimension === "security" ? "security" : axis === "spec" ? "q001" : "m001"
      const key = tupleKey(pass, unit, axis, dimension)
      expect(key).toBe(JSON.stringify([pass, unit, axis, dimension]))
      expect(JSON.parse(key)).toEqual([pass, unit, axis, dimension])
      expect(finding.id).toContain(`-${axis}-${pass}-${unit}-`)
      expect(finding.body).toStartWith(`[pass:${pass}][unit:`)
      if (pass === "v3") expect(finding.body).toContain(`[tier:${finding.tier}]`)
    }
    expect(tupleKey("v3", "a,b", "spec", "correctness")).not.toBe(tupleKey("v3", "a", "spec", "correctness"))
  })

  /** Oracle: both authored ID templates and the shared namespace/prefix definitions,
   * read before constructing examples; production parseFindingId decides acceptance.
   * Template disagreement, rejected valid IDs, wrong parsed tags or accepted malformed
   * IDs fail unconditionally. Legacy omission of pass/unit is the only compatibility
   * branch here; no mode disables these checks and no source files are mutated. */
  test("prompt-derived plain, v3, security and legacy IDs agree with the runtime parser", () => {
    const provenance = section(read(shared), "Pass Provenance")
    const templates = [...provenance.matchAll(/Use IDs `([^`]+)`/g)]
    const dispatchTemplates = [...block(section(read(r2), "Detection and Report Contract"), "text").matchAll(/\bid: "([^"]+)"/g)]
    expect(templates).toHaveLength(1)
    expect(dispatchTemplates).toHaveLength(1)
    const grammar = templates[0][1]
    expect(grammar).toBe("<dimension-prefix>-<axis>-<pass_style>-<unit_id>-NNN")
    expect(dispatchTemplates[0][1]).toBe(grammar)
    const prefixes = /with prefixes ([a-z/]+)/.exec(provenance)?.[1].split("/") ?? []
    expect(prefixes).toEqual(["arch", "logic", "conv", "sec"])
    const plainUnits = /unit IDs `([^`]+)` \(Standards\) and `([^`]+)` \(Spec\/security\)/.exec(provenance)?.slice(1) ?? []
    expect(plainUnits).toEqual(["std", "sec"])
    const v3Units = [...provenance.matchAll(/\b[a-z_]+\/([a-z]NNN|security)\b/g)].map(match => match[1].replace("NNN", "001"))
    expect(v3Units).toEqual(["m001", "q001", "c001", "k001", "b001", "t001", "x001", "i001", "security"])
    const units = [...plainUnits.map(unit => ({ pass: "plain", unit })), ...v3Units.map(unit => ({ pass: "v3", unit }))]
    for (const [index, prefix] of prefixes.entries()) for (const axis of axes) for (const sequence of ["001", "1000"]) {
      const legacy = grammar.replace("-<pass_style>-<unit_id>", "").replace("<dimension-prefix>", prefix).replace("<axis>", axis).replace(/NNN$/, sequence)
      expect(parseFindingId(legacy), legacy).toEqual({ finding_id: legacy, axis, dimension: dimensions[index] })
      for (const { pass, unit } of units) {
        const id = grammar.replace("<dimension-prefix>", prefix).replace("<axis>", axis).replace("<pass_style>", pass).replace("<unit_id>", unit).replace(/NNN$/, sequence)
        expect(parseFindingId(id), id).toEqual({ finding_id: id, axis, dimension: dimensions[index] })
      }
    }
    for (const malformed of ["", "unknown-standards-001", "arch-other-001", "arch-standards-01", "arch-standards-001x",
      "arch-standards-plain-001", "arch-standards-plain--001", "arch-standards-PLAIN-plain-standards-001",
      "logic-spec-other-q001-001", "logic-spec-v3-Q001-001", "logic-spec-v3-q_001-001", "logic-spec-v3-q--001-001",
      "sec-standards-v3-security-01", "sec-standards-v3-security-001-extra", " sec-standards-v3-security-001", "sec-standards-v3-security-001 "]) {
      expect(parseFindingId(malformed), malformed).toBeUndefined()
    }
  })
})

const v3Only = /\b(?:unit_evidence|unit_plan|module_map|triage|packet(?:s|_assignments)?|producer_contexts|probe(?:s|_tasks|_planning)?|receipts?|brief_measurements|coverage_ledger|unit_results|raw_reports|current.pass.findings)\b|\bassigned (?:unit|q|task)s?\b/i
function commonInputFields(): string[] {
  return table(section(read(schema), "REVIEW_INPUT — R2 Children")).flatMap(([cell]) => cell === "REVIEW_INPUT-file" ? [] : cell.split(/[,;]/).map(field => field.trim()))
}

/** Oracle: the schema's closed transport fields and actual instruction templates, read
 * before mode-specific serialization and contamination probes. This models the authored
 * transport contract, not a production sanitizer (R2 is a model procedure). Missing fields,
 * v3 instructions in a plain brief, or nested planning annotations fail both modes.
 * Source quotations/prior findings remain evidence; only planning structure is excluded.
 * No fallback/mode disables isolation and these probes do not write review state. */
describe("plain-facing transport isolation", () => {
  test("plan retry and truthful checkpoint aborts are explicit without a premature size failure", () => {
    const plan = normalize(section(read(shared), "Unit Contributions")), recovery = normalize(section(read(r2), "Progress-Based Recovery"))
    expect(plan).toMatch(/correct the named tuple or field.*index, field, value and expected.*retry once.*Only if that corrected retry also fails.*coverage_gaps/)
    expect(plan).toContain("Unit-plan rows use unit IDs, not R1 record IDs")
    expect(recovery).toContain("correct the named tuple or field and retry once before recording a coverage gap with the retry diagnostic")
    expect(normalize(section(read(r2), "V3 Unit Routing"))).toContain("One unit per coherent cross-module provider/expectation/consumer boundary group or record, as needed")
    const persistence = normalize(section(read(state), "Persist at R3"))
    expect(persistence).toContain("content over the call bound is still split into ordered parts, never abandoned for size")
    expect(persistence).toContain("Abort only after a rejection that repeats, never before the first append")
    expect(persistence).toMatch(/Abort\/status return target, appended_parts.*missing.*checkpoint_failed\.failed_op.*actual tool responses and the call trace.*none-attempted.*operation that failed and its exact diagnostic/)
    expect(persistence).toContain("Zero accepted parts alone does not erase a rejected append attempt")
    expect(normalize(section(read(r3), "Render and Persist"))).toMatch(/abort\/status's target, appended_parts and missing.*checkpoint_failed\.failed_op.*none-attempted.*operation that failed with its diagnostic/)
  })

  test.each(["pr", "local"] as const)("%s uses only common source fields and source-only briefs", mode => {
    const fields = commonInputFields()
    expect(new Set(fields).size).toBe(fields.length)
    expect(fields).toEqual(["pr_number", "pr_url", "repo", "head_sha", "base_sha", "description", "changed_files", "ci_status", "ci_checks", "flags", "file_map", "conventions", "test_coverage", "linked_issues_detail", "verified_facts", "open_questions", "prior_review", "delta", "custom_rules", "dependency_advisories", "elevated_security_paths"])
    expect(fields.join(" ")).not.toMatch(v3Only)
    const common: Record<string, unknown> = Object.fromEntries(fields.map(key => [key, null]))
    Object.assign(common, { pr_number: mode === "pr" ? 42 : null, pr_url: mode === "pr" ? "https://github.com/example/project/pull/42" : null,
      repo: "project", head_sha: "a".repeat(40), description: mode === "pr" ? "Preserve source semantics" : null,
      base_sha: "b".repeat(40), changed_files: [{ path: "src/example.ts", status: "modified", additions: 1, deletions: 1, has_patch: true }],
      file_map: { "src/example.ts": { origin_ranges: [], postable_line_ranges: [] } },
      prior_review: { summary: "none", finding_ids: [], dispositions: [] }, delta: { available: false } })
    const decoded = JSON.parse(JSON.stringify(common, null, 2))
    expect(decoded).toEqual(common)
    expect(JSON.stringify(decoded)).not.toMatch(v3Only)
    const forbiddenKey = /^(?:patch|hunk_lines)$|(?:^|_)hunks(?:_|$)/
    for (const key of ["patch", "hunk_lines", "hunks", "diff_hunks", "hunks_count"]) expect(key).toMatch(forbiddenKey)
    expect("has_patch").not.toMatch(forbiddenKey)
    const parentPlan = { unit_plan: [["plain", "std", "standards", "correctness"], ["v3", "m001", "standards", "correctness"]] }
    // The entire advertised file is source-only; scheduling state is a separate head-scoped record.
    expect(JSON.stringify(parentPlan)).toMatch(v3Only)
    expect(decoded).not.toHaveProperty("unit_plan")
    expect(normalize(section(read(schema), "REVIEW_INPUT — R2 Children"))).toContain("never a detector-input field")
    expect(normalize(section(read(r2), "Pass-Specific Evidence Views"))).toContain("detectors never receive or read it")
    for (const heading of ["Standards Brief", "Spec and Security Brief"]) {
      const brief = normalize(block(section(read(r2), heading), "text"))
      expect(brief, `${mode}: ${heading}`).not.toMatch(v3Only)
      for (const seed of ["unit_evidence", "packet assignments", "probe planning", "receipts", "assigned unit", "assigned q units"]) expect(`${brief} ${seed}`).toMatch(v3Only)
    }
    for (const seed of ["unit_evidence", "module_map", "probe_tasks", "receipts", "unit_results"]) {
      const contaminated = structuredClone(decoded)
      contaminated.file_map["src/example.ts"][seed] = [{ finding: "must not reach plain" }]
      expect(JSON.stringify(contaminated)).toMatch(v3Only)
    }
    const v3 = { ...common, unit_evidence: ["src/example.ts#*"] }
    expect(JSON.stringify(v3)).toMatch(v3Only)
    expect(v3.unit_evidence[0].slice(0, v3.unit_evidence[0].lastIndexOf("#"))).toBe(decoded.changed_files[0].path)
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
  { path: "agent/pr-light-reviewer.md", line: 28, text: '1. Validate controls and inventory evidence. Require axis: standards | spec_security; apply enabled dimensions/exclusions within that brief. `standards` inspects architecture, correctness and conventions, without independent security hunting; `spec_security` inspects stated-intent/Spec coverage across eligible dimensions plus independent security even without a spec. Apply [R2 Axis and Child Mapping](../skill/corvus-review-r2/SKILL.md#axis-and-child-mapping) for attribution, including independent vulnerabilities as axis: standards, dimension: security; missing spec disables only Spec. Accept large_pr_threshold/large_pr_strategy only as labelled advice, never a cutoff, forced omission or no-post rule. Invalid controls produce an error with gaps, not invented scope. Done when target, axis brief, enabled dimensions/exclusions, advice and unavailable controls are explicit.' },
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
