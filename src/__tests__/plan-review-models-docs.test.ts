import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { PLAN_REVIEW_MODELS_REASONS, PLAN_REVIEW_MODELS_TOOL } from "../plan-review-models"

const ROOT = resolve(import.meta.dir, "../..")
const read = (path: string) => readFileSync(resolve(ROOT, path), "utf-8")
const WORKFLOW_REASON = "tool-unavailable"
const RECORD = "docs/decisions/0016-plan-review-models-from-host.md"
const toolReasons: readonly string[] = PLAN_REVIEW_MODELS_REASONS
const reasons = [...toolReasons, WORKFLOW_REASON]
const RETIRED = ["model-malformed", "planner_model", "reviewer_model"]

describe("plan-review model check documentation", () => {
  test("the exported reason set is non-empty and excludes the workflow-recorded reason", () => {
    expect(toolReasons.length).toBeGreaterThan(0)
    expect(toolReasons).not.toContain(WORKFLOW_REASON)
  })

  test("README's cross-model section names the tool, every outcome and reason code and its references, and no retired token", () => {
    const section = read("README.md").split("### Cross-model plan review (recommended)\n")[1]?.split(/\n#{1,3} /)[0] ?? ""
    expect(section).not.toBe("")
    for (const reason of reasons) expect(section, reason).toContain(`\`${reason}\``)
    expect(section).toContain("review_mode")
    for (const mode of ["cross-model", "same-model", "unverified"]) expect(section, mode).toContain(`\`${mode}\``)
    expect(section).toContain(`\`${PLAN_REVIEW_MODELS_TOOL}\``)
    expect(section).toContain("(skill/corvus-phase-0/SKILL.md#plan-review-model-check)")
    expect(section).toContain(`(${RECORD})`)
    for (const token of RETIRED) expect(section, token).not.toContain(token)
  })

  test("the decision record is proposed and names the tool and every reason code, and no retired token", () => {
    expect(existsSync(resolve(ROOT, RECORD))).toBe(true)
    const record = read(RECORD)
    const frontmatter = record.match(/^---\r?\n([^]*?)\r?\n---(?:\r?\n|$)/)?.[1] ?? ""
    expect(frontmatter).toMatch(/^id: ADR-0016$/m)
    expect(frontmatter).toMatch(/^status: proposed$/m)
    for (const reason of reasons) expect(record, reason).toContain(`\`${reason}\``)
    expect(record).toContain(`\`${PLAN_REVIEW_MODELS_TOOL}\``)
    for (const token of RETIRED) expect(record, token).not.toContain(token)
  })

  test("the 0.12.0 changelog entry names the tool", () => {
    const entry = read("CHANGELOG.md").split("\n## 0.12.0 — ")[1]?.split(/\n## /)[0] ?? ""
    expect(entry).toContain(`\`${PLAN_REVIEW_MODELS_TOOL}\``)
  })
})
