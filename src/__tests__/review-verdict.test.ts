import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import yaml from "js-yaml"
import { acquire } from "../review-lock"
import { localReviewNamespace, read_document, write_document, write_meta } from "../review-persist"
import type { PrData, PrResult } from "../review-pr"
import { parseReviewMarker, reviews } from "../review-pr"
import { compute, createVerdictExecutor, type DocumentVerdict, type LabelCounts, type VerdictInput, type VerdictOptions } from "../review-verdict"
import { dualFinding, dualPassDocument, tupleKey, type PassStyle } from "./fixtures/review-dual-pass"

const BODY = "VERDICT_BODY_MUST_NOT_APPEAR_IN_RESULTS"
const REVIEW_ROOT = ".corvus/tasks/example/reviews/pr42"
const IDENTITY = { owner: "example", repo: "project", pr_number: 42 }
const SEVERITY = { blocker: 5, critical: 4, major: 3, minor: 2, nitpick: 1, praise: 0, thought: 0, note: 0 } as const
type Label = keyof LabelCounts
type Axis = "standards" | "spec"
type Fixture = { workspace: string; reviewRoot: string; opts: VerdictOptions }
const headSha = (round: number): string => round.toString(16).padStart(40, "0")
const marker = (round: number): string => `<!-- corvus-review v1 head:${headSha(round)} -->`
const labelCounts = (count = 0): LabelCounts => ({
  blocker: count, critical: count, major: count, minor: count, nitpick: count, praise: count, thought: count, note: count,
})

async function withFixture(run: (fixture: Fixture) => void | Promise<void>): Promise<void> {
  const workspace = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "corvus-review-verdict-")))
  try {
    await run({ workspace, reviewRoot: REVIEW_ROOT, opts: { reviewStateRoot: join(workspace, ".corvus") } })
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
}

function priorReviews(count: number): PrResult<PrData["reviews"]> {
  return {
    ok: true, api_calls: 2, complete_pagination: true, complete_threads: true,
    threads: [], dispositions: [],
    reviews: Array.from({ length: count }, (_, index) => {
      const round = index + 1
      return {
        id: round, user: "corvus-bot", state: "COMMENTED", commit_id: headSha(round),
        submitted_at: `2026-01-${String(round).padStart(2, "0")}T12:00:00Z`,
        html_url: `https://github.com/example/project/pull/42#pullrequestreview-${round}`,
        body: `${marker(round)}\n${BODY}`, body_marker: marker(round),
      }
    }),
  }
}

function finding(id: number, axis: Axis, label: Label, options: { suppressed?: boolean; origin?: "pr-code" | "review-fix" } = {}) {
  return {
    id: `logic-${axis}-${String(id).padStart(3, "0")}`, axis, label, severity: SEVERITY[label],
    origin: options.origin ?? "pr-code", dimension: "correctness", pass: "correctness",
    suppressed: options.suppressed ?? false, file: "src/example.ts", line_start: id, line_end: null,
    title: "Validate the input", body: BODY, suggestion: null, confidence: 0.9, related_to: [],
  }
}
type Finding = ReturnType<typeof finding>
type CheckpointOptions = {
  findings?: Finding[]; omitCoverageComplete?: boolean; local?: { repo: string; branch: string | null }
  bodyMarker?: string; rawHead?: string
}

function persistDocument(fixture: Fixture, round: number, options: CheckpointOptions = {}): void {
  const findings = options.findings ?? []
  const source = findings.map(item => ({ ...item, suppressed: false }))
  const result = (items: Finding[]) => ({ status: "completed", reason: "Reviewed fixture scope", summary: BODY, findings: items })
  const dimensions = (items: Finding[]) => ({
    architecture: result([]), correctness: result(items), conventions: result([]), security: result([]),
  })
  const standards = source.filter(item => item.axis === "standards")
  const spec = source.filter(item => item.axis === "spec")
  const totals = labelCounts()
  for (const item of source) totals[item.label]++
  const document = {
    synthesis_controls: {
      ...(options.local ? { mode: "local", ...options.local, pr_number: null } : IDENTITY),
      head_sha: options.rawHead ?? headSha(round), ...(options.rawHead ? { code_head: headSha(round) } : {}), base_sha: "b".repeat(40), series_round: round,
      ...(options.omitCoverageComplete ? {} : { coverage_complete: true }),
    },
    source_findings: {
      axis_results: { standards: dimensions(standards), spec: dimensions(spec) },
      pass_results: dimensions([...standards, ...spec]), totals,
    },
    review_context: { coverage_gaps: [], prior_review: { findings: [], dispositions: [] } },
    reviewability: "complete", verdict: "not_converged", coverage_warning: null, state_notices: [],
    summary: { title: "Fixture review", body: BODY },
    action: "COMMENT_ONLY", action_reasoning: "Keep the fixture review local",
    findings, inline_comments: [], review_body: `${options.bodyMarker ?? marker(round)}\n${BODY}`,
    overflow: false, overflow_log: [], dedup_log: [], filtered_log: [], edit_history: [],
  }
  expect(write_document({
    reviewRoot: fixture.reviewRoot, headSha: headSha(round),
    sections: [{ heading: "REVIEW_DOCUMENT", body: `\`\`\`yaml\n${yaml.dump({ REVIEW_DOCUMENT: document }, { noRefs: true })}\`\`\`` }],
  }, fixture.opts)).toMatchObject({ ok: true })
}

function persistRound(fixture: Fixture, round: number, options: CheckpointOptions = {}): void {
  persistDocument(fixture, round, options)
  expect(write_meta({
    reviewRoot: fixture.reviewRoot, headSha: headSha(round),
    meta: { ...IDENTITY, schema_version: 1, head_sha: headSha(round), series_round: round },
  }, fixture.opts)).toMatchObject({ ok: true })
}

function verdict(fixture: Fixture, input: Omit<VerdictInput, "reviewRoot" | "config"> & { reviewRoot?: string; config?: VerdictInput["config"] }) {
  const root = input.reviewRoot ?? fixture.reviewRoot
  const local = root.split("/").at(-1)?.startsWith("local-")
  const result = compute({ reviewRoot: fixture.reviewRoot, config: {}, owner: "example", name: "project",
    pr: local ? null : 42, ...(local ? { branch: root.split("/").at(-1)!.slice(6) } : {}), ...input }, fixture.opts)
  expect(JSON.stringify(result)).not.toContain(BODY)
  return result
}

function documentVerdict(fixture: Fixture, round: number, count = round - 1): DocumentVerdict & { persisted: string } {
  const result = verdict(fixture, { headSha: headSha(round), priorReviews: priorReviews(count) })
  expect(result).toMatchObject({ ok: true })
  if (!result.ok || !("counts" in result)) throw new Error("Expected a document verdict")
  return result
}

function polishFindings(minors: number, nits: number): Finding[] {
  return Array.from({ length: minors + nits }, (_, index) =>
    finding(index + 1, index % 2 === 0 ? "standards" : "spec", index < minors ? "minor" : "nitpick"))
}

describe("review verdict history", () => {
  test("the executor replaces reduced-body caller history with complete fetched pages before admission", () => withFixture(async fixture => {
    persistRound(fixture, 1)
    const complete = priorReviews(1)
    if (!complete.ok) throw new Error("Expected reviews")
    const reduced = { ...complete, reviews: complete.reviews.map(({ body: _body, ...item }) => item) }
    const args = { reviewRoot: fixture.reviewRoot, owner: "example", name: "project", pr: 42, config: {} }
    expect(compute({ ...args, priorReviews: reduced } as VerdictInput, fixture.opts)).toMatchObject({ missing_history: true, refuse_delta: true })
    const calls: string[][] = []
    const execute = createVerdictExecutor(fixture.opts.reviewStateRoot, {}, { cwd: fixture.workspace, exec: async (argv, options) => {
      calls.push(argv)
      expect(options?.cwd).toBe(fixture.workspace)
      expect(argv).toContain("--paginate")
      return { code: 0, stderr: "", stdout: argv.includes("repos/example/project/pulls/42/reviews")
        ? "[]\n" + JSON.stringify(complete.reviews.map(item => ({ ...item, user: { login: item.user } }))) : "[]" }
    } })
    const expected = compute({ ...args, priorReviews: complete }, fixture.opts)
    expect(JSON.parse(await execute({ op: "compute", ...args, priorReviews: reduced }))).toEqual(expected)
    expect(expected).toMatchObject({ round: 2, history_source: "fetched", refuse_delta: false, missing_history: false })
    expect(calls).toHaveLength(2)
    expect(fs.readdirSync(join(fixture.workspace, fixture.reviewRoot, headSha(1))).sort()).toEqual(["REVIEW_DOCUMENT.md", "meta.yaml"])
  }))

  test.each([false, true])("fetch failure never substitutes caller history and only trusted forceDelta overrides refusal (%s)", forceDelta => withFixture(async fixture => {
    const execute = createVerdictExecutor(fixture.opts.reviewStateRoot, {}, { exec: async () => ({ code: 1, stdout: "", stderr: "HTTP 503: unavailable" }) })
    const result = JSON.parse(await execute({ op: "compute", reviewRoot: fixture.reviewRoot, owner: "example", name: "project", pr: 42,
      config: { force_delta: true }, priorReviews: priorReviews(0), forceDelta }))
    expect(result).toMatchObject({ ok: true, round: 1, history_source: "unavailable", missing_history: true, refuse_delta: !forceDelta,
      history_diagnostic: { reason: "server-error", http_status: 503, api_calls: 1 } })
    if (!forceDelta) expect(result.refuse_reason).toContain("fresh full review")
    expect(JSON.stringify(result)).not.toContain(BODY)
    expect(fs.readdirSync(fixture.workspace)).toEqual([])
  }))

  test("incomplete fetched threads discard partial rounds rather than substituting caller history", () => withFixture(async fixture => {
    const complete = priorReviews(1)
    if (!complete.ok) throw new Error("Expected reviews")
    const execute = createVerdictExecutor(fixture.opts.reviewStateRoot, {}, { exec: async argv => argv.includes("repos/example/project/pulls/42/reviews")
      ? { code: 0, stderr: "", stdout: JSON.stringify(complete.reviews.map(item => ({ ...item, user: { login: item.user } }))) }
      : { code: 1, stderr: "HTTP 403: unavailable", stdout: "[]" } })
    expect(JSON.parse(await execute({ op: "compute", reviewRoot: fixture.reviewRoot, owner: "example", name: "project", pr: 42, config: {}, priorReviews: complete })))
      .toMatchObject({ ok: true, round: 1, missing_history: true, refuse_delta: true, history_source: "unavailable",
        history_diagnostic: { reason: "forbidden", http_status: 403, api_calls: 3 } })
  }))

  test("an ok:true fetch with incomplete threads reports incomplete-review-history and discards its rounds", () => withFixture(async fixture => {
    const complete = priorReviews(1)
    if (!complete.ok) throw new Error("Expected reviews")
    const review = { ...complete.reviews[0], user: { login: "corvus-bot" } }
    const exec = async (argv: string[]) => ({ code: 0, stderr: "", stdout: argv.includes("repos/example/project/pulls/42/reviews")
      ? JSON.stringify([review, review]) : "[]" })
    // Duplicate review identities leave the transport successful but thread coverage incomplete.
    expect(await reviews({ owner: "example", name: "project", pr: 42 }, { exec }))
      .toMatchObject({ ok: true, complete_pagination: true, complete_threads: false, api_calls: 2 })
    const execute = createVerdictExecutor(fixture.opts.reviewStateRoot, {}, { exec })
    expect(JSON.parse(await execute({ op: "compute", reviewRoot: fixture.reviewRoot, owner: "example", name: "project", pr: 42,
      config: {}, priorReviews: complete }))).toMatchObject({ ok: true, round: 1, history_source: "unavailable", missing_history: true,
      refuse_delta: true, history_diagnostic: { reason: "incomplete-review-history", api_calls: 2 } })
  }))

  test.each(["complete_pagination", "complete_threads"] as const)("ok:true history with %s false is unavailable, not verified empty", field => withFixture(fixture => {
    expect(verdict(fixture, { priorReviews: { ...priorReviews(0), [field]: false } })).toMatchObject({ ok: true, history_source: "unavailable",
      missing_history: true, refuse_delta: true, history_diagnostic: { reason: "incomplete-review-history", api_calls: 2 } })
  }))

  test("LOCAL constructs schema-empty history without fetching or accepting supplied remote history", () => withFixture(async fixture => {
    let calls = 0
    const execute = createVerdictExecutor(fixture.opts.reviewStateRoot, {}, { exec: async () => { calls++; throw new Error("LOCAL must not fetch") } })
    const args = { op: "compute", reviewRoot: ".corvus/reviews/local-topic", name: "project", pr: null, branch: "topic", config: {} }
    const expected = { ok: true, round: 1, missing_history: false, refuse_delta: false, history_source: "local" }
    expect(JSON.parse(await execute(args))).toEqual(expected)
    expect(JSON.parse(await execute({ ...args, priorReviews: priorReviews(1) }))).toEqual(expected)
    expect(calls).toBe(0)
    expect(fs.readdirSync(fixture.workspace)).toEqual([])
  }))

  test("executor identity, operation and containment failures precede the shared fetch", () => withFixture(async fixture => {
    let calls = 0
    const execute = createVerdictExecutor(fixture.opts.reviewStateRoot, {}, { exec: async () => { calls++; throw new Error("must not fetch") } })
    const args = { op: "compute", reviewRoot: fixture.reviewRoot, owner: "example", name: "project", pr: 42, config: {} }
    for (const [input, reason] of [[{ ...args, pr: 43 }, "invalid-review-identity"], [{ ...args, op: "other" }, "invalid-op"],
      [{ ...args, reviewRoot: "../example__project__pr42" }, "path-outside-root"],
      [{ ...args, legacy_root: ".corvus/reviews/other__project__pr42" }, "invalid-review-identity"],
      [{ ...args, legacy_root: "../example__project__pr42" }, "path-outside-root"],
      [{ ...args, config: { max_nits: -1 } }, "invalid-config"], [{ ...args, config: { max_minors: 0 } }, "invalid-config"]] as const) {
      expect(JSON.parse(await execute(input))).toEqual({ ok: false, reason })
    }
    expect(calls).toBe(0)
    expect(fs.readdirSync(fixture.workspace)).toEqual([])
  }))

  test("AC9: a posted light marker counts as a round but its local artifact cannot supply full-review resume history", () => withFixture(fixture => {
    const lightPath = join(fixture.workspace, fixture.reviewRoot, ".light")
    fs.mkdirSync(lightPath, { recursive: true })
    const bodyMarker = `<!-- corvus-review v2 path=${fixture.reviewRoot} head=${headSha(1)} round=1 -->`
    const body = `${bodyMarker}\n> Reduced-coverage light review — not a full review or approval.`
    const artifact = JSON.stringify({ commit_id: headSha(1), event: "COMMENT", body, comments: [] })
    fs.writeFileSync(join(lightPath, "post-request.json"), artifact)
    const reviews = priorReviews(1)
    if (!reviews.ok) throw new Error("Expected prior reviews")
    reviews.reviews[0] = { ...reviews.reviews[0], body, body_marker: bodyMarker }
    expect(verdict(fixture, { priorReviews: reviews })).toMatchObject({ ok: true, round: 2, missing_history: true, refuse_delta: true })
    expect(fs.readdirSync(join(fixture.workspace, fixture.reviewRoot))).toEqual([".light"])
    expect(fs.readFileSync(join(lightPath, "post-request.json"), "utf8")).toBe(artifact)
  }))

  test("starts round 1 without refusing delta or claiming missing history when no prior reviews exist", () => withFixture(fixture => {
    expect(verdict(fixture, { priorReviews: priorReviews(0) })).toEqual({
      ok: true, round: 1, refuse_delta: false, missing_history: false, history_source: "fetched",
    })
    expect(fs.existsSync(join(fixture.workspace, ".corvus"))).toBe(false)
  }))

  test("admits round 5 when one of the last two persisted rounds has a major", () => withFixture(fixture => {
    persistRound(fixture, 3, { findings: [finding(1, "spec", "major")] })
    persistRound(fixture, 4)
    expect(verdict(fixture, { priorReviews: priorReviews(4) })).toEqual({
      ok: true, round: 5, refuse_delta: false, missing_history: false, history_source: "fetched",
    })
  }))

  test("refuses round 5 with a reason after two persisted zero-major rounds", () => withFixture(fixture => {
    persistRound(fixture, 3)
    persistRound(fixture, 4)
    expect(verdict(fixture, { priorReviews: priorReviews(4) })).toEqual({
      ok: true, round: 5, refuse_delta: true, missing_history: false, history_source: "fetched",
      refuse_reason: expect.stringContaining("recommend human review"),
    })
    for (const round of [3, 4]) expect(fs.readdirSync(join(fixture.workspace, fixture.reviewRoot, headSha(round))).sort())
      .toEqual(["REVIEW_DOCUMENT.md", "meta.yaml"])
  }))

  test("forceDelta permits round 5 after two persisted zero-major rounds", () => withFixture(fixture => {
    persistRound(fixture, 3)
    persistRound(fixture, 4)
    expect(verdict(fixture, { priorReviews: priorReviews(4), forceDelta: true })).toEqual({
      ok: true, round: 5, refuse_delta: false, missing_history: false, history_source: "fetched",
    })
  }))

  test("does not treat a previous API review without local evidence as zero-major history", () => withFixture(fixture => {
    persistDocument(fixture, 2)
    expect(documentVerdict(fixture, 2)).toMatchObject({
      round: 2, converged: false, missing_history: true, refuse_delta: true,
      convergence_reason: "missing-history", refuse_reason: expect.any(String),
    })
  }))

  test("resumes an exact head at its persisted metadata round instead of incrementing", () => withFixture(fixture => {
    persistRound(fixture, 1)
    persistRound(fixture, 2)
    expect(documentVerdict(fixture, 2, 1)).toMatchObject({
      round: 2, missing_history: false, refuse_delta: false, converged: true,
    })
  }))
})

describe("review verdict document counts and convergence", () => {
  test("the executor persists its fetch diagnostic and complete result with deterministic YAML keys and a computation timestamp", () => withFixture(async fixture => {
    persistDocument(fixture, 1, { findings: [finding(1, "spec", "major", { origin: "review-fix" })] })
    const execute = createVerdictExecutor(fixture.opts.reviewStateRoot, {}, { cwd: fixture.workspace,
      exec: async () => ({ code: 1, stdout: "", stderr: "HTTP 503: unavailable" }) })
    const result = JSON.parse(await execute({ op: "compute", reviewRoot: fixture.reviewRoot, owner: "example", name: "project", pr: 42, headSha: headSha(1),
      priorReviews: { ...priorReviews(0), complete_threads: false }, config: {} }))
    const path = join(fixture.workspace, fixture.reviewRoot, headSha(1), "verdict.yaml")
    expect(result.persisted).toBe(path)
    const { persisted, ...expected } = result
    const bytes = fs.readFileSync(path, "utf8")
    const stored = yaml.load(bytes, { schema: yaml.JSON_SCHEMA }) as Record<string, unknown>
    const { computed_at, ...actual } = stored
    expect(actual).toEqual(expected)
    expect(actual).toMatchObject({ ok: true, refuse_delta: true, refuse_reason: expect.stringContaining("fresh full review"), missing_history: true,
      history_source: "unavailable", history_diagnostic: { reason: "server-error", http_status: 503, api_calls: 1 },
      counts: { by_origin: { "review-fix": { spec: { major: 1 }, total: { major: 1 } } } } })
    expect(typeof computed_at).toBe("string")
    expect(Number.isFinite(Date.parse(computed_at as string))).toBe(true)
    expect(bytes).toBe(yaml.dump(stored, { indent: 2, sortKeys: true, noRefs: true, lineWidth: 1_800 }))
    expect(write_meta({ reviewRoot: fixture.reviewRoot, headSha: headSha(1), name: "verdict.yaml", meta: expected }, fixture.opts))
      .toEqual({ ok: false, reason: "unknown-record" })
    expect(write_meta({ reviewRoot: fixture.reviewRoot, headSha: headSha(1), meta: expected }, fixture.opts)).toMatchObject({ ok: true })
  }))

  test.each([false, true])("pointer-only metadata preserves history and exact-head rounds (local=%s)", local => withFixture(fixture => {
    if (local) fixture.reviewRoot = ".corvus/reviews/local-topic"
    const options = local ? { local: { repo: "project", branch: "topic" } } : {}
    for (const round of [1, 2]) {
      persistDocument(fixture, round, options)
      const result = documentVerdict(fixture, round, 0)
      expect(result).toMatchObject({ round, missing_history: false, converged: round === 2 })
      const { computed_at, ...stored } = yaml.load(fs.readFileSync(result.persisted, "utf8")) as Record<string, unknown>
      const { persisted, ...expected } = result
      expect(stored).toEqual(expected)
      expect(write_meta({ reviewRoot: fixture.reviewRoot, headSha: headSha(round), meta: {
        ...(local ? { mode: "local", repo: "project", branch: "topic", pr_number: null } : IDENTITY),
        schema_version: 1, head_sha: headSha(round), verdict_file: "verdict.yaml",
      } }, fixture.opts)).toMatchObject({ ok: true })
    }
    expect(documentVerdict(fixture, 2, 0)).toMatchObject({ round: 2, missing_history: false, converged: true })
    const path = join(fixture.workspace, fixture.reviewRoot, headSha(2), "verdict.yaml"), bytes = fs.readFileSync(path)
    expect(verdict(fixture, { priorReviews: priorReviews(0) })).toMatchObject({ round: 3, missing_history: false })
    expect(fs.readFileSync(path)).toEqual(bytes)
    fs.rmSync(path)
    expect(verdict(fixture, { priorReviews: priorReviews(0) })).toMatchObject({ missing_history: true, refuse_delta: true })
  }))

  test("counts retained unsuppressed findings by axis, severity and origin without projection copies", () => withFixture(fixture => {
    const findings = (Object.keys(SEVERITY) as Label[]).flatMap((label, index) => [
      finding(index + 1, "standards", label),
      finding(index * 2 + 1, "spec", label, { origin: "review-fix" }),
      finding(index * 2 + 2, "spec", label, { origin: "review-fix" }),
    ])
    for (const axis of ["standards", "spec"] as const) {
      findings.push(finding(100, axis, "major", { suppressed: true }), finding(101, axis, "nitpick", { suppressed: true }))
    }
    persistDocument(fixture, 1, { findings })
    expect(documentVerdict(fixture, 1).counts).toEqual({
      standards: labelCounts(1), spec: labelCounts(2), total: labelCounts(3), actionable_total: 12,
      by_origin: {
        "pr-code": { standards: labelCounts(1), spec: labelCounts(), total: labelCounts(1) },
        "review-fix": { standards: labelCounts(), spec: labelCounts(2), total: labelCounts(2) },
      },
    })
  }))

  for (const { label, minors, nits } of [{ label: "minor", minors: 7, nits: 0 }, { label: "nitpick", minors: 0, nits: 4 }]) {
    test(`rejects the aggregate ${label} cap across axes with a structured error`, () => withFixture(fixture => {
      persistDocument(fixture, 1, { findings: polishFindings(minors, nits) })
      expect(verdict(fixture, {
        headSha: headSha(1), priorReviews: priorReviews(0), config: { max_nits: 3, max_minors: 6 },
      })).toEqual({ ok: false, reason: "presentation-caps-exceeded" })
      expect(fs.existsSync(join(fixture.workspace, fixture.reviewRoot, headSha(1), "verdict.yaml"))).toBe(false)
    }))
  }

  test("converges with full coverage and two zero-blocker/critical/major rounds, allowing totals at both caps", () => withFixture(fixture => {
    persistRound(fixture, 1, { findings: [finding(1, "spec", "minor")] })
    persistDocument(fixture, 2, { findings: polishFindings(6, 3) })
    expect(documentVerdict(fixture, 2)).toMatchObject({
      round: 2, converged: true, missing_history: false, refuse_delta: false,
      counts: { total: { blocker: 0, critical: 0, major: 0, minor: 6, nitpick: 3 } },
      caps_applied: { max_nits: 3, max_minors: 6, totals: { minor: 6, nitpick: 3 } },
    })
  }))

  test("does not infer full coverage when the current coverage_complete field is absent", () => withFixture(fixture => {
    persistRound(fixture, 1)
    persistDocument(fixture, 2, { omitCoverageComplete: true })
    expect(documentVerdict(fixture, 2)).toMatchObject({
      round: 2, converged: false, missing_history: false, convergence_reason: "incomplete-coverage",
    })
  }))
})

function persistDualDocument(fixture: Fixture, round: number, document: ReturnType<typeof dualPassDocument>) {
  expect(write_document({ reviewRoot: fixture.reviewRoot, headSha: headSha(round), sections: [{ heading: "REVIEW_DOCUMENT",
    body: `\`\`\`yaml\n${yaml.dump({ REVIEW_DOCUMENT: document })}\`\`\`` }] }, fixture.opts)).toMatchObject({ ok: true })
}

describe("dual-pass unit settlement verdicts", () => {
  /** Oracle: complete source axes and unit references are snapshotted before changing
   * only presented findings/summary. The production verdict must count a retained
   * source-provenance representative once, on either primary axis, and reject a
   * repeated presented ID. Any mismatch fails; no mode/config disables the check.
   * This exercises document/count compatibility, not model equivalence judgment. */
  test.each(["standards", "spec"] as const)("shared %s-primary finding counts once with lossless source references; a doubled ID rejects", primary => withFixture(fixture => {
    const standards = dualFinding("standards", "plain", "correctness", primary === "spec" ? "minor" : "major")
    const spec = dualFinding("spec", "v3", "conventions", "major")
    spec.body += '\nRequirement: "Reject invalid inputs before dispatch" (docs/contract.md:7).'
    const document = dualPassDocument({ head: headSha(1), root: fixture.reviewRoot, findings: [standards, spec] })
    const sourceBefore = structuredClone(document.source_findings), unitsBefore = structuredClone(document.review_context.module_map.unit_results)
    const original = primary === "standards" ? standards : spec, other = primary === "standards" ? spec : standards
    const representative = { ...original, body: original.body + `\nAlso at: ${other.file}:${other.line_start}\nAlso breaks (${primary === "standards" ? "Spec" : "Standards"}): "Reject invalid inputs before dispatch" (docs/contract.md:7).` }
    const merge = { axes: ["standards", "spec"], kind: "cross_axis", finding_ids: [standards.id, spec.id], origins: [standards, spec].map(item => ({ id: item.id, pass_style: item.pass_style, dimension: item.dimension })),
      disposition: "merged", retained_id: representative.id, reason: "same evidenced defect and compatible fix", evidence: "src/example.ts:1", related_to: [] }
    Object.assign(document.review_context, { cross_pass_merge_log: [merge] })
    document.findings = [representative]
    document.summary = dualPassDocument({ head: headSha(1), root: fixture.reviewRoot, findings: [representative] }).summary
    for (const axis of ["standards", "spec"] as const) Object.assign(document.summary.by_axis[axis], { shared: axis === primary ? 0 : 1 })
    document.review_body += `\n## Standards\n${primary === "standards" ? "1 major" : "0 findings (+1 shared)"}\n## Spec\n${primary === "spec" ? "1 major" : "0 findings (+1 shared)"}`
    persistDualDocument(fixture, 1, document)
    const result = documentVerdict(fixture, 1)
    expect(result.counts).toMatchObject({ [primary]: { major: 1 }, [other.axis]: { major: 0, minor: 0 }, total: { major: 1, minor: 0 }, actionable_total: 1 })
    expect(document.summary.stats.total_findings).toBe(1)
    for (const axis of ["standards", "spec"] as const) expect(document.summary.by_axis[axis].stats.majors).toBe(result.counts[axis].major)
    expect(document.source_findings).toEqual(sourceBefore)
    expect(document.review_context.module_map.unit_results).toEqual(unitsBefore)
    expect(document.source_findings.totals.major + document.source_findings.totals.minor).toBe(2)
    expect(representative.body).not.toContain(other.id)
    document.findings.push({ ...representative })
    persistDualDocument(fixture, 1, document)
    expect(verdict(fixture, { headSha: headSha(1), priorReviews: priorReviews(0) })).toMatchObject({ ok: false, reason: "duplicate-finding" })
  }))

  test("short std/sec plain IDs settle across Standards, Spec and independent security without changing provenance", () => withFixture(fixture => {
    const findings = [dualFinding("standards", "plain", "correctness"), dualFinding("spec", "plain", "correctness"), dualFinding("standards", "plain", "security")]
    expect(findings.map(item => item.id)).toEqual(["logic-standards-plain-std-001", "logic-spec-plain-sec-001", "sec-standards-plain-sec-001"])
    const document = dualPassDocument({ head: headSha(1), root: fixture.reviewRoot, findings })
    persistDualDocument(fixture, 1, document)
    expect(documentVerdict(fixture, 1)).toMatchObject({ ok: true, counts: { standards: { minor: 2 }, spec: { minor: 1 }, total: { minor: 3 }, actionable_total: 3 } })
    const checkpoint = read_document({ reviewRoot: fixture.reviewRoot, headSha: headSha(1) }, fixture.opts)
    if (!checkpoint.ok) throw new Error(JSON.stringify(checkpoint))
    expect(yaml.load(checkpoint.sections[0].body.slice(8, -3))).toEqual({ REVIEW_DOCUMENT: document })
    for (const item of findings) expect(item.body).toStartWith(`[pass:plain][unit:whole_diff:${item.axis === "spec" || item.dimension === "security" ? "sec" : "std"}]`)
  }))

  for (const scenario of [
    { name: "successful plain pass with failed v3 contribution", successful: "plain", failed: "v3", dimension: "correctness" },
    { name: "successful v3 contribution with failed plain pass", successful: "v3", failed: "plain", dimension: "correctness" },
    { name: "partial failure of independent security", successful: "plain", failed: "v3", dimension: "security" },
  ] as const) test(scenario.name + " retains findings without clean projection or convergence", () => withFixture(fixture => {
    persistRound(fixture, 1)
    const findings = [dualFinding("standards", scenario.successful, scenario.dimension), dualFinding("spec", "plain", "correctness")]
    const options = { head: headSha(2), root: fixture.reviewRoot, round: 2, findings }
    const document = dualPassDocument({ ...options, failed: { pass_style: scenario.failed, axis: "standards", dimension: scenario.dimension } })
    persistDualDocument(fixture, 2, document)
    expect(document.source_findings.axis_results.standards[scenario.dimension]).toMatchObject({ status: "error", findings: [findings[0]] })
    expect(document.source_findings.axis_results.spec.correctness).toMatchObject({ status: "completed", findings: [findings[1]] })
    expect(document.source_findings.pass_results[scenario.dimension]).toMatchObject({ status: "error" })
    expect(document.source_findings.pass_results[scenario.dimension].findings).toBeUndefined()
    expect(document.source_findings.totals.minor).toBe(2)
    expect(documentVerdict(fixture, 2)).toMatchObject({ ok: true, missing_history: false, refuse_delta: false, converged: false,
      convergence_reason: "incomplete-coverage", counts: { standards: { minor: 1 }, spec: { minor: 1 }, total: { minor: 2 }, actionable_total: 2 } })
    const saved = read_document({ reviewRoot: fixture.reviewRoot, headSha: headSha(2) }, fixture.opts)
    if (!saved.ok) throw new Error("Expected checkpoint")
    expect(yaml.load(saved.sections[0].body.slice(8, -3))).toEqual({ REVIEW_DOCUMENT: document })
    // Incomplete required work also remains unavailable as future delta history.
    expect(verdict(fixture, { priorReviews: priorReviews(2) })).toMatchObject({ ok: true, missing_history: true, refuse_delta: true })
    // Repair just the failed contribution: identical retained minors now permit convergence.
    persistDualDocument(fixture, 2, dualPassDocument(options))
    expect(documentVerdict(fixture, 2)).toMatchObject({ converged: true, missing_history: false, counts: { total: { minor: 2 } } })
  }))

  test.each(["failed observation", "unattributed finding", "changed original", "nonempty error projection", "clean aggregate", "skipped finding",
    "missing slot", "invalid unit key", "invalid tier", "invalid pass style"])("rejects %s instead of promoting an observation or claiming complete coverage", mutation => withFixture(fixture => {
    const valid = dualFinding("standards", "plain", "correctness"), key = tupleKey("v3", "m001", "standards", "correctness")
    const document = dualPassDocument({ head: headSha(1), root: fixture.reviewRoot, findings: [valid],
      failed: { pass_style: "v3", axis: "standards", dimension: "correctness" } })
    const source = document.source_findings, unit = document.review_context.module_map.unit_results[key]
    if (mutation === "failed observation") unit.finding_ids.push(dualFinding("standards", "v3", "correctness").id)
    if (mutation === "unattributed finding") {
      const observation = dualFinding("standards", "v3", "correctness")
      source.axis_results.standards.correctness.findings.push(observation)
      document.findings.push(observation)
      source.totals.minor++
    }
    if (mutation === "changed original") source.axis_results.standards.correctness.findings = [{ ...valid, body: "abbreviated" }]
    if (mutation === "nonempty error projection") source.pass_results.correctness.findings = [{ ...valid, title: "wrong projection" }]
    if (mutation === "clean aggregate") source.axis_results.standards.correctness.status = "completed"
    if (mutation === "skipped finding") source.axis_results.standards.correctness.status = "skipped"
    if (mutation === "missing slot") Reflect.deleteProperty(source.axis_results.spec, "security")
    if (mutation === "invalid unit key") {
      delete document.review_context.module_map.unit_results[key]
      document.review_context.module_map.unit_results["v3:m001:standards:correctness"] = unit
    }
    if (mutation === "invalid tier") valid.tier = "unknown"
    if (mutation === "invalid pass style") valid.pass_style = "unknown" as PassStyle
    persistDualDocument(fixture, 1, document)
    expect(verdict(fixture, { code_head: headSha(1), priorReviews: priorReviews(0) })).toMatchObject({ ok: false })
    expect(fs.existsSync(join(fixture.workspace, fixture.reviewRoot, headSha(1), "verdict.yaml"))).toBe(false)
  }))

  test.each(["source axes", "projection", "retained findings"] as const)("reports missing-unit-contributions for pass_style in %s without reconstructing units", location => withFixture(fixture => {
    const item = dualFinding("standards", "plain", "correctness")
    const document = dualPassDocument({ head: headSha(1), root: fixture.reviewRoot })
    Reflect.deleteProperty(document.review_context, "module_map")
    if (location === "source axes") document.source_findings.axis_results.standards.correctness.findings = [item]
    if (location === "projection") document.source_findings.pass_results.correctness.findings = [item]
    if (location === "retained findings") document.findings = [item]
    persistDualDocument(fixture, 1, document)
    const path = join(fixture.workspace, fixture.reviewRoot, headSha(1), "REVIEW_DOCUMENT.md"), before = fs.readFileSync(path)
    expect(verdict(fixture, { code_head: headSha(1), priorReviews: priorReviews(0) }))
      .toEqual({ ok: false, reason: "missing-unit-contributions" })
    expect(fs.readFileSync(path)).toEqual(before)
    expect(fs.existsSync(join(fixture.workspace, fixture.reviewRoot, headSha(1), "verdict.yaml"))).toBe(false)
  }))

  test("a round without unit results cannot be clean current evidence or clean history even after its findings are filtered out", () => withFixture(fixture => {
    const document = dualPassDocument({ head: headSha(1), root: fixture.reviewRoot, findings: [dualFinding("standards", "plain", "correctness")] })
    Reflect.deleteProperty(document.review_context.module_map, "unit_results")
    document.findings = []
    persistDualDocument(fixture, 1, document)
    expect(write_meta({ reviewRoot: fixture.reviewRoot, headSha: headSha(1), meta: {
      ...IDENTITY, schema_version: 1, head_sha: headSha(1), series_round: 1,
    } }, fixture.opts)).toMatchObject({ ok: true })
    expect(verdict(fixture, { code_head: headSha(1), priorReviews: priorReviews(0) }))
      .toEqual({ ok: false, reason: "missing-unit-contributions" })
    expect(fs.existsSync(join(fixture.workspace, fixture.reviewRoot, headSha(1), "verdict.yaml"))).toBe(false)
    expect(verdict(fixture, { priorReviews: priorReviews(1) })).toMatchObject({ ok: true, missing_history: true, refuse_delta: true })
    persistDualDocument(fixture, 2, dualPassDocument({ head: headSha(2), root: fixture.reviewRoot, round: 2 }))
    expect(documentVerdict(fixture, 2)).toMatchObject({ ok: true, converged: false, missing_history: true, refuse_delta: true,
      convergence_reason: "missing-history", counts: { actionable_total: 0 } })
  }))

  test.each(["missing", "null", "array", "string"] as const)("a findings-free module_map with %s unit_results returns missing-unit-contributions instead of a clean verdict", mutation => withFixture(fixture => {
    persistRound(fixture, 1)
    const document = dualPassDocument({ head: headSha(2), root: fixture.reviewRoot, round: 2 })
    Reflect.deleteProperty(document.review_context.module_map, "unit_results")
    if (mutation !== "missing") Object.assign(document.review_context.module_map, { unit_results: mutation === "null" ? null : mutation === "array" ? [] : "external" })
    expect(document.findings).toEqual([])
    persistDualDocument(fixture, 2, document)
    expect(verdict(fixture, { code_head: headSha(2), priorReviews: priorReviews(1) }))
      .toEqual({ ok: false, reason: "missing-unit-contributions" })
    expect(fs.existsSync(join(fixture.workspace, fixture.reviewRoot, headSha(2), "verdict.yaml"))).toBe(false)
    expect(write_meta({ reviewRoot: fixture.reviewRoot, headSha: headSha(2), meta: {
      ...IDENTITY, schema_version: 1, head_sha: headSha(2), series_round: 2,
    } }, fixture.opts)).toMatchObject({ ok: true })
    persistDualDocument(fixture, 3, dualPassDocument({ head: headSha(3), root: fixture.reviewRoot, round: 3 }))
    expect(documentVerdict(fixture, 3)).toMatchObject({ ok: true, converged: false, missing_history: true, refuse_delta: true,
      convergence_reason: "missing-history", counts: { actionable_total: 0 } })
  }))

  test("legacy findings-free documents without module_map or pass_style retain clean-round compatibility", () => withFixture(fixture => {
    persistRound(fixture, 1)
    const document = dualPassDocument({ head: headSha(2), root: fixture.reviewRoot, round: 2 })
    Reflect.deleteProperty(document.review_context, "module_map")
    persistDualDocument(fixture, 2, document)
    expect(documentVerdict(fixture, 2)).toMatchObject({ ok: true, converged: true, missing_history: false,
      counts: { actionable_total: 0 } })
  }))

  test.each(["unit inheritance", "raw report Finding", "nested ledger", "module map"] as const)("a << key in %s returns invalid-unit-contributions and cannot supply a clean round", location => withFixture(fixture => {
    persistRound(fixture, 1)
    const item = dualFinding("standards", "plain", "correctness")
    const document = dualPassDocument({ head: headSha(2), root: fixture.reviewRoot, round: 2, findings: [item] })
    const moduleMap = document.review_context.module_map, key = tupleKey("plain", "std", "standards", "correctness")
    const unit = moduleMap.unit_results[key]
    if (location === "unit inheritance") {
      Object.assign(moduleMap, { raw_reports: [unit] })
      Object.assign(moduleMap.unit_results, { [key]: { "<<": unit } })
    }
    if (location === "raw report Finding") { Object.assign(item, { "<<": { confidence: 0.9 } }); Object.assign(moduleMap, { raw_reports: [item] }) }
    if (location === "nested ledger") Object.assign(moduleMap, { coverage_ledger: [{ evidence: [{ "<<": { coverage_mode: "full" } }] }] })
    if (location === "module map") Object.assign(moduleMap, { "<<": { gaps: [] } })
    const source = yaml.dump({ REVIEW_DOCUMENT: document }).replace(/^(\s*)'<<':/gm, "$1<<:")
    expect(write_document({ reviewRoot: fixture.reviewRoot, headSha: headSha(2), sections: [{ heading: "REVIEW_DOCUMENT",
      body: `\`\`\`yaml\n${source}\`\`\`` }] }, fixture.opts)).toMatchObject({ ok: true, warnings: ["invalid-unit-contributions"] })
    const path = join(fixture.workspace, fixture.reviewRoot, headSha(2), "REVIEW_DOCUMENT.md"), bytes = fs.readFileSync(path)
    expect(verdict(fixture, { code_head: headSha(2), priorReviews: priorReviews(1) }))
      .toEqual({ ok: false, reason: "invalid-unit-contributions" })
    expect(fs.readFileSync(path)).toEqual(bytes)
    expect(fs.existsSync(join(fixture.workspace, fixture.reviewRoot, headSha(2), "verdict.yaml"))).toBe(false)
    expect(write_meta({ reviewRoot: fixture.reviewRoot, headSha: headSha(2), meta: {
      ...IDENTITY, schema_version: 1, head_sha: headSha(2), series_round: 2,
    } }, fixture.opts)).toMatchObject({ ok: true })
    persistDualDocument(fixture, 3, dualPassDocument({ head: headSha(3), root: fixture.reviewRoot, round: 3 }))
    expect(documentVerdict(fixture, 3)).toMatchObject({ converged: false, missing_history: true, refuse_delta: true, convergence_reason: "missing-history" })
  }))

  test("merge-key diagnostics take precedence when inherited unit_results are also missing", () => withFixture(fixture => {
    const document = dualPassDocument({ head: headSha(1), root: fixture.reviewRoot })
    const inherited = { unit_results: document.review_context.module_map.unit_results }
    Reflect.deleteProperty(document.review_context.module_map, "unit_results")
    Object.assign(document.review_context.module_map, { "<<": inherited })
    persistDualDocument(fixture, 1, document)
    expect(verdict(fixture, { code_head: headSha(1), priorReviews: priorReviews(0) }))
      .toEqual({ ok: false, reason: "invalid-unit-contributions" })
  }))

  for (const field of ["status", "reason", "summary", "finding_ids"] as const) test.each(["missing", "wrong type"] as const)(
    `unit-local ${field} %s returns invalid-unit-contributions, not generic coverage`, mutation => withFixture(fixture => {
      const document = dualPassDocument({ head: headSha(1), root: fixture.reviewRoot })
      const unit = document.review_context.module_map.unit_results[tupleKey("plain", "std", "standards", "correctness")]
      if (mutation === "missing") Reflect.deleteProperty(unit, field)
      else Object.assign(unit, { [field]: null })
      persistDualDocument(fixture, 1, document)
      expect(verdict(fixture, { code_head: headSha(1), priorReviews: priorReviews(0) }))
        .toEqual({ ok: false, reason: "invalid-unit-contributions" })
      expect(fs.existsSync(join(fixture.workspace, fixture.reviewRoot, headSha(1), "verdict.yaml"))).toBe(false)
    }),
  )

  test.each(["null", "array", "scalar"] as const)("a %s unit record returns invalid-unit-contributions", mutation => withFixture(fixture => {
    const document = dualPassDocument({ head: headSha(1), root: fixture.reviewRoot })
    Object.assign(document.review_context.module_map.unit_results, { [tupleKey("plain", "std", "standards", "correctness")]:
      mutation === "null" ? null : mutation === "array" ? [] : 1 })
    persistDualDocument(fixture, 1, document)
    expect(verdict(fixture, { code_head: headSha(1), priorReviews: priorReviews(0) })).toEqual({ ok: false, reason: "invalid-unit-contributions" })
  }))

  test.each(["empty", "nonempty"] as const)("a row with %s findings is rejected instead of accepting duplicate Finding copies", mutation => withFixture(fixture => {
    const document = dualPassDocument({ head: headSha(1), root: fixture.reviewRoot })
    Object.assign(document.review_context.module_map.unit_results[tupleKey("plain", "std", "standards", "correctness")], {
      findings: mutation === "empty" ? [] : [dualFinding("standards", "plain", "correctness")],
    })
    persistDualDocument(fixture, 1, document)
    expect(verdict(fixture, { code_head: headSha(1), priorReviews: priorReviews(0) })).toEqual({ ok: false, reason: "invalid-unit-contributions" })
  }))

  for (const field of ["status", "reason", "summary"] as const) test.each(["axis", "projection"] as const)(
    `aggregate ${field} defects in %s remain invalid-coverage`, location => withFixture(fixture => {
      const document = dualPassDocument({ head: headSha(1), root: fixture.reviewRoot })
      const aggregate = location === "axis" ? document.source_findings.axis_results.standards.correctness : document.source_findings.pass_results.correctness
      Object.assign(aggregate, { [field]: null })
      persistDualDocument(fixture, 1, document)
      expect(verdict(fixture, { code_head: headSha(1), priorReviews: priorReviews(0) })).toEqual({ ok: false, reason: "invalid-coverage" })
    }),
  )

  test("lossless plain YAML anchors and aliases without merge keys remain readable and count normally", () => withFixture(fixture => {
    persistRound(fixture, 1)
    const document = dualPassDocument({ head: headSha(2), root: fixture.reviewRoot, round: 2, findings: [dualFinding("standards", "plain", "correctness")] })
    const key = tupleKey("plain", "std", "standards", "correctness")
    Object.assign(document.review_context.module_map, { raw_reports: [document.review_context.module_map.unit_results[key]] })
    const source = yaml.dump({ REVIEW_DOCUMENT: document })
    expect(source).toMatch(/&ref_[0-9]+/)
    expect(source).toMatch(/\*ref_[0-9]+/)
    const decoded = yaml.load(source, { schema: yaml.JSON_SCHEMA }) as { REVIEW_DOCUMENT: typeof document }
    expect(decoded.REVIEW_DOCUMENT).toEqual(document)
    expect(decoded.REVIEW_DOCUMENT.review_context.module_map.raw_reports[0]).toBe(decoded.REVIEW_DOCUMENT.review_context.module_map.unit_results[key])
    persistDualDocument(fixture, 2, document)
    expect(documentVerdict(fixture, 2)).toMatchObject({ converged: true, missing_history: false, counts: { total: { minor: 1 } } })
  }))

  test.each(["missing limitation", "paraphrased limitation", "missing Review limits", "invalid condensation flag"] as const)("rejects a condensed ledger with %s as invalid-ledger-disclosure", mutation => withFixture(fixture => {
    const document = dualPassDocument({ head: headSha(1), root: fixture.reviewRoot })
    const limitation = "Coverage ledger rows and probe receipts remain in immutable report r1."
    document.review_context.ledger_condensed = true
    document.review_context.ledger_limitation = limitation
    if (mutation === "missing limitation") document.review_context.ledger_limitation = ""
    if (mutation === "paraphrased limitation") document.review_body += "\nLedger and receipts are available in r1."
    if (mutation === "missing Review limits") document.review_body = document.review_body.replace("Review limits", "Coverage") + `\n${limitation}`
    if (mutation === "invalid condensation flag") Object.assign(document.review_context, { ledger_condensed: "true" })
    persistDualDocument(fixture, 1, document)
    expect(verdict(fixture, { code_head: headSha(1), priorReviews: priorReviews(0) }))
      .toEqual({ ok: false, reason: "invalid-ledger-disclosure" })
    expect(fs.existsSync(join(fixture.workspace, fixture.reviewRoot, headSha(1), "verdict.yaml"))).toBe(false)
  }))

  test("accepts a condensed ledger when its limitation appears verbatim in the review body", () => withFixture(fixture => {
    const document = dualPassDocument({ head: headSha(1), root: fixture.reviewRoot })
    document.review_context.ledger_condensed = true
    document.review_context.ledger_limitation = "Coverage ledger rows remain in immutable report r1."
    document.review_body += `\n${document.review_context.ledger_limitation}`
    persistDualDocument(fixture, 1, document)
    expect(documentVerdict(fixture, 1)).toMatchObject({ ok: true, counts: { actionable_total: 0 } })
  }))

  test("full dual-pass maps derive status-only projection findings and can converge", () => withFixture(fixture => {
    persistRound(fixture, 1)
    const findings = [dualFinding("standards", "plain", "correctness"), dualFinding("standards", "v3", "correctness")]
    const document = dualPassDocument({ head: headSha(2), root: fixture.reviewRoot, round: 2, findings })
    persistDualDocument(fixture, 2, document)
    expect(document.source_findings.pass_results.correctness.findings).toBeUndefined()
    expect(documentVerdict(fixture, 2)).toMatchObject({ converged: true, counts: { total: { minor: 2 }, actionable_total: 2 } })
  }))

  test.each(["dangling", "unreferenced", "double in row", "double across rows", "wrong tuple", "non-completed IDs"] as const)("ID-based settlement rejects %s IDs", mutation => withFixture(fixture => {
    const item = dualFinding("standards", "plain", "correctness")
    const other = dualFinding("standards", "v3", "correctness")
    const document = dualPassDocument({ head: headSha(1), root: fixture.reviewRoot, findings: [item, other] })
    const units = document.review_context.module_map.unit_results
    const plain = units[tupleKey("plain", "std", "standards", "correctness")], v3 = units[tupleKey("v3", "m001", "standards", "correctness")]
    if (mutation === "dangling") plain.finding_ids = [item.id.replace(/001$/, "999")]
    if (mutation === "unreferenced") plain.finding_ids = []
    if (mutation === "double in row") plain.finding_ids.push(item.id)
    if (mutation === "double across rows") v3.finding_ids.push(item.id)
    if (mutation === "wrong tuple") { plain.finding_ids = [other.id]; v3.finding_ids = [item.id] }
    if (mutation === "non-completed IDs") plain.status = "error"
    persistDualDocument(fixture, 1, document)
    expect(verdict(fixture, { code_head: headSha(1), priorReviews: priorReviews(0) })).toEqual({ ok: false, reason: "invalid-unit-contributions" })
  }))

  test("finding ID and unit row ordering are set equality, not author-copy equality", () => withFixture(fixture => {
    const first = dualFinding("standards", "plain", "correctness"), second = { ...first, id: first.id.replace(/001$/, "002") }
    const document = dualPassDocument({ head: headSha(1), root: fixture.reviewRoot, findings: [first, second] })
    const units = document.review_context.module_map.unit_results
    units[tupleKey("plain", "std", "standards", "correctness")].finding_ids.reverse()
    document.review_context.module_map.unit_results = Object.fromEntries(Object.entries(units).reverse())
    persistDualDocument(fixture, 1, document)
    expect(documentVerdict(fixture, 1)).toMatchObject({ ok: true, counts: { total: { minor: 2 } } })
  }))

  test.each(["absent", "exact", "empty completed", "wrong order", "wrong object", "nonarray", "error empty", "error exact", "error wrong", "wrong status"] as const)("projection variant %s follows the status-only contract", variant => withFixture(fixture => {
    const findings = [dualFinding("standards", "plain", "correctness"), dualFinding("spec", "v3", "correctness")]
    const document = dualPassDocument({ head: headSha(1), root: fixture.reviewRoot, findings,
      ...(variant.startsWith("error") ? { failed: { pass_style: "v3", axis: "standards", dimension: "correctness" } as const } : {}) })
    const projected = document.source_findings.pass_results.correctness
    if (variant === "exact" || variant === "error exact") projected.findings = findings
    if (variant === "empty completed" || variant === "error empty") projected.findings = []
    if (variant === "wrong order") projected.findings = [...findings].reverse()
    if (variant === "wrong object" || variant === "error wrong") projected.findings = [{ ...findings[0], title: "wrong" }]
    if (variant === "nonarray") Object.assign(projected, { findings: {} })
    if (variant === "wrong status") projected.status = "error"
    persistDualDocument(fixture, 1, document)
    if (["absent", "exact", "error empty", "error exact"].includes(variant)) expect(documentVerdict(fixture, 1)).toMatchObject({ ok: true, counts: { total: { minor: 2 } } })
    else expect(verdict(fixture, { code_head: headSha(1), priorReviews: priorReviews(0) })).toEqual({ ok: false,
      reason: variant === "wrong status" ? "invalid-projection" : "invalid-document" })
  }))

  test.each(["matching", "missing row", "unplanned row", "absent plan", "other head", "legacy input", "input head differs", "malformed plan", "missing payload", "extra payload", "invalid yaml"] as const)("parent-only head-scoped unit-plan.yaml: %s", scenario => withFixture(fixture => {
    const document = dualPassDocument({ head: headSha(1), root: fixture.reviewRoot })
    const plan = Object.keys(document.review_context.module_map.unit_results).map(key => JSON.parse(key))
    if (scenario === "missing row" || scenario === "input head differs") plan.push(["v3", "q002", "spec", "correctness"])
    if (scenario === "unplanned row") plan.pop()
    if (scenario === "other head") plan.push(["v3", "q002", "spec", "correctness"])
    if (scenario !== "absent plan" && scenario !== "legacy input") expect(write_meta({ reviewRoot: fixture.reviewRoot,
      headSha: headSha(scenario === "other head" ? 99 : 1), name: "unit-plan.yaml", meta: { unit_plan: plan } }, fixture.opts)).toMatchObject({ ok: true })
    if (scenario === "legacy input") fs.mkdirSync(join(fixture.workspace, fixture.reviewRoot), { recursive: true })
    if (scenario === "legacy input") fs.writeFileSync(join(fixture.workspace, fixture.reviewRoot, "review-input.json"), JSON.stringify({ head_sha: headSha(1),
      unit_plan: [["v3", "q999", "spec", "correctness"]] }))
    if (scenario === "input head differs") fs.writeFileSync(join(fixture.workspace, fixture.reviewRoot, "review-input.json"), JSON.stringify({ head_sha: headSha(99) }))
    const path = join(fixture.workspace, fixture.reviewRoot, headSha(1), "unit-plan.yaml")
    if (scenario === "malformed plan") fs.writeFileSync(path, "unit_plan: not-an-array\n")
    if (scenario === "missing payload") fs.writeFileSync(path, "{}\n")
    if (scenario === "extra payload") fs.writeFileSync(path, yaml.dump({ unit_plan: plan, unexpected: true }))
    if (scenario === "invalid yaml") fs.writeFileSync(path, "unit_plan: [\n")
    persistDualDocument(fixture, 1, document)
    if (["missing row", "input head differs", "unplanned row", "malformed plan", "missing payload", "extra payload", "invalid yaml"].includes(scenario)) expect(verdict(fixture, { code_head: headSha(1), priorReviews: priorReviews(0) }))
      .toEqual({ ok: false, reason: scenario === "missing row" || scenario === "input head differs" ? "missing-unit-contributions" : "invalid-unit-contributions" })
    else expect(documentVerdict(fixture, 1)).toMatchObject({ ok: true, counts: { actionable_total: 0 } })
  }))

  test.each(["matching", "missing row", "primary precedence", "malformed primary"] as const)("head plan reads the validated legacy namespace with %s", scenario => withFixture(fixture => {
    const legacy_root = ".corvus/reviews/example__project__pr42"
    const document = dualPassDocument({ head: headSha(1), root: fixture.reviewRoot })
    persistDualDocument(fixture, 1, document)
    const plan = Object.keys(document.review_context.module_map.unit_results).map(key => JSON.parse(key))
    if (scenario === "missing row" || scenario === "primary precedence") plan.push(["v3", "q999", "spec", "correctness"])
    expect(write_meta({ reviewRoot: fixture.reviewRoot, headSha: headSha(1), name: "unit-plan.yaml", meta: { unit_plan: plan } }, fixture.opts)).toMatchObject({ ok: true })
    fs.mkdirSync(join(fixture.workspace, ".corvus/reviews"), { recursive: true })
    fs.renameSync(join(fixture.workspace, fixture.reviewRoot), join(fixture.workspace, legacy_root))
    const legacyPlan = fs.readFileSync(join(fixture.workspace, legacy_root, headSha(1), "unit-plan.yaml"))
    if (scenario === "primary precedence" || scenario === "malformed primary") {
      persistDualDocument(fixture, 1, document)
      expect(write_meta({ reviewRoot: fixture.reviewRoot, headSha: headSha(1), name: "unit-plan.yaml", meta: {
        unit_plan: Object.keys(document.review_context.module_map.unit_results).map(key => JSON.parse(key)),
      } }, fixture.opts)).toMatchObject({ ok: true })
      if (scenario === "malformed primary") fs.writeFileSync(join(fixture.workspace, fixture.reviewRoot, headSha(1), "unit-plan.yaml"), "unit_plan: null\n")
    }
    const result = verdict(fixture, { code_head: headSha(1), priorReviews: priorReviews(0), legacy_root })
    if (scenario === "missing row" || scenario === "malformed primary") expect(result).toEqual({ ok: false,
      reason: scenario === "missing row" ? "missing-unit-contributions" : "invalid-unit-contributions" })
    else expect(result).toMatchObject({ ok: true, counts: { actionable_total: 0 } })
    expect(fs.readFileSync(join(fixture.workspace, legacy_root, headSha(1), "unit-plan.yaml"))).toEqual(legacyPlan)
  }))

  test("an undispatched failed unit needs no fabricated report or attempt and cannot erase its successful sibling", () => withFixture(fixture => {
    const document = dualPassDocument({ head: headSha(1), root: fixture.reviewRoot, findings: [dualFinding("standards", "plain", "correctness")],
      failed: { pass_style: "v3", axis: "standards", dimension: "correctness" } })
    Object.assign(document.review_context.module_map.unit_results[tupleKey("v3", "m001", "standards", "correctness")], { report_id: null, attempt: 0 })
    expect(document.review_context.module_map.unit_results[tupleKey("v3", "m001", "standards", "correctness")])
      .toMatchObject({ status: "error", attempt: 0, report_id: null, finding_ids: [] })
    expect(write_meta({ reviewRoot: fixture.reviewRoot, headSha: headSha(1), name: "unit-plan.yaml", meta: {
      unit_plan: Object.keys(document.review_context.module_map.unit_results).map(key => JSON.parse(key)),
    } }, fixture.opts)).toMatchObject({ ok: true })
    persistDualDocument(fixture, 1, document)
    expect(documentVerdict(fixture, 1)).toMatchObject({ ok: true, converged: false, counts: { standards: { minor: 1 }, total: { minor: 1 } } })
  }))
})

describe("review verdict containment", () => {
  test("verdict writes reject symlinks, write errors and readback mismatch without returning success", () => withFixture(fixture => {
    persistDocument(fixture, 1)
    const path = join(fixture.workspace, fixture.reviewRoot, headSha(1), "verdict.yaml")
    const outside = join(fixture.workspace, "outside.yaml")
    fs.writeFileSync(outside, "untouched")
    fs.symlinkSync(outside, path)
    const input = { headSha: headSha(1), priorReviews: priorReviews(0) }
    expect(verdict(fixture, input)).toEqual({ ok: false, reason: "symlink-target" })
    expect(fs.readFileSync(outside, "utf8")).toBe("untouched")
    fs.unlinkSync(path)
    for (const mode of ["write-error", "readback-mismatch"]) {
      fixture.opts.fs = { ...fs,
        writeFileSync: (file, bytes, options) => {
          if (mode === "write-error") throw new Error("injected write failure")
          fs.writeFileSync(file, bytes, options)
        },
        readFileSync: file => file === path ? Buffer.from("corrupt readback") : fs.readFileSync(file),
      }
      expect(verdict(fixture, input)).toEqual({ ok: false, reason: mode })
      expect(fs.readdirSync(join(fixture.workspace, fixture.reviewRoot, headSha(1))).some(name => name.endsWith(".tmp"))).toBe(false)
    }
  }))

  test("rejects reviewRoot escapes with a valid identity before creating storage", () => withFixture(fixture => {
    for (const reviewRoot of ["../example__project__pr42", join(fixture.workspace, "outside", "example__project__pr42")]) {
      expect(verdict(fixture, { reviewRoot, priorReviews: priorReviews(0) })).toEqual({ ok: false, reason: "path-outside-root" })
    }
    expect(fs.readdirSync(fixture.workspace)).toEqual([])
  }))
})

describe("local review namespaces and verdicts", () => {
  const branch = "feat/x y@z"
  const reviewRoot = ".corvus/reviews/local-feat-x-y-z"
  const emptyPrior = (): PrResult<PrData["reviews"]> => ({ ...priorReviews(0), api_calls: 0 })

  test("derives the local repo namespace with one hyphen per non-slug branch character", () => {
    expect(localReviewNamespace("project", branch)).toBe("local__project__feat-x-y-z")
  })

  test("accepts a local root with empty prior reviews and no persisted history as round 1", () => withFixture(fixture => {
    expect(verdict(fixture, { reviewRoot, priorReviews: emptyPrior() })).toEqual({
      ok: true, round: 1, refuse_delta: false, missing_history: false, history_source: "local",
    })
    expect(fs.readdirSync(fixture.workspace)).toEqual([])
  }))

  test.each([branch, null])("accepts current local document identity for branch %s", localBranch => withFixture(fixture => {
    const localFixture = {
      ...fixture, reviewRoot: `.corvus/reviews/local-${(localBranch ?? headSha(1)).replace(/[^A-Za-z0-9._-]/g, "-")}`,
    }
    persistDocument(localFixture, 1, { local: { repo: "project", branch: localBranch } })
    expect(verdict(localFixture, { headSha: headSha(1), priorReviews: emptyPrior() })).toMatchObject({
      ok: true, round: 1, missing_history: false, refuse_delta: false,
      converged: false, convergence_reason: "no-previous-round", counts: { total: labelCounts() },
    })
  }))

  test("rejects a local checkpoint belonging to another branch namespace", () => withFixture(fixture => {
    const localFixture = { ...fixture, reviewRoot }
    persistDocument(localFixture, 1, { local: { repo: "project", branch: "other" } })
    expect(verdict(localFixture, { headSha: headSha(1), priorReviews: emptyPrior() })).toEqual({
      ok: false, reason: "document-identity-mismatch",
    })
  }))

  test("does not treat incomplete or remote prior reviews as complete empty local history", () => withFixture(fixture => {
    for (const prior of [{ ...emptyPrior(), complete_threads: false }, priorReviews(1)]) {
      expect(verdict(fixture, { reviewRoot, priorReviews: prior })).toMatchObject({
        ok: true, round: 1, missing_history: true, refuse_delta: true, refuse_reason: expect.any(String),
      })
    }
    expect(fs.readdirSync(fixture.workspace)).toEqual([])
  }))

  test("acquires a lock and persists a document under a local root in temporary review storage", () => withFixture(fixture => {
    const now = "2026-01-01T12:00:00.000Z"
    const lock = acquire({ reviewRoot, runId: "local-run" }, { ...fixture.opts, now: () => new Date(now) })
    expect(lock).toEqual({ ok: true, state: "acquired", path: join(fixture.workspace, reviewRoot, "lock.yaml"), started_at: now })
    const sections = [{ heading: "Local Review", body: "Review the local changes without posting." }]
    expect(write_document({ reviewRoot, headSha: headSha(1), sections }, fixture.opts)).toMatchObject({
      ok: true, path: join(fixture.workspace, reviewRoot, headSha(1), "REVIEW_DOCUMENT.md"),
    })
    expect(read_document({ reviewRoot, headSha: headSha(1) }, fixture.opts)).toMatchObject({ ok: true, sections })
    expect(fs.readdirSync(join(fixture.workspace, reviewRoot)).sort()).toEqual([headSha(1), "lock.yaml"])
  }))
})

describe("committed review state verdict identity", () => {
  const v2 = (round: number, root = REVIEW_ROOT) => `<!-- corvus-review v2 path=${root} head=${headSha(round)} round=${round} -->`

  test.each([1, 2])("parses v%i markers in current documents and prior reviews", version => withFixture(fixture => {
    const bodyMarker = version === 1 ? marker(2) : v2(2)
    expect(parseReviewMarker(`${bodyMarker}\n${BODY}`)).toEqual({
      head: headSha(2), marker: bodyMarker, ...(version === 2 ? { path: REVIEW_ROOT, round: 2 } : {}),
    })
    persistRound(fixture, 1)
    persistDocument(fixture, 2, { bodyMarker })
    const prior = priorReviews(1)
    if (!prior.ok) throw new Error("Expected complete prior reviews")
    if (version === 2) prior.reviews[0] = { ...prior.reviews[0], body: `${v2(1)}\n${BODY}`, body_marker: v2(1), commit_id: headSha(99) }
    expect(verdict(fixture, { code_head: headSha(2), priorReviews: prior }))
      .toMatchObject({ ok: true, round: 2, missing_history: false, converged: true })
  }))

  test("new roots require invocation identity and reject mismatching PR, owner, or marker path", () => withFixture(fixture => {
    const input = { reviewRoot: fixture.reviewRoot, config: {}, headSha: headSha(1), priorReviews: priorReviews(0) }
    persistDocument(fixture, 1, { bodyMarker: v2(1) })
    expect(compute(input, fixture.opts)).toEqual({ ok: false, reason: "invalid-review-identity" })
    expect(verdict(fixture, { ...input, pr: 43 })).toEqual({ ok: false, reason: "invalid-review-identity" })
    expect(verdict(fixture, { ...input, owner: "other" })).toEqual({ ok: false, reason: "document-identity-mismatch" })
    expect(verdict(fixture, input)).toMatchObject({ ok: true, round: 1 })
    persistDocument(fixture, 1, { bodyMarker: v2(1, ".corvus/reviews/pr42") })
    expect(verdict(fixture, input)).toEqual({ ok: false, reason: "document-identity-mismatch" })
  }))

  test("resumes by code_head when invocation, document, and metadata observe a newer state tip", () => withFixture(fixture => {
    persistRound(fixture, 1)
    persistDocument(fixture, 2, { rawHead: headSha(99), bodyMarker: v2(2) })
    expect(write_meta({ reviewRoot: fixture.reviewRoot, headSha: headSha(2), meta: {
      ...IDENTITY, schema_version: 1, head_sha: headSha(99), code_head: headSha(2), series_round: 2,
    } }, fixture.opts)).toMatchObject({ ok: true })
    expect(verdict(fixture, { headSha: headSha(99), code_head: headSha(2), priorReviews: priorReviews(1) }))
      .toMatchObject({ ok: true, round: 2, missing_history: false, converged: true,
        persisted: join(fixture.workspace, fixture.reviewRoot, headSha(2), "verdict.yaml") })
    expect(fs.existsSync(join(fixture.workspace, fixture.reviewRoot, headSha(99)))).toBe(false)
  }))

  test("parses legacy root identity, reads its history unchanged, and writes resumed verdicts only to the new root", () => withFixture(fixture => {
    persistRound(fixture, 1)
    persistRound(fixture, 2)
    const legacy_root = ".corvus/reviews/example__project__pr42"
    const legacy = join(fixture.workspace, legacy_root)
    fs.mkdirSync(join(fixture.workspace, ".corvus/reviews"), { recursive: true })
    fs.renameSync(join(fixture.workspace, fixture.reviewRoot), legacy)
    const paths = [1, 2].flatMap(round => ["meta.yaml", "REVIEW_DOCUMENT.md"].map(file => join(legacy, headSha(round), file)))
    const before = paths.map(path => fs.readFileSync(path))
    expect(compute({ reviewRoot: legacy_root, config: {}, priorReviews: priorReviews(2) }, fixture.opts))
      .toEqual({ ok: true, round: 3, missing_history: false, refuse_delta: false, history_source: "fetched" })
    expect(verdict(fixture, { legacy_root, code_head: headSha(2), priorReviews: priorReviews(2) }))
      .toMatchObject({ ok: true, round: 2, missing_history: false, converged: true,
        persisted: join(fixture.workspace, fixture.reviewRoot, headSha(2), "verdict.yaml") })
    expect(paths.map(path => fs.readFileSync(path))).toEqual(before)
    for (const round of [1, 2]) expect(fs.readdirSync(join(legacy, headSha(round))).sort()).toEqual(["REVIEW_DOCUMENT.md", "meta.yaml"])
    expect(fs.readdirSync(join(fixture.workspace, fixture.reviewRoot, headSha(2)))).toEqual(["verdict.yaml"])
  }))

  test("rejects malformed v2 marker paths and rounds rather than treating them as valid history", () => {
    for (const value of [v2(1, ".corvus/tasks/../reviews/pr42"), v2(1).replace("round=1", "round=0"), `prefix ${v2(1)}`, v2(1) + " trailing"]) {
      expect(parseReviewMarker(value)).toBeUndefined()
    }
  })
})
