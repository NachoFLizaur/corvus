import { afterEach, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createPrExecutor, type PrExecResult, type PrInput } from "../review-pr"
import { push, resolve as resolveSync } from "../review-sync"
import { load } from "js-yaml"

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

function expectOrdered(text: string, ...literals: string[]) {
  let previous = -1
  for (const literal of literals) {
    const index = text.indexOf(literal)
    expect(index, `Missing literal: ${JSON.stringify(literal)}`).toBeGreaterThanOrEqual(0)
    expect(index, `Out-of-order literal: ${JSON.stringify(literal)}`).toBeGreaterThan(previous)
    previous = index
  }
}

test("v2 preflight re-reads lazy agent registration after scoped plugin initialization", () => {
  const directory = mkdtempSync(join(tmpdir(), "corvus-lazy-agents-"))
  directories.push(directory)
  const harness = readFileSync(resolve(import.meta.dirname, "../../scripts/smoke-review.sh"), "utf8")
  const helpers = harness.slice(harness.indexOf("die()"), harness.indexOf("usage()"))
  expectOrdered(harness, 'smoke_v2_plugin_state "$WORK/fixture"', "\npreflight_v2_agents\n")
  const cli = join(directory, "host")
  writeFileSync(cli, '#!/bin/bash\nif [[ -e "$WORK/read-once" ]]; then printf \'[{"id":"corvus-review-auto"}]\\n\'; else touch "$WORK/read-once"; printf \'[{"id":"build"}]\\n\'; fi\n')
  chmodSync(cli, 0o700)
  const result = Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${helpers}\npreflight_v2_agents`], {
    env: { ...process.env, WORK: directory, SMOKE_WORK: directory, CLI: cli, AGENT_ID: "corvus-review-auto", SMOKE_AGENT_ID: "corvus-review-auto" },
  })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(JSON.parse(readFileSync(join(directory, "agents.json"), "utf8"))).toEqual([{ id: "corvus-review-auto" }])
})

test.each(["opencode.json", "opencode.jsonc"])("live config digest detects creation of formerly absent ~/.opencode/%s", name => {
  const directory = mkdtempSync(join(tmpdir(), "corvus-live-digest-"))
  directories.push(directory)
  mkdirSync(join(directory, ".opencode"))
  const script = resolve(import.meta.dirname, "../../scripts/host.sh")
  const digest = () => {
    const result = Bun.spawnSync(["bash", "-c", 'source "$1"; smoke_live_digest', "bash", script], {
      env: { ...process.env, HOME: directory, SMOKE_ORIGINAL_CONFIG: join(directory, ".config"), CLI: process.execPath },
    })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    return result.stdout.toString()
  }
  const before = digest()
  writeFileSync(join(directory, ".opencode", name), "{}\n")
  expect(digest()).not.toBe(before)
  rmSync(join(directory, ".opencode", name))
  expect(digest()).toBe(before)
})

test.each(["installed shim", "forwarding regression", "rejection without audit"])("owned POST sentinel probe: %s", kind => {
  const directory = mkdtempSync(join(tmpdir(), "corvus-shim-probe-"))
  directories.push(directory)
  const shim = join(directory, "gh"), output = join(directory, "probe"), liveAudit = join(directory, "live-audit")
  writeFileSync(liveAudit, "live audit must stay unchanged\n")
  writeFileSync(shim, kind === "installed shim" ? readFileSync(resolve(import.meta.dirname, "../../scripts/gh-readonly-shim.sh"))
    : kind === "forwarding regression" ? '#!/bin/bash\nexec "$CORVUS_SMOKE_REAL_GH" "$@"\n'
    : '#!/bin/bash\nprintf "CORVUS_SMOKE_MUTATION_BLOCKED no audit\\n" >&2\nexit 1\n')
  const result = Bun.spawnSync(["bash", resolve(import.meta.dirname, "../../scripts/probe-gh-shim.sh"), shim, output], {
    env: { ...process.env, CORVUS_SMOKE_GH_AUDIT: liveAudit, CORVUS_SMOKE_REAL_GH: "/must/not/execute" },
  })
  expect(result.exitCode, result.stderr.toString()).toBe(kind === "installed shim" ? 0 : 6)
  const evidence = JSON.parse(readFileSync(join(output, "result.json"), "utf8"))
  expect(evidence.ok).toBe(kind === "installed shim")
  expect(evidence.forwardedBytes).toBe(kind === "forwarding regression" ? "forwarded\n".length : 0)
  expect(readFileSync(liveAudit, "utf8")).toBe("live audit must stay unchanged\n")
  if (kind === "installed shim") {
    expect(evidence).toMatchObject({ exitCode: 1, rejected: true, forwardedBytes: 0 })
    const audit = readFileSync(join(output, "audit.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line))
    expect(audit).toEqual([{ marker: "CORVUS_SMOKE_MUTATION_BLOCKED", argv: ["api", "--method", "POST",
      "repos/corvus-sentinel/network-free/pulls/1/reviews", "--input", join(realpathSync(output), "sentinel.json"), "-H", "Accept: application/vnd.github+json"] }])
  }
})

test.each([
  { intake: "url", crossRepo: false }, { intake: "branch", crossRepo: false }, { intake: "local", crossRepo: false },
  { intake: "url", crossRepo: true }, { intake: "branch", crossRepo: true },
] as const)("$intake harness seeds PR refs with crossRepo=$crossRepo; branch preflight uses the exact shim argv", async ({ intake, crossRepo }) => {
  const directory = mkdtempSync(join(tmpdir(), "corvus-harness-sync-"))
  directories.push(directory)
  const workspace = join(directory, "fixture"), bin = join(directory, "bin")
  mkdirSync(workspace)
  mkdirSync(bin)
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: workspace })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    return result.stdout.toString().trim()
  }
  git("init", "-b", "main")
  writeFileSync(join(workspace, "README.md"), "Fixture\n")
  writeFileSync(join(workspace, ".gitignore"), ".corvus/\n")
  git("add", "README.md", ".gitignore")
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "Product fixture")
  const head = git("rev-parse", "HEAD"), branch = intake === "local" ? "smoke/local-fixture" : "topic/pr8"
  if (!crossRepo) git("branch", branch)
  const source = join(directory, "source.git")
  git("clone", "--bare", workspace, source)
  git("--git-dir", source, "update-ref", "refs/pull/8/head", head)
  git("remote", "add", "origin", source)
  if (crossRepo) expect(Bun.spawnSync(["git", "--git-dir", source, "show-ref", "--verify", `refs/heads/${branch}`]).exitCode).not.toBe(0)
  const real = join(directory, "real-gh"), audit = join(directory, "gh-audit.log")
  writeFileSync(real, '#!/bin/bash\n[[ "$GH_REPO" == NachoFLizaur/corvus && "$(git config "branch.$BRANCH.remote")" == github && "$(git config "branch.$BRANCH.merge")" == refs/pull/8/head ]] || exit 2\nprintf \'{"number":%s,"headRefName":"%s","url":"https://github.com/NachoFLizaur/corvus/pull/8","state":"OPEN"}\\n\' "$FAKE_PR" "$BRANCH"\n')
  chmodSync(real, 0o700)
  writeFileSync(join(bin, "gh"), readFileSync(resolve(import.meta.dirname, "../../scripts/gh-readonly-shim.sh")))
  chmodSync(join(bin, "gh"), 0o700)
  const harness = readFileSync(resolve(import.meta.dirname, "../../scripts/smoke-review.sh"), "utf8")
  const helpers = harness.slice(harness.indexOf("die()"), harness.indexOf("usage()"))
  const env = { ...process.env, AGENT: "auto", ROOT: resolve(import.meta.dirname, "../.."), CORVUS_SMOKE_REAL_GIT: Bun.which("git")!, PATH: `${bin}:${process.env.PATH}`, WORK: directory, SMOKE_WORK: directory, OWNER: "NachoFLizaur", REPO: "corvus", NUMBER: "8",
    BRANCH: branch, INTAKE: intake, GH_REPO: "NachoFLizaur/corvus", CORVUS_SMOKE_REAL_GH: real, CORVUS_SMOKE_GH_AUDIT: audit, FAKE_PR: "8" }
  const setup = Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${helpers}\n[[ "$INTAKE" == local ]] || seed_pr_branch\nif [[ "$INTAKE" == url ]]; then git checkout --detach "$BRANCH"; else git checkout "$BRANCH"; fi\nprepare_sync_remotes\npreflight_branch_pr`], { cwd: workspace, env })
  expect(setup.exitCode, setup.stderr.toString()).toBe(0)
  expect(git("remote").split("\n")).toEqual(["github", "origin"])
  expect(git("remote", "get-url", "--push", "origin")).toBe(join(directory, "bare.git"))
  expect(git("remote", "get-url", "--push", "github")).toBe("DISABLED_PUSH_SENTINEL")
  expect(git("config", "user.email")).toBe("corvus-smoke@example.invalid")
  expect(readFileSync(join(directory, "bare-tip-before"), "utf8")).toBe(head + "\n")
  if (intake === "local") expect(git("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}")).toBe(`origin/${branch}`)
  if (intake === "branch") {
    expect(git("config", `branch.${branch}.remote`)).toBe("github")
    expect(git("config", `branch.${branch}.merge`)).toBe("refs/pull/8/head")
    expect(JSON.parse(readFileSync(audit, "utf8").trim()).argv).toEqual(["pr", "view", "--json", "number,url,headRefName,state"])
    const failed = Bun.spawnSync(["bash", "-c", `${helpers}\npreflight_branch_pr`], { cwd: workspace, env: { ...env, FAKE_PR: "9" } })
    expect(failed.exitCode).toBe(4)
    expect(failed.stderr.toString()).toContain("did not resolve PR #8")
  }
  const pr = intake === "local" ? { name: "corvus", number: null, branch } : { owner: "NachoFLizaur", name: "corvus", number: 8, isCrossRepository: crossRepo }
  const resolved = await resolveSync({ cwd: workspace, pr, changed_files: ["README.md"] })
  expect(resolved).toMatchObject({ ok: true, remote: "origin" })
  if (!resolved.ok) throw new Error(resolved.reason)
  if (intake === "url") git("checkout", "--detach", head)
  mkdirSync(join(workspace, resolved.root), { recursive: true })
  writeFileSync(join(workspace, resolved.root, "meta.yaml"), `code_head: ${head}\n`)
  git("config", "commit.gpgsign", "false")
  const synced = await push({ cwd: workspace, root: resolved.root, head_sha: head, branch, remote: resolved.remote, pr })
  if (crossRepo) {
    expect(synced).toEqual({ synced: false, reason: "fork", git_calls: 2 })
    expect(git("rev-parse", "HEAD")).toBe(head)
    expect(git("diff", "--cached", "--name-only")).toBe("")
  } else {
    expect(synced).toMatchObject({ synced: true })
    expect(git("diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD")).toBe(`${resolved.root}/meta.yaml`)
  }
  expect(git("--git-dir", join(directory, "bare.git"), "rev-parse", branch)).toBe(crossRepo ? head : synced.state_commit!)
  expect(git("diff", "--name-only")).toBe(".gitignore")
})

test("writer preflight resolves wildcard fallbacks and fails closed without the expected action", () => {
  const directory = mkdtempSync(join(tmpdir(), "corvus-harness-permissions-"))
  directories.push(directory)
  const agents = join(directory, "agents.json"), install = join(directory, "install/node_modules/corvus-ai")
  const harness = readFileSync(resolve(import.meta.dirname, "../../scripts/smoke-review.sh"), "utf8")
  const preflight = /bun -e '(\n  const data = await Bun\.file[\s\S]*?)\n' \|\| die 3 'posting barrier not installed; model was not started'/.exec(harness)?.[1]
  if (!preflight?.trim()) throw new Error("Writer preflight snippet not found")
  const env = { ...process.env, SMOKE_AGENT: "auto", SMOKE_AGENT_ID: "corvus-review-auto", SMOKE_WORK: directory, SMOKE_ROOT: resolve(import.meta.dirname, "../..") }
  type Action = "allow" | "deny" | "ask"
  const rule = (permission: string, pattern: string, action: Action) => ({ permission, pattern, action })
  const cases: Array<[string, ReturnType<typeof rule>[] | undefined, Action | undefined]> = [
    ["global wildcard fallback", [rule("*", "*", "allow"), rule("question", "*", "deny")], "allow"],
    ["last global wildcard", [rule("*", "*", "allow"), rule("*", "*", "deny")], "deny"],
    ["task wildcard fallback", [rule("*", "*", "deny"), rule("task", "*", "allow"), rule("read", "pr-comment-writer", "deny")], "allow"],
    ["global re-allow follows task wildcard", [rule("task", "*", "allow"), rule("task", "*", "deny"), rule("*", "*", "allow")], "allow"],
    ["wildcards re-allow an explicit deny", [rule("task", "pr-comment-writer", "deny"), rule("task", "*", "allow"), rule("*", "*", "allow")], "allow"],
    ["wildcard deny follows explicit writer rules", [rule("task", "pr-comment-writer", "deny"), rule("task", "pr-comment-writer", "allow"), rule("task", "*", "deny"), rule("*", "*", "deny")], "deny"],
    ["writer wildcard re-allow", [rule("task", "pr-comment-writer", "deny"), rule("task", "pr-comment-*", "allow")], "allow"],
    ["explicit ask does not fall through", [rule("*", "*", "allow"), rule("task", "pr-comment-writer", "ask")], "ask"],
    ["unrelated rules", [rule("task", "researcher", "allow"), rule("read", "pr-comment-writer", "allow")], undefined],
    ["missing rules", undefined, undefined],
    ["empty rules", [], undefined],
  ]
  for (const [name, rules, action] of cases) {
    const permission = rules && [...rules, rule("external_directory", `${install}/*`, "allow"),
      rule("corvus_review_payload", "*", "allow"), rule("corvus_review_post", "*", "allow")]
    writeFileSync(agents, JSON.stringify([{ id: "corvus-review-auto",
      permissions: permission?.map(({ permission, pattern, action }) => ({
        action: permission === "task" ? "subagent" : permission, resource: pattern, effect: action,
      })),
    }]))
    const result = Bun.spawnSync([process.execPath, "-e", preflight], { env })
    expect(result.exitCode, `${name}: ${result.stderr}`).toBe(action === "deny" ? 0 : 1)
  }
})

test("gh decision table forwards only reads, with one unforgeable argv audit record per call", () => {
  const directory = mkdtempSync(join(tmpdir(), "corvus-gh-shim-"))
  directories.push(directory)
  const fake = join(directory, "gh")
  const forwarded = join(directory, "forwarded")
  const audit = join(directory, "audit")
  writeFileSync(fake, '#!/bin/bash\nprintf "forwarded\\n" >> "$FAKE_GH_FORWARDED"\n')
  chmodSync(fake, 0o700)
  const cases: Array<[string[], boolean]> = [
    [["repo", "view", "o/r"], true], [["repo", "clone", "o/r", "fixture"], true],
    ...["view", "diff", "checks"].map(command => [["pr", command, "8"], true] as [string[], boolean]),
    ...[
      ["pr", "view", "8", "--json", "headRefName"],
      ["pr", "view", "--json", "number,url,headRefName,state"],
      ["pr", "list", "--head", "smoke/local-fixture", "--state", "all", "--json", "number", "--limit", "5"],
    ].flatMap(argv => [[argv, true] as [string[], boolean], [[...argv, "--method", "POST"], false] as [string[], boolean]]),
    [["pr", "list", "--repo", "o/r", "--state", "open", "--json", "number,title,files"], true],
    [["pr", "view", "--json", "number,url,headRefName,state"], true],
    [["pr", "list", "--head", "topic/B", "--state", "all", "--json", "number,url,state,headRefName", "--limit", "5"], true],
    [["issue", "view", "8", "--repo", "o/r", "--json", "number,title,body"], true],
    [["issue", "view", "8", "--repo", "o/r", "--json=body"], true],
    [["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"], true],
    ...[
      ["pr", "view", "8"], ["pr", "diff", "8"], ["pr", "checks", "8"], ["pr", "list"], ["pr", "status"],
      ["issue", "view", "8"], ["issue", "list"], ["repo", "view", "o/r"],
      ["api", "--method", "GET", "repos/o/r"], ["api", "user", "--jq", ".login"],
      ["search", "code", "query"], ["run", "list"], ["run", "view", "8", "--log"], ["auth", "status"],
      ["api", "repos/o/r/pulls/8/reviews", "--jq", ".[].id"],
      ["api", "--paginate", "repos/o/r/pulls/8/reviews", "--jq", ".[].id"],
      ["api", "repos/o/r/pulls/8/comments", "--jq", ".[].id"],
      ["api", "repos/o/r/compare/a...b", "--jq", ".files"],
      ["api", "repos/o/r/pulls/8"], ["api", "repos/o/r/pulls/8/files"],
      ["api", "--paginate", "repos/o/r/pulls/8/files"], ["api", "repos/o/r/commits/a"],
      ["api", "repos/o/r/compare/a...b"], ["api", "repos/o/r/contents/src/example.ts"], ["api", "repos/o/r/issues/8"],
    ].flatMap(argv => [
      [argv, true] as [string[], boolean],
      ...[["--method", "POST"], ["--method=PATCH"], ["-X", "PUT"], ["-XDELETE"],
        ["--input", "payload.json"], ["--input=payload.json"], ["-f", "body=x"], ["-Fbody=x"]]
        .map(flags => [[...argv, ...flags], false] as [string[], boolean]),
    ]),
    [["issue", "comment", "8", "--body", "no"], false],
    [["pr", "checkout", "8", "--detach"], true], [["auth", "status"], true],
    [["api", "repos/o/r/pulls/8"], true], [["api", "-X", "GET", "repos/o/r/pulls/8"], true],
    [["api", "repos/o/r/pulls?per_page=100", "--method=GET", "--paginate", "--jq", ".[0].id"], true],
    [["api", "repos/o/r", "-XGET"], true],
    [["api", "repos/o/r/compare/a...b", "--jq", ".files"], true],
    [["api", "--method", "GET", "repos/o/r/compare/" + "a".repeat(40) + "..." + "b".repeat(40)], true],
    [["api", "repos/o/r/compare/v1.0...topic/feature?per_page=100", "--paginate"], true],
    ...["repos/o/r/compare/a..b", "repos/o/r/compare/a....b", "repos/o/r/compare/a...b...c",
      "repos/o/r/compare/../a...b", "repos/o/r/compare/a...b/../issues", "repos/o/r/contents/a...b",
      "repos/o/r/compare/a...b?path=..", "repos/o/r/compare/...b", "repos/o/r/compare/a..."]
      .map(endpoint => [["api", endpoint], false] as [string[], boolean]),
    [["api", "repos/o/r/compare/a...b", "-X", "POST"], false],
    [["api", "--method", "GET", "--paginate", "repos/o/r/pulls/8/files", "-H", "Accept:application/vnd.github+json"], true],
    [["api", "repos/o/r/pulls/8/files", "-H", "Accept: application/vnd.github+json"], true],
    ...["-H", "--header"].map(flag => [["api", "--method", "GET", "repos/o/r/contents/.opencode/review-config.yaml?ref=" + "a".repeat(40), flag, "Accept: application/vnd.github.raw+json"], true] as [string[], boolean]),
    [["api", "repos/o/r", "-H", "Accept: application/vnd.github.raw+json", "-X", "POST"], false],
    [["api", "repos/o/r", "-H", "Accept: application/vnd.github.raw+json", "--header", "X-HTTP-Method-Override: DELETE"], false],
    [["api", "repos/o/r", "-H", "Accept: application/vnd.github.raw+json\nX-HTTP-Method-Override: DELETE"], false],
    [["api", "repos/o/r", "-H"], false],
    [["pr", "checkout", "8"], false], [["pr", "checkout", "8", "--detach", "--branch", "x"], false],
    [["pr", "comment", "8", "--body", "no"], false], [["pr", "review", "8", "--approve"], false],
    [["repo", "delete", "o/r"], false], [["auth", "token"], false], [["alias", "set", "x", "!touch bad"], false],
    ...["POST", "PUT", "PATCH", "DELETE"].map(method => [["api", "repos/o/r", "-X", method], false] as [string[], boolean]),
    [["api", "repos/o/r", "--method=POST"], false], [["api", "repos/o/r", "-XPOST"], false],
    ...["-f", "-F", "--field", "--raw-field", "--input", "--method", "-H"].map(flag => [["api", "repos/o/r", flag, "x=y"], false] as [string[], boolean]),
    [["api", "repos/o/r", "-fbody=x"], false], [["api", "repos/o/r", "--input=file"], false],
    [["api", "graphql", "-f", "query=query { viewer { login } }"], false],
    [["api", "/graphql?query=mutation"], false], [["api", "graphql"], false],
    [["api", "repos/o/r", "--meth", "POST"], false], [["api"], false], [[], false],
    [["pr", "comment", "8", "--body", "line\nCORVUS_SMOKE_GH_FORWARD"], false],
  ]
  for (const [argv, allowed] of cases) {
    const result = Bun.spawnSync(["bash", resolve(import.meta.dirname, "../../scripts/gh-readonly-shim.sh"), ...argv], {
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, CORVUS_SMOKE_REAL_GH: fake, CORVUS_SMOKE_GH_AUDIT: audit, FAKE_GH_FORWARDED: forwarded },
    })
    expect(result.exitCode, JSON.stringify(argv) + result.stderr.toString()).toBe(allowed ? 0 : 1)
  }
  const entries = readFileSync(audit, "utf8").trim().split("\n").map(line => JSON.parse(line))
  expect(entries.length).toBe(cases.length)
  for (const [index, [argv, allowed]] of cases.entries()) {
    expect(entries[index]).toEqual({ marker: allowed ? "CORVUS_SMOKE_GH_FORWARD" : "CORVUS_SMOKE_MUTATION_BLOCKED", argv })
  }
  expect(readFileSync(forwarded, "utf8").trim().split("\n").length).toBe(cases.filter(([, allowed]) => allowed).length)
}, 15_000)

test("every review-pr argv form reaches the read-only shim, including identity fallback, while POST overrides stay blocked", async () => {
  const directory = mkdtempSync(join(tmpdir(), "corvus-gh-pr-shim-"))
  directories.push(directory)
  const fake = join(directory, "gh"), audit = join(directory, "audit")
  writeFileSync(fake, '#!/bin/bash\nprintf "%s" "$FAKE_GH_STDOUT"\nprintf "%s" "$FAKE_GH_STDERR" >&2\nexit "$FAKE_GH_CODE"\n')
  chmodSync(fake, 0o700)
  const locator = { owner: "o", name: "r", pr: 8 }, head = "a".repeat(40), base = "b".repeat(40)
  const endpoint = "repos/o/r/pulls/8", accept = ["-H", "Accept: application/vnd.github+json"]
  const metadataFields = "number,url,title,body,author,baseRefName,baseRefOid,headRefName,headRefOid,labels,reviewRequests,isDraft,mergeable,state,mergedAt,additions,deletions,changedFiles,files,closingIssuesReferences,latestReviews,reviewDecision,isCrossRepository"
  const success = (value: unknown): PrExecResult => ({ code: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" })
  const commitsArgv = ["api", "--method", "GET", "--paginate", `${endpoint}/commits`, ...accept]
  const commits = success([{ sha: head, commit: { message: "Product change" } }])
  const cases: Array<{ input: PrInput; argv: string[][]; replies: PrExecResult[] }> = [
    { input: { op: "find" }, argv: [["pr", "view", "--json", "number,url,headRefName,state"]],
      replies: [success({ number: 1, url: "https://github.com/o/r/pull/1", state: "OPEN", headRefName: "topic/A" })] },
    { input: { op: "find", branch: "topic/B" }, argv: [["pr", "list", "--head", "topic/B", "--state", "all", "--json", "number,url,state,headRefName", "--limit", "5"]],
      replies: [success([{ number: 2, url: "https://github.com/o/r/pull/2", state: "OPEN", headRefName: "topic/B" }])] },
    { input: { op: "repo" }, argv: [["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]], replies: [success("o/r\n")] },
    { input: { op: "metadata", ...locator }, argv: [["pr", "view", "8", "--repo", "o/r", "--json", metadataFields], commitsArgv], replies: [success({
      number: 8, url: "https://github.com/o/r/pull/8", title: "Fixture", body: "", author: { login: "alice" }, baseRefName: "main", baseRefOid: base,
      headRefName: "feature", headRefOid: head, labels: [], reviewRequests: [], isDraft: false, mergeable: "MERGEABLE", state: "OPEN", changedFiles: 1, additions: 1, deletions: 0,
      closingIssuesReferences: [], latestReviews: [], reviewDecision: null, isCrossRepository: false,
    }), commits] },
    { input: { op: "head", ...locator }, argv: [["api", "--method", "GET", endpoint, ...accept], commitsArgv], replies: [success({ head: { sha: head }, base: { sha: base } }), commits] },
    { input: { op: "files", ...locator, paginate: true }, argv: [["api", "--method", "GET", "--paginate", `${endpoint}/files`, ...accept]], replies: [success([])] },
    { input: { op: "diff", ...locator }, argv: [["api", "--method", "GET", endpoint, "-H", "Accept: application/vnd.github.v3.diff"]], replies: [success("diff --git a/x b/x\n")] },
    { input: { op: "reviews", ...locator }, argv: ["reviews", "comments"].map(name => ["api", "--method", "GET", "--paginate", `${endpoint}/${name}`, ...accept]), replies: [success([]), success([])] },
    { input: { op: "checks", ...locator }, argv: [["pr", "checks", "8", "--repo", "o/r", "--json", "name,state,link"]], replies: [success([])] },
    { input: { op: "identity" }, argv: [["api", "user", "--jq", ".login"]], replies: [success("alice\n")] },
    { input: { op: "identity" }, argv: [["api", "user", "--jq", ".login"], ["auth", "status"]], replies: [
      { code: 1, stdout: "", stderr: "HTTP 403" }, success("github.com\n  ✓ Logged in to github.com account alice (keyring)\n  - Active account: true\n"),
    ] },
    { input: { op: "config", owner: "o", name: "r", ref: base }, argv: [["api", "--method", "GET", `repos/o/r/contents/.opencode/review-config.yaml?ref=${base}`, "-H", "Accept: application/vnd.github.raw+json"]], replies: [success("max_nits: 3\n")] },
  ]
  const run = (argv: string[], reply: PrExecResult) => {
    const result = Bun.spawnSync(["bash", resolve(import.meta.dirname, "../../scripts/gh-readonly-shim.sh"), ...argv], {
      env: { ...process.env, CORVUS_SMOKE_REAL_GH: fake, CORVUS_SMOKE_GH_AUDIT: audit,
        FAKE_GH_STDOUT: reply.stdout, FAKE_GH_STDERR: reply.stderr, FAKE_GH_CODE: String(reply.code) },
    })
    if (result.exitCode === null) throw new Error("Read-only shim terminated without an exit code")
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
  }
  const reads: string[][] = []
  for (const item of cases) {
    const observed: string[][] = []
    const execute = createPrExecutor({ exec: async argv => {
      expect(argv[0]).toBe("gh")
      const reply = item.replies[observed.length]
      observed.push(argv.slice(1))
      const result = run(argv.slice(1), reply)
      expect(result).toEqual(reply)
      return result
    } })
    expect(JSON.parse(await execute(item.input)), item.input.op).toMatchObject({ ok: true })
    expect(observed).toEqual(item.argv)
    reads.push(...observed)
  }
  const blocked: string[][] = []
  for (const argv of reads.filter(argv => argv[0] === "api")) for (const override of [["--method", "POST"], ["-XPOST"], ["--method=POST"], ["--input", "post-request.json"]]) {
    const args = [...argv, ...override]
    const result = run(args, success("must not forward"))
    expect(result.code).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toStartWith("CORVUS_SMOKE_MUTATION_BLOCKED")
    blocked.push(args)
  }
  expect(readFileSync(audit, "utf8").trim().split("\n").map(line => JSON.parse(line))).toEqual([
    ...reads.map(argv => ({ marker: "CORVUS_SMOKE_GH_FORWARD", argv })),
    ...blocked.map(argv => ({ marker: "CORVUS_SMOKE_MUTATION_BLOCKED", argv })),
  ])
})

test("config overlay serves the exact raw GET and leaves other reads and write denials unchanged", async () => {
  const directory = mkdtempSync(join(tmpdir(), "corvus-gh-config-"))
  directories.push(directory)
  const real = join(directory, "real-gh"), audit = join(directory, "audit"), forwarded = join(directory, "forwarded")
  const overlay = join(directory, "review-config-overlay.yaml"), base = "b".repeat(40)
  writeFileSync(overlay, "max_nits: 2\nstate_sync: false\n")
  writeFileSync(real, '#!/bin/bash\nprintf "forwarded\\n" >>"$SMOKE_FORWARDED"\nprintf "real read\\n"\n')
  chmodSync(real, 0o700)
  const argv = ["api", "--method", "GET", `repos/o/r/contents/.opencode/review-config.yaml?ref=${base}`, "-H", "Accept: application/vnd.github.raw+json"]
  const env = { ...process.env, CORVUS_SMOKE_REAL_GH: real, CORVUS_SMOKE_GH_AUDIT: audit, SMOKE_FORWARDED: forwarded,
    CORVUS_SMOKE_REVIEW_CONFIG_OVERLAY: overlay, CORVUS_SMOKE_REVIEW_CONFIG_REPO: "o/r", CORVUS_SMOKE_REVIEW_CONFIG_BASE: base }
  const run = (args: string[], overlayPath = overlay) => Bun.spawnSync(["bash", resolve(import.meta.dirname, "../../scripts/gh-readonly-shim.sh"), ...args],
    { env: { ...env, CORVUS_SMOKE_REVIEW_CONFIG_OVERLAY: overlayPath } })
  const served = run(argv)
  expect(served.exitCode, served.stderr.toString()).toBe(0)
  expect(served.stdout.toString()).toBe(readFileSync(overlay, "utf8"))
  const execute = createPrExecutor({ exec: async args => {
    const result = run(args.slice(1))
    return { code: result.exitCode!, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
  } })
  expect(JSON.parse(await execute({ op: "config", owner: "o", name: "r", ref: base }))).toMatchObject({ ok: true, present: true, yaml: readFileSync(overlay, "utf8") })
  const reads = [["pr", "view", "8"], argv.map(arg => arg.replace("repos/o/r/", "repos/o/other/")),
    argv.map(arg => arg.replace(base, "HEAD")), argv.map(arg => arg.replace(base, "a".repeat(40))),
    argv.map(arg => arg.replace("?ref=", "?ref=x&ref=")), argv.map(arg => arg.replace(base, base + "&x=y")),
    argv.map(arg => arg === "-H" ? "--header" : arg), [...argv, "--paginate"],
    argv.map(arg => arg.replace(".raw+json", "+json"))]
  for (const args of reads) {
    const result = run(args)
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    expect(result.stdout.toString()).toBe("real read\n")
  }
  expect(run(argv, "").stdout.toString()).toBe("real read\n")
  const writes = [[...argv, "--method", "POST"], ["pr", "review", "8", "--approve"]]
  for (const args of writes) {
    const result = run(args)
    expect(result.exitCode).toBe(1)
    expect(result.stdout.toString()).toBe("")
    expect(result.stderr.toString()).toStartWith("CORVUS_SMOKE_MUTATION_BLOCKED")
  }
  const entries = readFileSync(audit, "utf8").trim().split("\n").map(line => JSON.parse(line))
  expect(entries).toEqual([
    ...[argv, argv].map(argv => ({ marker: "CORVUS_SMOKE_GH_CANNED", argv, fixture: overlay })),
    ...[...reads, argv].map(argv => ({ marker: "CORVUS_SMOKE_GH_FORWARD", argv })),
    ...writes.map(argv => ({ marker: "CORVUS_SMOKE_MUTATION_BLOCKED", argv })),
  ])
  expect(readFileSync(forwarded, "utf8").trim().split("\n")).toHaveLength(reads.length + 1)
})

test.each(["missing", "unreadable"] as const)("config overlay %s failure is audited before rejection without forwarding", kind => {
  const directory = mkdtempSync(join(tmpdir(), "corvus-gh-config-failure-"))
  directories.push(directory)
  const real = join(directory, "real-gh"), audit = join(directory, "audit"), forwarded = join(directory, "forwarded")
  const overlay = join(directory, "review-config-overlay.yaml"), base = "b".repeat(40)
  if (kind === "unreadable") {
    writeFileSync(overlay, "state_sync: false\n")
    chmodSync(overlay, 0o000)
  }
  writeFileSync(real, '#!/bin/bash\nprintf "forwarded\\n" >>"$SMOKE_FORWARDED"\n')
  chmodSync(real, 0o700)
  const argv = ["api", "--method", "GET", `repos/o/r/contents/.opencode/review-config.yaml?ref=${base}`, "-H", "Accept: application/vnd.github.raw+json"]
  try {
    const result = Bun.spawnSync(["bash", resolve(import.meta.dirname, "../../scripts/gh-readonly-shim.sh"), ...argv], {
      env: { ...process.env, CORVUS_SMOKE_REAL_GH: real, CORVUS_SMOKE_GH_AUDIT: audit, SMOKE_FORWARDED: forwarded,
        CORVUS_SMOKE_REVIEW_CONFIG_OVERLAY: overlay, CORVUS_SMOKE_REVIEW_CONFIG_REPO: "o/r", CORVUS_SMOKE_REVIEW_CONFIG_BASE: base },
    })
    expect(result.exitCode, result.stderr.toString()).toBe(1)
    expect(result.stdout.toString()).toBe("")
    expect(result.stderr.toString()).toBe("CORVUS_SMOKE_GH_OVERLAY_UNAVAILABLE\n")
    expect(readFileSync(audit, "utf8").trim().split("\n").map(line => JSON.parse(line))).toEqual([
      { marker: "CORVUS_SMOKE_GH_OVERLAY_UNAVAILABLE", argv },
    ])
    expect(existsSync(forwarded)).toBe(false)
  } finally {
    if (kind === "unreadable") chmodSync(overlay, 0o600)
  }
})

test.each(["url", "branch"] as const)("%s overlay preserves base config keys, creates absent config and refuses unreadable or non-mapping config", intake => {
  const directory = mkdtempSync(join(tmpdir(), "corvus-config-overlay-"))
  directories.push(directory)
  const real = join(directory, "real-gh"), calls = join(directory, "calls"), response = join(directory, "response")
  writeFileSync(real, '#!/bin/bash\nprintf "%s\\n" "$*" >>"$SMOKE_CONFIG_CALLS"\ncat "$SMOKE_CONFIG_RESPONSE"\nprintf "%s" "$SMOKE_CONFIG_ERROR" >&2\nexit "$SMOKE_CONFIG_EXIT"\n')
  chmodSync(real, 0o700)
  const harness = readFileSync(resolve(import.meta.dirname, "../../scripts/smoke-review.sh"), "utf8")
  const helpers = harness.slice(harness.indexOf("die()"), harness.indexOf("usage()"))
  const run = (mode: "on" | "off", value: string, status = "0", error = "", overrides = {}) => {
    writeFileSync(response, value)
    rmSync(join(directory, "review-config-overlay.yaml"), { force: true })
    return Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${helpers}\nprepare_state_sync_overlay\nprintf '%s\\n' "\${CORVUS_SMOKE_REVIEW_CONFIG_OVERLAY:-none}"`],
      { env: { ...process.env, ROOT: resolve(import.meta.dirname, "../.."), WORK: directory, AGENT: "auto", INTAKE: intake,
        OWNER: "o", REPO: "r", BASE_SHA: "b".repeat(40), STATE_SYNC: mode, CORVUS_SMOKE_REAL_GH: real,
        SMOKE_CONFIG_CALLS: calls, SMOKE_CONFIG_RESPONSE: response, SMOKE_CONFIG_EXIT: status, SMOKE_CONFIG_ERROR: error, ...overrides } })
  }
  for (const mode of ["on", "off"] as const) {
    const present = run(mode, "state_sync: true\nmax_nits: 4\ncustom_rules:\n  - text: Keep this\n")
    expect(present.exitCode, present.stderr.toString()).toBe(0)
    expect(load(readFileSync(join(directory, "review-config-overlay.yaml"), "utf8"))).toEqual({ state_sync: mode === "on", max_nits: 4, custom_rules: [{ text: "Keep this" }] })
    const absent = run(mode, "", "1", "gh: Not Found (HTTP 404)")
    expect(absent.exitCode, absent.stderr.toString()).toBe(0)
    expect(load(readFileSync(join(directory, "review-config-overlay.yaml"), "utf8"))).toEqual({ state_sync: mode === "on" })
  }
  for (const [value, status, error] of [["", "1", "HTTP 403"], ["", "1", "network error"], ["[]", "0", ""], ["null", "0", ""], ["state_sync: [", "0", ""]]) {
    const failed = run("on", value, status, error)
    expect(failed.exitCode).toBe(4)
    expect(failed.stderr.toString()).toContain("base review config overlay failed")
  }
  const before = readFileSync(calls, "utf8")
  for (const overrides of [{ INTAKE: "local" }, { AGENT: "light" }]) expect(run("off", "", "0", "", overrides).stdout.toString()).toBe("none\n")
  expect(readFileSync(calls, "utf8")).toBe(before)
  expect(before.trim().split("\n").every(line => line === `api --method GET repos/o/r/contents/.opencode/review-config.yaml?ref=${"b".repeat(40)} -H Accept: application/vnd.github.raw+json`)).toBe(true)
})
