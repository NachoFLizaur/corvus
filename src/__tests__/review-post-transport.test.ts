import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { canonicalize, freeze, preview, type CandidateRequest } from "../review-payload"
import { post, type PostExec } from "../review-post"

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

test.each([false, true])("long frozen body reaches the shim-blocked post unchanged (inline=%s)", async inline => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "corvus-post-transport-")))
  directories.push(directory)
  const reviewStateRoot = join(directory, ".corvus"), root = join(reviewStateRoot, "reviews/pr8")
  mkdirSync(root, { recursive: true })
  const head = "a".repeat(40), body = "Review detail ✓ ".repeat(250)
  const candidate: CandidateRequest = { commit_id: head, event: "COMMENT", body,
    comments: inline ? [{ path: "x", line: 1, side: "RIGHT", body: "Inline detail" }] : [] }
  const candidatePath = join(root, "candidate.json"), artifactPath = join(root, "post-request.json")
  writeFileSync(candidatePath, canonicalize(candidate))
  const frozen = freeze(candidatePath, artifactPath, { reviewStateRoot })
  if (!frozen.ok) throw new Error(JSON.stringify(frozen))
  expect(body.length).toBeGreaterThan(3000)
  expect(frozen.fitted).toBe(false)
  expect(preview(artifactPath, frozen.sha256, { reviewStateRoot })).toMatchObject({ ok: true, body, comments: candidate.comments })
  const bytes = readFileSync(artifactPath)
  expect(bytes.toString().split("\n").some(line => line.length > 2000)).toBe(true)
  const forwarded = join(directory, "forwarded"), audit = join(directory, "audit.jsonl"), stub = join(directory, "gh")
  writeFileSync(stub, '#!/bin/bash\nprintf "forwarded\\n" >> "$POST_FORWARD_RECORD"\nexit 97\n', { mode: 0o700 })
  const calls: string[][] = []
  const exec: PostExec = async argv => {
    calls.push([...argv])
    if (argv[3] === "GET" && calls.length === 1) {
      expect(argv).toEqual(["gh", "api", "--method", "GET", "repos/owner/repo/pulls/8", "-H", "Accept: application/vnd.github+json"])
      return { code: 0, stdout: JSON.stringify({ head: { sha: head } }), stderr: "" }
    }
    if (argv[3] === "GET") {
      expect(argv).toEqual(["gh", "api", "--method", "GET", "--paginate", "--slurp", `repos/owner/repo/commits/${head}`, "-H", "Accept: application/vnd.github+json"])
      return { code: 0, stdout: JSON.stringify([{ sha: head, parents: [], commit: { message: "Product change" }, files: [] }]), stderr: "" }
    }
    expect(argv).toEqual(["gh", "api", "--method", "POST", "repos/owner/repo/pulls/8/reviews", "--input",
      realpathSync(artifactPath), "-H", "Accept: application/vnd.github+json"])
    expect(readFileSync(argv[argv.indexOf("--input") + 1])).toEqual(bytes)
    const result = Bun.spawnSync(["bash", resolve(import.meta.dirname, "../../scripts/gh-readonly-shim.sh"), ...argv.slice(1)], {
      env: { ...process.env, CORVUS_SMOKE_REAL_GH: stub, CORVUS_SMOKE_GH_AUDIT: audit, POST_FORWARD_RECORD: forwarded },
    })
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toStartWith("CORVUS_SMOKE_MUTATION_BLOCKED ")
    return { code: result.exitCode ?? 1, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
  }
  expect(await post({ artifactPath, expectedSha256: frozen.sha256, repo: { owner: "owner", name: "repo" }, prNumber: 8,
    headSha: head, event: "COMMENT" }, { reviewStateRoot, exec })).toEqual({ outcome: "unknown", reason: "transport-error", tool_api_calls: 3 })
  expect(calls.map(argv => argv[3])).toEqual(["GET", "GET", "POST"])
  expect(readFileSync(audit, "utf8").trim().split("\n").map(line => JSON.parse(line)))
    .toEqual([expect.objectContaining({ marker: "CORVUS_SMOKE_MUTATION_BLOCKED", decision: "blocked", reason_class: "write",
      rule: expect.any(String), argv: calls[2].slice(1), redacted: [] })])
  expect(existsSync(forwarded)).toBe(false)
  expect(readFileSync(artifactPath)).toEqual(bytes)
})
