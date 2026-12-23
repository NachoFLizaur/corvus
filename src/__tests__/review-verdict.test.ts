import { expect, test } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createVerdictExecutor } from "../review-verdict"

test("executor identity, operation and containment failures precede authentication", async () => {
  const workspace = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "corvus-verdict-")))
  try {
    let calls = 0
    const execute = createVerdictExecutor(join(workspace, ".corvus"), {}, {
      exec: async () => { calls++; throw new Error("Network forbidden") },
    })
    const args = { op: "compute", intent: "history", reviewRoot: ".corvus/reviews/pr42", owner: "example", name: "project", pr: 42, config: {} }
    for (const [input, reason] of [
      [{ ...args, pr: 43 }, "invalid-review-identity"], [{ ...args, op: "other" }, "invalid-op"],
      [{ ...args, reviewRoot: "../example__project__pr42" }, "path-outside-root"],
      [{ ...args, legacy_root: ".corvus/reviews/other__project__pr42" }, "invalid-review-identity"],
      [{ ...args, legacy_root: "../example__project__pr42" }, "path-outside-root"],
      [{ ...args, config: { max_nits: -1 } }, "invalid-config"], [{ ...args, config: { max_minors: 0 } }, "invalid-config"],
    ] as const) expect(JSON.parse(await execute(input))).toEqual({ ok: false, reason })
    expect(calls).toBe(0)
    expect(fs.readdirSync(workspace)).toEqual([])
  } finally { fs.rmSync(workspace, { recursive: true, force: true }) }
})
