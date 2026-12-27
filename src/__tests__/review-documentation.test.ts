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
    const extras = ["SKILL.md", "config.md", "state.md", "schemas.md", "dual-pass.md", "reviewing.md"].map(name => `skill/corvus-review-extras/${name}`)
    const skills = [0, 1, 2, 3, 4, 5].map(phase => `skill/corvus-review-r${phase}/SKILL.md`)
    const agents = ["corvus-review", "corvus-review-auto", "pr-context-gatherer", "pr-code-reviewer", "security-reviewer"].map(name => `agent/${name}.md`)
    const forbidden = /pr checkout|git (?:show|log|blame|diff|merge-base|ls-files|fetch)|gh api|evidence_mode|head[_-]accurate|worktree_head_accuracy|head_excerpts|description_chunks|hunk_lines|diff_hunks|\brg (?!-{2}no-config)/
    for (const path of [...extras, ...skills, ...agents]) expect(read(path), path).not.toMatch(forbidden)
  })

  test("0.11.2 records the numbered-unit, diagnostics, staging and durable-worktree patch", () => {
    expect(read("CHANGELOG.md").match(/^## (\d\S*) — /m)?.[1]).toBe(JSON.parse(read("package.json")).version)
    const entry = releaseEntry("0.11.2")
    expect(entry).toContain("### Fixed")
    for (const phrase of ["`bNNN`", "`xNNN`", "`iNNN`", "`invalid-field`", "retries once", "`none-attempted`", "main working tree", "LOCAL evidence", "light keeps its located-repo storage"]) expect(entry).toContain(phrase)
    expect(normalize(read("skill/corvus-review-extras/state.md"))).toContain("Full-review relative state paths resolve against returned state_directory")
    expect(normalize(read("skill/corvus-review-r0/SKILL.md"))).toContain("never redirect pull/push to the main checkout")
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

  test("sealing ownership, delivery records and literal terminal disclosure agree", () => {
    const state = normalize(read("skill/corvus-review-extras/state.md"))
    expect(state).toContain("R3 owns sealing")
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

  test("the estimate and workload levers trace to their owning contracts", () => {
    const routing = read(r2).split("## V3 Unit Routing\n")[1]?.split("## Start the Reviewers\n")[0] ?? ""
    const kinds = routing.split("\n").filter(line => /^\| [a-z_]+ \|/.test(line)).map(line => line.split("|")[1].trim())
    expect(kinds).toEqual(["module", "requirement", "contract_diff", "contract_consumers", "boundary", "test_area", "config_docs", "inventory", "security"])
    expect(normalize(routing)).toContain("At most three q IDs per group")
    const config = normalize(read("skill/corvus-review-extras/config.md"))
    expect(config).toContain("passes toggles dimensions, not axis names or agent identities")
    expect(config).toContain("skip_passes (list of dimension names)")
    expect(detection).toContain("../README.md#cost-and-finding-volume")
    expect(detection).toContain("no v3 opt-out")
  })

  test("the maintainer on-ramp links ADR-0008 and defines the decomposition vocabulary", () => {
    const shared = read("skill/corvus-review-extras/dual-pass.md")
    const glossary = shared.split("## Glossary\n")[1]?.split("## Triage\n")[0] ?? ""
    for (const term of ["q/b IDs", "Slice", "Delivery", "Semantic delta"]) expect(glossary).toContain(`**${term}:**`)
    const readmeDetection = read("README.md").split("### Full Review Detection\n")[1]?.split("### When to Use\n")[0] ?? ""
    expect(readmeDetection).toContain("docs/decisions/0008-full-review-dual-pass-detection.md")
    expect(detection).toContain("decisions/0008-full-review-dual-pass-detection.md")
  })

  test("new public guidance contains no private evaluation evidence or measured savings", () => {
    const privateEvidence = /\.corvus\/tasks\/[^\s)]*(?:eval|consistency)|\bEVAL\/|\/variants\/|fake-factory-api|normalise_set|analysis\/lib\.mjs|(?:^|[^\w])(?:#|PR\s*#?|pulls?\/)(?:625|627|634|644|512|519|540|819|821|966)\b/i
    const readmeDetection = read("README.md").split("### Full Review Detection\n")[1]?.split("### When to Use\n")[0] ?? ""
    for (const prose of [detection, readmeDetection, read("skill/corvus-review-extras/dual-pass.md"), read("docs/decisions/0008-full-review-dual-pass-detection.md")]) {
      expect(prose).not.toMatch(privateEvidence)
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
    for (const path of ["README.md", "docs/CORVUS-REVIEW-SKILL-SET.md", "AGENTS.md", r3, "docs/decisions/0008-full-review-dual-pass-detection.md"]) expect(read(path), path).toContain("0010-full-review-distinct-defect-presentation.md")
    for (const prose of [normalize(detection), normalize(read(r3))]) {
      expect(prose).toContain("(+k shared)")
      expect(prose).toMatch(/grand total counts distinct defects/i)
    }
  })
})

test("public approval rules match the prompt owner, and ADR-0021 is linked from what it amends", () => {
  const readme = normalize(read("README.md").split("### When Corvus Approves\n")[1]?.split("### Verdict History\n")[0] ?? "")
  for (const phrase of ["Minor or major, already on the base | does not count | as if it were not there", "Blocker or critical, already on the base | prevents both | COMMENT", "never approves a round that is not complete"]) expect(readme).toContain(phrase)
  for (const id of ["0005-state-signals-are-notices", "0010-full-review-distinct-defect-presentation", "0013-durable-saved-rounds", "0020-saved-review-decisions-and-notes"]) expect(read(`docs/decisions/${id}.md`)).toContain("Amended by [ADR-0021](0021-base-problems-do-not-block.md)")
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
