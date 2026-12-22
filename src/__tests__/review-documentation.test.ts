import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

const ROOT = resolve(import.meta.dir, "../..")
const read = (path: string) => readFileSync(resolve(ROOT, path), "utf8")
const releaseEntry = (version: string) => read("CHANGELOG.md").split(`\n## ${version} — `)[1]?.split(/\n## /)[0]?.split("\n").slice(1).join("\n") ?? ""
const normalize = (text: string) => text.replace(/<!--[^]*?-->/g, "").replace(/[`*]/g, "").replace(/\s+/g, " ").trim()
const reference = read("docs/CORVUS-REVIEW-SKILL-SET.md")
const detection = reference.split("## Default Dual-Pass Detection\n")[1]?.split("## Intake and LOCAL Mode\n")[0] ?? ""
const history = reference.split("### Verdict History Source\n")[1]?.split("### Configuration and Resume Owners\n")[0] ?? ""
const r2 = "skill/corvus-review-r2/SKILL.md", r3 = "skill/corvus-review-r3/SKILL.md"

/** Oracle: the public reference and owning prompt files, read before comparison.
 * Missing or contradictory claims fail this static documentation check; it does
 * not prove model execution. No mode disables these checks or mutates the corpus. */
describe("full-review documentation matches prompt contracts", () => {
  test("full-review prompts carry no checkout, object-shell or copied-hunk recipes", () => {
    const extras = ["SKILL.md", "config.md", "state.md", "schemas.md", "dual-pass.md"].map(name => `skill/corvus-review-extras/${name}`)
    const skills = [0, 1, 2, 3, 4, 5].map(phase => `skill/corvus-review-r${phase}/SKILL.md`)
    const agents = ["corvus-review", "corvus-review-auto", "pr-context-gatherer", "pr-code-reviewer", "security-reviewer"].map(name => `agent/${name}.md`)
    const forbidden = /pr checkout|git (?:show|log|blame|diff|merge-base|ls-files|fetch)|gh api|evidence_mode|head[_-]accurate|worktree_head_accuracy|head_excerpts|description_chunks|hunk_lines|diff_hunks|\brg (?!-{2}no-config)/
    for (const path of [...extras, ...skills, ...agents]) expect(read(path), path).not.toMatch(forbidden)
  })

  test("0.11.2 records the numbered-unit, diagnostics, staging and durable-worktree patch", () => {
    expect(read("CHANGELOG.md").match(/^## (.+)$/m)?.[1]).toMatch(/^0\.12\.0 — /)
    expect(JSON.parse(read("package.json")).version).toBe("0.12.0")
    const entry = releaseEntry("0.11.2")
    expect(entry).toContain("### Fixed")
    for (const phrase of ["`bNNN`", "`xNNN`", "`iNNN`", "`invalid-field`", "retries once", "`none-attempted`", "main working tree", "LOCAL evidence", "light keeps its located-repo storage"]) expect(entry).toContain(phrase)
    const rows = normalize(read("skill/corvus-review-extras/dual-pass.md"))
    expect(rows).toContain("Unit-plan rows use unit IDs, not R1 record IDs")
    expect(rows).toContain("Boundary records may share one unit, or each get their own numbered bNNN unit")
    expect(normalize(read("skill/corvus-review-extras/state.md"))).toContain("Full-review relative state paths resolve against returned state_directory")
    expect(normalize(read("skill/corvus-review-r0/SKILL.md"))).toContain("never redirect pull/push to the main checkout")
  })

  test.each([
    {
      name: "one default batch and plain isolation",
      document: /plain Standards\/Spec-security pair and all v3 units in one initial concurrent batch.*isolated from v3 packet assignments, module\/probe planning, receipts and findings/,
      owner: r2,
      contract: /plain Standards\/Spec-security pair and every v3 unit in one initial concurrent batch, PR and LOCAL alike.*Plain receives only that file \(or disclosed unavailable input\) and common controls\. The head-scoped unit-plan\.yaml is separate parent-only state: detectors never receive or read it/,
    },
    {
      name: "cross-dimension merge, origins and singleton preservation",
      document: /merges equivalent defects across passes and dimensions within each axis: same normalized path, overlapping evidenced lines.*higher-severity original \(ties: R2 order\).*Also at: path:line, ….*Singletons, ambiguous pairs and distinct defects survive.*Configured filters\/suppressions retain their authority before.*cross-axis sharing/,
      owner: r3,
      contract: /same normalized path, overlapping evidenced line ranges and equivalent defect and fix.*retain singletons and distinct defects, and retain ambiguous pairs linked by related_to.*Keep the higher-severity original.*Record all pass\/unit\/report origins.*apply the existing filters below with unchanged authority/,
    },
    {
      name: "partial failure preserves validated sibling findings",
      document: /preserves validated sibling findings when a required unit fails, while marking coverage incomplete/,
      owner: r2,
      contract: /any required unit error → error.*Axis findings retain independently validated successful-unit arrays from detector reports.*even when the aggregate status is error/,
    },
    {
      name: "one configured model per reused identity",
      document: /Both passes reuse pr-code-reviewer and security-reviewer, with no dispatch-time model override or package model default.*both plain and v3 work.*also changes independent security analysis/,
      owner: r2,
      contract: /Reuse these protected identities for both pass styles.*Dispatches set no model; both passes inherit the user's configured model for their identity/,
    },
  ])("$name", ({ document, owner, contract }) => {
    expect(normalize(detection)).toMatch(document)
    expect(normalize(read(owner))).toMatch(contract)
  })

  test("public presentation notes distinguish posted prefixes, local provenance and short plain IDs", () => {
    const readmeDetection = read("README.md").split("### Full Review Detection\n")[1]?.split("### When to Use\n")[0] ?? ""
    const unreleased = releaseEntry("0.11.0")
    for (const prose of [readmeDetection, detection, unreleased].map(normalize)) {
      expect(prose).toContain("Full-review GitHub comments omit the internal [pass:…][unit:…][tier:…] provenance prefixes")
      expect(prose).toContain("Plain-pass finding IDs use the short std (Standards) and sec (Spec/security) unit tokens, for example logic-standards-plain-std-001")
    }
    for (const prose of [readmeDetection, detection].map(normalize)) {
      expect(prose).toContain("while the in-session REVIEW_DOCUMENT keeps them")
      expect(prose).toContain("Saved rounds contain the projected presentation, not raw detector findings")
    }
    expect(normalize(unreleased)).toContain("while the local REVIEW_DOCUMENT and checkpoints keep them")
    // Link the summaries to their owners without asserting model execution.
    const mapping = normalize(read("skill/corvus-review-extras/schemas.md"))
    expect(mapping).toContain("For full-review roots only, persistence mechanically strips line-start")
    expect(mapping).toContain("fenced blocks and mid-line text stay literal. Light bypasses this projection")
    const provenance = normalize(read("skill/corvus-review-extras/dual-pass.md"))
    expect(provenance).toContain("unit IDs std (Standards) and sec (Spec/security)")
    expect(provenance).toContain("these labels survive local synthesis, relocation and merge audits")
  })

  test("candidate warnings trigger bounded repair before sealing", () => {
    const unreleased = normalize(releaseEntry("0.11.0"))
    expect(unreleased).toContain("Document write_document/finalize return advisory warnings from the verdict's document validator without unit-plan or invocation-identity checks, including invalid-coverage; warnings never block saving, and finalize returns sha256")
    const owner = normalize(read("skill/corvus-review-extras/state.md"))
    expect(owner).toContain("Candidate write/finalize warnings duplicate-finding or unbalanced-markdown trigger one repair/restage before sealing")
    expect(owner).toContain("allow one corrective action per trigger")
    expect(owner).toContain("the same sealing rejection consumes that trigger's allowance rather than starting another loop")
    expect(owner).toContain("one marker re-render, restage the candidate, and compute again with the same pending attempt")
    expect(owner).toContain("For presentation_agreement.ok === false, make one corrective revision")
    expect(owner).toContain("without blocking delivery or claiming unavailable tool counts/convergence")
    expect(normalize(read(r3))).toContain("[Save Repair](../corvus-review-extras/state.md#save-repair)")
  })

  test("public saved controls preserve the in-session ID rows and pre-dispatch plan distinction", () => {
    const readme = normalize(read("README.md")), docs = normalize(reference)
    const change = normalize(releaseEntry("0.11.0"))
    for (const text of [readme, docs, change]) {
      expect(text).toMatch(/(?:In-session unit rows|Unit rows|Checkpoint unit rows) reference (?:axis )?finding IDs.*rather than duplicating Finding objects/)
      expect(text).toContain("unit_plan")
      expect(text).toMatch(/before dispatch|before dispatching|before dispatch,|before dispatch\./)
      expect(text).toMatch(/dropped (?:zero-finding or failed )?units|dropped tuples/)
    }
    const owner = normalize(read("skill/corvus-review-extras/dual-pass.md"))
    expect(owner).toContain("{status, reason, summary, report_id, attempt, supersedes, finding_ids} and no findings key")
    expect(owner).toContain("non-completed rows have finding_ids: []")
    expect(owner).toContain("every pass_style axis Finding is referenced by exactly one completed row")
    expect(owner).toContain("Sealing binds the plan and derives controls: unit-not-completed:<tuple>, unplanned-unit:<tuple> or unmapped-finding:<id> reduces coverage rather than dropping valid findings")
    const decision = normalize(read("docs/decisions/0008-full-review-dual-pass-detection.md").split("## Decision\n")[1]?.split("## Consequences\n")[0] ?? "")
    expect(decision).toContain("In-session unit rows reference finding IDs in the source axis maps rather than duplicating Finding objects, and the four-slot projection is status-only")
    expect(decision).toContain("ADR-0013")
    expect(decision).toContain("raw source findings are not persisted")
    expect(decision).toContain("write_meta to <review_root>/<code_head>/unit-plan.yaml immediately before dispatch")
    expect(decision).toContain("detectors never receive or read this parent-only file")
    expect(decision).toContain("because a pre-result inventory catches dropped units that self-consistency alone cannot")
  })

  test("head-scoped plans preserve detector input and record errors and storage gaps", () => {
    for (const prose of [reference, read("README.md"), releaseEntry("0.11.0")].map(normalize)) {
      expect(prose).toContain("<review_root>/<code_head>/unit-plan.yaml")
      expect(prose).toContain("review_context.coverage_gaps")
      expect(prose).toContain("undispatched")
    }
    const input = normalize(read("skill/corvus-review-extras/schemas.md").split("## REVIEW_INPUT — R2 Children\n")[1]?.split("## REVIEW_FINDINGS — R2\n")[0] ?? "")
    expect(input).not.toContain("unit_plan")
    const rows = normalize(read("skill/corvus-review-extras/dual-pass.md"))
    expect(rows).toContain("Undispatched control-gap or failed-separation tuples remain planned, with status: error, attempt: 0, report_id: null, supersedes: null, finding_ids: []")
    expect(rows).toContain("Only if that corrected retry also fails, R2 or R3 adds a non-empty review_context.coverage_gaps entry")
    expect(rows).toContain("coverage is not full")
  })

  test("sealing ownership, delivery records and literal terminal disclosure agree", () => {
    const state = normalize(read("skill/corvus-review-extras/state.md"))
    expect(state).toContain("R3 owns sealing")
    expect(state).toContain('intent: "fresh", runId, ...<invocation identity>, config: <effective config>, evidence, scope, delta_base?, sampled, reduced_scope, aliases, aliases_omitted, incomplete_units, incomplete_units_omitted, coverage_gaps, ledger_limitation')
    expect(state).toContain("attempt_id is optional on fresh compute")
    expect(state).toContain("A complete: false round is backed, forces the next review to full scope")
    expect(state).toContain("Full requires full scope and no not-full reason")
    expect(state).toContain("A complete delta may chain from the previous backed complete round after the last gap")
    expect(state).toContain("never describe a failed save as saved")
    const r4 = normalize(read("skill/corvus-review-r4/SKILL.md")), r5 = normalize(read("skill/corvus-review-r5/SKILL.md"))
    expect(r4).toContain("Reuse R3's sealing result or diagnostic for the current candidate")
    expect(r4).toMatch(/unsealed \(candidate-digest-mismatch\) follows the \[edit\/save policy\].*classification and one-save limit, then freeze again after any candidate change/)
    expect(r4).toContain("unknown or still-unsealed discloses sealed_reason verbatim in Review limits and continues")
    expect(r4).toContain("every revision: fresh freeze, fresh preview, fresh authorization")
    for (const text of [normalize(reference), normalize(read("README.md"))]) {
      expect(text).toContain("R4 reuses")
      expect(text).toContain("only after successful compute")
    }
    for (const text of [r5, normalize(reference)]) {
      expect(text).toContain('<Operation> failed: "<exact diagnostic>"')
      expect(text).toContain("<Operation> failed: no diagnostic exists")
    }
    expect(r5).toContain("Sealing-compute failures must use Head verdict")
    expect(r5).toContain("Unit plan write (write_meta unit-plan.yaml)")
    expect(r5).toContain("Delivery record write (write_delivery)")
    expect(r5).toContain("this run's owned lock before workspace release")
    expect(r5).toContain("If no round was saved, there is no delivery record: disclose it, never write a substitute")
    expect(r5).toContain("never copy counts or state_commit into delivery")
    expect(r5).not.toMatch(/REVIEW_DOCUMENT\.md|\b(?:meta|verdict)\.yaml\b|\b(?:read_document|write_document)\b/)
    expect(r5).toContain('Even when compute succeeds with history_source: unavailable, emit History verdict failed: "<history_diagnostic.reason>"')
  })

  test("history source and disclosure match their prompt owner", () => {
    const prose = normalize(history)
    expect(prose).toContain("corvus_review_verdict fetches complete PR review history itself")
    expect(prose).toContain("never substitutes for a failed fetch")
    expect(prose).toContain("history_source: fetched | local | unavailable")
    expect(prose).toContain("history_diagnostic")
    expect(prose).toContain("LOCAL supplies empty history without PR reads")
    expect(prose).toContain("Unavailable history refuses delta and selects a fresh full review unless trusted invocation input supplies force_delta (the tool argument is forceDelta)")
    const owner = normalize(read("skill/corvus-review-extras/state.md"))
    expect(owner).toContain("omit priorReviews from verdict calls: the tool fetches complete PR history itself and supplies empty LOCAL history")
    expect(owner).toContain("history_source: fetched | local | unavailable")
    expect(owner).toMatch(/Retain them unchanged in-session for disclosures; the tool derives controls provenance from its own history/)
    expect(owner).toContain("Render the history-source line in Review limits only when the source is not fetched (local, unavailable or unknown)")
    for (const publicDoc of [prose, normalize(read("README.md"))]) {
      expect(publicDoc).toContain("always records the source and")
      expect(publicDoc).toContain("in saved controls/verdict; the delivery record holds only the history source and authenticated author. Review limits shows the history-source line only when the source is not fetched, including unavailable or unknown history, and retains earlier fetch diagnostics")
    }
    expect(prose).toContain("shared history rule also affects light review's history-only round computation")
    expect(prose).toContain("light's detection prompts are unchanged")
  })

  test.each(["fetched", "local", "unavailable", "unknown"])("history-source presentation contract covers %s without losing provenance", source => {
    const owner = normalize(read("skill/corvus-review-extras/state.md"))
    // These are prompt-contract pins, not a claim that a model renderer was executed.
    expect(owner).toContain("Retain them unchanged in-session for disclosures; the tool derives controls provenance from its own history")
    expect(owner).toContain("Render the history-source line in Review limits only when the source is not fetched (local, unavailable or unknown)")
    if (source === "unknown") expect(owner).toContain("records an unknown source and the exact tool diagnostic")
    expect(owner).toContain("retain phase-labelled earlier fetch diagnostics even if a later compute succeeds")
  })

  test("recorded pin changes name the contract tests without changing publication rails", () => {
    expect(detection).toContain("`src/__tests__/review-dual-pass-contract.test.ts`")
    const pins = read("src/__tests__/review-dual-pass-contract.test.ts")
    for (const name of ["single initial batch", "LOCAL isolation and retrieval", "body provenance", "merge identity", "unit failure settlement", "history source"]) {
      expect(pins).toContain(`name: "${name}"`)
      expect(detection).toContain(`\`${name}\``)
    }
    for (const name of ["pass and unit namespaces", "provenance survives rendering", "full-only body projection", "single and staged mapping parity", "preflight transformed projection"]) {
      expect(pins).toContain(`name: "${name}"`)
      expect(detection).toContain(`\`${name}\``)
    }
    const savedPinNames: Record<string, string> = {
      "explicit checkpoint records": "compact saved unit controls",
      "single bounded staged section": "candidate first for both modes",
      "single head-verdict settlement repair": "bounded save corrections",
      "checkpoint repair remains best effort": "save failure remains best effort",
      "persist warnings share single repair": "candidate warnings share repair allowance",
      "repair rebuilds explicit settlements": "revision inherits analysis",
      "repair uses new document staging": "controls follow candidate staging",
      "repair verifies changed checkpoint": "marker round corrective handshake",
      "repair records second verdict": "opening correction is one revision",
      "single head-verdict owner": "single sealing owner",
      "verdict pointer after success": "generation receipt after success",
      "first verdict after failed repair": "retries recover the same attempt",
      "R4 reuses head verdict": "R4 reuses sealed result",
    }
    for (const name of [
      "non-condensable unit contributions", "explicit checkpoint records", "closed ledger external storage",
      "ledger condensation disclosure", "wrapped flat document", "shape check not a posting prerequisite",
      "single bounded staged section", "single head-verdict settlement repair", "checkpoint repair remains best effort",
      "metadata before file inventory", "R4 exact writer rail", "R5 exact writer rail",
      "terminal named operation and diagnostic", "persist warnings share single repair", "repair rebuilds explicit settlements", "repair uses new document staging", "repair verifies changed checkpoint", "repair records second verdict",
      "unit plan before batch", "single-call unit plan budget", "unit contribution records", "unit references resolve once", "unit plan completeness", "status-only projection",
      "single head-verdict owner", "verdict pointer after success", "R4 reuses head verdict", "unchanged verdict is not retry", "orchestrator exact shell forms", "line disputes use tools",
      "undispatched unit errors", "recovery extends unit plan", "plan failure reduces coverage", "first verdict after failed repair", "unavailable history terminal",
    ]) {
      expect(pins).toContain(`name: "${savedPinNames[name] ?? name}"`)
      expect(detection).toContain(`\`${savedPinNames[name] ?? name}\``)
    }
    for (const name of ["validates the corpus at its rollout flags; CORVUS_PROMPT_FINAL=1 requires convergence", "large-diff recovery keeps evidence, progress-based relocation and bounded persistence payloads"]) {
      expect(read("src/__tests__/prompt-structure.test.ts")).toContain(`test("${name}"`)
      expect(detection).toContain(`\`${name}\``)
    }
    expect(normalize(detection)).toContain("one final review and one publication flow")
    expect(normalize(detection)).toContain("Freeze → preview → authorization, artifact/head verification and best-effort bookkeeping remain unchanged")
    expect(normalize(detection)).toContain("Light behavior pins are unchanged; only its full-review-separation qualification now points to ADR-0010")
  })

  test("the estimate and workload levers trace to their owning contracts", () => {
    const routing = read(r2).split("## V3 Unit Routing\n")[1]?.split("## Evidence Envelope\n")[0] ?? ""
    const kinds = routing.split("\n").filter(line => /^\| [a-z_]+ \|/.test(line)).map(line => line.split("|")[1].trim())
    expect(kinds).toEqual(["module", "requirement", "contract_diff", "contract_consumers", "boundary", "test_area", "config_docs", "inventory", "security"])
    expect(normalize(routing)).toContain("At most three q IDs per group")
    expect(normalize(read("agent/pr-context-gatherer.md"))).toContain("Target 300–800 added+deleted executable lines per code packet")
    const config = normalize(read("skill/corvus-review-extras/config.md"))
    expect(config).toContain("passes toggles dimensions, not axis names or agent identities")
    expect(config).toContain("skip_passes (list of dimension names)")
    expect(normalize(read(r2))).toContain("apply path_rules.skip_passes per dimension")
    expect(detection).toContain("../README.md#cost-and-finding-volume")
    expect(detection).toContain("no v3 opt-out")
  })

  test("the maintainer on-ramp links ADR-0008 and defines the decomposition vocabulary", () => {
    const shared = read("skill/corvus-review-extras/dual-pass.md")
    const orientation = shared.split("## Glossary\n")[0].split("\n").find(line => line.startsWith("Full review")) ?? ""
    expect(orientation.split(/\.\s+(?=[A-Z\[])/)).toHaveLength(4)
    expect(orientation).toContain("building or auditing decomposition, coverage and provenance records")
    expect(orientation).toContain("../../docs/decisions/0008-full-review-dual-pass-detection.md")
    const glossary = shared.split("## Glossary\n")[1]?.split("## Triage\n")[0] ?? ""
    for (const term of ["q/b IDs", "Slice", "Delivery", "Semantic delta"]) expect(glossary).toContain(`**${term}:**`)
    const readmeDetection = read("README.md").split("### Full Review Detection\n")[1]?.split("### When to Use\n")[0] ?? ""
    expect(readmeDetection).toContain("docs/decisions/0008-full-review-dual-pass-detection.md")
    expect(detection).toContain("decisions/0008-full-review-dual-pass-detection.md")
    const views = read(r2).split("## Pass-Specific Evidence Views\n")[1]?.split("## V3 Unit Routing\n")[0] ?? ""
    const steps = views.split("\n").filter(line => /^\d+\. /.test(line))
    expect(steps.map(line => Number(line.split(".")[0]))).toEqual([1, 2, 3, 4, 5])
    for (const step of steps) expect(step).toContain("Done when")
  })

  test("stale two-dispatch wording is gone while the Evidence Envelope pin remains", () => {
    const targets = ["agent/corvus-review.md", "agent/corvus-review-auto.md", r2,
      "skill/corvus-review-extras/schemas.md", "skill/corvus-review-extras/interactive.md"]
    for (const path of targets) expect(read(path), path).not.toMatch(/parallel two-child review|both children|Both detectors' briefs|before advertising the file to either child,/i)
    expect(normalize(read(r2))).toMatch(/corvus_review_persist.*op: "write_input".*Require ok:true.*before advertising it/)
    expect(read("skill/corvus-review-extras/interactive.md")).toContain("Both pass styles across all eligible units")
    const decision = read("docs/decisions/0008-full-review-dual-pass-detection.md").split("## Decision\n")[1]?.split("## Consequences\n")[0] ?? ""
    expect(decision).not.toMatch(/\. Because (?:merging across axes|these lower recall)/)
    expect(normalize(decision)).toMatch(/source axis maps and unit references stay lossless and axis-separated in-session.*because distinct-defect counts should not discard either pass's evidence/)
    expect(decision).toContain("0010-full-review-distinct-defect-presentation.md")
    expect(decision).toContain("no repeat setting, finding cap or majority filter, because")
  })

  test("new public guidance contains no private evaluation evidence or measured savings", () => {
    const privateEvidence = /\.corvus\/tasks\/[^\s)]*(?:eval|consistency)|\bEVAL\/|\/variants\/|fake-factory-api|normalise_set|analysis\/lib\.mjs|(?:^|[^\w])(?:#|PR\s*#?|pulls?\/)(?:625|627|634|644|512|519|540|819|821|966)\b/i
    const readmeDetection = read("README.md").split("### Full Review Detection\n")[1]?.split("### When to Use\n")[0] ?? ""
    for (const prose of [detection, readmeDetection, read("skill/corvus-review-extras/dual-pass.md"), read("docs/decisions/0008-full-review-dual-pass-detection.md")]) {
      expect(prose).not.toMatch(privateEvidence)
      expect(prose).not.toMatch(/\$\d|\d+(?:\.\d+)?\s*(?:%|times|minutes)/i)
    }
    expect(".corvus/tasks/private-eval/report.md").toMatch(privateEvidence)
  })

  test("routing and inventory count identities and skills, not the added reference", () => {
    const agents = readdirSync(resolve(ROOT, "agent")).filter(path => path.endsWith(".md")).length
    const commands = readdirSync(resolve(ROOT, "command")).filter(path => path.endsWith(".md")).length
    const skills = readdirSync(resolve(ROOT, "skill"), { withFileTypes: true }).filter(entry => entry.isDirectory()
      && readdirSync(resolve(ROOT, "skill", entry.name)).includes("SKILL.md")).length
    expect({ agents, commands, skills }).toEqual({ agents: 18, commands: 4, skills: 19 })
    const routing = read("AGENTS.md")
    expect(routing).toContain(`${agents} agents, ${commands} commands, ${skills} skills, and ${agents + commands + skills} prompt files`)
    expect(routing).toContain("isolated plain pair plus v3 module/contract units in one concurrent batch, with lossless axis evidence and distinct-defect presentation")
    expect(routing).not.toContain("R2 launches two parallel children")
    expect(normalize(detection)).toContain("dual-pass.md adds no skill or agent identity")
  })

  test("0.11.0 discloses the shared history fix and qualitative trade-off with ADR-0008 Proposed", () => {
    const changelog = read("CHANGELOG.md")
    expect(changelog).toMatch(/\n## 0\.11\.0 — \d{4}-\d{2}-\d{2}\n/)
    const entry = releaseEntry("0.11.0")
    expect(entry).toContain("same-axis, same-dimension")
    expect(entry).toContain("more dispatches and more findings than the previous two-detector flow")
    expect(entry).toContain("history_source")
    expect(entry).toContain("fresh-full-review fallback")
    expect(entry).toContain("shared bug fix also affects light review's history-only round computation")
    expect(entry).toContain("light's detection prompts are unchanged")
    for (const prose of [entry, detection]) expect(prose).not.toMatch(/\$\d|\d+(?:\.\d+)?\s*(?:%|times|minutes)/i)
    expect(read("docs/decisions/0008-full-review-dual-pass-detection.md")).toMatch(/^status: proposed$/m)
  })

  test("0.11.1 presents distinct defects with a scoped proposed ADR and unchanged detection", () => {
    const changelog = read("CHANGELOG.md"), entry = releaseEntry("0.11.1")
    expect(changelog).toContain("## 0.11.1 — 2026-12-16")
    for (const heading of ["Fixed", "Changed"]) expect(entry).toContain(`### ${heading}`)
    for (const phrase of ["distinct defects", "(+k shared)", "Detection and `axis_results` remain lossless", "event decision, convergence and light-review behavior are unchanged", "ADR-0010 (Proposed)"]) expect(entry).toContain(phrase)
    const adrPath = "docs/decisions/0010-full-review-distinct-defect-presentation.md", adr = read(adrPath)
    expect(adr).toMatch(/^id: ADR-0010$/m)
    expect(adr).toMatch(/^status: proposed$/m)
    expect(adr).toMatch(/^date: 2026-12-16$/m)
    expect(adr).toMatch(/^scope:\n(?:  - .+\n)+/m)
    expect(adr).toContain('supersedes: "ADR-0001 (axis clause, posted presentation only)"')
    expect(adr).toContain("Partially supersedes ADR-0001 (axis clause, posted presentation only)")
    expect(adr).toContain("Repeated reports of one defect inflated the counts and the work for PR authors")
    expect(adr).not.toMatch(/https?:|PR\s*#?\d|\.corvus\/tasks\/|\d+(?:\.\d+)?%/)
    for (const option of ["Keep the separation", "Reuse light's standards+spec label", "Count shared defects in both axes", "Primary axis plus (+k shared)"]) expect(adr).toContain(option)
    expect(read("docs/decisions/README.md")).toContain("For partial supersession, qualify `supersedes` with the exact clause and scope")
    expect(read("docs/decisions/0001-single-adaptive-plan.md")).not.toMatch(/^superseded_by:/m)
    for (const path of ["README.md", "docs/CORVUS-REVIEW-SKILL-SET.md", "AGENTS.md", r3, "skill/corvus-review-extras/dual-pass.md", "docs/decisions/0008-full-review-dual-pass-detection.md"]) expect(read(path), path).toContain("0010-full-review-distinct-defect-presentation.md")
    for (const prose of [normalize(detection), normalize(read(r3))]) {
      expect(prose).toContain("(+k shared)")
      expect(prose).toMatch(/grand total counts distinct defects/i)
    }
    for (const name of ["cross-dimension merging", "producer consumer proof", "sharing after filters before budgets", "cross-axis primary and context", "primary-axis counts and shared headlines", "local aliases only", "aliases preserve suppression", "presentation-only ADR-0010"]) {
      expect(detection).toContain(`\`${name}\``)
      expect(read("src/__tests__/review-dual-pass-contract.test.ts")).toContain(`name: "${name}"`)
    }
  })
})

describe("v2-only support keeps partial supersession scoped", () => {
  test("ADR-0011 preserves the accepted structural contract outside host parity", () => {
    const adr = read("docs/decisions/0011-opencode-v2-only.md")
    const frontmatter = adr.match(/^---\r?\n([^]*?)\r?\n---(?:\r?\n|$)/)?.[1] ?? ""
    expect(adr).toMatch(/^id: ADR-0011$/m)
    expect(frontmatter).toMatch(/^status:[ \t]*(["']?)(?:proposed|accepted|superseded)\1[ \t]*(?:#.*)?$/m)
    expect(adr).toContain('supersedes: "ADR-0001 (v1/v2 agent-name parity clause, structural contract only)" # Partially supersedes ADR-0001 (v1/v2 agent-name parity clause, structural contract only)\n')
    expect(adr).toMatch(/^Partially supersedes ADR-0001 \(v1\/v2 agent-name parity clause, structural contract only\)\.$/m)
    const decisions = readdirSync(resolve(ROOT, "docs/decisions")).filter(path => /^\d{4}-.+\.md$/.test(path))
    const ids = new Set<string>()
    for (const path of decisions) {
      const text = read(`docs/decisions/${path}`)
      const frontmatter = text.match(/^---\r?\n([^]*?)\r?\n---(?:\r?\n|$)/)?.[1] ?? ""
      const id = frontmatter.match(/^id:[ \t]*(["']?)(ADR-\d{4})\1[ \t]*(?:#.*)?$/m)?.[2] ?? ""
      expect(id, path).toBe(`ADR-${path.slice(0, 4)}`)
      expect(ids.has(id), path).toBe(false)
      ids.add(id)
      expect(frontmatter, path).toMatch(/^status:[ \t]*(["']?)(?:proposed|accepted|superseded|rejected)\1[ \t]*(?:#.*)?$/m)
    }
    for (const path of [
      "0003-post-owns-posting-integrity.md", "0004-freeze-fits-before-preview.md",
      "0007-light-review-single-detector-shared-namespace.md", "0011-opencode-v2-only.md",
    ]) {
      const scope = read(`docs/decisions/${path}`).match(/^scope:\n(?:  - .+\n)+/m)?.[0] ?? ""
      expect(scope, path).not.toMatch(/^  - src\/index\.ts$/m)
    }
  })
})
