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

const evidenceDocumentationPins = [
  {
    path: "README.md",
    contains: ["captures evidence once per run from exact Git objects", "$XDG_CACHE_HOME/corvus/review/…", "no PR checkout happens", "path#n:L<a>-<b>", "last `#`", "Detectors retrieve their own", "32,768 bytes", "65,536-byte serialized ceiling", "containment errors precede content errors", "workspace_mode: auto | isolated", "both require tool-settled coverage or an explicit omitted-view gap", "Delivered is not read: the coverage record proves that every page of a unit's evidence reached one detector session's context, not that the model considered every hunk.", "unit label", "immutable record", "linked closing-issue text", "16,384 bytes total", "review input references it", "disclosed and count as changed", "Host-side page truncation", "2.29.0", "2.36.0", "isolated sync is not available yet", "five protected agents", "permission.evaluate", "tool.execute.before", "even inside quotes", "rg --no-config", "seven days", "128 repository run-area entries", "3,000-file listing limit", "shell-creation hook", "devices or FIFOs", "`researcher` agent is unrestricted", "any literal path ending in `/post-request.json`", "no review-root containment check", "user's Git/ripgrep configuration", "preprocessors can therefore run on untrusted PR content", "Full-review state cannot be saved when the PR session has no local repository, or when LOCAL starts from an unmerged index", "continues on captured evidence where capture is possible"],
    excludes: ["The four protected agents", "Shell permissions default-allow", "light-only worktree lifecycle", "LOCAL sync requires an upstream", "shasum -a 256 <review-root>/post-request.json"],
  },
  {
    path: "docs/CORVUS-REVIEW-SKILL-SET.md",
    contains: ["R0 captures revision-bound evidence once", "capture-qualified coordinates", "controls-only briefs", "65,536 serialized bytes", "live run-area records", "tool-recorded and settled by `coverage`", "#delivery-and-coverage", "Drift recheck", "workspace/run-area release → owned-lock release", "isolated sync is not available yet", "zero Git calls", "lineage", "side-aware `blame`", "`src/__tests__/review-dual-pass-contract.test.ts`", "`src/__tests__/prompt-structure.test.ts`", "`src/review-callers.ts`", "smoke audit (`scripts/check-review-artifacts.ts`, repository only)"],
    excludes: ["diff-first `REVIEW_CONTEXT`", "shell discipline is a prompt obligation", "fast-forward state pull", "worktree ownership light-only", "(../src/__tests__/review-dual-pass-contract.test.ts)", "(../src/__tests__/prompt-structure.test.ts)", "(../src/review-callers.ts)"],
  },
  {
    path: "AGENTS.md",
    contains: ["Protected read-only context gathering", "shared input contains references, not copied hunks", "five protected identities", "isolated sync is not available yet", "exactly `git rev-parse HEAD`", "not shell Git"],
    excludes: ["frontmatter-granted read-only git/utility bash"],
  },
  {
    path: "docs/decisions/0012-revision-bound-evidence-and-snapshot-workspaces.md",
    contains: ["id: ADR-0012", "status: proposed", "Host scope: since [ADR-0011]", "Partially amends proposed ADR-0003", "ADR-0006", "ADR-0007", "ADR-0008", "ADR-0005", "ADR-0010", "ADR-0014's product-sync expectations", "evidence/1", "canonical-patch/1", "local-snapshot/1", "path>#n:L<a>-<b>", "permission.evaluate", "tool.execute.before", "65,536-byte serialized ceiling", "isolated sync is not available yet", "delivered is not read", "Model-authored page-chain receipts", "immutable record", "beside, not inside", "## Context and Problem", "## Considered Options", "## Decision", "## Consequences", "## Verification"],
    excludes: ["supersedes:", "superseded_by:", "the accepted records remain byte-identical"],
  },
  {
    path: "docs/decisions/0003-post-owns-posting-integrity.md",
    contains: ["status: proposed", "0012-revision-bound-evidence-and-snapshot-workspaces.md", "leaving eight", "common read-only workspaces"],
    excludes: ["inventory (now seven)", "light-only worktree tool"],
  },
  {
    path: "docs/decisions/0006-best-effort-bookkeeping-audit.md",
    contains: ["status: proposed", "0012-revision-bound-evidence-and-snapshot-workspaces.md", "state_sync` defaults off", "isolated sync is not available yet", "zero Git calls"],
    excludes: ["best-effort with no new code", "disclosed sync push failure exits 0"],
  },
  {
    path: "docs/decisions/0007-light-review-single-detector-shared-namespace.md",
    contains: ["status: proposed", "Amended by [ADR-0012]", "separate common acquire/release", "In-place non-fast-forward replay", "isolated sync is not available yet", "full-review shell profiles are no longer light-only concerns"],
    excludes: ["full-review synchronization is otherwise\n  unchanged", "full-review R0–R5 and the shared config schema stay unchanged"],
  },
  {
    path: "docs/decisions/0008-full-review-dual-pass-detection.md",
    contains: ["status: proposed", "0012-revision-bound-evidence-and-snapshot-workspaces.md", "one common reference input", "R1 maps capture-qualified coordinates", "briefs carry controls only"],
    excludes: ["from one R1 evidence envelope"],
  },
  {
    path: "docs/decisions/0014-smoke-mutation-attestation.md",
    contains: ["status: proposed", "Amended by [ADR-0012]", "default-off synchronization and safe opt-in refusal", "Product review runs expect zero admitted pushes", "zero state commits", "zero Git calls", "guard controls still exercise admission", "not product synchronization success", "isolated sync is not available yet"],
    excludes: [],
  },
] as const

const harnessDocumentationPins = [
  { section: "Host Selection And Isolation", contains: ["sandbox's `XDG_CACHE_HOME`", "captures, the evidence store and snapshots", "out of the user's real cache"], excludes: [] },
  { section: "Review Gates", contains: ["rejects `pr checkout` and `auth git-credential`", "admitting `auth status`", "fixture already holds head and base objects", "snapshot acquisition and release is spawned through PATH", "controls exercise that capability, not product sync success", "Coverage settlements must name a direct detector child established from the host's session records", "Dispatch prompt wording is not read", "last successful page-one settlement naming its label", "whole-run capture coverage from the last successful call's `run` summary", "`details_complete` is only a paging flag, not a coverage claim", "detail pages are optional", "every logical unit's latest settled attempt to be fully delivered to its named direct detector child", "every saved-plan `(pass_style, unit_id)` pair to have a covered settlement", "not which unit the orchestrator intended for a child", "Spilled pages count only after the same child's complete visible read", "index timestamp-only changes", "context reads are not hunk evidence", "both LOCAL views", "in-place route is covered by tests only", "Filesystem-only invoking-checkout fingerprints", "expected denials only for correlated closed read-shaped commands", "five profiled full-review identities", "read-only commands in foreign or evidence-store workdirs", "Mutation, publishing, credential, fetch/checkout, program-execution, redirection/chaining and unknown command attempts remain unexpected even when blocked", "default `off`", "zero admitted pushes and zero state commits", "missing config permits the explicit opt-in", "invalid or unreadable config stays disabled even with `on`", "base-config API overlay is independent of ignored host project config", "verifies refusal without mutations"], excludes: ["full-review default `on`", "resulting state commit", "Complete per-file evidence is accepted", "reported separately: Git other than", "can limit researcher issue/CI/related-PR context in PR mode"] },
  { section: "Optional Controlled Comparison", contains: ["Record each run's workspace route and effective sync setting/refusal", "do not assume synchronization is enabled"], excludes: [] },
] as const

describe("review harness documentation", () => {
  test.each(harnessDocumentationPins)("$section records the observed harness boundary", ({ section, contains, excludes }) => {
    const text = read("README.md").split(`#### ${section}\n`)[1]?.split(/\n#{1,4} /)[0] ?? ""
    for (const phrase of contains) expect(text).toContain(phrase)
    for (const phrase of excludes) expect(text).not.toContain(phrase)
  })

  test("the release distinguishes guard controls from refused product synchronization", () => {
    const entry = releaseEntry("0.12.0")
    for (const phrase of ["`--state-sync on|off` defaults to off", "zero Git calls, admitted pushes or state commits", "guard admission controls are not product sync success", "shim rejects checkout and credential-helper commands", "admits frozen-context reads, including cross-repository issues", "Invoking-checkout fingerprints bracket dispatch and quiescence"]) expect(entry).toContain(phrase)
  })
})

describe("captured-evidence documentation", () => {
  test.each(evidenceDocumentationPins)("$path describes the evidence boundary", ({ path, contains, excludes }) => {
    const text = read(path)
    for (const phrase of contains) expect(text, path).toContain(phrase)
    for (const phrase of excludes) expect(text, path).not.toContain(phrase)
  })

  test("the release records capture, workspace, input, capability and sync changes", () => {
    const entry = releaseEntry("0.12.0")
    for (const phrase of ["references instead of copied patches", "65,536-byte", "destination is checked before input contents", "state_sync` now defaults to off, a behavior change", "isolated sync is not available yet", "Revision-bound", "Capture-bound", "workspace_mode: auto | isolated", "literal read-only utility forms", "pr-context-gatherer` joins the protected-agent roster", "complete non-empty changed-path set", "rename or copy crosses", "2.29.0", "2.36.0", "Decision records", "ADR-0012 (Proposed)"]) expect(entry).toContain(phrase)
    for (const phrase of ["full LOCAL snapshots and in-place workspace verification require 2.36.0", "Git 2.29.0–2.35.x still supports committed-range LOCAL review", "omitted staged, unstaged and untracked work disclosed"]) expect(entry).toContain(phrase)
  })

  test("upgrade actions put checkout and shell changes under Breaking", () => {
    const entry = releaseEntry("0.12.0")
    const breaking = entry.split("### Breaking\n")[1]?.split("### Added\n")[0] ?? ""
    for (const phrase of ["Full review no longer checks out the PR head", "leave your invoking checkout unchanged", "no replacement command to run", "read captured evidence", "in-place view or a read-only snapshot", "Shell allow-rules no longer widen", "user configuration can tighten, not loosen", "exactly `git rev-parse HEAD`", "reader `rg` requires `--no-config`", "README.md#protected-agents"]) expect(breaking).toContain(phrase)
    expect(breaking).toContain("no workspace when evidence is degraded or objects are unavailable, reviewing captured hunks only")
    for (const agent of ["corvus-review", "corvus-review-auto", "pr-context-gatherer", "pr-code-reviewer", "security-reviewer"]) expect(breaking).toContain(`\`${agent}\``)
    const added = entry.split("### Added\n")[1]?.split("### Changed\n")[0] ?? ""
    expect(added).not.toMatch(/Mechanical shell profiles|without PR checkout/)
  })

  test("cache guidance leads with visible files, cleanup and interrupted-run recovery", () => {
    const section = read("README.md").split("### Captured Evidence and Workspaces\n")[1]?.split("### When to Use\n")[0] ?? ""
    const opening = section.split("Full review captures evidence once")[0]
    expect(opening.trimStart()).toMatch(/^Full review creates a temporary cache/)
    for (const phrase of ["corvus/review/<repository key>/<run key>/", "opaque digests", "bare evidence store, frozen captures", "read-only snapshots", "removes the run area and its repository directory when empty", "separate from saved review state", "After an interrupted run, a later capture prunes", "older than seven days only when their workspace registry is empty", "128 repository run-area entries", "prunes nothing and reports `scan-limit`", "registered or unverified areas are retained", "keyed by the repository's main working tree (an opaque digest), shared by reviews started from it or any linked worktree", "delete `corvus/review/` only when no full review is running", "that repository's directory only when no full review of that repository is running", "everything there is reproducible"]) expect(opening).toContain(phrase)
    expect(section).not.toContain("may need attention")
  })

  test("the light preprocessor limit includes bounded mitigation advice", () => {
    const limits = read("README.md").split("#### Full Review Known Limits\n")[1]?.split("### When to Use\n")[0] ?? ""
    for (const phrase of ["For untrusted pull requests, use full review", "no shell Git beyond the HEAD check", "require `rg --no-config`", "run light review without user-level `diff.external`, textconv drivers or ripgrep `--pre` configuration", "Full review still has the other limits listed here"]) expect(limits).toContain(phrase)
  })
})

/** Oracle: the public reference and owning prompt files, read before comparison.
 * Missing or contradictory claims fail this static documentation check; it does
 * not prove model execution. No mode disables these checks or mutates the corpus. */
describe("full-review documentation matches prompt contracts", () => {
  test("full intake and context prompts use frozen evidence without checkout or object-shell recipes", () => {
    const paths = ["skill/corvus-review-r0/SKILL.md", "skill/corvus-review-r1/SKILL.md", "agent/pr-context-gatherer.md",
      "agent/corvus-review.md", "agent/corvus-review-auto.md", "skill/corvus-review-extras/SKILL.md",
      "skill/corvus-review-extras/config.md", "skill/corvus-review-extras/state.md", "skill/corvus-review-extras/schemas.md"]
    const forbidden = /pr checkout|git (?:show|log|blame|diff|merge-base|ls-files)|gh api|head_accurate|worktree_head_accuracy|head_excerpts|\brg (?!-{2}no-config)/
    for (const path of paths) expect(read(path), path).not.toMatch(forbidden)
    const lifecycle = normalize(read("skill/corvus-review-extras/state.md").split("## Workspace Lifecycle\n")[1]?.split("## Checkpoint Shape\n")[0] ?? "")
    expect(lifecycle).toMatch(/all permitted final review-state writes.*before either release.*op: "release", runId.*follow with corvus_review_lock/)
    for (const path of ["agent/corvus-review.md", "agent/corvus-review-auto.md", "skill/corvus-review-r0/SKILL.md"]) expect(read(path), path).toContain("Workspace Lifecycle")
    expect(normalize(read("skill/corvus-review-extras/config.md"))).toMatch(/workspace_mode \| auto \| auto, isolated.*invalid → auto with a warning/)
  })

  test("full detection uses captured references and completion shares the lifecycle owner", () => {
    const paths = [r2, r3, "skill/corvus-review-r4/SKILL.md", "skill/corvus-review-r5/SKILL.md",
      "skill/corvus-review-extras/dual-pass.md", "agent/pr-code-reviewer.md", "agent/security-reviewer.md"]
    const forbidden = /pr checkout|git (?:show|log|blame|diff|merge-base|ls-files|fetch)|gh api|evidence_mode|head_accurate|head-accurate|worktree_head_accuracy|head_excerpts|description_chunks|hunk_lines|diff_hunks|\brg (?!-{2}no-config)/
    for (const path of paths) expect(read(path), path).not.toMatch(forbidden)
    for (const path of [r2, r3, "skill/corvus-review-r5/SKILL.md"]) expect(read(path), path).toContain("Workspace Lifecycle")
    const retrieval = normalize(read("skill/corvus-review-extras/dual-pass.md"))
    expect(retrieval).toMatch(/api-bracketed or an unavailable primary patch there is no workspace: review captured hunks only.*limitation in every affected report.*coverage gap, never complete coverage/)
    const completion = normalize(read("skill/corvus-review-r5/SKILL.md"))
    expect(completion).toMatch(/After lifecycle cleanup, only when effective \[state_sync\].*is true, call corvus_review_sync/)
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
      expect(prose).toContain("Full-review GitHub comments omit the internal [pass:…][unit:…][tier:…] provenance prefixes, while the local REVIEW_DOCUMENT and checkpoints keep them")
      expect(prose).toContain("Plain-pass finding IDs use the short std (Standards) and sec (Spec/security) unit tokens, for example logic-standards-plain-std-001")
    }
    // Link the summaries to their owners without asserting model execution.
    const mapping = normalize(read("skill/corvus-review-extras/schemas.md"))
    expect(mapping).toContain("For full-review roots only, persistence mechanically strips line-start")
    expect(mapping).toContain("fenced blocks and mid-line text stay literal. Light bypasses this projection")
    const provenance = normalize(read("skill/corvus-review-extras/dual-pass.md"))
    expect(provenance).toContain("unit IDs std (Standards) and sec (Spec/security)")
    expect(provenance).toContain("these labels survive local synthesis, relocation and merge audits")
  })

  test("document-only persistence warnings trigger the single repair before computing", () => {
    const unreleased = normalize(releaseEntry("0.11.0"))
    expect(unreleased).toContain("Document write_document/finalize return advisory warnings from the verdict's document validator without unit-plan or invocation-identity checks, including invalid-coverage; warnings never block saving, and finalize returns sha256")
    const owner = normalize(read(r3))
    expect(owner).toContain("Document write_document/finalize return advisory warnings from the verdict's document validator without the unit-plan and invocation-identity checks, including invalid-coverage; saving remains non-blocking and finalize returns sha256")
    expect(owner).toContain("If finalize returns any warnings entry, run the single repair attempt before computing the head verdict")
    expect(owner).toContain("Both triggers share exactly one attempt per run, PR and LOCAL alike")
    expect(owner).toContain("Confirm changed checkpoint bytes using the new finalize sha256")
    expect(owner).toContain("this repair is not a posting prerequisite")
    expect(owner).toContain("if no head compute has run, compute once over the current on-disk bytes even when the warning-triggered repair failed; this is the first compute, not a retry")
  })

  test("public checkpoint redesign matches ID rows, status projection and the pre-dispatch plan", () => {
    const readme = normalize(read("README.md")), docs = normalize(reference)
    const change = normalize(releaseEntry("0.11.0"))
    for (const text of [readme, docs, change]) {
      expect(text).toMatch(/Checkpoint unit rows reference (?:axis )?finding IDs.*rather than duplicating Finding objects/)
      expect(text).toContain("unit_plan")
      expect(text).toMatch(/before dispatch|before dispatching|before dispatch,|before dispatch\./)
      expect(text).toMatch(/dropped (?:zero-finding or failed )?units|dropped tuples/)
    }
    const owner = normalize(read("skill/corvus-review-extras/dual-pass.md"))
    expect(owner).toContain("{status, reason, summary, report_id, attempt, supersedes, finding_ids} and no findings key")
    expect(owner).toContain("non-completed rows have finding_ids: []")
    expect(owner).toContain("every pass_style axis Finding is referenced by exactly one completed row")
    expect(owner).toContain("a missing tuple yields missing-unit-contributions; an unplanned row or bad reference yields invalid-unit-contributions")
    const decision = normalize(read("docs/decisions/0008-full-review-dual-pass-detection.md").split("## Decision\n")[1]?.split("## Consequences\n")[0] ?? "")
    expect(decision).toContain("Checkpoint unit rows reference finding IDs in the source axis maps rather than duplicating Finding objects, and the four-slot projection is status-only")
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

  test("head-verdict ownership, success-only file pointer and literal terminal disclosure agree", () => {
    const state = normalize(read("skill/corvus-review-extras/state.md"))
    expect(state).toContain("R3 is the single head-verdict owner")
    expect(state).toContain("handle any warnings through [Checkpoint Repair]")
    expect(state).toContain("On failure omit verdict_file")
    const r4 = normalize(read("skill/corvus-review-r4/SKILL.md")), r5 = normalize(read("skill/corvus-review-r5/SKILL.md"))
    expect(r4).toContain("recompute only if the document changed")
    for (const text of [normalize(reference), normalize(read("README.md"))]) {
      expect(text).toContain("R4 reuses")
      expect(text).toContain("only after successful compute")
    }
    for (const text of [r5, normalize(reference)]) {
      expect(text).toContain('<Operation> failed: "<exact diagnostic>"')
      expect(text).toContain("<Operation> failed: no diagnostic exists")
    }
    expect(r5).toContain("Head-verdict failures must use Head verdict")
    expect(r5).toContain("Unit plan write (write_meta unit-plan.yaml)")
    expect(r5).toContain("Metadata write (write_meta <file>)")
    expect(r5).toContain("Metadata write (write_meta meta.yaml)")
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
    expect(owner).toMatch(/Always record them unchanged in write_meta metadata/)
    expect(owner).toContain("Render the history-source line in Review limits only when the source is not fetched (local, unavailable or unknown)")
    for (const publicDoc of [prose, normalize(read("README.md"))]) {
      expect(publicDoc).toContain("always records the source and")
      expect(publicDoc).toContain("in metadata; Review limits shows the history-source line only when the source is not fetched, including unavailable or unknown history, and retains earlier fetch diagnostics")
    }
    expect(prose).toContain("shared bug fix also affects light review's history-only round computation")
    expect(prose).toContain("light's detection prompts are unchanged")
  })

  test.each(["fetched", "local", "unavailable", "unknown"])("history-source presentation contract covers %s without dropping metadata", source => {
    const owner = normalize(read("skill/corvus-review-extras/state.md"))
    // These are prompt-contract pins, not a claim that a model renderer was executed.
    expect(owner).toContain("Always record them unchanged in write_meta metadata")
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
      expect(pins).toContain(`name: "${name}"`)
      expect(detection).toContain(`\`${name}\``)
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
    expect(normalize(decision)).toContain("source axis maps and unit references stay lossless and axis-separated, because distinct-defect counts should not discard either pass's evidence")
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
