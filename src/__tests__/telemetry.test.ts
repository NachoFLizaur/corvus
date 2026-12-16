import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createTelemetryExecutor,
  executeTelemetry,
  isTelemetryCallerAllowed,
  parsePlanMetadata,
  parseTelemetryJsonl,
  type GateTelemetryRecord,
  type TelemetrySummarizeSuccess,
  type TelemetryWriteSuccess,
} from "../telemetry"

function makeRepo(planBody = "# Plan: demo\n\n**Depth**: standard — routine\n**Tests**: deferred\n**Status**: [~] In Progress\n\n## Intent\nDemo.\n", feature = "demo") {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "corvus-telemetry-")))
  const repo = join(base, "repo")
  mkdirSync(repo)
  const featureDir = join(repo, ".corvus", "tasks", feature)
  mkdirSync(featureDir, { recursive: true })
  const planPath = join(featureDir, "PLAN.md")
  writeFileSync(planPath, planBody)
  const telemetryPath = join(featureDir, "telemetry.jsonl")
  return { base, repo, featureDir, planPath, telemetryPath, dispose: () => rmSync(base, { recursive: true, force: true }) }
}

function initGitRepo(dir: string): void {
  const env = { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" }
  execFileSync("git", ["init", "-q"], { cwd: dir, env })
  writeFileSync(join(dir, "README.md"), "init\n")
  execFileSync("git", ["add", "README.md"], { cwd: dir, env })
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir, env })
}

describe("parsePlanMetadata", () => {
  test("reads Depth and Tests from the PLAN.md header before the first H2", () => {
    expect(parsePlanMetadata("# Plan: x\n**Depth**: deep — high blast radius\n**Tests**: none\n## Intent\n**Depth**: quick\n")).toEqual({
      depth: "deep",
      tests: "none",
    })
  })

  test("returns nulls when header fields are absent", () => {
    expect(parsePlanMetadata("# Plan: x\n## Intent\n**Depth**: standard\n")).toEqual({ depth: null, tests: null })
  })
})

describe("corvus_telemetry caller and boundary enforcement", () => {
  test("admits only corvus and corvus-auto and fails closed before argument checks or I/O", () => {
    expect(isTelemetryCallerAllowed("corvus")).toBe(true)
    expect(isTelemetryCallerAllowed("corvus-auto")).toBe(true)
    const f = makeRepo()
    try {
      const exec = createTelemetryExecutor({ directory: f.repo })
      for (const caller of ["task-planner", "corvus-review", "corvus-review-auto", "code-quality", "unknown", "", undefined, null, { agent: "corvus" }]) {
        const res = JSON.parse(exec({ op: "summarize", planPath: f.planPath, agent: "corvus", caller: "corvus" }, caller))
        expect(res).toEqual({ ok: false, reason: "caller-not-allowed" })
      }
      expect(existsSync(f.telemetryPath)).toBe(false)
    } finally { f.dispose() }
  })

  test("rejects malformed arguments before creating telemetry.jsonl or probing disk", () => {
    const f = makeRepo()
    try {
      expect(executeTelemetry({ op: "record_gate", planPath: "" }, "corvus", { directory: f.repo })).toEqual({ ok: false, reason: "invalid-field" })
      expect(executeTelemetry({ op: "summarize", planPath: "" }, "corvus", { directory: f.repo })).toEqual({ ok: false, reason: "invalid-plan-path" })
      expect(executeTelemetry({ op: "bogus", planPath: f.planPath }, "corvus", { directory: f.repo })).toEqual({ ok: false, reason: "invalid-op" })
      expect(executeTelemetry({
        op: "record_anomaly", planPath: f.planPath, run_id: "r1", event_id: "e1",
        kind: "transport-empty", agent: "code-quality", recovered: true, note: "secret-leak",
      }, "corvus", { directory: f.repo })).toEqual({ ok: false, reason: "invalid-arguments" })
      expect(existsSync(f.telemetryPath)).toBe(false)
    } finally { f.dispose() }
  })

  test("never creates missing task directories and rejects parent-directory self-hosted paths", () => {
    const f = makeRepo()
    try {
      const missingFeature = join(f.repo, ".corvus", "tasks", "phantom", "PLAN.md")
      expect(executeTelemetry({
        op: "record_anomaly", planPath: missingFeature, run_id: "r1", event_id: "e1",
        kind: "transport-empty", agent: "code-explorer", recovered: false,
      }, "corvus", { directory: f.repo })).toEqual({ ok: false, reason: "plan-not-found" })
      expect(existsSync(join(f.repo, ".corvus", "tasks", "phantom"))).toBe(false)

      const parentCorvusPlan = join(f.base, ".corvus", "tasks", "self-hosted", "PLAN.md")
      mkdirSync(join(f.base, ".corvus", "tasks", "self-hosted"), { recursive: true })
      writeFileSync(parentCorvusPlan, "# Plan: self-hosted\n**Depth**: quick\n**Tests**: deferred\n")
      expect(executeTelemetry({ op: "summarize", planPath: parentCorvusPlan }, "corvus", { directory: f.repo })).toEqual({
        ok: false, reason: "path-outside-root",
      })
    } finally { f.dispose() }
  })

  test("accepts dotted/mixed-case feature slugs matching review-sync component grammar", () => {
    const f = makeRepo(undefined, "v2.1_Feature-A")
    try {
      const res = executeTelemetry({
        op: "record_anomaly", planPath: f.planPath, run_id: "run-1", event_id: "ev-1",
        kind: "cancelled-dispatch", phase: "4a", agent: "code-implementer", recovered: true,
      }, "corvus-auto", { directory: f.repo }) as TelemetryWriteSuccess
      expect(res.ok).toBe(true)
      expect(res.feature).toBe("v2.1_Feature-A")
    } finally { f.dispose() }
  })

  test("resolves plans inside a linked git worktree from the main repository session", () => {
    const f = makeRepo()
    try {
      initGitRepo(f.repo)
      const wt = join(f.base, "linked-wt")
      execFileSync("git", ["worktree", "add", "-q", "-b", "feat/linked", wt], { cwd: f.repo })
      const wtDir = join(wt, ".corvus", "tasks", "linked-feat")
      mkdirSync(wtDir, { recursive: true })
      const wtPlan = join(wtDir, "PLAN.md")
      writeFileSync(wtPlan, "# Plan: linked-feat\n**Depth**: quick\n**Tests**: none\n")

      const res = executeTelemetry({
        op: "record_gate", planPath: wtPlan, run_id: "r1", event_id: "r1:4b:P1:1",
        gate: "4b", phase: "P1", iteration: 1, verdict: "PASS", execution: "lightweight",
      }, "corvus", { directory: f.repo }) as TelemetryWriteSuccess
      expect(res.ok).toBe(true)
      expect(res.path).toBe(join(realpathSync(wt), ".corvus", "tasks", "linked-feat", "telemetry.jsonl"))
      const [line] = parseTelemetryJsonl(readFileSync(res.path, "utf8")).records
      expect(line).toMatchObject({ feature: "linked-feat", depth: "quick", tests: "none", execution: "lightweight" })
    } finally { f.dispose() }
  })

  test("rejects symlinked plans, symlinked telemetry files, and hard-linked telemetry files", () => {
    const f = makeRepo()
    try {
      const outside = join(f.base, "outside.jsonl")
      writeFileSync(outside, "")
      symlinkSync(outside, f.telemetryPath)
      expect(executeTelemetry({
        op: "record_anomaly", planPath: f.planPath, run_id: "r1", event_id: "e1",
        kind: "policy-violation", agent: "code-implementer", recovered: true,
      }, "corvus", { directory: f.repo })).toEqual({ ok: false, reason: "symlink-target" })
      expect(executeTelemetry({ op: "summarize", planPath: f.planPath }, "corvus", { directory: f.repo })).toEqual({
        ok: false, reason: "symlink-target",
      })
      rmSync(f.telemetryPath)

      writeFileSync(f.telemetryPath, "")
      linkSync(f.telemetryPath, join(f.base, "hardlink.jsonl"))
      expect(executeTelemetry({
        op: "record_anomaly", planPath: f.planPath, run_id: "r1", event_id: "e1",
        kind: "policy-violation", agent: "code-implementer", recovered: true,
      }, "corvus", { directory: f.repo })).toEqual({ ok: false, reason: "hardlink-target" })
      rmSync(join(f.base, "hardlink.jsonl"))
      rmSync(f.telemetryPath)

      const symPlanDir = join(f.repo, ".corvus", "tasks", "sym-feat")
      mkdirSync(symPlanDir, { recursive: true })
      const realPlan = join(f.base, "real-plan.md")
      writeFileSync(realPlan, "# Plan: sym\n")
      symlinkSync(realPlan, join(symPlanDir, "PLAN.md"))
      expect(executeTelemetry({ op: "summarize", planPath: join(symPlanDir, "PLAN.md") }, "corvus", { directory: f.repo })).toEqual({
        ok: false, reason: "symlink-target",
      })
    } finally { f.dispose() }
  })
})

describe("gate invariants, novelty derivation, deduplication, and crash resilience", () => {
  test("enforces per-gate verdict, class, execution, and blocking invariants", () => {
    const f = makeRepo()
    try {
      const opts = { directory: f.repo }
      expect(executeTelemetry({
        op: "record_gate", planPath: f.planPath, run_id: "r1", event_id: "e1",
        gate: "plan-review", iteration: 1, review_cycle: 1, review_mode: "cross-model",
        verdict: "PASS",
      }, "corvus", opts)).toEqual({ ok: false, reason: "invalid-verdict" })

      expect(executeTelemetry({
        op: "record_gate", planPath: f.planPath, run_id: "r1", event_id: "e1",
        gate: "plan-review", iteration: 1, review_cycle: 1, review_mode: "cross-model",
        verdict: "OK", stalled: true,
      }, "corvus", opts)).toEqual({ ok: false, reason: "invalid-field" })

      expect(executeTelemetry({
        op: "record_gate", planPath: f.planPath, run_id: "r1", event_id: "e1",
        gate: "4b", phase: "P1", iteration: 2, verdict: "PASS", execution: "lightweight",
      }, "corvus", opts)).toEqual({ ok: false, reason: "invalid-execution" })

      expect(executeTelemetry({
        op: "record_gate", planPath: f.planPath, run_id: "r1", event_id: "e1",
        gate: "4b", phase: "P1", iteration: 1, verdict: "FAIL", execution: "dispatched",
        findings: [{ key: "T1:bad", class: "ux", blocking: true }],
      }, "corvus", opts)).toEqual({ ok: false, reason: "invalid-class" })

      expect(executeTelemetry({
        op: "record_gate", planPath: f.planPath, run_id: "r1", event_id: "e1",
        gate: "5b", iteration: 1, verdict: "NEEDS_IMPROVEMENT",
        findings: [{ key: "T1:ux", class: "ux", blocking: true }],
      }, "corvus", opts)).toEqual({ ok: false, reason: "invalid-field" })

      expect(existsSync(f.telemetryPath)).toBe(false)
    } finally { f.dispose() }
  })

  test("derives new_findings_count per run, deduplicates retries, and isolates multi-run summaries", () => {
    const f = makeRepo()
    try {
      let tick = 0
      const opts = { directory: f.repo, now: () => new Date(Date.UTC(2026, 11, 15, 10, 0, tick++)) }

      const g1 = executeTelemetry({
        op: "record_gate", planPath: f.planPath, run_id: "r1", event_id: "r1:3.5:c1:1",
        gate: "plan-review", iteration: 1, review_cycle: 1, review_mode: "cross-model", verdict: "REJECT",
        findings: [
          { key: "wrong-reference@T1", class: "wrong-reference", blocking: true },
          { key: "unowned-surface@T2", class: "unowned-surface", blocking: true },
        ],
      }, "corvus", opts) as TelemetryWriteSuccess
      expect(g1).toMatchObject({ ok: true, duplicate: false, new_findings_count: 2 })

      const dupSameId = executeTelemetry({
        op: "record_gate", planPath: f.planPath, run_id: "r1", event_id: "r1:3.5:c1:1",
        gate: "plan-review", iteration: 1, review_cycle: 1, review_mode: "cross-model", verdict: "REJECT",
        findings: [
          { key: "wrong-reference@T1", class: "wrong-reference", blocking: true },
          { key: "unowned-surface@T2", class: "unowned-surface", blocking: true },
        ],
      }, "corvus", opts) as TelemetryWriteSuccess
      expect(dupSameId).toMatchObject({ ok: true, duplicate: true, bytes: 0, new_findings_count: 2 })

      const dupDiffId = executeTelemetry({
        op: "record_gate", planPath: f.planPath, run_id: "r1", event_id: "r1:3.5:c1:1-retry",
        gate: "plan-review", iteration: 1, review_cycle: 1, review_mode: "cross-model", verdict: "REJECT",
        findings: [
          { key: "wrong-reference@T1", class: "wrong-reference", blocking: true },
          { key: "unowned-surface@T2", class: "unowned-surface", blocking: true },
        ],
      }, "corvus", opts) as TelemetryWriteSuccess
      expect(dupDiffId).toMatchObject({ ok: true, duplicate: true, bytes: 0, new_findings_count: 2 })

      const g2 = executeTelemetry({
        op: "record_gate", planPath: f.planPath, run_id: "r1", event_id: "r1:3.5:c1:2",
        gate: "plan-review", iteration: 2, review_cycle: 1, review_mode: "cross-model", verdict: "REJECT", stalled: true,
        findings: [
          { key: "wrong-reference@T1", class: "wrong-reference", blocking: true },
          { key: "adr-contradiction@T3", class: "adr-contradiction", blocking: true },
        ],
      }, "corvus", opts) as TelemetryWriteSuccess
      expect(g2).toMatchObject({ ok: true, duplicate: false, new_findings_count: 1 })

      const r1End = executeTelemetry({
        op: "record_run", planPath: f.planPath, run_id: "r1", event_id: "r1:end",
        outcome: "halted", terminal_phase: "3.5", tasks: 3, phases: 1,
      }, "corvus", opts) as TelemetryWriteSuccess
      expect(r1End.summary).toMatchObject({
        run_id: "r1",
        status: "halted",
        terminal_phase: "3.5",
        gate_counts: { "plan-review": 2, "4b": 0, "5a": 0, "5b": 0 },
        new_findings_by_gate: { "plan-review": 3, "4b": 0, "5a": 0, "5b": 0 },
        blocking_findings_by_gate: { "plan-review": 4, "4b": 0, "5a": 0, "5b": 0 },
      })

      const r2Gate = executeTelemetry({
        op: "record_gate", planPath: f.planPath, run_id: "r2", event_id: "r2:4b:P1:1",
        gate: "4b", phase: "P1", iteration: 1, verdict: "FAIL", execution: "dispatched",
        findings: [{ key: "wrong-reference@T1", class: "contract-mismatch", blocking: true }],
        failing_tasks: ["T1"],
      }, "corvus-auto", opts) as TelemetryWriteSuccess
      expect(r2Gate).toMatchObject({ ok: true, duplicate: false, new_findings_count: 1 })

      const summary = executeTelemetry({ op: "summarize", planPath: f.planPath }, "corvus", opts) as TelemetrySummarizeSuccess
      expect(summary.ok).toBe(true)
      expect(summary.exists).toBe(true)
      expect(summary.runs).toHaveLength(2)
      expect(summary.runs[0]).toMatchObject({ run_id: "r1", status: "halted" })
      expect(summary.runs[1]).toMatchObject({
        run_id: "r2",
        status: "open",
        gate_counts: { "plan-review": 0, "4b": 1, "5a": 0, "5b": 0 },
        new_findings_by_gate: { "plan-review": 0, "4b": 1, "5a": 0, "5b": 0 },
      })
    } finally { f.dispose() }
  })

  test("repairs a torn trailing line with a leading newline and counts malformed lines on read", () => {
    const f = makeRepo()
    try {
      writeFileSync(f.telemetryPath, '{"schema_version":1,"broken":')
      const res = executeTelemetry({
        op: "record_gate", planPath: f.planPath, run_id: "r1", event_id: "r1:5a:1",
        gate: "5a", iteration: 1, verdict: "PASS", execution: "dispatched",
      }, "corvus", { directory: f.repo }) as TelemetryWriteSuccess
      expect(res).toMatchObject({ ok: true, duplicate: false, malformed_lines: 1 })

      const raw = readFileSync(f.telemetryPath, "utf8")
      const lines = raw.split("\n")
      expect(lines[0]).toBe('{"schema_version":1,"broken":')
      const parsed = JSON.parse(lines[1]) as GateTelemetryRecord
      expect(parsed).toMatchObject({ type: "gate", gate: "5a", verdict: "PASS", depth: "standard", tests: "deferred" })

      const summary = executeTelemetry({ op: "summarize", planPath: f.planPath }, "corvus", { directory: f.repo }) as TelemetrySummarizeSuccess
      expect(summary.malformed_lines).toBe(1)
      expect(summary.runs).toHaveLength(1)
    } finally { f.dispose() }
  })

  test("summarize does not create telemetry.jsonl when absent and rejects oversized files", () => {
    const f = makeRepo()
    try {
      const empty = executeTelemetry({ op: "summarize", planPath: f.planPath }, "corvus", { directory: f.repo }) as TelemetrySummarizeSuccess
      expect(empty).toEqual({
        ok: true, exists: false, path: f.telemetryPath, feature: "demo", depth: "standard", tests: "deferred", runs: [], malformed_lines: 0,
      })
      expect(existsSync(f.telemetryPath)).toBe(false)

      writeFileSync(f.telemetryPath, "x".repeat(1_048_577))
      expect(executeTelemetry({ op: "summarize", planPath: f.planPath }, "corvus", { directory: f.repo })).toEqual({
        ok: false, reason: "file-too-large",
      })
    } finally { f.dispose() }
  })
})
