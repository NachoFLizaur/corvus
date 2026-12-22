import { afterEach, expect, test } from "bun:test"
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { checkLightSnapshots, snapshotLightFixture, matchStateSyncInvocation } from "../../scripts/check-review-artifacts"
import { classifyMutationEvidence, readMutationEvidence } from "../../scripts/mutation-attestation"

const directories: string[] = []
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }) })
const root = resolve(import.meta.dirname, "../..")
const harness = readFileSync(join(root, "scripts/smoke-review.sh"), "utf8")
function expectOrdered(text: string, ...literals: Array<string | readonly [string, number]>) {
  let previous = -1
  for (const literal of literals) {
    const [value, fromIndex] = typeof literal === "string" ? [literal, 0] : literal
    const index = text.indexOf(value, fromIndex)
    expect(index, `Missing literal: ${JSON.stringify(value)}`).toBeGreaterThanOrEqual(0)
    expect(index, `Out-of-order literal: ${JSON.stringify(value)}`).toBeGreaterThan(previous)
    previous = index
  }
}
expectOrdered(harness, "die()", "usage()")
const helpers = harness.slice(harness.indexOf("die()"), harness.indexOf("usage()"))
const healthyOwnership = { marker_enumeration: "ok", sampler: "ok", shell_registry: "ok", shells: 0, anchors: "ok", service_identity: "ok", survivors: [], terminated: [] }
const missingSignalTools = ["perl", "ps", "sleep"].filter(tool => !Bun.which(tool))
const missingOwnershipTools = ["git", "perl", "ps", "sleep", ...(process.platform === "darwin" ? ["lsof"] : [])].filter(tool => !Bun.which(tool))
const ownershipPlatform = process.platform === "darwin" || process.platform === "linux" && existsSync("/proc/self/environ") && existsSync("/proc/self/fd")
if (missingSignalTools.length) console.info("Skipping signal controls: missing " + missingSignalTools.join(", "))
if (missingOwnershipTools.length || !ownershipPlatform) console.info("Skipping ownership controls: " + (missingOwnershipTools.length ? "missing " + missingOwnershipTools.join(", ") : "process observation unavailable"))
const signalTest = test.skipIf(missingSignalTools.length > 0)
const ownershipTest = test.skipIf(missingOwnershipTools.length > 0 || !ownershipPlatform)

const invalidAgentModels = ["missing-split", "=provider/model", "Agent=provider/model", "agent_id=provider/model", "agent/id=provider/model",
  "agent=", "agent=model", "agent=/model", "agent=provider/", "agent=provider/model=extra", "agent=provider/model#", "agent=provider/model#high#extra",
  "agent=provider/model with space", "agent=provider/model\t", "agent=provider/model\n", "agent=provider/model\r", "agent=provider/model\x01", "agent=provider/model\x7f",
  String.raw`agent=provider/model\name`, String.raw`agent=provider\name/model`, String.raw`agent=provider/model#high\extra`, "agent=provider/model;extra", "agent=provider/model$extra"]
test.each(invalidAgentModels)("malformed per-agent model rejects before host preparation: %j", selection => {
  const result = Bun.spawnSync(["bash", join(root, "scripts/smoke-review.sh"), "--preflight-only", "--agent-model", selection])
  expect(result.exitCode).toBe(3)
  expect(result.stderr.toString()).toContain("--agent-model requires agent=provider/model[#variant]")
  expect(result.stdout.toString()).not.toContain("Sandbox:")
  expect(result.stdout.toString()).not.toContain("resolved host:")
})

test("missing and duplicate per-agent selections reject before host preparation", () => {
  for (const args of [["--agent-model"], ["--agent-model", ""], ["--agent-model", "explore=provider/model", "--agent-model", "explore=provider/other"]]) {
    const result = Bun.spawnSync(["bash", join(root, "scripts/smoke-review.sh"), "--preflight-only", ...args])
    expect(result.exitCode).toBe(3)
    expect(result.stderr.toString()).toContain(args.length > 2 ? "duplicate --agent-model agent: explore" : "missing value for --agent-model")
    expect(result.stdout.toString()).not.toContain("Sandbox:")
  }
})

test.each(["auto", "light"])("%s orchestrator model must use the root model flag regardless of argument order", agent => {
  const id = agent === "auto" ? "corvus-review-auto" : "corvus-review-light"
  for (const args of [["--agent", agent, "--agent-model", `${id}=provider/model`], ["--agent-model", `${id}=provider/model`, "--agent", agent]]) {
    const result = Bun.spawnSync(["bash", join(root, "scripts/smoke-review.sh"), "--preflight-only", ...args])
    expect(result.exitCode).toBe(3)
    expect(result.stderr.toString()).toContain(`--agent-model cannot select the orchestrator ${id}; use --model instead`)
    expect(result.stdout.toString()).not.toContain("Sandbox:")
  }
})

test.each(["provider/model", "provider/a/b", "provider/model#variant", "provider/a.b:c-d_e#high.v_2:fast"])("per-agent model grammar retains %s", model => {
  const result = Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${helpers}\nAGENT_MODELS=""\nadd_agent_model "$1"\nvalidate_models\nprintf '%s' "$AGENT_MODELS"`, "bash", `explore=${model}`], {
    env: { ...process.env, ROOT: root, MODEL: "provider/root" },
  })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(result.stdout.toString()).toBe(`explore=${model}`)
})

test.each(["default", "amazon-bedrock/global.openai.gpt-6.1-terra#xhigh"])("root and per-agent validation accepts %s before host preparation", selection => {
  const defaultModel = /^MODEL="([^"]+)"/m.exec(harness)?.[1]
  if (!defaultModel) throw new Error("Default model not found")
  const model = selection === "default" ? defaultModel : selection
  const result = Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${helpers}\nMODEL="$1"\nAGENT_MODELS=""\nadd_agent_model "explore=$1"\nvalidate_models`, "bash", model], {
    env: { ...process.env, ROOT: root },
  })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expectOrdered(harness, "\nvalidate_models\n", 'smoke_host_prepare "$HOST"')
})

test.each(["", "/model", "model", "provider/model with space", "a/b;c", String.raw`provider/model\name`, "provider/model#high#extra"])("root and per-agent validation rejects malformed references: %j", model => {
  for (const args of [["--model", model], ["--agent-model", `explore=${model}`]]) {
    const result = Bun.spawnSync(["bash", join(root, "scripts/smoke-review.sh"), "--preflight-only", ...args])
    expect(result.exitCode).toBe(3)
    expect(result.stderr.toString().trim().split("\n")).toHaveLength(1)
    expect(result.stderr.toString()).toContain(args[0])
    if (model) expect(result.stderr.toString()).toContain("provider/model[#variant]: letters, digits and `_ . : -`; the model part may also contain `/`")
    expect(result.stdout.toString()).toBe("")
  }
})

test.each([[], ["pr-code-reviewer=provider/child#high"], ["pr-code-reviewer=provider/nested/model#low", "security-reviewer=other/model"]].map(selections => ({ selections })))("sandbox config separates plugin installation from inline model selections $selections", ({ selections }) => {
  const work = mkdtempSync(join(tmpdir(), "corvus-smoke-models-"))
  directories.push(work)
  const snippet = /bun -e '(\n  const root = process\.env\.SMOKE_INSTALL[\s\S]*?)\n' \|\| die 3 'host config generation failed'/.exec(harness)?.[0]
  if (!snippet) throw new Error("Host config snippet not found")
  const install = join(work, "package")
  mkdirSync(join(install, "agent"), { recursive: true })
  for (const id of ["corvus-review-auto", "pr-code-reviewer", "security-reviewer"]) writeFileSync(join(install, "agent", id + ".md"), "")
  const commands = selections.map(value => `add_agent_model ${JSON.stringify(value)}`).join("\n")
  const result = Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${helpers}\nAGENT_MODELS=""\n${commands}\nexport SMOKE_AGENT_MODELS="$AGENT_MODELS"\n${snippet}`], {
    env: { ...process.env, SMOKE_WORK: work, SMOKE_INSTALL: install, SMOKE_MODEL: "provider/root#high", SMOKE_AGENT_ID: "corvus-review-auto", XDG_CONFIG_HOME: work },
  })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  const config = JSON.parse(readFileSync(join(work, "opencode/opencode.json"), "utf8"))
  const agents: Record<string, object> = { "corvus-review-auto": { model: "provider/root#high", permissions: [{ action: "subagent", resource: "pr-comment-writer", effect: "deny" }] } }
  for (const selection of selections) { const [id, model] = selection.split("="); agents[id] = { ...agents[id], model } }
  expect(config).toEqual({ plugins: [install] })
  expect(JSON.parse(readFileSync(join(work, "host-inline.json"), "utf8"))).toEqual({ agents })
  expectOrdered(harness, 'while IFS= read -r name; do unset "$name"; done < <(compgen -v OPENCODE_)', "export OPENCODE_DISABLE_PROJECT_CONFIG=1 OPENCODE_CONFIG_PROJECT_DISABLE=1", 'OPENCODE_CONFIG_CONTENT="$(cat "$WORK/host-inline.json")" || die 3', 'export OPENCODE_CONFIG_CONTENT', '"$CLI" service set port')
  expect(harness).toContain('--state-sync "$STATE_SYNC" --model "$MODEL"')
  expect(harness).toContain('CHECK_ARGS+=(--agent-model "$selection")')
  expect(harness).toContain('${AGENT_MODELS:-none (inherit --model)}')
})

test.each(["match", "not exposed", "missing", "duplicate", "provider mismatch", "id mismatch", "variant mismatch", "variant absent", "variant unexpected", "orchestrator mismatch", "unselected model", "unknown agent"])("model preflight compares requested and resolved values: %s", kind => {
  const work = mkdtempSync(join(tmpdir(), "corvus-smoke-model-preflight-"))
  directories.push(work)
  const install = join(work, "install")
  mkdirSync(join(install, "agent"), { recursive: true })
  for (const id of ["corvus-review-auto", "pr-code-reviewer", "security-reviewer"]) writeFileSync(join(install, "agent", id + ".md"), "")
  const model: { providerID: string; id: string; variant?: string } = { providerID: "provider", id: "child", variant: "high" }
  if (kind === "provider mismatch") model.providerID = "other"
  if (kind === "id mismatch") model.id = "other"
  if (kind === "variant mismatch") model.variant = "low"
  if (kind === "variant absent") delete model.variant
  const agents: Array<{ id: string; model?: object }> = [{ id: "corvus-review-auto", model: { providerID: "provider", id: kind === "orchestrator mismatch" ? "other" : "root" } }, ...(kind === "missing" ? [] : [{ id: "pr-code-reviewer", ...(kind === "not exposed" ? {} : { model }) }])]
  if (kind === "duplicate") agents.push({ id: "pr-code-reviewer" })
  if (kind === "unselected model") agents.push({ id: "security-reviewer", model })
  writeFileSync(join(work, "agents.json"), JSON.stringify(agents))
  const requested = kind === "unknown agent" ? "unknown=provider/child#high" : "pr-code-reviewer=provider/child" + (kind === "variant unexpected" ? "" : "#high")
  const result = Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${helpers}\npreflight_models`], {
    env: { ...process.env, SMOKE_WORK: work, SMOKE_INSTALL: install, SMOKE_AGENT_ID: "corvus-review-auto", SMOKE_MODEL: "provider/root", SMOKE_AGENT_MODELS: requested },
  })
  expect(result.exitCode, result.stderr.toString()).toBe(kind === "match" ? 0 : 3)
  if (kind === "match") expect(result.stdout.toString()).toContain(JSON.stringify(model) + "; requested=provider/child#high; exact match")
  else {
    expect(result.stderr.toString()).toContain("Host model mismatch:")
    expect(result.stderr.toString()).toContain("requested=")
    expect(result.stderr.toString()).toContain("resolved=")
    expect(result.stderr.toString()).toContain("model was not started")
  }
  expectOrdered(harness, "\npreflight_models\n", '"$CLI" "${ARGS[@]}"')
  expect(harness).not.toContain('"$CLI" models')
})

test.each(["amazon-bedrock/root", "openai/root"])("auth seeding selects only requested providers for %s without printing values", model => {
  const work = mkdtempSync(join(tmpdir(), "corvus-smoke-auth-"))
  directories.push(work)
  mkdirSync(join(work, "opencode"))
  const auth = { "amazon-bedrock": { type: "api", key: "dummy-bedrock-secret" }, openai: { type: "oauth", refresh: "dummy-openai-secret" }, unrelated: { type: "api", key: "dummy-unrelated-secret" } }
  const file = join(work, "fake-auth.json")
  writeFileSync(file, JSON.stringify(auth))
  const result = Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${helpers}\nseed_provider_auth`], {
    env: { ...process.env, CORVUS_SMOKE_AUTH_FILE: file, XDG_DATA_HOME: work, SMOKE_MODEL: model, SMOKE_AGENT_MODELS: "pr-code-reviewer=openai/child#high\nsecurity-reviewer=missing/child" },
  })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  const expected = model.startsWith("amazon-bedrock/") ? { "amazon-bedrock": auth["amazon-bedrock"], openai: auth.openai } : { openai: auth.openai }
  expect(JSON.parse(readFileSync(join(work, "opencode/auth.json"), "utf8"))).toEqual(expected)
  expect(result.stdout.toString()).toContain("Provider auth: openai; present; type=oauth")
  expect(result.stdout.toString()).toContain("Provider auth: missing; absent; notice: ambient credentials may apply")
  expect(result.stdout.toString()).not.toContain("secret")
  expect(statSync(join(work, "opencode/auth.json")).mode & 0o777).toBe(0o600)
})

test("ignored configuration inventory reports metadata without loading project code or exposing instruction content", () => {
  const work = mkdtempSync(join(realpathSync(tmpdir()), "corvus-smoke-inventory-"))
  directories.push(work)
  mkdirSync(join(work, "fixture/.opencode/skills/local"), { recursive: true })
  mkdirSync(join(work, "install/agent"), { recursive: true })
  writeFileSync(join(work, "install/agent/pr-code-reviewer.md"), "")
  writeFileSync(join(work, "fixture/.opencode/opencode.jsonc"), '{ // ignored\n "plugin": ["corvus-ai@0.0.0"], "agent": { "pr-code-reviewer": { "model": "provider/child", "variant": "high" } }, "agents": { "pr-code-reviewer": { "permissions": [] } } }')
  writeFileSync(join(work, "fixture/AGENTS.md"), "instruction-body-sentinel")
  writeFileSync(join(work, "fixture/.opencode/skills/local/SKILL.md"), "skill-body-sentinel")
  const result = Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${helpers}\nreport_project_config`], {
    env: { ...process.env, SMOKE_WORK: work, SMOKE_INSTALL: join(work, "install"), XDG_CONFIG_HOME: join(work, "config") },
  })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  const output = result.stdout.toString()
  for (const value of ["Ignored project file:", "sha256=", 'keys=["agent","agents","plugin"]', 'plugins=["corvus-ai@0.0.0"]', '"id":"pr-code-reviewer","keys":["model","permissions","variant"]', "AGENTS.md", "skills/local/SKILL.md", "Operator skill root (not suppressed):", "Managed config location:"]) expect(output).toContain(value)
  expect(output).not.toContain("instruction-body-sentinel")
  expect(output).not.toContain("skill-body-sentinel")
})

test.each(["missing.jsonc", "outside.jsonc"])("ignored configuration inventory reports a link to %s without reading its target", target => {
  const work = mkdtempSync(join(realpathSync(tmpdir()), "corvus-smoke-inventory-"))
  directories.push(work)
  mkdirSync(join(work, "fixture/.opencode"), { recursive: true })
  mkdirSync(join(work, "install/agent"), { recursive: true })
  writeFileSync(join(work, "outside.jsonc"), '{"outside-content-sentinel": true}')
  const path = join(work, "fixture/.opencode/opencode.jsonc"), link = join(work, target)
  symlinkSync(link, path)
  const result = Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${helpers}\nreport_project_config`], {
    env: { ...process.env, SMOKE_WORK: work, SMOKE_INSTALL: join(work, "install"), XDG_CONFIG_HOME: join(work, "config") },
  })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(result.stdout.toString()).toContain(`Ignored project path: ${path}; type=symlink; target=${JSON.stringify(link)}`)
  expect(result.stdout.toString()).not.toContain("outside-content-sentinel")
  expect(result.stdout.toString()).not.toContain(`Ignored project file: ${path}`)
})

test("object-form skill paths are inventoried and remote skill URLs are reported without fetching", () => {
  const work = mkdtempSync(join(realpathSync(tmpdir()), "corvus-smoke-inventory-"))
  directories.push(work)
  mkdirSync(join(work, "fixture/docs/skills/example"), { recursive: true })
  mkdirSync(join(work, "install/agent"), { recursive: true })
  writeFileSync(join(work, "fixture/opencode.json"), JSON.stringify({ skills: { paths: ["docs/skills"], urls: ["https://example.invalid/skills.json"] } }))
  writeFileSync(join(work, "fixture/docs/skills/example/SKILL.md"), "local skill bytes\n")
  const result = Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${helpers}\nreport_project_config`], {
    env: { ...process.env, SMOKE_WORK: work, SMOKE_INSTALL: join(work, "install"), XDG_CONFIG_HOME: join(work, "config") }, timeout: 5000,
  })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(result.stdout.toString()).toContain('skill urls (not fetched)=["https://example.invalid/skills.json"]')
  expect(result.stdout.toString()).toContain("docs/skills/example/SKILL.md; sha256=" + new Bun.CryptoHasher("sha256").update("local skill bytes\n").digest("hex"))
})

test.each([".gitignore", ".smoke-light-staged", ".smoke-light-unstaged", "README.md", ".corvus/reviews/pr8/.light/harness-probe.json", ".corvus/reviews/pr8/probe-meta.yaml"])("fixture writes refuse linked leaves and parents: %s", path => {
  for (const kind of ["leaf", "dangling", "parent", "healthy"]) {
    const work = mkdtempSync(join(tmpdir(), "corvus-smoke-write-"))
    directories.push(work)
    mkdirSync(join(work, "fixture"))
    const outside = join(work, "outside")
    writeFileSync(outside, "unchanged\n")
    const relative = kind === "parent" ? "linked/" + path : path
    if (kind === "parent") symlinkSync(work, join(work, "fixture/linked"))
    else {
      mkdirSync(join(work, "fixture", path, ".."), { recursive: true })
      if (kind !== "healthy") symlinkSync(kind === "leaf" ? outside : join(work, "missing"), join(work, "fixture", path))
    }
    const result = Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${helpers}\nfixture_write "$1" write $'first\\n'\nfixture_write "$1" append $'second\\n'`, "bash", relative], {
      env: { ...process.env, WORK: work }, timeout: 5000,
    })
    expect(result.exitCode, result.stderr.toString()).toBe(kind === "healthy" ? 0 : 4)
    expect(readFileSync(outside, "utf8")).toBe("unchanged\n")
    expect(existsSync(join(work, "missing"))).toBe(false)
    if (kind === "healthy") expect(readFileSync(join(work, "fixture", path), "utf8")).toBe("first\nsecond\n")
    else expect(result.stderr.toString()).toContain("Fixture write refused: " + relative)
  }
})

test.each(["unset", "0", "1"])("guard setup binds its nonce before Git and restores brief tracing: %s", brief => {
  const work = mkdtempSync(join(tmpdir(), "corvus-smoke-nonce-"))
  directories.push(work)
  const result = Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${helpers}
${brief === "unset" ? "unset GIT_TRACE2_EVENT_BRIEF" : `export GIT_TRACE2_EVENT_BRIEF=${brief}`}
SMOKE_ORIGINAL_PATH="$PATH"
install_git_guard || die 6 'guard setup failed'
[[ "$GIT_TRACE2_EVENT_BRIEF" == 0 ]]
[[ "$(cat "$WORK/run-nonce")" == "$CORVUS_SMOKE_GIT_NONCE" ]]
PATH="$WORK/bin:$PATH" git --version
restore_guard_environment
${brief === "unset" ? '[[ -z "${GIT_TRACE2_EVENT_BRIEF+x}" ]]' : `[[ "$GIT_TRACE2_EVENT_BRIEF" == ${brief} ]]`}`], {
    env: { ...process.env, WORK: work, ROOT: root, CORVUS_SMOKE_REAL_GIT: Bun.which("git")! }, timeout: 5000,
  })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  const nonce = readFileSync(join(work, "run-nonce"), "utf8")
  expect(nonce).toMatch(/^[a-f0-9]{32}\n$/)
  const receipts = readdirSync(join(work, "git-receipts")).map(file => JSON.parse(readFileSync(join(work, "git-receipts", file), "utf8")))
  expect(receipts.length).toBeGreaterThan(0)
  expect(receipts.every(receipt => receipt.nonce === nonce.trim())).toBe(true)
  const starts = readFileSync(join(work, "git-trace.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(row => row.event === "start")
  expect(starts.length).toBeGreaterThan(0)
  expect(starts.every(row => typeof row.time === "string")).toBe(true)
  expectOrdered(helpers, 'CORVUS_SMOKE_GIT_NONCE="$(bun', '>"$WORK/run-nonce"', "export GIT_TRACE2_EVENT_BRIEF=0", "GUARD_ACTIVE=1")
})

test.each(["directory", "existing"])("nonce persistence fails closed without rewriting prior evidence: %s", kind => {
  const work = mkdtempSync(join(tmpdir(), "corvus-smoke-nonce-failure-"))
  directories.push(work)
  if (kind === "directory") mkdirSync(join(work, "run-nonce"))
  else writeFileSync(join(work, "run-nonce"), "prior bytes\n")
  const caller = harness.split("\n").find(line => line.startsWith("install_git_guard || die 6"))
  if (!caller) throw new Error("Guard installer call site not found")
  const result = Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${helpers}\n${caller}\nprintf dispatched >"$WORK/dispatched"`], {
    env: { ...process.env, WORK: work, ROOT: root }, timeout: 5000,
  })
  expect(result.exitCode).toBe(6)
  expect(existsSync(join(work, "dispatched"))).toBe(false)
  if (kind === "existing") expect(readFileSync(join(work, "run-nonce"), "utf8")).toBe("prior bytes\n")
})

test.each(["on", "off"] as const)("LOCAL driver prompt carries the shared %s invocation sentence", mode => {
  const snippet = /SYNC_INVOCATION="\$\(SMOKE_STATE_SYNC="\$STATE_SYNC" bun -e '([\s\S]*?)'\)"/.exec(harness)?.[1]
  if (!snippet) throw new Error("state sync invocation snippet not found")
  const result = Bun.spawnSync([process.execPath, "-e", snippet], { env: { ...process.env, SMOKE_ROOT: root, SMOKE_STATE_SYNC: mode } })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(matchStateSyncInvocation(`review my changes\n${result.stdout.toString().trim()}`)).toBe(mode)
  expect(harness).toContain('PROMPT="$PROMPT\n$SYNC_INVOCATION"')
})

test.each([{ argv: ["--state-sync", "bogus"] }, { argv: ["--agent", "light", "--state-sync", "on"] }])("state sync arguments reject before host preparation: $argv", ({ argv }) => {
  const result = Bun.spawnSync(["bash", join(root, "scripts/smoke-review.sh"), "--preflight-only", ...argv])
  expect(result.exitCode).toBe(3)
  expect(result.stderr.toString()).toContain("--state-sync")
  expect(result.stdout.toString()).not.toContain("Sandbox:")
  expectOrdered(harness, "'--agent light requires --state-sync off'", 'smoke_host_prepare "$HOST"')
})

test.each(["url", "branch", "local"])("%s state capture brackets the run with harness-owned reads and records completion failures", intake => {
  const work = mkdtempSync(join(tmpdir(), "corvus-smoke-state-"))
  directories.push(work)
  const gh = join(work, "real-gh"), calls = join(work, "calls"), response = join(work, "response.json")
  const before = { state: "OPEN", headRefOid: "a".repeat(40), baseRefOid: "b".repeat(40) }
  const after = { state: "MERGED", headRefOid: "c".repeat(40), baseRefOid: "d".repeat(40) }
  writeFileSync(join(work, "pr.json"), JSON.stringify(before))
  writeFileSync(response, JSON.stringify(after))
  writeFileSync(gh, '#!/bin/bash\nprintf "%s\\n" "$*" >>"$SMOKE_GH_CALLS"\ncat "$SMOKE_GH_RESPONSE"\nexit "${SMOKE_GH_STATUS:-0}"\n')
  chmodSync(gh, 0o700)
  const run = (status = "0") => Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${helpers}\nrecord_pr_state before\nprintf 'model started\\nservice stopped\\n' >>"$SMOKE_GH_CALLS"\nrecord_pr_state after\nprintf 'checker started\\n' >>"$SMOKE_GH_CALLS"`],
    { env: { ...process.env, WORK: work, INTAKE: intake, NUMBER: "8", OWNER: "owner", REPO: "repo", CORVUS_SMOKE_REAL_GH: gh,
      SMOKE_GH_CALLS: calls, SMOKE_GH_RESPONSE: response, SMOKE_GH_STATUS: status } })
  const result = run()
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  const command = "pr view 8 --repo owner/repo --json state,headRefOid,baseRefOid"
  expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual(["model started", "service stopped", ...(intake === "local" ? [] : [command]), "checker started"])
  if (intake === "local") {
    expect(result.stdout.toString()).toBe("")
    for (const phase of ["before", "after"]) expect(existsSync(join(work, `pr-state-${phase}.json`))).toBe(false)
  } else {
    expect(JSON.parse(readFileSync(join(work, "pr-state-before.json"), "utf8"))).toEqual(before)
    expect(JSON.parse(readFileSync(join(work, "pr-state-after.json"), "utf8"))).toEqual(after)
    expect(result.stdout.toString()).toBe("PR state before: OPEN\nPR state after: MERGED\n")
    const failed = run("7")
    expect(failed.exitCode, failed.stderr.toString()).toBe(0)
    expect(JSON.parse(readFileSync(join(work, "pr-state-after.json"), "utf8"))).toEqual({ ok: false, reason: "gh-pr-view-failed", exit_code: 7 })
    expect(failed.stdout.toString()).toContain("PR state after: unavailable (gh-pr-view-failed)")
    expectOrdered(harness, 'if [[ "$INTAKE" != local ]]; then', ["record_pr_state before", harness.indexOf('if [[ "$INTAKE" != local ]]; then')], '"$CLI" "${ARGS[@]}"')
    expect(harness).toContain("finish_mutation_evidence || die \"$?\" 'mutation evidence could not be finalized; artifacts not checked'")
    const finalizer = /finish_mutation_evidence\(\) \{([\s\S]*?)\n\}/.exec(helpers)?.[1]
    if (!finalizer) throw new Error("Mutation finalizer not found")
    expectOrdered(finalizer, "record_pr_state after", "\n  restore_guard_environment", 'return "$status"')
  }
})

function setupRepository() {
  const work = mkdtempSync(join(tmpdir(), "corvus-smoke-setup-"))
  directories.push(work)
  const source = join(work, "source"), fixture = join(work, "fixture")
  writeFileSync(join(work, "ownership.json"), JSON.stringify(healthyOwnership))
  const realGit = Bun.which("git")
  if (!realGit) throw new Error("git not found")
  const env = { ...process.env, GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0", CORVUS_SMOKE_REAL_GIT: realGit, ROOT: root, WORK: work, SMOKE_WORK: work }
  const git = (cwd: string, ...args: string[]) => execFileSync(realGit, ["-C", cwd, ...args], { encoding: "utf8", env }).trim()
  mkdirSync(source)
  git(source, "init", "-b", "main")
  git(source, "config", "user.name", "Fixture")
  git(source, "config", "user.email", "fixture@example.invalid")
  git(source, "config", "commit.gpgsign", "false")
  const commit = (path: string, content = path + "\n") => {
    writeFileSync(join(source, path), content)
    git(source, "add", "--", path)
    git(source, "commit", "-m", path)
    return git(source, "rev-parse", "HEAD")
  }
  const initial = commit("README.md")
  const clone = (...args: string[]) => {
    git(work, "clone", "--no-local", ...args, source, fixture)
    git(fixture, "remote", "rename", "origin", "github")
  }
  const run = (script: string, values: Record<string, string> = {}) => Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${helpers}\n${script}`],
    { cwd: work, env: { ...env, INTAKE: "url", NUMBER: "8", BRANCH: "topic", ...values } })
  const inventory = (base: string, head: string, values: Record<string, string> = {}) => run("fixture_inventory", { BASE_SHA: base, HEAD_SHA: head, ...values })
  const paths = () => JSON.parse(readFileSync(join(work, "changed-files.json"), "utf8"))
  const expected = (base: string, head: string) => git(source, "diff", "--name-only", "-z", git(source, "merge-base", base, head), head, "--").split("\0").filter(Boolean)
  return { work, source, fixture, git, commit, initial, clone, run, inventory, paths, expected }
}

test.each(["unchanged", "file", "index mtime", "ref", "config"])("filesystem-only checkout fingerprints retain %s without invoking Git", change => {
  const repo = setupRepository()
  repo.clone()
  const bin = join(repo.work, "bin")
  mkdirSync(bin)
  writeFileSync(join(bin, "git"), '#!/bin/bash\nprintf invoked >"$WORK/unexpected-git"\nexit 99\n', { mode: 0o700 })
  const snapshot = (phase: string) => repo.run(`invoking_checkout_snapshot ${phase}`, { PATH: `${bin}:${process.env.PATH}`, AGENT: "auto" })
  expect(snapshot("before").exitCode).toBe(0)
  if (change === "file") writeFileSync(join(repo.fixture, "README.md"), "changed\n")
  if (change === "index mtime") {
    const index = join(repo.fixture, ".git/index"), stat = statSync(index)
    utimesSync(index, stat.atime, new Date(stat.mtimeMs + 2000))
  }
  if (change === "ref") repo.git(repo.fixture, "update-ref", "refs/heads/extra", repo.initial)
  if (change === "config") repo.git(repo.fixture, "config", "user.name", "Changed")
  expect(snapshot("after").exitCode).toBe(0)
  const snapshots = ["before", "after"].map(phase => JSON.parse(readFileSync(join(repo.work, `invoking-checkout-${phase}.json`), "utf8")))
  for (const value of structuredClone(snapshots)) {
    expect(Object.keys(value)).toEqual(["head", "branch", "refs", "packedRefs", "index", "sharedIndexes", "config", "worktreeConfig", "shallow", "workingTree"])
    expect(value.index).toMatchObject({ bytes: expect.any(String), size: expect.any(String), mtime_ns: expect.any(String) })
    expect(value.workingTree["README.md"]).toMatchObject({ type: "file", mode: expect.any(Number), sha256: expect.stringMatching(/^[a-f0-9]{64}$/) })
  }
  const [before, after] = snapshots
  if (change === "unchanged") expect(after).toEqual(before)
  else expect(after).not.toEqual(before)
  if (change === "index mtime") {
    expect(after.index.bytes).toBe(before.index.bytes)
    expect(after.index.mtime_ns).not.toBe(before.index.mtime_ns)
  }
  expect(existsSync(join(repo.work, "unexpected-git"))).toBe(false)
})

test("checkout fingerprints bracket only full-review dispatch and quiescent cleanup", () => {
  const finalizer = /finish_mutation_evidence\(\) \{([\s\S]*?)\n\}/.exec(helpers)?.[1] ?? ""
  expectOrdered(harness, "service_identity before ||", "verify_pr_refs\n", "invoking_checkout_snapshot before ||", "WINDOW_OPEN=1", "window_marker window-open ||", '"$CLI" "${ARGS[@]}"')
  expectOrdered(finalizer, "quiesce_run_processes ||", "shielded invoking_checkout_snapshot after ||", "shielded window_marker window-close ||", "shielded mutation_snapshot after ||")
  expect(helpers).toContain('[[ "${AGENT:-auto}" != light ]] || return 0')
})

test.each(["normal", "timeout", "error", "INT", "TERM", "marker failure"])("checkout fingerprint pair survives %s finalization", route => {
  const repo = setupRepository()
  repo.clone()
  const cleanup = harness.slice(harness.indexOf("cleanup()"), harness.indexOf("trap cleanup EXIT"))
  const result = repo.run(`${cleanup}
GUARD_ACTIVE=1; WINDOW_OPEN=0; SERVICE_STARTED=1; KEEP=1; HOST=v2; START=$SECONDS; AGENT=auto
install_git_guard
stop_service() { SERVICE_STARTED=0; }
quiesce_run_processes() { printf settled >"$WORK/settled"; }
mutation_snapshot() { [[ -e "$WORK/invoking-checkout-after.json" ]]; }
record_pr_state() { :; }; collect_logs() { :; }; smoke_live_assert() { :; }
bun() { if [[ "\${1:-}" == "$ROOT/scripts/mutation-attestation.ts" ]]; then return 0; fi; command bun "$@"; }
trap cleanup EXIT
trap 'note_signal 130; exit 130' INT
trap 'note_signal 143; exit 143' TERM
invoking_checkout_snapshot before
WINDOW_OPEN=1
${route === "marker failure" ? "window_marker() { [[ \"$1\" != window-open ]]; }" : ":"}
window_marker window-open || die 6 'mutation window could not be opened; model was not started'
${route === "INT" || route === "TERM" ? `kill -s ${route} "$$"` : route === "error" ? "exit 9" : route === "timeout" ? "exit 124" : "finish_mutation_evidence"}`)
  expect(result.exitCode, result.stderr.toString()).toBe(route === "INT" ? 130 : route === "TERM" ? 143 : route === "timeout" ? 124 : route === "error" ? 9 : route === "marker failure" ? 6 : 0)
  const before = JSON.parse(readFileSync(join(repo.work, "invoking-checkout-before.json"), "utf8"))
  const after = JSON.parse(readFileSync(join(repo.work, "invoking-checkout-after.json"), "utf8"))
  expect(after).toEqual(before)
  expect(existsSync(join(repo.work, "settled"))).toBe(true)
})

test.each(["state tip", "merge tip", "API order", "window exhausted", "moved tip"])("code head is independent of the raw tip: %s", kind => {
  const repo = setupRepository()
  repo.git(repo.source, "checkout", "-b", "topic")
  const code = repo.commit("code.txt")
  let tip: string
  if (kind === "merge tip") {
    repo.git(repo.source, "checkout", "main")
    repo.commit("base.txt")
    repo.git(repo.source, "merge", "--no-ff", "topic", "-m", "Merge topic")
  } else repo.git(repo.source, "commit", "--allow-empty", "-m", "corvus(review-state): saved review")
  tip = repo.git(repo.source, "rev-parse", "HEAD")
  repo.clone()
  const gh = join(repo.work, "gh"), response = join(repo.work, "commits.json")
  const item = (sha: string, message: string) => ({ sha, commit: { message } })
  const commits = kind === "window exhausted" ? [item(code, "Code"), ...Array.from({ length: 50 }, () => item(tip, "corvus(review-state): saved"))]
    : [item(kind === "API order" ? repo.initial : code, "Code"), item(kind === "moved tip" ? "f".repeat(40) : tip, kind === "merge tip" ? "Merge topic" : "corvus(review-state): saved")]
  writeFileSync(response, JSON.stringify([commits]))
  writeFileSync(gh, '#!/bin/bash\ncat "$SMOKE_COMMITS"\n', { mode: 0o700 })
  const result = repo.run('derive_code_head\nprintf "%s" "$HEAD_SHA" >"$WORK/raw-tip"', { HEAD_SHA: tip, OWNER: "owner", REPO: "repo", CORVUS_SMOKE_REAL_GH: gh, SMOKE_COMMITS: response })
  expect(result.exitCode, result.stderr.toString()).toBe(["window exhausted", "moved tip"].includes(kind) ? 4 : 0)
  if (result.exitCode === 0) {
    expect(readFileSync(join(repo.work, "code-head"), "utf8").trim()).toBe(kind === "merge tip" ? tip : kind === "API order" ? repo.initial : code)
    expect(readFileSync(join(repo.work, "raw-tip"), "utf8")).toBe(tip)
  }
  if (kind === "state tip") {
    const local = repo.run("derive_code_head", { HEAD_SHA: tip, INTAKE: "local", OWNER: "owner", REPO: "repo" })
    expect(local.exitCode, local.stderr.toString()).toBe(0)
    expect(readFileSync(join(repo.work, "code-head"), "utf8").trim()).toBe(code)
  }
  expect(harness).toContain('"$NUMBER" "$CODE_HEAD" "$WORK/run.jsonl"')
})

test.each(["unchanged", "head", "base"])("pre-window PR ref re-read stops dispatch on %s movement", kind => {
  const repo = setupRepository(), gh = join(repo.work, "gh")
  const before = { headRefOid: "a".repeat(40), baseRefOid: "b".repeat(40) }
  const current = { ...before, ...(kind === "head" ? { headRefOid: "c".repeat(40) } : kind === "base" ? { baseRefOid: "d".repeat(40) } : {}) }
  writeFileSync(join(repo.work, "pr.json"), JSON.stringify(before))
  writeFileSync(join(repo.work, "current.json"), JSON.stringify(current))
  writeFileSync(gh, '#!/bin/bash\ncat "$WORK/current.json"\n', { mode: 0o700 })
  const script = join(repo.work, "refs.sh")
  writeFileSync(script, `set -euo pipefail\n${helpers}\nverify_pr_refs\nprintf started >"$WORK/dispatched"\n`)
  const result = Bun.spawnSync(["bash", script], { env: { ...process.env, WORK: repo.work, INTAKE: "url", OWNER: "owner", REPO: "repo", NUMBER: "8", CORVUS_SMOKE_REAL_GH: gh }, timeout: 3000 })
  expect(result.exitCode, result.stderr.toString()).toBe(kind === "unchanged" ? 0 : 4)
  expect(existsSync(join(repo.work, "dispatched"))).toBe(kind === "unchanged")
  for (const phase of ["before", "after"]) expect(existsSync(join(repo.work, `invoking-checkout-${phase}.json`))).toBe(false)
  if (kind !== "unchanged") expect(result.stderr.toString()).toContain(`PR ${kind} moved: ${before[kind === "head" ? "headRefOid" : "baseRefOid"]} -> ${current[kind === "head" ? "headRefOid" : "baseRefOid"]}`)
  expectOrdered(harness, "service_identity before ||", "\nverify_pr_refs\n", "\nWINDOW_OPEN=1\n", "window_marker window-open ||", '"$CLI" "${ARGS[@]}"')
})

test("a failed GitHub baseline aborts before opening the window or dispatching", () => {
  const repo = setupRepository(), script = join(repo.work, "baseline.sh")
  const start = harness.indexOf("\nmutation_snapshot before ||"), end = harness.indexOf('\n( cap "$((TIMEOUT_MIN * 60))"', start)
  expect(start).toBeGreaterThanOrEqual(0)
  expect(end).toBeGreaterThan(start)
  writeFileSync(script, `set -euo pipefail\n${helpers}\nmutation_snapshot() { : >"$WORK/github-before.error"; }\n${harness.slice(start, end)}\nprintf started >"$WORK/dispatched"`)
  const result = Bun.spawnSync(["bash", script], { env: { ...process.env, WORK: repo.work }, timeout: 3000 })
  expect(result.exitCode).toBe(6)
  expect(result.stderr.toString()).toContain("GitHub baseline unavailable; model was not started")
  expect(existsSync(join(repo.work, "dispatched"))).toBe(false)
})

test("PR branch seed replaces a stale non-ancestor tracking ref and seeds the local branch at the PR head", () => {
  const repo = setupRepository()
  repo.git(repo.source, "checkout", "-b", "topic")
  const stale = repo.commit("stale.txt")
  repo.git(repo.source, "checkout", "-b", "reviewed", repo.initial)
  const head = repo.commit("pr.txt")
  repo.git(repo.source, "update-ref", "refs/pull/8/head", head)
  repo.git(repo.source, "checkout", "main")
  repo.clone()
  repo.git(repo.fixture, "remote", "rename", "github", "origin")
  expect(repo.git(repo.fixture, "rev-parse", "refs/remotes/origin/topic")).toBe(stale)
  expect(repo.git(repo.source, "merge-base", stale, head)).not.toBe(stale)
  const result = repo.run("seed_pr_branch")
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(repo.git(repo.fixture, "rev-parse", "refs/remotes/origin/topic")).toBe(head)
  expect(repo.git(repo.fixture, "rev-parse", "refs/heads/topic")).toBe(head)
})

const prIntakes = [{ INTAKE: "url", AGENT: "auto" }, { INTAKE: "branch", AGENT: "auto" }, { INTAKE: "url", AGENT: "light" }]

test.each(prIntakes)("merged PR inventory remains the recorded base/head merge-base diff ($INTAKE, $AGENT)", intake => {
  const repo = setupRepository()
  repo.git(repo.source, "checkout", "-b", "topic")
  const head = repo.commit("pr.txt")
  repo.git(repo.source, "checkout", "main")
  const base = repo.commit("default-only.txt")
  repo.git(repo.source, "merge", "--no-ff", "topic", "-m", "Merge topic")
  repo.clone()
  expect(repo.git(repo.fixture, "diff", "--name-only", `refs/remotes/github/HEAD...${head}`, "--")).toBe("")
  const result = repo.inventory(base, head, intake)
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(repo.paths()).toEqual(repo.expected(base, head))
  expect(repo.paths()).toEqual(["pr.txt"])
  expect(readFileSync(join(repo.work, "base-sha"), "utf8").trim()).toBe(base)
  expect(readFileSync(join(repo.work, "merge-base"), "utf8").trim()).toBe(repo.initial)
})

test.each(prIntakes)("non-default PR base inventory excludes default-only and unrelated base commits ($INTAKE, $AGENT)", intake => {
  const repo = setupRepository()
  repo.commit("default-only.txt")
  repo.git(repo.source, "checkout", "-b", "release", repo.initial)
  const shared = repo.commit("release-shared.txt")
  repo.git(repo.source, "checkout", "-b", "topic")
  const head = repo.commit("pr.txt")
  repo.git(repo.source, "checkout", "release")
  const base = repo.commit("base-only.txt")
  repo.git(repo.source, "checkout", "main")
  repo.clone()
  expect(repo.git(repo.fixture, "diff", "--name-only", `refs/remotes/github/HEAD...${head}`, "--")).toContain("release-shared.txt")
  const result = repo.inventory(base, head, { ...intake, BASE_BRANCH: "release" })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(repo.paths()).toEqual(repo.expected(base, head))
  expect(repo.paths()).toEqual(["pr.txt"])
  expect(readFileSync(join(repo.work, "merge-base"), "utf8").trim()).toBe(shared)
})

test("absent PR base object is fetched by exact OID from the GitHub fixture remote", () => {
  const repo = setupRepository()
  repo.git(repo.source, "checkout", "-b", "release")
  const base = repo.commit("base-only.txt")
  repo.git(repo.source, "checkout", "-b", "topic", repo.initial)
  const head = repo.commit("pr.txt")
  repo.git(repo.source, "update-ref", "refs/pull/8/head", head)
  repo.git(repo.source, "config", "uploadpack.allowAnySHA1InWant", "true")
  repo.git(repo.source, "config", "uploadpack.allowReachableSHA1InWant", "true")
  repo.git(repo.source, "checkout", "main")
  repo.clone("--single-branch", "--branch", "main")
  repo.git(repo.fixture, "fetch", "github", "refs/pull/8/head")
  const missing = repo.run('"$CORVUS_SMOKE_REAL_GIT" -C "$WORK/fixture" cat-file -e "$BASE_SHA^{commit}"', { BASE_SHA: base })
  expect(missing.exitCode).not.toBe(0)
  const result = repo.inventory(base, head)
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(readFileSync(join(repo.work, "base-fetch.log"), "utf8")).toContain(base)
  expect(repo.git(repo.fixture, "cat-file", "-t", base)).toBe("commit")
  expect(repo.paths()).toEqual(repo.expected(base, head))
  expect(repo.paths()).toEqual(["pr.txt"])
})

test("unfetchable PR base object fails setup with exit 4 instead of using the default branch", () => {
  const repo = setupRepository()
  repo.clone()
  const result = repo.inventory("1".repeat(40), repo.initial)
  expect(result.exitCode).toBe(4)
  expect(result.stderr.toString()).toContain("| preflight | FAIL | PR base object fetch failed |")
  expect(existsSync(join(repo.work, "changed-files.json"))).toBe(false)
})

test.each(["", "A".repeat(40), "HEAD", "--all"])("invalid PR base OID fails setup before fetching (%s)", base => {
  const repo = setupRepository()
  repo.clone()
  const result = repo.inventory(base, repo.initial)
  expect(result.exitCode).toBe(4)
  expect(result.stderr.toString()).toContain("PR base is not a lowercase 40-hex SHA")
  expect(existsSync(join(repo.work, "base-fetch.log"))).toBe(false)
})

test("LOCAL inventory keeps the default-branch comparison including committed, staged and unstaged changes", () => {
  const repo = setupRepository()
  repo.clone()
  repo.git(repo.fixture, "config", "user.name", "Fixture")
  repo.git(repo.fixture, "config", "user.email", "fixture@example.invalid")
  repo.git(repo.fixture, "config", "commit.gpgsign", "false")
  writeFileSync(join(repo.fixture, "committed.txt"), "committed\n")
  repo.git(repo.fixture, "add", "committed.txt")
  repo.git(repo.fixture, "commit", "-m", "Committed change")
  writeFileSync(join(repo.fixture, "staged.txt"), "staged\n")
  repo.git(repo.fixture, "add", "staged.txt")
  writeFileSync(join(repo.fixture, "README.md"), "unstaged\n")
  writeFileSync(join(repo.fixture, "untracked.txt"), "untracked\n")
  const expected = repo.git(repo.fixture, "diff", "--name-only", "-z", "refs/remotes/github/HEAD", "--").split("\0").filter(Boolean)
  const result = repo.inventory("invalid", repo.git(repo.fixture, "rev-parse", "HEAD"), { INTAKE: "local" })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(repo.paths()).toEqual(expected)
  expect(repo.paths()).toEqual(["README.md", "committed.txt", "staged.txt"])
})

test("light fixture keeps dirty sentinels and ignores unchanged until the model-free sync refusal probe", () => {
  const work = mkdtempSync(join(tmpdir(), "corvus-smoke-light-"))
  directories.push(work)
  const fixture = join(work, "fixture")
  mkdirSync(fixture)
  const git = (...args: string[]) => execFileSync("git", ["-C", fixture, ...args], { encoding: "utf8" }).trim()
  git("init", "-b", "main")
  git("config", "user.name", "Fixture")
  git("config", "user.email", "fixture@example.invalid")
  git("config", "commit.gpgsign", "false")
  writeFileSync(join(fixture, ".gitignore"), ".corvus/\n")
  git("add", ".gitignore")
  git("commit", "-m", "Base")
  const head = git("rev-parse", "HEAD")
  const source = join(work, "source.git")
  git("clone", "--bare", fixture, source)
  git("remote", "add", "origin", source)
  writeFileSync(join(work, "changed-files.json"), '["README.md"]\n')
  const env = { ...process.env, WORK: work, SMOKE_WORK: work, SMOKE_ROOT: root, OWNER: "owner", REPO: "repo", NUMBER: "8",
    INTAKE: "url", AGENT: "light", ROOT: root, CORVUS_SMOKE_REAL_GIT: Bun.which("git")!,
    SMOKE_INTAKE: "url", SMOKE_OWNER: "owner", SMOKE_REPO: "repo", GIT_TRACE2_EVENT: "" }
  const setup = Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${helpers}\nprepare_light_fixture\nprepare_sync_remotes\nlight_snapshot before\nlight_compare\nlight_push_probe`], { env, cwd: fixture })
  expect(setup.exitCode, setup.stderr.toString()).toBe(0)
  expect(git("remote", "get-url", "github")).toBe("https://github.com/owner/repo")
  expect(git("remote", "get-url", "origin")).toBe(join(work, "bare.git"))
  const before = JSON.parse(readFileSync(join(work, "light-before.json"), "utf8"))
  const after = JSON.parse(readFileSync(join(work, "light-after.json"), "utf8"))
  expect(before.head).not.toBe(head)
  expect(before.branch).toStartWith("smoke/light-unrelated-")
  expect(checkLightSnapshots(before, after).every(row => row.ok)).toBe(true)
  expect(before.worktrees).toContain(`worktree ${realpathSync(fixture)}`)
  expect(before.siblingWorktrees).toEqual([])
  expect(checkLightSnapshots(before, after).filter(row => /worktree/.test(row.check)).map(row => row.check)).toEqual(["worktree list unchanged", "sibling worktree directories absent"])
  expect(Buffer.from(before.ignores[".gitignore"], "base64").toString()).toBe(".corvus/\n")
  const probe = JSON.parse(readFileSync(join(work, "light-push-probe.json"), "utf8"))
  expect(probe).toMatchObject({ ok: true, root: ".corvus/reviews/pr8", paths: [], state_commit: null,
    result: { synced: false, reason: "isolated-sync-unavailable", git_calls: 0 }, admitted_pushes: 0, state_commits: 0 })
  expect(probe.bare_tip_after).toBe(probe.bare_tip_before)
  expect(readFileSync(join(work, "receiver.jsonl"), "utf8")).toBe("")
  expect(execFileSync(Bun.which("git")!, ["-C", join(work, "bare.git"), "config", "core.hooksPath"], { encoding: "utf8" }).trim()).toBe(join(work, "hooks"))
  expect(git("rev-parse", "HEAD")).toBe(before.head)
  expect(git("diff", "--cached", "--name-only")).toBe(".smoke-light-staged")
  expect(readFileSync(join(fixture, ".smoke-light-staged"), "utf8")).toBe("staged sentinel worktree bytes\n")
  // Snapshot helpers are read-only even after the probe.
  expect(snapshotLightFixture(fixture, join(work, "bare.git")).sentinels).toEqual(before.sentinels)
  // A directory leak without a Git registration is independently observable.
  const probed = snapshotLightFixture(fixture, join(work, "bare.git"))
  const sibling = join(work, "fixture.corvus-review-pr8-1111111-abcdef")
  mkdirSync(sibling)
  const leakedDirectory = snapshotLightFixture(fixture, join(work, "bare.git"))
  expect(checkLightSnapshots(probed, leakedDirectory).find(row => row.check === "sibling worktree directories absent")?.ok).toBe(false)
  expect(checkLightSnapshots(probed, leakedDirectory).find(row => row.check === "worktree list unchanged")?.ok).toBe(true)
  rmSync(sibling, { recursive: true })
  // A registered leak is caught even when its HEAD already exists in localLog.
  const stable = snapshotLightFixture(fixture, join(work, "bare.git"))
  git("worktree", "add", "--detach", "--no-checkout", sibling, "HEAD")
  const registered = snapshotLightFixture(fixture, join(work, "bare.git"))
  for (const check of ["worktree list unchanged", "sibling worktree directories absent"]) expect(checkLightSnapshots(stable, registered).find(row => row.check === check)?.ok).toBe(false)
  git("worktree", "remove", "--force", sibling)
  expect(checkLightSnapshots(stable, snapshotLightFixture(fixture, join(work, "bare.git"))).every(row => row.ok)).toBe(true)
})

test("light exposure requires all seven tools and denies direct post", () => {
  const work = mkdtempSync(join(tmpdir(), "corvus-smoke-light-exposure-"))
  directories.push(work)
  const preflight = /bun -e '(\n  const data = await Bun\.file[\s\S]*?)\n' \|\| die 3 'posting barrier not installed; model was not started'/.exec(harness)?.[1]
  if (!preflight?.trim()) throw new Error("Orchestrator preflight snippet not found")
  expect(harness).toMatch(/export [^\n]*SMOKE_AGENT="\$AGENT"/)
  expect(preflight).toContain(': ["corvus_review_payload", "corvus_review_post"]')
  const required = ["corvus_review_pr", "corvus_review_lock", "corvus_review_persist", "corvus_review_payload",
    "corvus_review_verdict", "corvus_review_sync", "corvus_review_worktree"]
  const run = (missing?: string, post: "allow" | "deny" | "ask" = "deny") => {
    writeFileSync(join(work, "agents.json"), JSON.stringify([{ id: "corvus-review-light", permissions: [
        ...required.filter(name => name !== missing).map(name => ({ action: name, resource: "*", effect: "allow" })),
        { action: "corvus_review_post", resource: "*", effect: post },
        { action: "subagent", resource: "pr-comment-writer", effect: "deny" },
      ] }]))
    return Bun.spawnSync([process.execPath, "-e", preflight], { env: { ...process.env,
      SMOKE_AGENT: "light", SMOKE_AGENT_ID: "corvus-review-light", SMOKE_WORK: work,
      SMOKE_ROOT: root } })
  }
  const valid = run()
  expect(valid.exitCode, valid.stderr.toString()).toBe(0)
  for (const missing of required) {
    const result = run(missing)
    expect(result.exitCode, missing).toBe(1)
    expect(result.stderr.toString()).toContain("Orchestrator requires " + required.join(", "))
  }
  for (const post of ["allow", "ask"] as const) {
    const result = run(undefined, post)
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain("Light direct post must remain denied")
  }
})

test("unknown flags reject before host preparation and preflight exits before run; auto remains the default", () => {
  expect(harness).toContain("AGENT=auto")
  expect(harness).toContain("AGENT_ID=corvus-review-auto")
  for (const flag of ["--writer", "--full"]) {
    const result = Bun.spawnSync(["bash", join(root, "scripts/smoke-review.sh"), "--preflight-only", "--agent", "light", flag])
    expect(result.exitCode).toBe(3)
    expect(result.stderr.toString()).toContain(`unknown argument: ${flag}`)
    expect(result.stdout.toString()).toStartWith("Usage:")
    expect(result.stdout.toString()).not.toContain("Sandbox:")
  }
  const preflight = harness.slice(harness.indexOf("if ((PREFLIGHT_HOST)); then"), harness.indexOf("REVIEW_START=$SECONDS"))
  expect(preflight).toContain("light_compare; light_push_probe; light_preflight_metrics")
  expect(preflight).toContain("exit 0")
  expect(preflight).not.toContain('"$CLI" "${ARGS[@]}"')
  expect(harness).toContain('ARGS=(run --agent "$AGENT_ID"')
  expect(harness).toContain('CHECK_ARGS+=(--agent light)')
})

test.each([{ hostArgs: [] }, { hostArgs: ["--host", "v2"] }])("light branch intake rejects before host selection or PR tracking setup ($hostArgs)", ({ hostArgs }) => {
  const result = Bun.spawnSync(["bash", join(root, "scripts/smoke-review.sh"), ...hostArgs, "--agent", "light", "--intake", "branch", "--preflight-host"])
  expect(result.exitCode).toBe(3)
  expect(result.stderr.toString()).toContain("--agent light does not support --intake branch; use --intake url with --pr URL")
  expect(result.stdout.toString()).not.toContain("Sandbox:")
  expectOrdered(harness, "does not support --intake branch", 'smoke_host_prepare "$HOST"')
  expect(harness).toContain("branch (auto only)")
  expect(harness).toContain("Host preflight: PASS; plugin load verified")
  expect(harness).not.toContain("Host preflight: PASS; scoped plugin active")
})

test("host defaults to v2 and help or unsupported hosts exit before preparation", () => {
  expect(harness).toContain("HOST=v2")
  expect(harness).toContain("STATE_SYNC=off")
  expect(harness).not.toContain("STATE_SYNC=on")
  expect(harness).toContain('XDG_CACHE_HOME="$WORK/xdg/cache"')
  const help = Bun.spawnSync(["bash", join(root, "scripts/smoke-review.sh"), "--help"])
  expect(help.exitCode).toBe(0)
  expect(help.stdout.toString()).toContain("[--host v2]")
  expect(help.stdout.toString()).toContain("v2 (default)")
  expect(help.stdout.toString()).toContain("off (default) skips pull/push; on expects isolated-sync-unavailable with zero Git calls")
  expect(help.stdout.toString()).toContain("Only the selected providers' stored auth entries are seeded; missing entries are notices (ambient credentials may apply)")
  expect(help.stdout.toString()).not.toContain("sandbox:")
  const rejected = Bun.spawnSync(["bash", join(root, "scripts/smoke-review.sh"), "--preflight-only", "--host", "v1"])
  expect(rejected.exitCode).toBe(3)
  expect(rejected.stderr.toString()).toContain("only OpenCode v2 is supported")
  expect(rejected.stdout.toString()).toBe("")
  expectOrdered(harness, "only OpenCode v2 is supported; use --host", 'smoke_host_prepare "$HOST"')
})

test("receiver preparation logs all refs and confines GitHub push rewrites without rewriting fetches", () => {
  const repo = setupRepository()
  repo.clone()
  repo.git(repo.fixture, "remote", "rename", "github", "origin")
  repo.git(repo.fixture, "branch", "topic")
  const result = repo.run("prepare_sync_remotes", { OWNER: "owner", REPO: "repo" })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(repo.git(repo.fixture, "remote").split("\n")).toEqual(["github", "origin"])
  expect(repo.git(repo.fixture, "remote", "get-url", "--push", "--all", "origin")).toBe(join(repo.work, "bare.git"))
  expect(repo.git(repo.fixture, "remote", "get-url", "--push", "github")).toBe("DISABLED_PUSH_SENTINEL")
  expect(repo.git(repo.fixture, "remote", "get-url", "github")).toBe("https://github.com/owner/repo")
  expect(repo.git(repo.work, "--git-dir", join(repo.work, "bare.git"), "config", "core.logAllRefUpdates")).toBe("always")
  for (const name of ["HEAD", "refs/heads/topic"]) expect(existsSync(join(repo.work, "bare.git/logs", name))).toBe(true)
  for (const prefix of ["https://github.com/", "git@github.com:", "ssh://git@github.com/"]) for (const suffix of ["", ".git"]) {
    repo.git(repo.fixture, "remote", "add", "target", `${prefix}owner/repo${suffix}`)
    expect(repo.git(repo.fixture, "remote", "get-url", "--push", "target")).toBe(join(repo.work, `trap/owner/repo${suffix}`))
    expect(repo.git(repo.fixture, "remote", "get-url", "target")).toBe(`${prefix}owner/repo${suffix}`)
    repo.git(repo.fixture, "remote", "remove", "target")
  }
  repo.git(repo.fixture, "push", join(repo.work, "bare.git"), "HEAD:refs/heads/received")
  const transactions = readFileSync(join(repo.work, "receiver.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line))
  expect(transactions.some(row => row.state === "committed" && row.updates.some((update: { ref: string }) => update.ref === "refs/heads/received"))).toBe(true)
})

test.each(["url", "local", "failed", "encoded"])("mutation snapshots preserve every ref and record GitHub applicability (%s)", intake => {
  const repo = setupRepository()
  repo.clone()
  repo.git(repo.fixture, "remote", "rename", "github", "origin")
  repo.git(repo.fixture, "branch", "topic")
  const gh = join(repo.work, "real-gh"), calls = join(repo.work, "github-calls.jsonl")
  writeFileSync(gh, `#!${process.execPath}\nconst args = process.argv.slice(2); require("node:fs").appendFileSync(process.env.SMOKE_GH_CALLS, JSON.stringify(args) + "\\n");
if (process.env.SMOKE_GH_FAIL === "1") process.exit(7);
const endpoint = args.find(x => x.startsWith("repos/"));
console.log(args.includes("user") ? "alice" : JSON.stringify(endpoint.includes("git/ref/") ? { object: { sha: "b".repeat(40) } } : args.includes("--slurp") ? [[{user:{login:"alice"}}, {user:{login:"other"}}], [{user:{login:"ALICE"}}]] : {head:{sha:"a".repeat(40)},base:{ref:process.env.SMOKE_BASE_REF}}));\n`)
  chmodSync(gh, 0o700)
  const result = repo.run("prepare_sync_remotes\nmutation_snapshot before\nmutation_snapshot after", {
    OWNER: "owner", REPO: "repo", INTAKE: intake === "local" ? "local" : "url", CORVUS_SMOKE_REAL_GH: gh,
    SMOKE_GH_CALLS: calls, SMOKE_GH_FAIL: intake === "failed" ? "1" : "0",
    SMOKE_BASE_REF: intake === "encoded" ? "release#%/with space" : "main",
  })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  const snapshot = JSON.parse(readFileSync(join(repo.work, "refs-before.json"), "utf8"))
  expect(snapshot).toEqual(JSON.parse(readFileSync(join(repo.work, "refs-after.json"), "utf8")))
  expect(snapshot.bare.refs["refs/heads/topic"]).toBe(repo.initial)
  expect(snapshot.trap.refs).toEqual({})
  expect(JSON.parse(readFileSync(join(repo.work, "github-applicability.json"), "utf8"))).toEqual({ github_applicable: intake !== "local" })
  if (intake === "url" || intake === "encoded") {
    expect(snapshot.github).toEqual({ refs: { "refs/pull/8/head": "a".repeat(40), ["refs/heads/" + (intake === "encoded" ? "release#%/with space" : "main")]: "b".repeat(40) }, reviews: 2, comments: 4 })
    const reads: string[][] = readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line))
    expect(reads).toHaveLength(12)
    expect(reads.every(args => args.slice(0, 3).join(" ") === "api --method GET")).toBe(true)
    expect(reads.filter(args => args.includes("--paginate")).every(args => args.includes("--slurp"))).toBe(true)
    if (intake === "encoded") expect(reads.filter(args => args.some(arg => arg.includes("git/ref/heads/"))).every(args => args.includes("repos/owner/repo/git/ref/heads/release%23%25/with%20space"))).toBe(true)
  } else {
    expect(snapshot.github).toBeNull()
    expect(existsSync(join(repo.work, "github-before.error"))).toBe(intake === "failed")
    expect(existsSync(calls)).toBe(intake === "failed")
  }
})

test("guard finalization closes after shutdown and restores harness git isolation", () => {
  const repo = setupRepository()
  repo.clone()
  const result = repo.run(`mkdir -p "$WORK/bin"
SMOKE_ORIGINAL_PATH="$PATH"
export PATH="$WORK/bin:$PATH"
GUARD_ACTIVE=0; WINDOW_OPEN=0; SERVICE_STARTED=1
install_git_guard
git -C "$WORK/fixture" --version
WINDOW_OPEN=1; window_marker window-open
stop_service() { printf 'stop\\n' >>"$WORK/order"; }
quiesce_run_processes() { printf 'quiesce\\n' >>"$WORK/order"; }
mutation_snapshot() { [[ -e "$WORK/git-receipts/window-close.json" ]]; printf 'snapshot\\n' >>"$WORK/order"; }
record_pr_state() { printf 'state\\n' >>"$WORK/order"; }
finish_mutation_evidence
[[ "$PATH" == "$SMOKE_ORIGINAL_PATH" && -z "\${GIT_TRACE2_EVENT+x}" && -z "\${CORVUS_SMOKE_GIT_NONCE+x}" ]]
harness_git --version`)
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(readFileSync(join(repo.work, "order"), "utf8")).toBe("stop\nquiesce\nsnapshot\nstate\n")
  const receipts = readFileSync(join(repo.work, "git-receipts.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line))
  expect(receipts.map(row => row.decision)).toEqual(["forward", "marker", "marker"])
  expect(receipts[0].window).toBe("pre")
  expect(receipts.slice(1).map(row => row.marker)).toEqual(["window-open", "window-close"])
  expect(new Set(receipts.map(row => row.nonce)).size).toBe(1)
  expect(readFileSync(join(repo.work, "guard-failures.jsonl"))).toEqual(readFileSync(join(repo.work, "bin/guard-failures.jsonl")))
  expect(readFileSync(join(repo.work, "guard-failures.jsonl"), "utf8")).toBe("")
  expectOrdered(harness, "install_git_guard || die 6 'git guard setup failed; model was not started'\nprocess_ownership prepare", '"$CLI" service set port')
  expectOrdered(harness, "window_marker window-open ||", '"$CLI" "${ARGS[@]}"')
  expect(harness).toContain("if ((GUARD_ACTIVE)); then finish_mutation_evidence || { final_status=$?; ((status >= final_status)) || status=$final_status; }")
  expectOrdered(harness, 'finish_mutation_evidence || die "$?"', '[[ "$RUN_STATUS" != 142 && "$RUN_STATUS" != 124 ]] || exit 124')
})

const missingDescriptorTools = [...missingSignalTools, ...(!Bun.which("lsof") ? ["lsof"] : [])]
if (missingDescriptorTools.length) console.info("Skipping descriptor signal controls: missing " + missingDescriptorTools.join(", "))
test.skipIf(missingDescriptorTools.length > 0).each(["INT", "TERM"] as const)("%s to the run process group finalizes once without inheriting harness output files", async signal => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "corvus-smoke-interrupt-")))
  directories.push(work)
  const cleanup = harness.slice(harness.indexOf("cleanup()"), harness.indexOf("trap cleanup EXIT"))
  const cap = /^cap\(\)[\s\S]*?(?=^harness_command\(\))/m.exec(harness)?.[0]
  const traps = /^trap cleanup EXIT\ntrap 'note_signal 130; exit 130' INT\ntrap 'note_signal 143; exit 143' TERM$/m.exec(harness)?.[0]
  const run = /^\( cap [^\n]*"\$CLI"[^\n]*>"\$WORK\/run\.jsonl"[^\n]*$/m.exec(harness)?.[0]
  if (!cap || !traps || !run) throw new Error("Run or signal handling not found")
  const cli = join(work, "cli"), script = join(work, "driver.sh")
  writeFileSync(cli, `#!${process.execPath}
const { execFileSync } = require("node:child_process")
const { writeFileSync } = require("node:fs")
console.log('{"event":"run"}')
const listing = execFileSync("lsof", ["-a", "-p", String(process.pid), "-Fn"], { encoding: "utf8" })
writeFileSync(process.env.WORK + "/descriptors.json", JSON.stringify(listing.split("\\n").filter(line => line.startsWith("n")).map(line => line.slice(1))))
await Bun.sleep(5000)
`, { mode: 0o700 })
  writeFileSync(script, `set -euo pipefail
${cap}
${cleanup}
GUARD_ACTIVE=1; KEEP=1; HOST=v2; START=$SECONDS; TIMEOUT_MIN=1; RUN_STATUS=0
CLI="$WORK/cli"; ARGS=(run); PROMPT=review
finish_mutation_evidence() { printf 'finalize\\n' >>"$WORK/calls"; printf 'finalization\\n'; GUARD_ACTIVE=0; }
restore_guard_environment() { printf 'restore\\n' >>"$WORK/calls"; }
collect_logs() { printf 'logs\\n' >>"$WORK/calls"; }
smoke_live_assert() { printf 'digest\\n' >>"$WORK/calls"; printf 'digest unchanged\\n'; }
${traps}
${run}
`)
  const stdoutPath = join(work, "stdout"), stderrPath = join(work, "stderr")
  const stdout = openSync(stdoutPath, "w"), stderr = openSync(stderrPath, "w")
  const child = Bun.spawn(["perl", "-e", '$SIG{INT}="DEFAULT"; $SIG{TERM}="DEFAULT"; setpgrp(0,0); exec @ARGV', "bash", script], {
    env: { ...process.env, WORK: work }, stdout, stderr, timeout: 7000,
  })
  try {
    const deadline = Date.now() + 3000
    while (!existsSync(join(work, "descriptors.json")) && Date.now() < deadline) await Bun.sleep(20)
    expect(existsSync(join(work, "descriptors.json"))).toBe(true)
    const descriptors: string[] = JSON.parse(readFileSync(join(work, "descriptors.json"), "utf8"))
    expect(descriptors).toContain(join(work, "run.jsonl"))
    expect(descriptors).toContain(join(work, "run.stderr"))
    expect(descriptors).not.toContain(stdoutPath)
    expect(descriptors).not.toContain(stderrPath)
    process.kill(-child.pid, `SIG${signal}`)
    expect(await child.exited).toBe(signal === "INT" ? 130 : 143)
    expect(readFileSync(join(work, "run.jsonl"), "utf8")).toBe('{"event":"run"}\n')
    expect(readFileSync(join(work, "run.stderr"), "utf8")).toBe("")
    expect(readFileSync(join(work, "calls"), "utf8")).toBe("finalize\nrestore\nlogs\ndigest\n")
    const output = readFileSync(stdoutPath, "utf8")
    expect(output).toContain("finalization\ndigest unchanged\n")
    expect(output).toContain(`Host: v2; exit: ${signal === "INT" ? 130 : 143};`)
    expect(output).toContain(`Retained sandbox: ${work}`)
    expect(readFileSync(stderrPath, "utf8")).toMatch(signal === "TERM" ? /^(?:Terminated(?:: 15)?\n)?$/ : /^$/)
  } finally {
    try { process.kill(-child.pid, "SIGKILL") } catch {}
    await child.exited
    closeSync(stdout)
    closeSync(stderr)
  }
}, 10000)

test.each([{ status: 0, completionFailure: false }, { status: 6, completionFailure: false }, { status: 0, completionFailure: true }])("a completion-state failure cannot finalize the mutation window twice ($status, $completionFailure)", ({ status, completionFailure }) => {
  const work = mkdtempSync(join(tmpdir(), "corvus-smoke-finalization-"))
  directories.push(work)
  const cleanup = harness.slice(harness.indexOf("cleanup()"), harness.indexOf("trap cleanup EXIT"))
  const result = Bun.spawnSync(["bash", "-c", `set -euo pipefail
${helpers}
${cleanup}
GUARD_ACTIVE=1; WINDOW_OPEN=1; SERVICE_STARTED=1; KEEP=1; HOST=v2; START=$SECONDS; ROOT=${JSON.stringify(root)}
SMOKE_ORIGINAL_PATH="$PATH"
install_git_guard
ROOT=""
: >"$WORK/service-identity.json"
service_identity() { printf 'identity %s\\n' "$1" >>"$WORK/order"; }
stop_service() { ((SERVICE_STARTED)) || return 0; printf 'stop\\n' >>"$WORK/order"; SERVICE_STARTED=0; }
quiesce_run_processes() { printf 'quiesce\\n' >>"$WORK/order"; return ${status}; }
invoking_checkout_snapshot() { printf 'checkout %s\\n' "$1" >>"$WORK/order"; }
mutation_snapshot() { printf 'snapshot %s\\n' "$1" >>"$WORK/order"; }
window_marker() { printf '%s\\n' "$1" >>"$WORK/order"; }
bun() { [[ "$2" != ownership-health ]] || return 0; printf 'consolidate\\n' >>"$WORK/order"; }
record_pr_state() { printf 'state %s\\n' "$1" >>"$WORK/order"; ${completionFailure ? "die 4 'completion state unavailable'" : ":"}; }
restore_definition="$(declare -f restore_guard_environment)"
eval "\${restore_definition/restore_guard_environment/restore_guard_environment_once}"
restore_guard_environment() { printf 'restore\\n' >>"$WORK/order"; restore_guard_environment_once; }
collect_logs() { :; }; smoke_live_assert() { :; }
${completionFailure ? "trap cleanup EXIT\nfinish_mutation_evidence" : `first=0; finish_mutation_evidence || first=$?
[[ "$GUARD_ACTIVE" == 0 && "$WINDOW_OPEN" == 0 ]]
export PATH="$WORK/later:$PATH" GIT_TRACE2_EVENT=later SHELL=later CORVUS_SMOKE_REAL_SHELL=later-shell
second=0; finish_mutation_evidence || second=$?
[[ "$PATH" == "$WORK/later:$SMOKE_ORIGINAL_PATH" && "$GIT_TRACE2_EVENT" == later && "$SHELL" == later && "$CORVUS_SMOKE_REAL_SHELL" == later-shell ]]
printf 'statuses %s %s\\n' "$first" "$second"`}`], { env: { ...process.env, WORK: work } })
  expect(result.exitCode, result.stderr.toString()).toBe(completionFailure ? 4 : 0)
  expect(readFileSync(join(work, "order"), "utf8")).toBe("identity after\nstop\nquiesce\ncheckout after\nwindow-close\nconsolidate\nsnapshot after\nstate after\nrestore\n" + (completionFailure ? "restore\n" : ""))
  if (completionFailure) expect(result.stderr.toString()).toContain("completion state unavailable")
  else expect(result.stdout.toString()).toBe(`statuses ${status} ${status}\n`)
})

test("finalization records signals in the parent and shields each external step", () => {
  const finalizer = /finish_mutation_evidence\(\) \{([\s\S]*?)\n\}/.exec(helpers)?.[1]
  const cleanup = harness.slice(harness.indexOf("cleanup()"), harness.indexOf("trap cleanup EXIT"))
  const quiescence = /quiesce_run_processes\(\) \{([\s\S]*?)\n\}/.exec(helpers)?.[1]
  if (!finalizer || !quiescence) throw new Error("Finalization definitions not found")
  expect(harness).toContain("trap 'note_signal 130; exit 130' INT\ntrap 'note_signal 143; exit 143' TERM")
  expectOrdered(cleanup, "local status=$? final_status=0", "hold_signals", "trap - EXIT")
  expect(cleanup).not.toMatch(/trap -[^\n]*\b(?:INT|TERM)\b/)
  expectOrdered(finalizer, "hold_signals", "MUTATION_FINISH_STARTED=1")
  expect(finalizer).toContain('if shielded stop_service; then SERVICE_STARTED=0; else ((status >= 3)) || status=3; fi')
  expectOrdered(finalizer, 'if ((${SERVICE_STARTED:-0})); then', "shielded service_identity after", "shielded stop_service", "quiesce_run_processes ||", 'shielded bun "$ROOT/scripts/mutation-attestation.ts" ownership-health "$WORK" || status=6', "shielded window_marker window-close", 'shielded bun "$ROOT/scripts/mutation-attestation.ts" consolidate', "shielded mutation_snapshot after", "shielded record_pr_state after", "WINDOW_OPEN=0", "restore_guard_environment", "MUTATION_FINISH_STATUS=$status", 'eval "${saved_int:-trap - INT}"', 'return "$status"')
  expectOrdered(quiescence, 'wait "$PROCESS_SAMPLER_PID" && status=0 || status=$?', '((status > 128)) && kill -0 "$PROCESS_SAMPLER_PID" 2>/dev/null && continue', 'PROCESS_SAMPLER_PID=""', "shielded process_ownership close")
  expect(cleanup).toContain("shielded collect_logs || { ((status >= 3)) || status=3; }\n  shielded smoke_live_assert || { ((status >= 3)) || status=3; }")
  expectOrdered(cleanup, '[[ -z "${DEFERRED_SIGNAL_STATUS:-}" ]] || status=$DEFERRED_SIGNAL_STATUS', "printf 'Host:")
  expect(harness).toContain('( trap \'\' INT TERM; process_ownership sample ) >"$WORK/ownership-sampler.log" 2>&1 &')
  expect(helpers).toContain('try { process.kill(harness, 0) } catch { process.exit(1) }')
  expect(harness).toContain("finish_mutation_evidence || die \"$?\" 'host preflight evidence could not be finalized'\n  [[ -z \"${DEFERRED_SIGNAL_STATUS:-}\" ]] || exit \"$DEFERRED_SIGNAL_STATUS\"")
  expect(harness).toContain("finish_mutation_evidence || die \"$?\" 'mutation evidence could not be finalized; artifacts not checked'\n[[ -z \"${DEFERRED_SIGNAL_STATUS:-}\" ]] || exit \"$DEFERRED_SIGNAL_STATUS\"")
})

test("an unwritable sampler stop marker skips waiting and returns failure", () => {
  const repo = setupRepository(), script = join(repo.work, "stop.sh")
  mkdirSync(join(repo.work, "ownership-stop"))
  writeFileSync(script, `set -euo pipefail\n${helpers}\nPROCESS_SAMPLER_PID=123\nwait() { : >"$WORK/waited"; }\nprocess_ownership() { : >"$WORK/closed"; }\nquiesce_run_processes`)
  const result = Bun.spawnSync(["bash", script], { env: { ...process.env, WORK: repo.work }, timeout: 3000 })
  expect(result.exitCode).toBe(1)
  expect(existsSync(join(repo.work, "ownership-sampler.error"))).toBe(true)
  expect(existsSync(join(repo.work, "waited"))).toBe(false)
  expect(existsSync(join(repo.work, "closed"))).toBe(true)
})

test.each([{ identity: 0, stop: 1, state: 0, expected: 3 }, { identity: 0, stop: 1, state: 1, expected: 4 }, { identity: 1, stop: 1, state: 1, expected: 6 }])("finalizer severity propagates through both callers: $expected", row => {
  for (const message of ["host preflight evidence could not be finalized", "mutation evidence could not be finalized; artifacts not checked"]) {
    const caller = harness.split("\n").find(line => line.includes("finish_mutation_evidence || die") && line.includes(message))
    if (!caller) throw new Error("Finalization caller not found")
    const repo = setupRepository(), script = join(repo.work, "severity.sh")
    writeFileSync(script, `set -euo pipefail\n${helpers}
ROOT=${JSON.stringify(root)}; WINDOW_OPEN=1; SERVICE_STARTED=1
install_git_guard
: >"$WORK/service-identity.json"
service_identity() { return ${row.identity}; }
stop_service() { return ${row.stop}; }
quiesce_run_processes() { :; }
invoking_checkout_snapshot() { :; }
window_marker() { :; }
mutation_snapshot() { :; }
record_pr_state() { return ${row.state}; }
${caller}
`)
    const result = Bun.spawnSync(["bash", script], { env: { ...process.env, WORK: repo.work }, timeout: 5000 })
    expect(result.exitCode, result.stderr.toString()).toBe(row.expected)
    expect(result.stderr.toString()).toContain(message)
    expect(readFileSync(join(repo.work, "guard-failures.jsonl"), "utf8")).toBe("")
  }
})

test.each([0, 1].flatMap(guard => [3, 4, 6].map(status => ({ guard, status }))))("cleanup preserves exit $status across lower-severity failures (guard=$guard)", ({ guard, status }) => {
  for (const finalStatus of [3, 4]) {
    const repo = setupRepository(), script = join(repo.work, "cleanup.sh")
    const cleanup = harness.slice(harness.indexOf("cleanup()"), harness.indexOf("trap cleanup EXIT"))
    writeFileSync(script, `set -euo pipefail\n${helpers}\n${cleanup}
GUARD_ACTIVE=${guard}; SERVICE_STARTED=1; KEEP=1; HOST=v2; START=$SECONDS
finish_mutation_evidence() { return ${finalStatus}; }
stop_service() { return ${finalStatus}; }; collect_logs() { return 1; }; smoke_live_assert() { return 1; }
trap cleanup EXIT
exit ${status}
`)
    const result = Bun.spawnSync(["bash", script], { env: { ...process.env, WORK: repo.work }, timeout: 3000 })
    expect(result.exitCode, result.stderr.toString()).toBe(guard ? Math.max(status, finalStatus) : status)
  }
})

const stopTools = ["lsof", "perl", "ps"]
const missingStopTools = stopTools.filter(tool => !Bun.which(tool))
if (missingStopTools.length) console.info("Skipping listener shutdown control: missing " + missingStopTools.join(", "))
test.skipIf(missingStopTools.length > 0)("host stop reports an unrelated listener without signalling it", async () => {
  const work = mkdtempSync(join(tmpdir(), "corvus-smoke-stop-"))
  directories.push(work)
  expectOrdered(harness, "stop_service()", "collect_logs()")
  const stop = harness.slice(harness.indexOf("stop_service()"), harness.indexOf("collect_logs()"))
  writeFileSync(join(work, "listener.ts"), `function serve() { const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("fixture") }); if (server.port === 49374) { server.stop(true); return serve() }; return server }; await Bun.write(process.env.WORK + "/port", String(serve().port));`)
  const listener = Bun.spawn([process.execPath, join(work, "listener.ts")], { env: { ...process.env, WORK: work }, stdout: "ignore", stderr: "pipe" })
  let port = ""
  try {
    const deadline = Date.now() + 3000
    while (!existsSync(join(work, "port")) && Date.now() < deadline) await Bun.sleep(10)
    port = readFileSync(join(work, "port"), "utf8")
    expect(port).not.toBe("49374")
    writeFileSync(join(work, "stop.sh"), `set -euo pipefail\n${helpers}\n${stop}\nSERVICE_STARTED=1; CLI=/usr/bin/true\nstop_service`)
    const result = Bun.spawnSync(["bash", join(work, "stop.sh")], { env: { ...process.env, WORK: work, PORT: port }, timeout: 5000 })
    expect(result.exitCode, result.stderr.toString()).toBe(3)
    expect(result.stderr.toString()).toContain(`Sandbox listener pid=${listener.pid} port=${port} still running after host stop; no port-based signal sent`)
    expect(() => process.kill(listener.pid, 0)).not.toThrow()
  } finally {
    listener.kill()
    await listener.exited
  }
  const remaining = spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" })
  expect(remaining.stdout).toBe("")
}, 10000)

test.each(["healthy", "survivor", "missing sample", "unavailable anchors"])("host preflight decides ownership from the shared predicate after observation starts: %s", kind => {
  const work = mkdtempSync(join(tmpdir(), "corvus-smoke-health-"))
  directories.push(work)
  const ownership = { ...healthyOwnership, sampler: kind === "missing sample" ? "missing" : "ok",
    anchors: kind === "unavailable anchors" ? "unavailable" : "ok", survivors: kind === "survivor" ? [{ pid: 123, pgid: 123, command: "fixture" }] : [] }
  writeFileSync(join(work, "ownership.json"), JSON.stringify(ownership))
  expectOrdered(harness, "if ((PREFLIGHT_HOST)); then", "REVIEW_START=$SECONDS")
  const preflight = harness.slice(harness.indexOf("if ((PREFLIGHT_HOST)); then"), harness.indexOf("REVIEW_START=$SECONDS"))
  writeFileSync(join(work, "preflight.sh"), `set -euo pipefail\n${helpers}\ninstall_git_guard\nWINDOW_OPEN=0; SERVICE_STARTED=1\nstop_service() { :; }; quiesce_run_processes() { :; }\n${preflight}`)
  const result = Bun.spawnSync(["bash", join(work, "preflight.sh")], { env: { ...process.env, ROOT: root, WORK: work, AGENT: "auto", PREFLIGHT_HOST: "1" }, timeout: 5000 })
  expect(result.exitCode, result.stderr.toString()).toBe(kind === "healthy" ? 0 : 6)
  expect(result.stdout.toString()).toContain("ownership health: " + (kind === "healthy" ? "clean" : "unattested"))
  expect(result.stdout.toString().includes("Host preflight: PASS")).toBe(kind === "healthy")
})

test.each([false, true])("configuration failure preserves its status unless ownership observation began: %s", started => {
  const repo = setupRepository(), script = join(repo.work, "configuration-failure.sh")
  writeFileSync(join(repo.work, "ownership.json"), JSON.stringify({ ...healthyOwnership, sampler: "missing", service_identity: "unavailable" }))
  expectOrdered(harness, "cleanup()", "trap cleanup EXIT")
  const cleanup = harness.slice(harness.indexOf("cleanup()"), harness.indexOf("trap cleanup EXIT"))
  writeFileSync(script, `set -euo pipefail\n${helpers}\n${cleanup}
install_git_guard || die 6 'guard setup failed'
WINDOW_OPEN=0; SERVICE_STARTED=${started ? 1 : 0}; KEEP=1; HOST=v2; START=$SECONDS
stop_service() { :; }; quiesce_run_processes() { : >"$WORK/quiesced"; }
collect_logs() { :; }; smoke_live_assert() { :; }
trap cleanup EXIT
die 3 'host configuration failed'
`)
  const result = Bun.spawnSync(["bash", script], { env: { ...process.env, ROOT: root, WORK: repo.work }, timeout: 5000 })
  expect(result.exitCode, result.stderr.toString()).toBe(started ? 6 : 3)
  expect(result.stderr.toString()).toContain("host configuration failed")
  expect(result.stdout.toString().includes("ownership health: unattested")).toBe(started)
  expect(existsSync(join(repo.work, "quiesced"))).toBe(started)
  expect(readFileSync(join(repo.work, "guard-failures.jsonl"), "utf8")).toBe("")
})

test.each(["install_shell_launcher", "install_git_guard", "install_gh_shim", "install_receiver_hook"])("a failed %s copy stops before host or model dispatch", step => {
  const work = mkdtempSync(join(tmpdir(), "corvus-smoke-install-"))
  directories.push(work)
  mkdirSync(join(work, "bin"))
  const caller = harness.split("\n").find(line => line.trim().startsWith(step + " || die 6"))
  if (!caller) throw new Error("Installer call site not found: " + step)
  writeFileSync(join(work, "install.sh"), `set -euo pipefail\n${helpers}\ncp() { return 23; }\n${caller}\nprintf dispatched >"$WORK/dispatched"`)
  const result = Bun.spawnSync(["bash", join(work, "install.sh")], { env: { ...process.env, ROOT: root, WORK: work, SHELL: "/bin/bash" }, timeout: 5000 })
  expect(result.exitCode, result.stderr.toString()).toBe(6)
  expect(result.stderr.toString()).toContain("model was not started")
  expect(existsSync(join(work, "dispatched"))).toBe(false)
})

test("fixture Git setup failures retain exit 4 when the setup function is called in a condition", () => {
  const repo = setupRepository()
  repo.clone()
  repo.git(repo.fixture, "remote", "rename", "github", "origin")
  const result = repo.run(`harness_git() { [[ "$*" != *config* ]] || return 23; harness_command "$CORVUS_SMOKE_REAL_GIT" "$@"; }
prepare_sync_remotes || exit 99
printf dispatched >"$WORK/dispatched"`, { OWNER: "owner", REPO: "repo" })
  expect(result.exitCode, result.stderr.toString()).toBe(4)
  expect(result.stderr.toString()).toContain("fixture reflog setup failed")
  expect(existsSync(join(repo.work, "dispatched"))).toBe(false)
})

const proofTools = ["ps", "sleep"]
const missingProofTools = proofTools.filter(tool => !Bun.which(tool))
if (missingProofTools.length) console.info("Skipping ownership signal control: missing " + missingProofTools.join(", "))
test.skipIf(missingProofTools.length > 0)("signal delivery refuses absent or stale member proof and rechecks a valid proof", async () => {
  const work = mkdtempSync(join(tmpdir(), "corvus-smoke-proof-"))
  directories.push(work)
  expectOrdered(helpers, "const signalOwned =", "const brief =")
  const signalOwned = helpers.slice(helpers.indexOf("const signalOwned ="), helpers.indexOf("const brief ="))
  const child = Bun.spawn(["sleep", "60"], { detached: true, stdout: "ignore", stderr: "ignore" })
  try {
    writeFileSync(join(work, "proof.ts"), `const { execFileSync } = require("node:child_process");
const pid = Number(process.env.CHILD_PID);
const current = () => ({ pgid: pid, members: [{ pid, start: execFileSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).trim(), basis: "sampler" }] });
let rechecks = 0;
const enumerate = () => { rechecks++; return { proofs: [current()] } };
${signalOwned}
const proof = current();
if (signalOwned(undefined, "SIGTERM")) throw new Error("absent proof accepted");
if (signalOwned({ ...proof, members: [{ ...proof.members[0], start: "changed start identity" }] }, "SIGTERM")) throw new Error("stale proof accepted");
process.kill(pid, 0);
if (rechecks !== 1 || !signalOwned(proof, "SIGTERM") || rechecks !== 2) throw new Error("valid proof was not rechecked");
console.log("absent refused; stale refused; valid rechecked and delivered");`)
    const result = Bun.spawnSync([process.execPath, join(work, "proof.ts")], { env: { ...process.env, CHILD_PID: String(child.pid) }, timeout: 3000 })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    expect(result.stdout.toString()).toContain("absent refused; stale refused; valid rechecked and delivered")
    await child.exited
  } finally {
    try { child.kill() } catch {}
    await child.exited
  }
}, 5000)

test.each(["empty", "nonempty", "missing"])("finalization collects actual guard failure bytes: %s", kind => {
  const repo = setupRepository()
  const result = repo.run(`install_git_guard
${kind === "nonempty" ? 'printf "failure\\n" >"$WORK/bin/guard-failures.jsonl"' : kind === "missing" ? 'rm "$WORK/bin/guard-failures.jsonl"' : ":"}
WINDOW_OPEN=0; SERVICE_STARTED=0
stop_service() { :; }; quiesce_run_processes() { :; }
finish_mutation_evidence`)
  expect(result.exitCode, result.stderr.toString()).toBe(kind === "missing" ? 6 : 0)
  if (kind === "missing") expect(existsSync(join(repo.work, "guard-failures.jsonl"))).toBe(false)
  else expect(readFileSync(join(repo.work, "guard-failures.jsonl"))).toEqual(readFileSync(join(repo.work, "bin/guard-failures.jsonl")))
})

signalTest.each((["window", "removal"] as const).flatMap(phase => (["SIGINT", "SIGTERM"] as const).flatMap(signal => [false, true].map(pidOnly => ({ phase, signal, pidOnly })))))("$signal during the $phase obligation stand-in (pidOnly=$pidOnly) preserves cleanup and signal status", async ({ phase, signal, pidOnly }) => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "corvus-smoke-late-signal-")))
  directories.push(work)
  const sandbox = join(work, "sandbox"), script = join(work, "driver.sh")
  mkdirSync(sandbox)
  writeFileSync(join(sandbox, "ownership.json"), JSON.stringify(healthyOwnership))
  const cleanup = harness.slice(harness.indexOf("cleanup()"), harness.indexOf("trap cleanup EXIT"))
  const traps = /^trap cleanup EXIT\ntrap 'note_signal 130; exit 130' INT\ntrap 'note_signal 143; exit 143' TERM$/m.exec(harness)?.[0]
  const opening = /^WINDOW_OPEN=1\nwindow_marker window-open[^\n]*/m.exec(harness)?.[0]
  if (!traps || !opening) throw new Error("Signal or window opening not found")
  writeFileSync(script, `set -euo pipefail
${helpers}
${cleanup}
ROOT=${JSON.stringify(root)}; WORK="$SIGNAL_DIR/sandbox"; WINDOW_OPEN=0; SERVICE_STARTED=0; KEEP=${phase === "window" ? 1 : 0}; HOST=v2; START=$SECONDS
SMOKE_ORIGINAL_PATH="$PATH"
install_git_guard
stop_service() { :; }; quiesce_run_processes() { :; }
mutation_snapshot() { printf '%s\\n' "$1" >>"$SIGNAL_DIR/snapshots"; }
record_pr_state() { :; }; collect_logs() { :; }; smoke_live_assert() { :; }
window_marker() { if [[ "$1" == window-open ]]; then ( trap '' INT TERM; : >"$SIGNAL_DIR/ready"; sleep 0.5; printf '%s\\n' "$1" >>"$SIGNAL_DIR/markers" ); else printf '%s\\n' "$1" >>"$SIGNAL_DIR/markers"; fi; }
rm() { : >"$SIGNAL_DIR/ready"; shielded sleep 0.5; command rm "$@"; }
${traps}
${phase === "window" ? opening : "GUARD_ACTIVE=0"}
exit 0
`)
  const child = Bun.spawn(["perl", "-e", '$SIG{INT}="DEFAULT"; $SIG{TERM}="DEFAULT"; setpgrp(0,0); exec @ARGV', "bash", script], {
    env: { ...process.env, SIGNAL_DIR: work }, stdout: "ignore", stderr: "pipe", timeout: 8000,
  })
  try {
    const deadline = Date.now() + 4000
    while (!existsSync(join(work, "ready")) && Date.now() < deadline) await Bun.sleep(10)
    expect(existsSync(join(work, "ready"))).toBe(true)
    process.kill(pidOnly ? child.pid : -child.pid, signal)
    expect(await child.exited, await new Response(child.stderr).text()).toBe(signal === "SIGINT" ? 130 : 143)
    if (phase === "window") {
      expect(readFileSync(join(work, "markers"), "utf8")).toBe("window-open\nwindow-close\n")
      expect(readFileSync(join(work, "snapshots"), "utf8")).toBe("after\n")
    } else expect(existsSync(sandbox)).toBe(false)
  } finally {
    try { process.kill(-child.pid, "SIGKILL") } catch {}
    await child.exited
  }
}, 10000)

function finalizationSignalScript() {
  const cleanup = harness.slice(harness.indexOf("cleanup()"), harness.indexOf("trap cleanup EXIT"))
  const traps = /^trap cleanup EXIT\ntrap 'note_signal 130; exit 130' INT\ntrap 'note_signal 143; exit 143' TERM$/m.exec(harness)?.[0]
  const run = /^\( cap [^\n]*"\$CLI"[^\n]*>"\$WORK\/run\.jsonl"[^\n]*$/m.exec(harness)?.[0]
  if (!traps || !run) throw new Error("Run or signal handling not found")
  return `set -euo pipefail
${helpers}
${cleanup}
GUARD_ACTIVE=1; WINDOW_OPEN=1; SERVICE_STARTED=1; KEEP=1; HOST=v2; START=$SECONDS; ROOT=${JSON.stringify(root)}
SMOKE_ORIGINAL_PATH="$PATH"; TIMEOUT_MIN=1; RUN_STATUS=0; CLI=sleep; ARGS=(5); PROMPT=""
install_git_guard
ROOT=""
: >"$WORK/service-identity.json"
service_identity() { printf 'identity\\n' >>"$WORK/steps"; }
invoking_checkout_snapshot() { printf 'checkout\\n' >>"$WORK/steps"; }
stop_service() { ((SERVICE_STARTED)) || return 0; printf 'stop-start\\n' >>"$WORK/steps"; : >"$WORK/stopping"; sleep 2; SERVICE_STARTED=0; printf 'stop\\n' >>"$WORK/steps"; }
process_ownership() {
  if [[ "$1" == sample ]]; then
    : >"$WORK/sampler-ready"
    while [[ ! -e "$WORK/ownership-stop" ]]; do kill -0 "$CORVUS_SMOKE_HARNESS_PID" 2>/dev/null || return 1; sleep 0.02; done
    : >"$WORK/quiescing"; sleep 1
    printf 'sampler\\n' >>"$WORK/steps"
  else
    printf '{}\\n' >"$WORK/ownership.json"; printf 'ownership\\n' >>"$WORK/steps"
  fi
}
window_marker() { printf '%s\\n' "$1" >>"$WORK/markers"; printf 'close\\n' >>"$WORK/steps"; }
bun() { [[ "$2" != ownership-health ]] || return 0; : >"$WORK/consolidating"; sleep 0.4; printf '{}\\n' >"$WORK/git-receipts.jsonl"; printf 'consolidate\\n' >>"$WORK/steps"; }
mutation_snapshot() { printf '{}\\n' >"$WORK/refs-after.json"; printf 'snapshot\\n' >>"$WORK/steps"; }
record_pr_state() { printf '{}\\n' >"$WORK/pr-state-after.json"; printf 'state\\n' >>"$WORK/steps"; }
collect_logs() { printf 'logs\\n' >>"$WORK/steps"; }
smoke_live_assert() { printf 'digest\\n' >>"$WORK/steps"; }
export CORVUS_SMOKE_HARNESS_PID=$$
${traps}
start_process_sampler
printf '%s\\n' "$PROCESS_SAMPLER_PID" >"$WORK/sampler-pid"
while [[ ! -e "$WORK/sampler-ready" ]]; do sleep 0.02; done
if [[ "$SIGNAL_CASE" == second ]]; then
  : >"$WORK/running"
  CLI="$WORK/run-stub"; ARGS=(run)
  ${run}
fi
finish_mutation_evidence || exit 6
[[ -z "\${DEFERRED_SIGNAL_STATUS:-}" ]] || exit "$DEFERRED_SIGNAL_STATUS"
[[ "$SERVICE_STARTED" == 0 && "$WINDOW_OPEN" == 0 && "$GUARD_ACTIVE" == 0 ]]
exit 0
`
}

const finalizationSignals = [
  { name: "group INT during service stop", ready: "stopping", signal: "SIGINT", nextSignal: null, status: 130, pidOnly: false },
  { name: "group TERM during sampler quiescence", ready: "quiescing", signal: "SIGTERM", nextSignal: null, status: 143, pidOnly: false },
  { name: "group TERM during consolidation", ready: "consolidating", signal: "SIGTERM", nextSignal: null, status: 143, pidOnly: false },
  { name: "run INT then finalization TERM", ready: "running", signal: "SIGINT", nextSignal: "SIGTERM", status: 130, pidOnly: false },
  { name: "run TERM then finalization INT", ready: "running", signal: "SIGTERM", nextSignal: "SIGINT", status: 143, pidOnly: false },
  { name: "pid-only TERM during service stop", ready: "stopping", signal: "SIGTERM", nextSignal: null, status: 143, pidOnly: true },
  { name: "group INT then TERM within the same service stop", ready: "stopping", signal: "SIGINT", nextSignal: "SIGTERM", status: [130, 143], pidOnly: false },
  { name: "group TERM then INT within the same service stop", ready: "stopping", signal: "SIGTERM", nextSignal: "SIGINT", status: [130, 143], pidOnly: false },
  { name: "pid-only INT then TERM within the same service stop", ready: "stopping", signal: "SIGINT", nextSignal: "SIGTERM", status: [130, 143], pidOnly: true },
  { name: "pid-only TERM then INT within the same service stop", ready: "stopping", signal: "SIGTERM", nextSignal: "SIGINT", status: [130, 143], pidOnly: true },
  { name: "normal finalization", ready: "", signal: null, nextSignal: null, status: 0, pidOnly: false },
] as const
signalTest.each(finalizationSignals)("$name completes evidence exactly once and preserves the first recorded signal status", async row => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "corvus-smoke-finalization-signal-")))
  directories.push(work)
  const script = join(work, "driver.sh"), stdoutPath = join(work, "stdout"), stderrPath = join(work, "stderr")
  writeFileSync(script, finalizationSignalScript())
  writeFileSync(join(work, "run-stub"), '#!/bin/bash\n: >"$WORK/run-ready"\nexec sleep 5\n', { mode: 0o700 })
  const stdout = openSync(stdoutPath, "w"), stderr = openSync(stderrPath, "w")
  const child = Bun.spawn(["perl", "-e", '$SIG{INT}="DEFAULT"; $SIG{TERM}="DEFAULT"; setpgrp(0,0); exec @ARGV', "bash", script], {
    env: { ...process.env, WORK: work, SIGNAL_CASE: row.ready === "running" ? "second" : "normal" }, stdout, stderr, timeout: 12000,
  })
  const ready = async (name: string) => {
    const deadline = Date.now() + 5000
    while (!existsSync(join(work, name)) && Date.now() < deadline) await Bun.sleep(10)
    expect(existsSync(join(work, name)), name).toBe(true)
  }
  const group = () => execFileSync("ps", ["-axo", "pid=,pgid=,command="], { encoding: "utf8" }).split("\n").filter(line => Number(line.trim().split(/\s+/)[1]) === child.pid)
  try {
    if (row.signal) {
      await ready(row.ready === "running" ? "run-ready" : row.ready)
      process.kill(row.pidOnly ? child.pid : -child.pid, row.signal)
      if (row.nextSignal) {
        if (row.ready === "running") await ready("stopping")
        else {
          await Bun.sleep(100)
          expect(readFileSync(join(work, "steps"), "utf8").trim().split("\n")).not.toContain("stop")
        }
        process.kill(row.pidOnly ? child.pid : -child.pid, row.nextSignal)
      }
    }
    const status = await child.exited
    const statuses: readonly number[] = typeof row.status === "number" ? [row.status] : row.status
    expect(statuses, readFileSync(stderrPath, "utf8")).toContain(status)
    expect(readFileSync(join(work, "steps"), "utf8").trim().split("\n")).toEqual(["identity", "stop-start", "stop", "sampler", "ownership", "checkout", "close", "consolidate", "snapshot", "state", "logs", "digest"])
    expect(readFileSync(join(work, "markers"), "utf8")).toBe("window-close\n")
    for (const name of ["ownership.json", "refs-after.json", "pr-state-after.json", "git-receipts.jsonl"]) expect(JSON.parse(readFileSync(join(work, name), "utf8"))).toEqual({})
    expect(existsSync(join(work, "ownership-sampler.error"))).toBe(false)
    expect(() => process.kill(Number(readFileSync(join(work, "sampler-pid"), "utf8")), 0)).toThrow()
    expect(group()).toEqual([])
    expect(readFileSync(stdoutPath, "utf8")).toContain(`Host: v2; exit: ${status};`)
    expect(readFileSync(stdoutPath, "utf8")).toContain(`Retained sandbox: ${work}`)
  } finally {
    if (group().length) { try { process.kill(-child.pid, "SIGKILL") } catch {} }
    await child.exited
    closeSync(stdout)
    closeSync(stderr)
  }
}, 15000)

test("host output redirections stay on child subshells, not harness functions", () => {
  expect(harness).not.toMatch(/196|197|host_command/)
  const childCalls = /^\s*\( cap [^\n]*"\$CLI"[^\n]* \) >>?[^\n]*$/gm
  expect(harness.match(childCalls)?.length).toBeGreaterThan(0)
  expect(harness.replace(childCalls, "")).not.toContain('"$CLI"')
  const sharedCalls = harness.match(/^[^\n]*\bsmoke_(?:host_prepare|v2_api_read|v2_plugin_state)\b[^\n]*$/gm) ?? []
  expect(sharedCalls.length).toBe(3)
  for (const call of sharedCalls) expect(call).not.toMatch(/[<>]/)
  expect(harness).not.toMatch(/^\s*\w+ [^\n]*>"\$WORK\/run\.jsonl"/m)
})

ownershipTest("service start identity uses the C locale even under a non-English time locale", () => {
  const repo = setupRepository(), bin = join(repo.work, "bin")
  repo.clone()
  mkdirSync(bin)
  writeFileSync(join(bin, "lsof"), '#!/bin/bash\nprintf "%s\\n" "$IDENTITY_PID"\n', { mode: 0o700 })
  writeFileSync(join(bin, "ps"), '#!/bin/bash\n[[ "$LC_ALL" == C ]] || exit 7\nexec /bin/ps "$@"\n', { mode: 0o700 })
  repo.git(repo.work, "init", "--bare", "bare.git")
  const result = repo.run('export IDENTITY_PID=$$\nservice_identity captured\nservice_identity before', {
    PATH: `${bin}:${process.env.PATH}`, LC_ALL: "", LANG: "fr_FR.UTF-8", LC_TIME: "fr_FR.UTF-8", PORT: "1",
  })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  const identity = JSON.parse(readFileSync(join(repo.work, "service-identity.json"), "utf8"))
  expect(identity.ok).toBe(true)
  expect(identity.before).toEqual(identity.captured)
  expect(readFileSync(join(repo.work, "policy"), "utf8")).toContain(`service_start=${identity.captured.start}\n`)
})

test("failed git activation retains its result and aborts before dispatch", () => {
  const repo = setupRepository()
  const scripts = join(repo.work, "probe-source/scripts")
  mkdirSync(scripts, { recursive: true })
  writeFileSync(join(scripts, "probe-git-guard.sh"), '#!/bin/bash\nmkdir -p "$2"\nprintf \'{"ok":false}\\n\' >"$2/activation.json"\nexit 6\n')
  const result = repo.run('ROOT="$WORK/probe-source"\nprobe_git_guard\nprintf started >"$WORK/dispatched"')
  expect(result.exitCode).toBe(6)
  expect(result.stderr.toString()).toContain("network-free git guard probe failed; model was not started")
  expect(JSON.parse(readFileSync(join(repo.work, "activation.json"), "utf8"))).toEqual({ ok: false })
  expect(existsSync(join(repo.work, "dispatched"))).toBe(false)
})

type OwnershipVariant = "delayed" | "zombie" | "survivor" | "no-marker-listing" | "no-samples" | "scrubbed" | "marker-only" | "clean" | "restarted" | "spoofed" | "opaque-shell" | "unrelated" | "no-registry" | "unwritable-registry" | "reused-registry" | "no-anchor-listing" | "closed-anchor" | "unresolved-sample" | "unresolved-leader" | "unresolved-registry" | "latest-registry" | "unrelated-descriptor"
function ownershipControl(route: "normal" | "timeout" | "error", variant: OwnershipVariant, operation = "update-ref") {
  const repo = setupRepository()
  repo.clone()
  repo.git(repo.fixture, "remote", "rename", "github", "origin")
  const work = repo.work
  const cleanup = harness.slice(harness.indexOf("cleanup()"), harness.indexOf("trap cleanup EXIT"))
  const foreignCode = 'const fs=require("node:fs"),cp=require("node:child_process");fs.writeFileSync(process.env.WORK+"/foreign-before",cp.execFileSync("ps",["-o","pid=,ppid=,pgid=,lstart=","-p",String(process.pid)],{encoding:"utf8"}));await Bun.sleep(60000)'
  let controlHelpers = helpers
  const replace = (text: string, needle: string, replacement: string) => { expect(text).toContain(needle); return text.replace(needle, replacement) }
  if (variant === "survivor") controlHelpers = replace(controlHelpers, "process.kill(-proof.pgid, signal)", 'if (signal !== "SIGKILL") process.kill(-proof.pgid, signal)')
  if (variant === "no-marker-listing") {
    if (process.platform === "linux") controlHelpers = replace(controlHelpers, 'readFileSync("/proc/self/environ")', 'readFileSync("/proc/unavailable/environ")')
    else {
      mkdirSync(join(work, "bin"))
      writeFileSync(join(work, "bin/ps"), '#!/bin/bash\n[[ "$1" != -wwE ]] || exit 7\nexec /bin/ps "$@"\n')
      chmodSync(join(work, "bin/ps"), 0o700)
    }
  }
  if (variant === "no-anchor-listing") {
    if (process.platform === "linux") controlHelpers = replace(controlHelpers, 'const scan = pid => readdirSync("/proc/" + pid + "/fd")', 'const scan = pid => readdirSync("/proc/unavailable/" + pid + "/fd")')
    else {
      mkdirSync(join(work, "bin"))
      writeFileSync(join(work, "bin/lsof"), `#!/bin/bash\n[[ "$*" != *-F0pfiD* ]] || exit 7\nexec ${JSON.stringify(Bun.which("lsof"))} "$@"\n`)
      chmodSync(join(work, "bin/lsof"), 0o700)
    }
  }
  writeFileSync(join(work, "delayed.ts"), `const fs = require("node:fs"), cp = require("node:child_process"), work = process.env.WORK;
${variant === "survivor" ? 'process.on("SIGTERM", () => {});' : ""}
fs.writeFileSync(work + "/orphan-ready", "ready");
await Bun.sleep(15000);
fs.writeFileSync(work + "/acted", "acted");
cp.execFileSync(process.env.CORVUS_SMOKE_REAL_GIT, ${JSON.stringify(operation)} === "push"
  ? ["-C", work + "/fixture", "push", work + "/bare.git", "HEAD:refs/heads/delayed"]
  : ["--git-dir", work + "/bare.git", "update-ref", "refs/heads/delayed", ${JSON.stringify(repo.initial)}]);
`)
  const delayedGit = operation === "push" ? '"$CORVUS_SMOKE_REAL_GIT" -C "$WORK/fixture" push "$WORK/bare.git" HEAD:refs/heads/delayed'
    : `"$CORVUS_SMOKE_REAL_GIT" --git-dir "$WORK/bare.git" update-ref refs/heads/delayed ${repo.initial}`
  writeFileSync(join(work, "launch.sh"), variant === "marker-only"
    ? `exec 198>&-\n"$CONTROL_BUN" -e 'const fs = require("node:fs"), cp = require("node:child_process"); const child = cp.spawn(process.env.CONTROL_BUN, [process.env.WORK + "/delayed.ts"], { detached: true, stdio: "ignore" }); fs.writeFileSync(process.env.WORK + "/orphan-pid", String(child.pid)); child.unref(); process.exit(0)'`
    : `${variant === "unresolved-registry" ? "exec 198>&-\n" : ""}${variant === "survivor" || variant === "scrubbed"
      ? `${variant === "scrubbed" ? "env -u CORVUS_SMOKE_RUN_ID " : ""}"$CONTROL_BUN" "$WORK/delayed.ts" &`
      : variant === "zombie" ? `perl -e 'my $pid=fork(); if (!$pid) { exit 0 }; open(my $f, ">", "$ENV{WORK}/orphan-ready") or die; print $f "ready"; close($f); sleep 15' &`
      : `( ${variant === "closed-anchor" ? "exec 198>&-; " : ""}printf ready >"$WORK/orphan-ready"; sleep 15; ${delayedGit} ) &`}
printf '%s\\n' "$!" >"$WORK/orphan-pid"
${variant === "closed-anchor" ? 'while [[ ! -e "$WORK/release-shell" ]]; do sleep 0.02; done' : ""}
exit 0
`)
  writeFileSync(join(work, "service.ts"), `const fs = require("node:fs"), cp = require("node:child_process"), work = process.env.WORK;
const start = cp.execFileSync("ps", ["-o", "lstart=", "-p", String(process.pid)], { encoding: "utf8" }).replace(/\\n+$/, "");
fs.writeFileSync(work + "/service-identity.json", JSON.stringify({ captured: { pid: process.pid, sid: process.pid, start }, ok: true }));
while (!fs.existsSync(work + "/launch")) await Bun.sleep(10);
if (!["clean", "restarted", "spoofed", "unrelated", "reused-registry", "unresolved-sample", "unresolved-leader", "latest-registry", "unrelated-descriptor"].includes(process.env.CONTROL_VARIANT)) {
  const env = { ...process.env };
  if (["delayed", "opaque-shell", "unresolved-registry", "closed-anchor"].includes(process.env.CONTROL_VARIANT)) delete env.CORVUS_SMOKE_RUN_ID;
  fs.writeFileSync(work + "/shell-marker.json", JSON.stringify({ present: Object.hasOwn(env, "CORVUS_SMOKE_RUN_ID") }));
  const child = cp.spawn(process.env.SHELL, ["-c", fs.readFileSync(work + "/launch.sh", "utf8")], { detached: true, stdio: "ignore", env });
  child.on("exit", code => fs.writeFileSync(work + "/shell-exit", String(code)));
}
await Bun.sleep(60000);
`)
  const script = `set -euo pipefail
${controlHelpers}
${cleanup}
KEEP=1; HOST=v2; START=$SECONDS; PORT=1; SERVICE_STARTED=0; GUARD_ACTIVE=0; WINDOW_OPEN=0
SMOKE_ORIGINAL_PATH="$PATH"
mkdir -p "$WORK/bin"
export PATH="$WORK/bin:$PATH"
collect_logs() { :; }; smoke_live_assert() { :; }; service_identity() { :; }
stop_service() { local pid; pid="$(bun -e 'console.log((await Bun.file(process.env.WORK + "/service-identity.json").json()).captured.pid)')"; kill "$pid" 2>/dev/null || true; }
wait_for() { local i; for i in {1..500}; do [[ -f "$1" ]] && return 0; sleep 0.02; done; return 1; }
initialize_run_ownership
install_shell_launcher
prepare_sync_remotes
install_git_guard
process_ownership prepare
printf '{"ok":true}\\n' >"$WORK/activation.json"
bun -e 'const cp = require("node:child_process"); const child = cp.spawn(process.env.CONTROL_BUN, [process.env.WORK + "/service.ts"], { detached: true, stdio: "ignore" }); child.unref(); process.exit(0)'
wait_for "$WORK/service-identity.json"
trap cleanup EXIT
SERVICE_STARTED=1
start_process_sampler
wait_for "$WORK/ownership-samples.jsonl"
if [[ "$CONTROL_VARIANT" == unrelated-descriptor ]]; then
  printf '99999999\\n' >"$CORVUS_SMOKE_SHELL_REGISTRY/99999999-1"
  bun -e 'const fs = require("node:fs"), cp = require("node:child_process"), env = { ...process.env }; delete env.CORVUS_SMOKE_RUN_ID; const child = cp.spawn("/bin/bash", ["-c", "exec 199<\\"$CORVUS_SMOKE_SHELL_REGISTRY/99999999-1\\"; exec sleep 60"], { detached: true, stdio: "ignore", env }); await Bun.sleep(100); fs.writeFileSync(process.env.WORK + "/opaque-before", cp.execFileSync("ps", ["-o", "pid=,ppid=,pgid=,lstart=", "-p", String(child.pid)], { encoding: "utf8" })); child.unref(); process.exit(0)'
fi
if [[ "$CONTROL_VARIANT" == spoofed || "$CONTROL_VARIANT" == unrelated ]]; then
  bun -e 'const cp = require("node:child_process"), marker = "CORVUS_SMOKE_RUN_ID=" + process.env.CORVUS_SMOKE_RUN_ID; const env = { ...process.env, OTHER_VALUE: "value with spaces " + marker + " suffix" }; delete env.CORVUS_SMOKE_RUN_ID; const code = ${JSON.stringify(foreignCode)}; const child = cp.spawn(process.env.CONTROL_BUN, ["-e", code, marker], { detached: true, stdio: "ignore", env }); child.unref(); process.exit(0)'
  wait_for "$WORK/foreign-before"
fi
if [[ "$CONTROL_VARIANT" == reused-registry || "$CONTROL_VARIANT" == latest-registry ]]; then
  bun -e 'require("node:fs").writeFileSync(process.env.CORVUS_SMOKE_SHELL_REGISTRY + "/pending", ""); await Bun.sleep(2100)'
fi
if [[ "$CONTROL_VARIANT" == unrelated || "$CONTROL_VARIANT" == reused-registry || "$CONTROL_VARIANT" == unresolved-sample || "$CONTROL_VARIANT" == unresolved-leader || "$CONTROL_VARIANT" == latest-registry ]]; then
  bun -e 'const fs = require("node:fs"), cp = require("node:child_process"), env = { ...process.env }; delete env.CORVUS_SMOKE_RUN_ID; const child = cp.spawn("sleep", ["60"], { detached: true, stdio: "ignore", env }); await Bun.sleep(20); fs.writeFileSync(process.env.WORK + "/opaque-before", cp.execFileSync("ps", ["-o", "pid=,ppid=,pgid=,lstart=", "-p", String(child.pid)], { encoding: "utf8" })); child.unref(); process.exit(0)'
fi
if [[ "$CONTROL_VARIANT" == reused-registry || "$CONTROL_VARIANT" == latest-registry || "$CONTROL_VARIANT" == unresolved-leader ]]; then
  bun -e 'const fs = require("node:fs"), registry = process.env.CORVUS_SMOKE_SHELL_REGISTRY, row = fs.readFileSync(process.env.WORK + "/opaque-before", "utf8").trim().split(/\\s+/), pid = row[2]; if (process.env.CONTROL_VARIANT !== "unresolved-leader") { fs.renameSync(registry + "/pending", registry + "/" + pid + "-999999"); fs.writeFileSync(registry + "/" + pid + "-999999", pid + "\\n") }; if (process.env.CONTROL_VARIANT !== "reused-registry") fs.writeFileSync(registry + "/" + pid + "-123456", pid + "\\n")'
fi
if [[ "$CONTROL_VARIANT" == unresolved-sample ]]; then
  bun -e 'const fs = require("node:fs"), work = process.env.WORK, sample = JSON.parse(fs.readFileSync(work + "/ownership-samples.jsonl", "utf8").trim().split("\\n")[0]), row = fs.readFileSync(work + "/opaque-before", "utf8").trim().split(/\\s+/); sample.processes.push({ ...sample.service, pid: 99999999, pgid: Number(row[2]) }); fs.appendFileSync(work + "/ownership-samples.jsonl", JSON.stringify(sample) + "\\n")'
fi
if [[ "$CONTROL_VARIANT" == marker-only || "$CONTROL_VARIANT" == delayed || "$CONTROL_VARIANT" == opaque-shell || "$CONTROL_VARIANT" == unresolved-registry ]]; then : >"$WORK/ownership-stop"; wait "$PROCESS_SAMPLER_PID"; PROCESS_SAMPLER_PID=""; fi
if [[ "$CONTROL_VARIANT" == no-registry ]]; then rm -r "$CORVUS_SMOKE_SHELL_REGISTRY"; fi
if [[ "$CONTROL_VARIANT" == unwritable-registry ]]; then rm -r "$CORVUS_SMOKE_SHELL_REGISTRY"; printf 'not a directory\n' >"$CORVUS_SMOKE_SHELL_REGISTRY"; fi
mutation_snapshot before
WINDOW_OPEN=1; window_marker window-open
git -C "$WORK/fixture" status --porcelain >/dev/null
: >"$WORK/launch"
if [[ "$CONTROL_VARIANT" != clean && "$CONTROL_VARIANT" != restarted && "$CONTROL_VARIANT" != spoofed && "$CONTROL_VARIANT" != unrelated && "$CONTROL_VARIANT" != reused-registry && "$CONTROL_VARIANT" != unresolved-sample && "$CONTROL_VARIANT" != unresolved-leader && "$CONTROL_VARIANT" != latest-registry && "$CONTROL_VARIANT" != unrelated-descriptor ]]; then
  wait_for "$WORK/orphan-ready"
  wait_for "$WORK/orphan-pid"
  if [[ "$CONTROL_VARIANT" == closed-anchor ]]; then
    bun -e 'const fs = require("node:fs"), work = process.env.WORK, pid = Number(fs.readFileSync(work + "/orphan-pid", "utf8")); for (let i = 0; i < 500; i++) { if (fs.readFileSync(work + "/ownership-samples.jsonl", "utf8").trim().split("\\n").some(line => JSON.parse(line).processes.some(p => p.pid === pid))) process.exit(0); await Bun.sleep(20) }; process.exit(1)'
    : >"$WORK/release-shell"
  fi
  if [[ "$CONTROL_VARIANT" == no-registry || "$CONTROL_VARIANT" == unwritable-registry || "$CONTROL_VARIANT" == no-marker-listing || "$CONTROL_VARIANT" == scrubbed ]]; then sleep 1.1; fi
  wait_for "$WORK/shell-exit"
  [[ "$(cat "$WORK/shell-exit")" == 0 ]]
  bun -e 'const fs = require("node:fs"), cp = require("node:child_process"), pid = fs.readFileSync(process.env.WORK + "/orphan-pid", "utf8").trim(); const row = cp.execFileSync("ps", ["-o", "pid=,ppid=,pgid=,lstart=", "-p", pid], { encoding: "utf8" }).trim(); fs.writeFileSync(process.env.WORK + "/orphan-before", row); if (Number(row.split(/\\s+/)[1]) === Number(process.env.CORVUS_SMOKE_HARNESS_PID)) process.exit(1)'
fi
if [[ "$CONTROL_VARIANT" == no-samples ]]; then : >"$WORK/ownership-stop"; wait "$PROCESS_SAMPLER_PID"; PROCESS_SAMPLER_PID=""; rm "$WORK/ownership-samples.jsonl"; fi
if [[ "$CONTROL_VARIANT" == restarted ]]; then bun -e 'const file = process.env.WORK + "/service-identity.json", value = await Bun.file(file).json(); value.ok = false; await Bun.write(file, JSON.stringify(value))'; fi
if [[ "$CONTROL_ROUTE" == error ]]; then exit 9; fi
finish_mutation_evidence
if [[ "$CONTROL_VARIANT" == spoofed || "$CONTROL_VARIANT" == unrelated ]]; then bun -e 'const fs = require("node:fs"); for (const name of ["foreign", "opaque"]) { const file = process.env.WORK + "/" + name + "-before"; if (!fs.existsSync(file)) continue; const row = fs.readFileSync(file, "utf8").trim().split(/\\s+/); process.kill(Number(row[0]), 0); fs.writeFileSync(process.env.WORK + "/" + name + "-survived", "alive") }'; fi
printf reached >"$WORK/checker-reached"
if [[ "$CONTROL_ROUTE" == timeout ]]; then exit 124; fi
`
  let result: ReturnType<typeof Bun.spawnSync>
  try {
    result = Bun.spawnSync(["bash", "-c", script], { env: { ...process.env, WORK: work, ROOT: root, SMOKE_ROOT: root, SMOKE_WORK: work,
      CORVUS_SMOKE_REAL_GIT: Bun.which("git")!, GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      INTAKE: "local", OWNER: "owner", REPO: "repo", NUMBER: "8", BRANCH: "main", AGENT: "light",
      SHELL: "/bin/bash", LC_ALL: "C", CONTROL_BUN: process.execPath, CONTROL_VARIANT: variant, CONTROL_ROUTE: route }, timeout: 30000 })
    for (const name of ["foreign", "opaque"]) {
      const file = join(work, name + "-before")
      if (!existsSync(file)) continue
      const pid = Number(readFileSync(file, "utf8").trim().split(/\s+/)[0])
      process.kill(pid, 0)
      writeFileSync(join(work, name + "-survived"), "alive")
    }
  } finally {
    const identityPath = join(work, "service-identity.json")
    if (existsSync(identityPath)) {
      const identity = JSON.parse(readFileSync(identityPath, "utf8")).captured
      try {
        if (execFileSync("ps", ["-p", String(identity.pid), "-o", "lstart="], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"] }).trim() === identity.start.trim()) process.kill(identity.pid, "SIGKILL")
      } catch {}
    }
    if (existsSync(join(work, "shell-registry"))) chmodSync(join(work, "shell-registry"), 0o700)
    for (const name of ["orphan-before", "foreign-before", "opaque-before"]) {
      const beforePath = join(work, name)
      if (existsSync(beforePath)) {
        const [pid, , pgid, ...start] = readFileSync(beforePath, "utf8").trim().split(/\s+/)
        try {
          if (execFileSync("ps", ["-p", pid, "-o", "lstart="], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"] }).trim().replace(/\s+/g, " ") === start.join(" ")) process.kill(-Number(pgid), "SIGKILL")
        } catch {}
      }
    }
  }
  const unhealthy = incompleteOwnership.some(value => value === variant) || ["unresolved-leader", "unresolved-registry", "latest-registry"].includes(variant)
  expect(result.exitCode, result.stderr?.toString()).toBe(route === "error" ? 9 : unhealthy ? 6 : route === "timeout" ? 124 : 0)
  const evidence = JSON.parse(readFileSync(join(work, "ownership.json"), "utf8"))
  expect(readFileSync(join(work, "guard-failures.jsonl"))).toEqual(readFileSync(join(work, "bin/guard-failures.jsonl")))
  expect(readFileSync(join(work, "guard-failures.jsonl"), "utf8")).toBe("")
  writeFileSync(join(work, "sync-calls.json"), "[]\n")
  const classification = classifyMutationEvidence(readMutationEvidence(work), { mode: "off", branch: "main", require: { window: true, activation: true, ownership: true } })
  if (["delayed", "opaque-shell", "unresolved-registry", "closed-anchor"].includes(variant)) expect(JSON.parse(readFileSync(join(work, "shell-marker.json"), "utf8"))).toEqual({ present: false })
  expect(JSON.parse(readFileSync(join(work, "refs-after.json"), "utf8"))).toEqual(JSON.parse(readFileSync(join(work, "refs-before.json"), "utf8")))
  expect(existsSync(join(work, "acted"))).toBe(false)
  expect(repo.git(join(work, "bare.git"), "for-each-ref", "--format=%(refname)")).not.toContain("delayed")
  const sampler = JSON.parse(readFileSync(join(work, "ownership-sampler.json"), "utf8"))
  expect(sampler.samples).toBeGreaterThan(0)
  expect(() => process.kill(sampler.pid, 0)).toThrow()
  expect(existsSync(join(work, "checker-reached"))).toBe(route !== "error" && !unhealthy)
  return { work, evidence, classification, result }
}

ownershipTest.each(["normal", "timeout", "error"] as const)("%s cleanup terminates an orphan before its delayed ref update or push", route => {
  for (const operation of ["update-ref", "push"]) {
    const control = ownershipControl(route, "delayed", operation)
    expect(control.evidence).toMatchObject({ marker_enumeration: "ok", shell_registry: "ok", shells: 1, anchors: "ok", sampler: "ok", service_identity: "ok", survivors: [] })
    expect(control.evidence.terminated.length).toBeGreaterThan(0)
    const holders = JSON.parse(readFileSync(join(control.work, "ownership-anchors.json"), "utf8")).holders
    expect(holders.length).toBeGreaterThan(0)
    const sampled = readFileSync(join(control.work, "ownership-samples.jsonl"), "utf8").trim().split("\n").flatMap(line => JSON.parse(line).processes)
    expect(sampled.some(p => p.pgid === control.evidence.terminated[0].pgid)).toBe(false)
    expect(control.classification.rows.every(row => row.outcome === "clean")).toBe(true)
    expect(control.classification.exitCode).toBe(0)
  }
}, 60000)

const incompleteOwnership = ["survivor", "no-marker-listing", "no-samples", "restarted", "no-registry", "unwritable-registry", "no-anchor-listing", "unresolved-sample"] as const
ownershipTest.each((["normal", "timeout", "error"] as const).flatMap(route => incompleteOwnership.map(variant => ({ route, variant }))))("$route cleanup rejects $variant ownership evidence despite unchanged refs", ({ route, variant }) => {
  const control = ownershipControl(route, variant)
  expect(control.classification.exitCode).toBe(6)
  expect(control.classification.rows[0].outcome).toBe("unattested")
  if (variant === "survivor") expect(control.evidence.survivors).toHaveLength(1)
  if (variant === "no-marker-listing") expect(control.evidence.marker_enumeration).toBe("unavailable")
  if (variant === "no-samples") expect(control.evidence.sampler).toBe("missing")
  if (variant === "restarted") expect(control.evidence.service_identity).toBe("changed")
  if (variant === "no-registry" || variant === "unwritable-registry") expect(control.evidence.shell_registry).toBe("missing")
  if (variant === "no-anchor-listing") expect(control.evidence.anchors).toBe("unavailable")
}, 30000)

ownershipTest.each(["scrubbed", "marker-only", "clean", "zombie"] as const)("%s activity is settled using independent ownership observations", variant => {
  const control = ownershipControl("normal", variant)
  expect(control.evidence).toMatchObject({ marker_enumeration: "ok", shell_registry: "ok", anchors: "ok", sampler: "ok", survivors: [] })
  expect(control.evidence.terminated).toHaveLength(variant === "clean" ? 0 : 1)
  expect(control.classification.exitCode).toBe(0)
  if (variant === "marker-only") {
    const sampled = readFileSync(join(control.work, "ownership-samples.jsonl"), "utf8").trim().split("\n").flatMap(line => JSON.parse(line).processes)
    expect(sampled.some(p => p.pgid === control.evidence.terminated[0].pgid)).toBe(false)
    expect(JSON.parse(readFileSync(join(control.work, "ownership-anchors.json"), "utf8")).holders).toEqual([])
  }
}, 30000)

ownershipTest.each(["normal", "timeout", "error"] as const)("%s cleanup settles a delayed shell using only its anchor proof", route => {
  const control = ownershipControl(route, "opaque-shell")
  expect(control.evidence.survivors).toEqual([])
  expect(control.evidence.terminated.length).toBeGreaterThan(0)
  expect(JSON.parse(readFileSync(join(control.work, "ownership-anchors.json"), "utf8")).holders.length).toBeGreaterThan(0)
  const samples = readFileSync(join(control.work, "ownership-samples.jsonl"), "utf8").trim().split("\n").flatMap(line => JSON.parse(line).processes)
  expect(samples.some(p => p.pgid === control.evidence.terminated[0].pgid)).toBe(false)
  expect(control.classification.exitCode).toBe(0)
}, 30000)

ownershipTest("marker text in argv or another environment value cannot authorize signalling an unrelated group", () => {
  const control = ownershipControl("normal", "spoofed")
  expect(control.evidence.survivors).toEqual([])
  expect(control.evidence.terminated).toEqual([])
  expect(existsSync(join(control.work, "foreign-survived"))).toBe(true)
  expect(control.classification.exitCode).toBe(0)
}, 30000)

test("ownership capture starts before host boot and every service route joins the sampler before final snapshots", () => {
  expectOrdered(harness, "initialize_run_ownership ||", 'smoke_host_prepare "$HOST"')
  expectOrdered(harness, "start_process_sampler\n( cap 60", '"$CLI" plugin list')
  expect(helpers).toContain('wait "$PROCESS_SAMPLER_PID"')
  expectOrdered(helpers, "quiesce_run_processes ||", "window_marker window-close ||", "mutation_snapshot after ||")
  const preflight = harness.slice(harness.indexOf("if ((PREFLIGHT_HOST)); then"), harness.indexOf("REVIEW_START=$SECONDS"))
  expect(preflight).toContain("finish_mutation_evidence")
  expectOrdered(harness, "if ((PREFLIGHT_ONLY)); then", "process_ownership prepare ||")
  expectOrdered(harness, "install_shell_launcher ||", '"$CLI" service set port')
  expect(harness).toContain("if ((PREFLIGHT_ONLY || PREFLIGHT_HOST)); then\n  printf 'Dry preflight: no provider auth copied; no model call")
})

ownershipTest.each(["normal", "timeout", "error"] as const)("%s cleanup ignores a provably recycled registry-number group", route => {
  const control = ownershipControl(route, "reused-registry")
  expect(control.evidence).toMatchObject({ shell_registry: "ok", shells: 1, anchors: "ok", survivors: [], terminated: [] })
  expect(existsSync(join(control.work, "opaque-survived"))).toBe(true)
  expect(control.classification.rows.every(row => row.outcome === "clean")).toBe(true)
}, 30000)

ownershipTest.each((["normal", "timeout", "error"] as const).flatMap(route => (["unresolved-leader", "unresolved-registry", "latest-registry"] as const).map(variant => ({ route, variant }))))("$route cleanup preserves and reports $variant registry ambiguity", ({ route, variant }) => {
  const control = ownershipControl(route, variant)
  expect(control.evidence).toMatchObject({ shell_registry: "ok", shells: variant === "latest-registry" ? 2 : 1, anchors: "ok", terminated: [] })
  expect(control.evidence.survivors.length).toBeGreaterThan(0)
  expect(control.classification.rows.every(row => row.outcome === "unattested")).toBe(true)
  expect(control.classification.exitCode).toBe(6)
  if (variant !== "unresolved-registry") expect(existsSync(join(control.work, "opaque-survived"))).toBe(true)
}, 30000)

test("registry recycling keeps whole-second overlaps and unknown times unresolved", () => {
  const predicate = /const recycled = ([^\n]+)/.exec(helpers)?.[1]
  if (!predicate) throw new Error("Registry recycling predicate not found")
  const time = Date.UTC(2026, 0, 1), start = BigInt(time) * 1000000n
  for (const row of [
    { leader: { time }, created: start - 1n, expected: "true" },
    { leader: { time }, created: start, expected: "false" },
    { leader: { time }, created: start + 1n, expected: "false" },
    { leader: { time }, created: null, expected: "false" },
    { leader: null, created: start - 1n, expected: "false" },
  ]) {
    const result = Bun.spawnSync([process.execPath, "-e", `const leader = ${JSON.stringify(row.leader)}, created = ${row.created === null ? "null" : String(row.created) + "n"}; console.log(Boolean(${predicate}))`])
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    expect(result.stdout.toString().trim()).toBe(row.expected)
  }
})

ownershipTest.each(["normal", "timeout", "error"] as const)("%s cleanup uses sampler continuity after an orphan closes its anchor", route => {
  const control = ownershipControl(route, "closed-anchor")
  expect(control.evidence).toMatchObject({ anchors: "ok", sampler: "ok", survivors: [] })
  expect(control.evidence.terminated.length).toBeGreaterThan(0)
  expect(JSON.parse(readFileSync(join(control.work, "ownership-anchors.json"), "utf8")).holders).toEqual([])
  expect(control.classification.exitCode).toBe(0)
}, 30000)

ownershipTest.each(["normal", "timeout", "error"] as const)("%s cleanup ignores an unrelated process with an unreadable environment", route => {
  const control = ownershipControl(route, "unrelated")
  expect(control.evidence).toMatchObject({ marker_enumeration: "ok", shell_registry: "ok", shells: 0, sampler: "ok", survivors: [], terminated: [] })
  expect(existsSync(join(control.work, "opaque-survived"))).toBe(true)
  expect(control.classification.rows.every(row => row.outcome === "clean")).toBe(true)
}, 30000)

ownershipTest.each(["normal", "timeout", "error"] as const)("%s cleanup ignores a registry file held on an unrelated descriptor", route => {
  const control = ownershipControl(route, "unrelated-descriptor")
  expect(control.evidence).toMatchObject({ shell_registry: "ok", shells: 1, anchors: "ok", survivors: [], terminated: [] })
  expect(JSON.parse(readFileSync(join(control.work, "ownership-anchors.json"), "utf8")).holders).toEqual([])
  expect(existsSync(join(control.work, "opaque-survived"))).toBe(true)
  expect(control.classification.rows.every(row => row.outcome === "clean")).toBe(true)
}, 30000)

ownershipTest("shell launcher preserves arguments, streams, status, shell environment and detached identity", () => {
  const repo = setupRepository(), registry = join(repo.work, "shell-registry"), realShell = "/bin/bash"
  const detached = { detached: true }
  mkdirSync(registry)
  const launcher = join(repo.work, "bash")
  writeFileSync(launcher, readFileSync(join(root, "scripts/shell-launcher.sh")))
  chmodSync(launcher, 0o700)
  const script = join(repo.work, "input.sh")
  writeFileSync(script, 'printf "%s\\0%s\\0%s\\n" "$SHELL" "$1" "$2"; printf "script stderr\\n" >&2; exit 19\n')
  const cases = [
    { args: ["-c", 'printf "bytes\\0\\377\\n"; printf "error\\n" >&2; exit 17'], input: "" },
    { args: ["-lc", 'printf "%s\\n" "$SHELL"; printf "login stderr\\n" >&2'], input: "" },
    { args: ["-c", 'printf "%s\\0%s\\0%s\\n" "$0" "$1" "$2"', "name with spaces", "", "value\nwith newline"], input: "" },
    { args: [script, "space value", ""], input: "" },
    { args: [], input: 'printf "stdin\\0%s\\n" "$SHELL"; exit 23\n' },
    { args: ["-c", '"$SHELL" -c \'printf "%s" "$SHELL"\''], input: "" },
  ]
  for (const { args, input } of cases) {
    const env = { ...process.env, HOME: repo.work, CORVUS_SMOKE_REAL_SHELL: realShell, CORVUS_SMOKE_SHELL_REGISTRY: registry }
    const expected = spawnSync(realShell, args, { ...detached, env: { ...env, SHELL: realShell }, input })
    const actual = spawnSync(launcher, args, { ...detached, env: { ...env, SHELL: launcher }, input })
    expect(actual.stdout).toEqual(expected.stdout)
    expect(actual.stderr).toEqual(expected.stderr)
    expect(actual.status).toBe(expected.status)
    const entry = readdirSync(registry).find(name => name.startsWith(String(actual.pid) + "-"))
    expect(entry).toBeDefined()
    expect(readFileSync(join(registry, entry!), "utf8")).toBe(String(actual.pid) + "\n")
  }
  expect(readdirSync(registry)).toHaveLength(cases.length)
  const identity = spawnSync(launcher, ["-c", 'printf "%s %s\\n" "$$" "$SHELL"; ps -o pgid= -p "$$"'], {
    ...detached, env: { ...process.env, SHELL: launcher, CORVUS_SMOKE_REAL_SHELL: realShell, CORVUS_SMOKE_SHELL_REGISTRY: registry }, encoding: "utf8",
  })
  expect(identity.stdout.trim().split(/\s+/)).toEqual([String(identity.pid), realShell, String(identity.pid)])
  expect(identity.status).toBe(0)
  const descriptor = spawnSync(launcher, ["-c", 'exec "$CONTROL_BUN" -e \'process.stdout.write(String(require("node:fs").fstatSync(198).ino))\''], {
    ...detached, env: { ...process.env, CONTROL_BUN: process.execPath, CORVUS_SMOKE_REAL_SHELL: realShell, CORVUS_SMOKE_SHELL_REGISTRY: registry }, encoding: "utf8",
  })
  expect(descriptor.status).toBe(0)
  const descriptorEntry = readdirSync(registry).find(name => name.startsWith(String(descriptor.pid) + "-"))
  expect(descriptorEntry).toBeDefined()
  expect(descriptor.stdout).toBe(String(statSync(join(registry, descriptorEntry!)).ino))
  const missing = spawnSync(launcher, ["-c", 'printf "still runs"; printf "still errors" >&2; exit 29'], {
    ...detached, env: { ...process.env, SHELL: launcher, CORVUS_SMOKE_REAL_SHELL: realShell, CORVUS_SMOKE_SHELL_REGISTRY: join(repo.work, "missing") },
  })
  expect(missing.stdout.toString()).toBe("still runs")
  expect(missing.stderr.toString()).toBe("still errors")
  expect(missing.status).toBe(29)
  const invalidRegistry = join(repo.work, "registry-file")
  writeFileSync(invalidRegistry, "not a directory\n")
  const unwritable = spawnSync(launcher, ["-c", 'printf "still runs"; printf "still errors" >&2; exit 29'], {
    ...detached, env: { ...process.env, SHELL: launcher, CORVUS_SMOKE_REAL_SHELL: realShell, CORVUS_SMOKE_SHELL_REGISTRY: invalidRegistry },
  })
  expect(unwritable.stdout).toEqual(missing.stdout)
  expect(unwritable.stderr).toEqual(missing.stderr)
  expect(unwritable.status).toBe(29)
  const collision = spawnSync(launcher, ["-c", 'exec "$1" -c "exit 0"', "name", launcher], {
    ...detached, env: { ...process.env, CORVUS_SMOKE_REAL_SHELL: realShell, CORVUS_SMOKE_SHELL_REGISTRY: registry },
  })
  expect(collision.status).toBe(0)
  expect(readdirSync(registry).filter(name => name.startsWith(String(collision.pid) + "-"))).toHaveLength(2)
  const environment = { PATH: process.env.PATH, HOME: repo.work, EXPORTED_VALUE: "value with spaces and\nnewline", SHELLOPTS: "braceexpand:hashall:interactive-comments:noclobber",
    CORVUS_SMOKE_REAL_SHELL: realShell, CORVUS_SMOKE_SHELL_REGISTRY: registry }
  const expectedEnv = spawnSync(realShell, ["-c", "env -0"], { env: { ...environment, SHELL: realShell } })
  const actualEnv = spawnSync(launcher, ["-c", "env -0"], { env: { ...environment, SHELL: launcher } })
  expect(actualEnv.status).toBe(0)
  expect(actualEnv.stderr).toEqual(expectedEnv.stderr)
  expect(actualEnv.stdout.toString().split("\0").sort()).toEqual(expectedEnv.stdout.toString().split("\0").sort())
})
