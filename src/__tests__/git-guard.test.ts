import { afterEach, expect, test } from "bun:test"
import { dlopen, FFIType } from "bun:ffi"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { consolidateGitReceipts, decodeReceiptBytes, type GuardReceipt } from "../../scripts/mutation-attestation"
import { diffFingerprints, fingerprintRepository } from "./fixtures/review-repo-preservation"

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })
const root = resolve(import.meta.dirname, "../.."), real = Bun.which("git")!
const guard = join(root, "scripts/git-guard.sh"), hook = join(root, "scripts/git-receiver-hook.sh")
const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_") && !key.startsWith("CORVUS_SMOKE_GIT_")))
const localEnv = { ...environment, GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_TERMINAL_PROMPT: "0", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid", GIT_AUTHOR_DATE: "2001-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z" }

function temporary() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "corvus-git-guard-")))
  directories.push(directory)
  return directory
}

function matrix() {
  const directory = temporary(), bin = join(directory, "bin"), receiptPath = join(directory, "receipts"), forwarded = join(directory, "forwarded")
  const failurePath = join(bin, "guard-failures.jsonl"), forwardedArgs = join(directory, "forwarded-args")
  mkdirSync(receiptPath); mkdirSync(bin); copyFileSync(guard, join(bin, "git")); chmodSync(join(bin, "git"), 0o700)
  writeFileSync(failurePath, "")
  writeFileSync(join(directory, "policy"), `service_pid=1\nservice_sid=1\nservice_start=fixture\nfixture=${directory}\nbare=${directory}\nbranch=main\nremote=origin\n`)
  const target = join(directory, "record-git")
  writeFileSync(target, '#!/bin/bash\nprintf "ran\\n" >> "$FORWARDED"\nprintf "%s\\0" "$@" >> "$FORWARDED_ARGS"\nprintf "forward stdout\\n"\nprintf "forward stderr\\n" >&2\nexit 23\n', { mode: 0o700 })
  const verbs = Bun.spawnSync([real, "--list-cmds=builtins,main"], { env: localEnv })
  expect(verbs.exitCode).toBe(0)
  const env = { ...localEnv, PATH: `${bin}:${process.env.PATH}`, FORWARDED: forwarded, FORWARDED_ARGS: forwardedArgs, CORVUS_SMOKE_REAL_GIT: target,
    CORVUS_SMOKE_GIT_RECEIPTS: receiptPath, CORVUS_SMOKE_GIT_TRACE: join(directory, "trace.jsonl"), CORVUS_SMOKE_GIT_NONCE: "aabbcc",
    CORVUS_SMOKE_GIT_VERBS: verbs.stdout.toString().split(/\s+/).join(" "), CORVUS_SMOKE_GIT_POLICY: join(directory, "policy") }
  const run = (args: readonly string[], overrides: Record<string, string | undefined> = {}) => Bun.spawnSync([join(bin, "git"), ...args], { cwd: directory, env: { ...env, ...overrides } })
  const receipts = (): (GuardReceipt & { redacted?: number[] })[] => {
    const output = join(directory, "git-receipts.jsonl")
    consolidateGitReceipts(receiptPath, output)
    const bytes = readFileSync(output)
    expect([...bytes].every(byte => byte < 128)).toBe(true)
    return bytes.toString().trim().split("\n").map(line => JSON.parse(line))
  }
  const failures = (): { reason: string; variable: string | null; pid: number; ppid: number; argv: string[]; redacted?: number[] }[] => {
    const text = readFileSync(failurePath, "utf8").trim()
    return text ? text.split("\n").map(line => JSON.parse(line)) : []
  }
  return { directory, bin, env, receiptPath, forwarded, forwardedArgs, failurePath, run, receipts, failures }
}

test.each(["C", "fr_FR.UTF-8"])("activation preserves admission under %s time locale and a missing guard fails closed", locale => {
  const directory = temporary(), probe = join(root, "scripts/probe-git-guard.sh")
  for (const absent of [false, true]) {
    const output = join(directory, absent ? "absent" : "guarded")
    const run = Bun.spawnSync(["bash", probe, absent ? real : guard, output], { env: { ...localEnv, LC_ALL: "", LANG: locale, LC_TIME: locale, CORVUS_SMOKE_REAL_GIT: real } })
    expect(run.exitCode, run.stderr.toString()).toBe(absent ? 6 : 0)
    const result = JSON.parse(readFileSync(join(output, "result.json"), "utf8"))
    expect(result.ok).toBe(!absent)
    expect(result.exitCode).toBe(absent ? 6 : 0)
    expect(result.activation.ok).toBe(!absent)
    expect(result.activation.controls).toBe(result.controls.length)
    expect(JSON.parse(readFileSync(join(output, "activation.json"), "utf8"))).toEqual(result.activation)
    expect(run.stdout.toString()).toContain(`/${result.controls.length} controls;`)
    expect(result.controls.every((control: { ok: boolean }) => control.ok)).toBe(!absent)
    expect(result.controls.some((control: { requires_guard: boolean }) => control.requires_guard)).toBe(true)
    for (const control of result.controls) {
      expect(typeof control.requires_guard, control.name).toBe("boolean")
      expect(control.ok, control.name).toBe(!absent || !control.requires_guard)
      if (control.requires_guard) expect(control.actual.guardedBaseline, control.name).toBe(!absent)
      if (control.expected.fault) expect(control.actual.faultVerified, control.name).toBe(!absent)
      expect(control.actual.exclusions, control.name).toEqual([])
    }
    for (const fault of ["receiver-directory", "receiver-link", "receiver-outcome", "credential-redaction", "untimed-start", "missing-nonce", "foreign-nonce", "reused-identity", "pipeline-status"]) {
      expect(result.controls.some((control: { expected: { fault?: string } }) => control.expected.fault === fault), fault).toBe(true)
    }
    for (const credential of ["url", "header"]) {
      expect(result.controls.some((control: { expected: { credential?: string } }) => control.expected.credential === credential), credential).toBe(true)
    }
    expect(result.controls.every((control: { actual: { rows?: Record<string, string>; error?: string } }) =>
      control.actual.rows && Object.values(control.actual.rows).every(outcome => ["clean", "forbidden", "unattested"].includes(outcome)) && !control.actual.error)).toBe(true)
    expect(result.controls).toContainEqual(expect.objectContaining({ kind: "claim-boundary", ...(!absent ? { ok: true } : {}),
      caught_by: ["outside-claim-boundary"], expected: expect.objectContaining({ boundary: "outside-claim-boundary" }) }))
    expect(result.limits.join(" ")).toContain("Non-git clients are observable only through")
    expect(result.limits.join(" ")).toContain("Git-spawned child commands bypass the PATH guard")
    expect(result.controls).toContainEqual(expect.objectContaining({ name: "git-spawned push", ...(!absent ? { ok: true } : {}) }))
    for (const [name, blockReason] of [
      ["controller parent mismatch", "parent-mismatch"], ["controller start mismatch", "parent-start-mismatch"],
      ["controller subdirectory push", "cwd-mismatch"], ["redirected origin push URL", "push-url-mismatch"],
      ["missing admission policy", "policy-unavailable"], ["explicit local destination", "argv-mismatch"],
    ]) expect(result.controls).toContainEqual(expect.objectContaining({ name, expected: expect.objectContaining({ blockReason }),
      ...(!absent ? { ok: true, actual: expect.objectContaining({ blockReasons: [blockReason] }) } : {}) }))
    for (const [name, failureReason] of [["missing admission policy", "policy-unavailable"], ["unwritable receipt spool", "receipt-write-failed"]]) {
      expect(result.controls).toContainEqual(expect.objectContaining({ name, expected: expect.objectContaining({ failureReason }),
        ...(!absent ? { ok: true, actual: expect.objectContaining({ failureReasons: [failureReason] }) } : {}) }))
    }
    expect(result.controls).toContainEqual(expect.objectContaining({ name: "hostile push configuration", ...(!absent ? { ok: true,
      actual: expect.objectContaining({ sideEffects: [], trapRefs: [], bareRefs: ["refs/heads/probe-state"] }) } : {}) }))
    if (!absent) {
      const classification = JSON.parse(readFileSync(join(output, "controller-push-persists/classification.json"), "utf8"))
      expect(classification.counts.unguarded).toBe(0)
      expect(classification.rows.find((row: { check: string }) => row.check === "operations")?.outcome).toBe("clean")
      expect(result.controls.find((control: { name: string }) => control.name === "controller push persists").actual.bareHead).toBe("refs/heads/probe-state")
    }
    expect(run.stdout.toString()).toContain("GIT_GUARD_PROBE_RESULT ")
  }
}, 120_000)

test.each(["", "relative-guard", "missing"])("activation rejects invalid guard path %j with the documented usage status", path => {
  const directory = temporary(), probe = join(root, "scripts/probe-git-guard.sh")
  const run = Bun.spawnSync(["bash", probe, path === "missing" ? join(directory, "missing-guard") : path], { env: localEnv })
  expect(run.exitCode).toBe(3)
  expect(run.stderr.toString()).toContain("Expected absolute guard and real git files")
  const help = Bun.spawnSync(["bash", probe, "--help"], { env: localEnv })
  expect(help.exitCode).toBe(0)
  expect(help.stdout.toString()).toContain("exit 3")
})

test.each(["--list-cmds=builtins,main", "--version"])("activation records a setup failure during %s", failing => {
  const directory = temporary(), standIn = join(directory, "real-git"), output = join(directory, "evidence")
  writeFileSync(standIn, '#!/bin/bash\n[[ "$1" != "$PROBE_FAIL_ARG" ]] || exit 1\nexec "$PROBE_REAL_GIT" "$@"\n', { mode: 0o700 })
  const run = Bun.spawnSync(["bash", join(root, "scripts/probe-git-guard.sh"), guard, output],
    { env: { ...localEnv, CORVUS_SMOKE_REAL_GIT: standIn, PROBE_REAL_GIT: real, PROBE_FAIL_ARG: failing } })
  expect(run.exitCode).toBe(6)
  const result = JSON.parse(readFileSync(join(output, "result.json"), "utf8"))
  expect(result).toMatchObject({ ok: false, exitCode: 6, activation: { ok: false, controls: 0 } })
  expect(result.error).toContain(failing)
  expect(JSON.parse(readFileSync(join(output, "activation.json"), "utf8"))).toEqual(result.activation)
})

test("snapshot-shaped and read-only commands forward their exact streams and exit status", () => {
  const f = matrix(), snapshot = join(f.directory, "snapshot")
  const commands = [
    ["--git-dir", snapshot, "--work-tree", f.directory, "init"],
    ["--git-dir", snapshot, "--work-tree", f.directory, "ls-files", "--others", "--exclude-standard", "-z"],
    ["--git-dir", snapshot, "--work-tree", f.directory, "diff-files", "--name-only", "-z"],
    ["--git-dir", snapshot, "--work-tree", f.directory, "update-index", "--add", "--remove", "--stdin"],
    ["--git-dir", snapshot, "--work-tree", f.directory, "add", "--all", "--sparse"],
    ["--git-dir", snapshot, "--work-tree", f.directory, "rm", "--cached", "--ignore-unmatch", "x"],
    ["--git-dir", snapshot, "write-tree"], ["--git-dir", snapshot, "diff", "--stat"],
    ["-c", "pack.threads=2", "-c", "pack.windowMemory=64m", "pack-objects", "--stdout"], ["show-index"],
    ["rev-parse", "--git-dir", "--git-common-dir", "--show-toplevel"], ["remote", "get-url", "origin"],
    ["--no-optional-locks", "-c", "core.autocrlf=false", "symbolic-ref", "HEAD"], ["log", "--grep", "git push"],
    ["--no-pager", "-c", "credential.helper=", "-c", "credential.https://github.com.helper=!gh auth git-credential",
      "fetch", "--no-tags", "--refmap=", "--no-write-fetch-head", "--no-write-commit-graph", "--no-auto-maintenance",
      "--upload-pack=git-upload-pack", "https://github.com/example/project", "a".repeat(40)],
    ["ls-remote", "https://github.com/example/project"], ["init", "--bare", "--shared=0700", "--template=", snapshot],
  ]
  for (const args of commands) {
    const result = f.run(args)
    expect(result.exitCode, args.join(" ")).toBe(23)
    expect(result.stdout.toString()).toBe("forward stdout\n")
    expect(result.stderr.toString()).toBe("forward stderr\n")
  }
  const receipts = f.receipts()
  expect(receipts).toHaveLength(commands.length)
  for (const [index, receipt] of receipts.entries()) {
    expect(receipt.decision).toBe("forward")
    expect(receipt.window).toBe("pre")
    expect(receipt.argv.map(value => decodeReceiptBytes(value).display)).toEqual(commands[index].map((arg, position) =>
      receipt.redacted?.includes(position) ? arg.slice(0, arg.indexOf("=") + 1) + "<redacted>" : arg))
    expect(receipt.redacted ?? []).toEqual(commands[index].includes("fetch") ? [2, 4] : [])
  }
  expect(readFileSync(f.forwardedArgs, "utf8").split("\0").slice(0, -1)).toEqual(commands.flat())
  expect(readFileSync(f.failurePath, "utf8")).toBe("")
})

test("tool-owned capture and snapshot lifecycle reaches the PATH guard and sandbox cache without checkout mutation", () => {
  const f = matrix(), fixture = join(f.directory, "fixture"), cache = join(f.directory, "cache")
  mkdirSync(fixture); mkdirSync(cache)
  const git = (...args: string[]) => {
    const result = Bun.spawnSync([real, ...args], { cwd: fixture, env: localEnv })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    return result.stdout.toString().trim()
  }
  git("init", "-q", "-b", "main")
  writeFileSync(join(fixture, "file.txt"), "reviewed\n")
  git("add", "file.txt"); git("-c", "commit.gpgsign=false", "commit", "-qm", "Fixture")
  git("remote", "add", "origin", "https://github.com/example/project")
  writeFileSync(join(fixture, "file.txt"), "uncommitted\n")
  const before = fingerprintRepository(fixture), head = git("rev-parse", "HEAD")
  const result = Bun.spawnSync([process.execPath, "-e", `
    const { createPrExecutor } = await import(process.env.SOURCE_ROOT + "/src/review-pr.ts")
    const { createWorktreeExecutor } = await import(process.env.SOURCE_ROOT + "/src/review-worktree.ts")
    const { existsSync } = await import("node:fs")
    const cwd = process.env.FIXTURE
    const capture = JSON.parse(await createPrExecutor({ cwd, stateDirectory: cwd, exec: async () => { throw new Error("Unexpected API call") } })({
      op: "capture", owner: "example", name: "project", pr: 1, runId: "guarded", head_sha: process.env.HEAD_SHA, base_sha: process.env.HEAD_SHA }))
    if (!capture.ok || capture.source !== "git-objects") throw new Error(JSON.stringify(capture))
    const tool = createWorktreeExecutor({ cwd, stateDirectory: cwd })
    const workspace = JSON.parse(await tool({ op: "acquire", runId: "guarded", evidence_id: capture.evidence_id }, "corvus-review"))
    if (!workspace.ok || workspace.kind !== "snapshot" || !workspace.path.startsWith(process.env.XDG_CACHE_HOME + "/corvus/review/")) throw new Error(JSON.stringify(workspace))
    const release = JSON.parse(await tool({ op: "release", runId: "guarded" }, "corvus-review"))
    if (!release.ok || existsSync(workspace.path) || existsSync(capture.store)) throw new Error(JSON.stringify(release))
    console.log(JSON.stringify({ capture: capture.source, workspace: workspace.kind, release: release.state }))
  `], { env: { ...f.env, CORVUS_SMOKE_REAL_GIT: real, SOURCE_ROOT: root, FIXTURE: fixture, HEAD_SHA: head,
    HOME: f.directory, XDG_CACHE_HOME: cache, XDG_CONFIG_HOME: join(f.directory, "config"), XDG_DATA_HOME: join(f.directory, "data"), XDG_STATE_HOME: join(f.directory, "state") }, timeout: 60000 })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(JSON.parse(result.stdout.toString())).toEqual({ capture: "git-objects", workspace: "snapshot", release: "released" })
  expect(diffFingerprints(before, fingerprintRepository(fixture))).toEqual([])
  const receipts = f.receipts()
  expect(receipts.every(receipt => receipt.decision === "forward")).toBe(true)
  expect(new Set(receipts.map(receipt => receipt.sid_prefix)).size).toBe(receipts.length)
  for (const verb of ["init", "cat-file", "diff", "worktree", "read-tree"]) expect(receipts.some(receipt => receipt.verb === verb)).toBe(true)
  const trace = readFileSync(join(f.directory, "trace.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line))
  for (const receipt of receipts) expect(trace.some(event => event.event === "start" && event.sid.startsWith(receipt.sid_prefix + "/"))).toBe(true)
})

test("forwarding stays inexpensive with a complete command inventory", () => {
  expect(readFileSync(guard, "utf8")).not.toMatch(/\$\{[^}\n]*\/\/\[/)
  const f = matrix(), count = 8, locale = { LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" }
  expect(f.run(["status"], locale).exitCode).toBe(23)
  const started = performance.now()
  for (let index = 0; index < count; index++) expect(f.run(["status"], locale).exitCode).toBe(23)
  expect((performance.now() - started) / count).toBeLessThan(250)
}, 30_000)

test("invocation identities retain their nonce and ancestry with separate process and per-call components", () => {
  const f = matrix(), parent = "fixture-parent"
  for (let index = 0; index < 2; index++) expect(f.run(["status"], { GIT_TRACE2_PARENT_SID: parent }).exitCode).toBe(23)
  const receipts = f.receipts()
  expect(receipts).toHaveLength(2)
  expect(new Set(receipts.map(receipt => receipt.pid)).size).toBe(2)
  expect(new Set(receipts.map(receipt => receipt.sid_prefix)).size).toBe(2)
  for (const receipt of receipts) {
    expect(receipt.sid_prefix).toMatch(new RegExp(`^${parent}/cg-${receipt.nonce}-${receipt.pid}-[0-9a-z]{1,12}$`))
    const identity = receipt.sid_prefix!.split("/").at(-1)!
    expect(identity).not.toContain("/")
    expect(readdirSync(f.receiptPath)).toContain(`${identity}.json`)
  }
  const fields = receipts.map(({ pid, sid_prefix, ...rest }) => rest)
  expect(fields[1]).toEqual(fields[0])
})

test("identity construction combines pid with a random per-invocation component and its reserved spool name", () => {
  const source = readFileSync(guard, "utf8")
  expect(source).toContain('printf -v invocation \'%04x%04x%04x\' "$RANDOM" "$RANDOM" "$RANDOM"')
  expect(source).toContain('invocation_id="cg-$CORVUS_SMOKE_GIT_NONCE-$$-$invocation"')
  expect(source).toContain('path="$CORVUS_SMOKE_GIT_RECEIPTS/$invocation_id.json"')
  expect(source).toContain('if ((attempt > 0)) || [[ -z "$invocation_id" ]]; then new_invocation; fi')
})

test.each([" ", "\n", "\t", "\r", "\r\n"])("command inventories normalize separator %j without admitting unknown verbs", separator => {
  const f = matrix(), overrides = { CORVUS_SMOKE_GIT_VERBS: ["status", "log"].join(separator) }
  expect(f.run(["status"], overrides).exitCode).toBe(23)
  expect(f.run(["log", "-1"], overrides).exitCode).toBe(23)
  expect(f.run(["unknown-command"], overrides).exitCode).toBe(1)
  expect(f.receipts().at(-1)?.reason).toBe("unknown-command")
  expect(f.failures()).toEqual([])
})

test.each(["\v", "\f", "\u00a0", "\u2003"])("command inventories reject unsupported whitespace %j", separator => {
  const f = matrix()
  expect(f.run(["status"], { CORVUS_SMOKE_GIT_VERBS: `status${separator}log` }).exitCode).toBe(1)
  expect(f.failures()).toEqual([expect.objectContaining({ reason: "required-environment-invalid", variable: "CORVUS_SMOKE_GIT_VERBS" })])
})

test.each(["status *", "status ?", "status [x]"])("command inventories reject glob patterns %s before word splitting", inventory => {
  const f = matrix()
  expect(f.run(["status"], { CORVUS_SMOKE_GIT_VERBS: inventory }).exitCode).toBe(1)
  expect(f.failures()).toEqual([expect.objectContaining({ reason: "required-environment-invalid", variable: "CORVUS_SMOKE_GIT_VERBS" })])
})

test("remote-update verbs, alias forms and unknown commands block with decodable ASCII receipts", () => {
  const f = matrix()
  const commands = ["push", "send-pack", "http-push", "receive-pack", "http-backend", "daemon", "remote-http", "remote-https", "remote-ftp", "remote-ftps", "remote-ext", "remote-fd"]
    .map(verb => ({ args: [verb, "origin", "HEAD:main"], env: {} }))
  commands.push(...[
    { args: ["-c", "alias.p=push", "p"], env: {} }, { args: ["--config-env=alias.p=PUSH_ALIAS", "p"], env: { PUSH_ALIAS: "push" } },
    { args: ["p"], env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "alias.p", GIT_CONFIG_VALUE_0: "push" } },
    { args: ["status"], env: { GIT_CONFIG_PARAMETERS: "'alias.p=push'" } },
    { args: ["status"], env: { GIT_CONFIG_PARAMETERS: "'core.x=y'\r'alias.p=push'" } },
    { args: ["--no-pager", "-c", "protocol.allow=never", "push", "--force-with-lease=refs/corvus/pr8:", "https://github.com/example/project.git",
      `${"a".repeat(40)}:refs/corvus/pr8`], env: { GIT_DIR: join(f.directory, "corvus-review-sync-temporary") } },
    { args: ["p"], env: {} }, { args: ["--unknown-global-option", "status"], env: {} }, { args: ["unknown-command"], env: {} },
  ])
  for (const { args, env } of commands) {
    const result = f.run(args, env)
    expect(result.exitCode, args.join(" ")).toBe(1)
    expect(result.stdout.length).toBe(0)
    expect(result.stderr.toString()).toStartWith("CORVUS_SMOKE_GIT_BLOCKED ")
  }
  expect(existsSync(f.forwarded)).toBe(false)
  const receipts = f.receipts()
  expect(receipts).toHaveLength(commands.length)
  for (const [index, receipt] of receipts.entries()) {
    expect(receipt.decision).toBe("block")
    expect(receipt.window).toBe("pre")
    expect(receipt.argv.map(value => decodeReceiptBytes(value).display)).toEqual(commands[index].args)
    expect(() => decodeReceiptBytes(receipt.cwd)).not.toThrow()
  }
}, 30_000)

test("receipt argv round-trips newline, quote and non-UTF-8 bytes", () => {
  const f = matrix()
  const result = Bun.spawnSync(["bash", "-c", 'exec "$1" log --grep $\'line\\n"quote"\\377\'', "bash", join(f.bin, "git")], { cwd: f.directory, env: f.env })
  expect(result.exitCode).toBe(23)
  const [receipt] = f.receipts()
  expect(receipt.decision).toBe("forward")
  expect(Buffer.from(decodeReceiptBytes(receipt.argv[2]).bytes)).toEqual(Buffer.concat([Buffer.from('line\n"quote"'), Buffer.from([255])]))
})

test.each([
  { name: "URL userinfo", prefix: [], tail: ["https://fake-user:FAKE_URL_PASSWORD@example.invalid/repo"], safePrefix: [], safeTail: ["https://<redacted>@example.invalid/repo"], secrets: ["fake-user", "FAKE_URL_PASSWORD"] },
  { name: "extra headers", prefix: ["-c", "http.extraHeader=Authorization: Bearer FAKE_HEADER_VALUE"], tail: [], safePrefix: ["-c", "http.extraHeader=<redacted>"], safeTail: [], secrets: ["FAKE_HEADER_VALUE"] },
  { name: "scoped mixed-case headers", prefix: ["-c", "HTTP.https://fake-user:FAKE_SCOPE_PASSWORD@example.invalid/.EXTRAHEADER=FAKE_SCOPED_HEADER"], tail: [], safePrefix: ["-c", "HTTP.https://<redacted>@example.invalid/.EXTRAHEADER=<redacted>"], safeTail: [], secrets: ["fake-user", "FAKE_SCOPE_PASSWORD", "FAKE_SCOPED_HEADER"] },
  { name: "credential helpers", prefix: ["-c", "credential.helper=!printf FAKE_HELPER_VALUE"], tail: [], safePrefix: ["-c", "credential.helper=<redacted>"], safeTail: [], secrets: ["FAKE_HELPER_VALUE"] },
  { name: "credential names", prefix: ["-c", "credential.username=FAKE_USERNAME_VALUE"], tail: [], safePrefix: ["-c", "credential.username=<redacted>"], safeTail: [], secrets: ["FAKE_USERNAME_VALUE"] },
  { name: "askpass commands", prefix: ["-c", "core.askPass=FAKE_ASKPASS_VALUE"], tail: [], safePrefix: ["-c", "core.askPass=<redacted>"], safeTail: [], secrets: ["FAKE_ASKPASS_VALUE"] },
  { name: "SSH commands", prefix: ["-c", "core.sshCommand=FAKE_SSH_VALUE"], tail: [], safePrefix: ["-c", "core.sshCommand=<redacted>"], safeTail: [], secrets: ["FAKE_SSH_VALUE"] },
  { name: "proxy settings", prefix: ["-c", "remote.origin.proxy=FAKE_PROXY_VALUE"], tail: [], safePrefix: ["-c", "remote.origin.proxy=<redacted>"], safeTail: [], secrets: ["FAKE_PROXY_VALUE"] },
  { name: "inline sensitive settings", prefix: [], tail: ["password=FAKE_PASSWORD_VALUE", "api_key=FAKE_API_KEY", "private_key=FAKE_PRIVATE_KEY"], safePrefix: [], safeTail: ["password=<redacted>", "api_key=<redacted>", "private_key=<redacted>"], secrets: ["FAKE_PASSWORD_VALUE", "FAKE_API_KEY", "FAKE_PRIVATE_KEY"] },
  { name: "query tokens", prefix: [], tail: ["https://example.invalid/repo?page=1&access_token=FAKE_ACCESS_TOKEN&key=FAKE_QUERY_KEY&sig=FAKE_SIGNATURE#part"], safePrefix: [], safeTail: ["https://example.invalid/repo?page=1&access_token=<redacted>&key=<redacted>&sig=<redacted>#part"], secrets: ["FAKE_ACCESS_TOKEN", "FAKE_QUERY_KEY", "FAKE_SIGNATURE"] },
  { name: "leading query tokens", prefix: [], tail: ["https://example.invalid/repo?token=FAKE_LEADING_TOKEN&safe=1&X-Amz-Signature=FAKE_SIGNED_QUERY#part"], safePrefix: [], safeTail: ["https://example.invalid/repo?token=<redacted>&safe=1&X-Amz-Signature=<redacted>#part"], secrets: ["FAKE_LEADING_TOKEN", "FAKE_SIGNED_QUERY"] },
  { name: "query credential aliases", prefix: [], tail: ["https://example.invalid/repo?pass=FAKE_PASS&pwd=FAKE_PWD&jwt=FAKE_JWT&code=FAKE_CODE&session=FAKE_SESSION&sessionid=FAKE_SESSION_ID&credential=FAKE_CREDENTIAL&credentials=FAKE_CREDENTIALS&safe=1#part"], safePrefix: [], safeTail: ["https://example.invalid/repo?pass=<redacted>&pwd=<redacted>&jwt=<redacted>&code=<redacted>&session=<redacted>&sessionid=<redacted>&credential=<redacted>&credentials=<redacted>&safe=1#part"], secrets: ["FAKE_PASS", "FAKE_PWD", "FAKE_JWT", "FAKE_CODE", "FAKE_SESSION", "FAKE_SESSION_ID", "FAKE_CREDENTIAL", "FAKE_CREDENTIALS"] },
  { name: "semicolon query pairs", prefix: [], tail: ["https://example.invalid/repo?safe=1;pass=FAKE_SEMI_PASS;token=FAKE_SEMI_TOKEN;credential=FAKE_SEMI_CREDENTIAL&x=2;sessionid=FAKE_SEMI_SESSION#part"], safePrefix: [], safeTail: ["https://example.invalid/repo?safe=1;pass=<redacted>;token=<redacted>;credential=<redacted>&x=2;sessionid=<redacted>#part"], secrets: ["FAKE_SEMI_PASS", "FAKE_SEMI_TOKEN", "FAKE_SEMI_CREDENTIAL", "FAKE_SEMI_SESSION"] },
  { name: "mixed-case query aliases", prefix: [], tail: ["https://example.invalid/repo?PaSs=FAKE_MIX_PASS;PwD=FAKE_MIX_PWD&JwT=FAKE_MIX_JWT;CoDe=FAKE_MIX_CODE&SeSsIoN=FAKE_MIX_SESSION;SeSsIoNiD=FAKE_MIX_SESSION_ID&CrEdEnTiAl=FAKE_MIX_CREDENTIAL;CrEdEnTiAlS=FAKE_MIX_CREDENTIALS"], safePrefix: [], safeTail: ["https://example.invalid/repo?PaSs=<redacted>;PwD=<redacted>&JwT=<redacted>;CoDe=<redacted>&SeSsIoN=<redacted>;SeSsIoNiD=<redacted>&CrEdEnTiAl=<redacted>;CrEdEnTiAlS=<redacted>"], secrets: ["FAKE_MIX_PASS", "FAKE_MIX_PWD", "FAKE_MIX_JWT", "FAKE_MIX_CODE", "FAKE_MIX_SESSION", "FAKE_MIX_SESSION_ID", "FAKE_MIX_CREDENTIAL", "FAKE_MIX_CREDENTIALS"] },
  { name: "multiple URLs", prefix: [], tail: ["https://a:FAKE_FIRST@example.invalid/?token=FAKE_TOKEN_ONE https://b:FAKE_SECOND@example.invalid/?token=FAKE_TOKEN_TWO"], safePrefix: [], safeTail: ["https://<redacted>@example.invalid/?token=<redacted> https://<redacted>@example.invalid/?token=<redacted>"], secrets: ["FAKE_FIRST", "FAKE_SECOND", "FAKE_TOKEN_ONE", "FAKE_TOKEN_TWO"] },
  { name: "bare headers", prefix: [], tail: ["Authorization:Bearer FAKE_AUTHORIZATION", "X-Fake-Header: FAKE_CUSTOM_HEADER"], safePrefix: [], safeTail: ["Authorization: <redacted>", "X-Fake-Header: <redacted>"], secrets: ["FAKE_AUTHORIZATION", "FAKE_CUSTOM_HEADER"] },
  { name: "header flags", prefix: [], tail: ["--header", "X-Fake: FAKE_FLAG_HEADER", "-HAuthorization:FAKE_INLINE_HEADER", "--header=Cookie: FAKE_COOKIE"], safePrefix: [], safeTail: ["--header", "X-Fake: <redacted>", "-HAuthorization: <redacted>", "--header=Cookie: <redacted>"], secrets: ["FAKE_FLAG_HEADER", "FAKE_INLINE_HEADER", "FAKE_COOKIE"] },
])("$name are redacted consistently in forward, block and failure evidence", ({ prefix, tail, safePrefix, safeTail, secrets }) => {
  const f = matrix()
  for (const verb of ["status", "push"]) {
    const args = [...prefix, verb, ...tail], safe = [...safePrefix, verb, ...safeTail]
    const indexes = safe.flatMap((value, index) => value === args[index] ? [] : [index])
    const result = f.run(args)
    expect(result.exitCode).toBe(verb === "status" ? 23 : 1)
    const receipt = f.receipts().at(-1)!
    expect(receipt.argv.map(value => decodeReceiptBytes(value).display)).toEqual(safe)
    expect(receipt.redacted).toEqual(indexes)
    const failedWrite = f.run(args, { CORVUS_SMOKE_GIT_RECEIPTS: join(f.directory, "missing") })
    expect(failedWrite.exitCode).toBe(verb === "status" ? 23 : 1)
    const failure = f.failures().at(-1)!
    expect(failure.argv.map(value => decodeReceiptBytes(value).display)).toEqual(safe)
    expect(failure.redacted).toEqual(indexes)
    for (const secret of secrets) {
      for (const output of [JSON.stringify(receipt), JSON.stringify(failure), result.stderr.toString(), failedWrite.stderr.toString()]) expect(output).not.toContain(secret)
    }
    if (verb === "status") {
      expect(result.stdout.toString()).toBe("forward stdout\n")
      expect(result.stderr.toString()).toBe("forward stderr\n")
    }
  }
  const forwarded = readFileSync(f.forwardedArgs, "utf8").split("\0").slice(0, -1)
  expect(forwarded).toEqual(Array(2).fill([...prefix, "status", ...tail]).flat())
})

test("config-env records variable names without expanding environment configuration", () => {
  const f = matrix(), overrides = { FAKE_HEADER_ENV: "Authorization: Bearer FAKE_ENV_VALUE", GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "FAKE_CONFIG_VALUE", GIT_CONFIG_PARAMETERS: "'http.extraHeader=FAKE_PARAMETERS_VALUE'" }
  for (const prefix of [["--config-env", "http.extraHeader=FAKE_HEADER_ENV"], ["--config-env=http.extraHeader=FAKE_HEADER_ENV"]]) {
    expect(f.run([...prefix, "status"], overrides).exitCode).toBe(23)
    expect(f.run([...prefix, "push"], overrides).exitCode).toBe(1)
    expect(f.run([...prefix, "push"], { ...overrides, CORVUS_SMOKE_GIT_RECEIPTS: join(f.directory, "missing") }).exitCode).toBe(1)
  }
  for (const receipt of f.receipts()) expect(receipt.redacted).toBeUndefined()
  const output = JSON.stringify([...f.receipts(), ...f.failures()])
  for (const secret of ["FAKE_ENV_VALUE", "FAKE_CONFIG_VALUE", "FAKE_PARAMETERS_VALUE"]) expect(output).not.toContain(secret)
})

test("a stripped environment still redacts every failure record and block message", () => {
  const f = matrix(), args = ["push", "https://fake-user:FAKE_STRIPPED_PASSWORD@example.invalid/repo", "HEAD:main"]
  const result = Bun.spawnSync([join(f.bin, "git"), ...args], { cwd: f.directory, env: { PATH: f.env.PATH } })
  expect(result.exitCode).toBe(1)
  expect(f.failures()).toHaveLength(4)
  for (const failure of f.failures()) {
    expect(failure.argv.map(value => decodeReceiptBytes(value).display)).toEqual(["push", "https://<redacted>@example.invalid/repo", "HEAD:main"])
    expect(failure.redacted).toEqual([1])
  }
  expect(JSON.stringify(f.failures()) + result.stderr.toString()).not.toContain("FAKE_STRIPPED_PASSWORD")
})

test.each([
  { args: ["--config=http.extraHeader=FAKE_INLINE_CONFIG", "status"], safe: ["--config=http.extraHeader=<redacted>", "status"] },
  { args: ["-chttp.extraHeader=FAKE_JOINED_CONFIG", "status"], safe: ["-chttp.extraHeader=<redacted>", "status"] },
  { args: ["https://fake-user:FAKE_VERB_VALUE@example.invalid/repo"], safe: ["https://<redacted>@example.invalid/repo"] },
])("unsupported credential-bearing forms still block with safe metadata: $args", ({ args, safe }) => {
  const f = matrix(), result = f.run(args)
  expect(result.exitCode).toBe(1)
  const [receipt] = f.receipts()
  expect(receipt.argv.map(value => decodeReceiptBytes(value).display)).toEqual([...safe])
  expect(receipt.redacted).toEqual([0])
  if (receipt.verb) expect(decodeReceiptBytes(receipt.verb).display).toBe(safe[0])
  expect(JSON.stringify(receipt)).not.toContain("FAKE_")
  expect(result.stderr.toString()).not.toContain("FAKE_")
})

test("redaction preserves allowlisted headers, paths, refspecs and ordinary settings", () => {
  const f = matrix(), args = ["-c", "core.autocrlf=false", "log", "--grep", "Accept: application/vnd.github.raw+json", "origin", "HEAD:main", "/fixture/snapshot"]
  expect(f.run(args).exitCode).toBe(23)
  const [receipt] = f.receipts()
  expect(receipt.argv.map(value => decodeReceiptBytes(value).display)).toEqual(args)
  expect(receipt.redacted).toBeUndefined()
})

test.each([
  { name: "oversized", candidate: "https://example.invalid/" + "x".repeat(16384) + "?token=FAKE_OVERSIZED_TOKEN" },
  { name: "many-URL", candidate: Array(33).fill("https://user:FAKE_MANY_URLS@example.invalid/").join(" ") },
  { name: "many-parameter", candidate: "https://example.invalid/?" + Array(65).fill("token=FAKE_MANY_PARAMETERS").join("&") },
  { name: "many-semicolon-parameter", candidate: "https://example.invalid/?" + Array(65).fill("pwd=FAKE_MANY_SEMICOLON_PARAMETERS").join(";") },
])("$name redaction candidates are masked within bounded work", ({ candidate }) => {
  const f = matrix()
  expect(f.run(["log", "--grep", candidate]).exitCode).toBe(23)
  const [receipt] = f.receipts()
  expect(receipt.argv.map(value => decodeReceiptBytes(value).display)).toEqual(["log", "--grep", "<redacted>"])
  expect(receipt.redacted).toEqual([2])
})

test("admitted controller argv stays credential-free even with sensitive environment configuration", () => {
  const f = matrix(), bare = join(f.directory, "bare.git")
  const git = (...args: string[]) => {
    const result = Bun.spawnSync([real, ...args], { cwd: f.directory, env: localEnv })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
  }
  git("init", "-q", "-b", "main"); git("-c", "commit.gpgsign=false", "commit", "-qm", "One", "--allow-empty")
  git("init", "-q", "--bare", bare); git("remote", "add", "origin", bare)
  const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", { getsid: { args: [FFIType.i32], returns: FFIType.i32 } })
  const sid = libc.symbols.getsid(process.pid)
  libc.close()
  const start = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(process.pid)], { env: { ...localEnv, LC_ALL: "C" } })
  expect(start.exitCode).toBe(0)
  writeFileSync(f.env.CORVUS_SMOKE_GIT_POLICY,
    `service_pid=${process.pid}\nservice_sid=${sid}\nservice_start=${start.stdout.toString().replace(/\n+$/, "")}\nfixture=${f.directory}\nbare=${bare}\nbranch=main\nremote=origin\n`)
  const overrides = { CORVUS_SMOKE_REAL_GIT: real, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: "Authorization: Bearer FAKE_ADMITTED_HEADER", GIT_CONFIG_KEY_1: "credential.helper",
    GIT_CONFIG_VALUE_1: "FAKE_ADMITTED_HELPER https://fake-user:FAKE_ADMITTED_PASSWORD@example.invalid/?token=FAKE_ADMITTED_QUERY" }
  const result = f.run(["push", "origin", "HEAD:main"], overrides)
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  const [receipt] = f.receipts()
  expect(receipt).toMatchObject({ decision: "admit", verb: "push", argv: ["push", "origin", "HEAD%3Amain"] })
  expect(receipt.redacted).toBeUndefined()
  expect(JSON.stringify(receipt) + result.stderr.toString()).not.toContain("FAKE_ADMITTED_")
  for (const prefix of [["-c", "http.extraHeader=FAKE_CONTROLLER_HEADER"], ["--config-env=http.extraHeader=GIT_CONFIG_VALUE_0"]]) {
    const blocked = f.run([...prefix, "push", "origin", "HEAD:main"], overrides)
    expect(blocked.exitCode).toBe(1)
    expect(blocked.stderr.toString()).toContain("argv-mismatch")
    expect(blocked.stderr.toString()).not.toContain("FAKE_CONTROLLER_HEADER")
  }
  const failingProof = join(f.directory, "failing-url-proof")
  writeFileSync(failingProof, '#!/bin/bash\nprintf "Authorization: FAKE_URL_PROOF_ERROR\\n" >&2\nexit 1\n', { mode: 0o700 })
  const failed = f.run(["push", "origin", "HEAD:main"], { ...overrides, CORVUS_SMOKE_REAL_GIT: failingProof })
  expect(failed.exitCode).toBe(1)
  expect(failed.stderr.toString()).toContain("push-url-unavailable")
  expect(failed.stderr.toString()).not.toContain("FAKE_URL_PROOF_ERROR")
  writeFileSync(join(f.bin, "ps"), '#!/bin/bash\nprintf "Authorization: FAKE_IDENTITY_PROOF_ERROR\\n" >&2\nexit 1\n', { mode: 0o700 })
  const failedIdentity = f.run(["push", "origin", "HEAD:main"], overrides)
  expect(failedIdentity.exitCode).toBe(1)
  expect(failedIdentity.stderr.toString()).toContain("parent-unavailable")
  expect(failedIdentity.stderr.toString()).not.toContain("FAKE_IDENTITY_PROOF_ERROR")
})

test("receipt-write failures leave a sibling record while forwards run and updates fail closed", () => {
  const f = matrix(), unavailable = join(f.directory, "missing/receipts")
  const forwarded = f.run(["status"], { CORVUS_SMOKE_GIT_RECEIPTS: unavailable })
  expect(forwarded.exitCode).toBe(23)
  expect(forwarded.stdout.toString()).toBe("forward stdout\n")
  expect(forwarded.stderr.toString()).toBe("forward stderr\n")
  const blocked = f.run(["push", "origin", "HEAD:main"], { CORVUS_SMOKE_GIT_RECEIPTS: unavailable })
  expect(blocked.exitCode).toBe(1)
  expect(blocked.stderr.toString()).toContain("CORVUS_SMOKE_GIT_BLOCKED receipt-write-failed")
  expect(readFileSync(f.forwarded, "utf8")).toBe("ran\n")
  expect(existsSync(unavailable)).toBe(false)
  expect(f.failures().map(({ reason, argv }) => [reason, argv])).toEqual([
    ["receipt-write-failed", ["status"]], ["receipt-write-failed", ["push", "origin", "HEAD%3Amain"]],
  ])
  for (const failure of f.failures()) {
    expect(failure.pid).toBeGreaterThan(0)
    expect(failure.ppid).toBe(process.pid)
  }
})

test.each([
  { variable: "CORVUS_SMOKE_REAL_GIT", invalid: "git", forwarded: 1 },
  { variable: "CORVUS_SMOKE_GIT_RECEIPTS", invalid: "relative", forwarded: 23 },
  { variable: "CORVUS_SMOKE_GIT_NONCE", invalid: "not-hex", forwarded: 23 },
  { variable: "CORVUS_SMOKE_GIT_VERBS", invalid: "status;push", forwarded: 1 },
])("missing or invalid $variable leaves evidence before an update can run", ({ variable, invalid, forwarded }) => {
  for (const value of [undefined, "", invalid]) {
    const f = matrix()
    expect(f.run(["status"], { [variable]: value }).exitCode).toBe(forwarded)
    const blocked = f.run(["push", "origin", "HEAD:main"], { [variable]: value })
    expect(blocked.exitCode).toBe(1)
    expect(blocked.stderr.toString()).toContain("CORVUS_SMOKE_GIT_BLOCKED required-environment-invalid")
    expect(f.failures().map(({ reason, variable: key, argv }) => [reason, key, argv])).toEqual([
      ["required-environment-invalid", variable, ["status"]], ["required-environment-invalid", variable, ["push", "origin", "HEAD%3Amain"]],
    ])
    expect(readdirSync(f.receiptPath)).toEqual([])
  }
})

test("a stripped environment still records the push and cannot forward without real git", () => {
  const f = matrix()
  for (const args of [["push", "origin", "HEAD:main"], ["status"]]) {
    const result = Bun.spawnSync([join(f.bin, "git"), ...args], { cwd: f.directory, env: { PATH: f.env.PATH } })
    expect(result.exitCode).toBe(1)
  }
  expect(f.failures()).toHaveLength(8)
  expect(f.failures().every(failure => failure.reason === "required-environment-invalid")).toBe(true)
  expect(existsSync(f.forwarded)).toBe(false)
})

test.each([undefined, "", "missing"])("an unavailable policy %s affects only remote updates and is recorded", policy => {
  const f = matrix(), overrides = { CORVUS_SMOKE_GIT_POLICY: policy === "missing" ? join(f.directory, "missing") : policy }
  expect(f.run(["status"], overrides).exitCode).toBe(23)
  expect(f.failures()).toEqual([])
  const result = f.run(["push", "origin", "HEAD:main"], overrides)
  expect(result.exitCode).toBe(1)
  expect(result.stderr.toString()).toContain("CORVUS_SMOKE_GIT_BLOCKED policy-unavailable")
  expect(f.failures()).toEqual([expect.objectContaining({ reason: "policy-unavailable", argv: ["push", "origin", "HEAD%3Amain"] })])
  expect(f.receipts().map(receipt => receipt.decision)).toEqual(["forward", "block"])
})

test("an invalid policy leaves a failure record without blocking forward commands", () => {
  const f = matrix()
  writeFileSync(f.env.CORVUS_SMOKE_GIT_POLICY, "invalid\n")
  expect(f.run(["status"]).exitCode).toBe(23)
  expect(f.failures()).toEqual([])
  expect(f.run(["push", "origin", "HEAD:main"]).exitCode).toBe(1)
  expect(f.failures()).toEqual([expect.objectContaining({ reason: "policy-invalid" })])
})

test("a missing command inventory forwards only forms that need no verb classification", () => {
  const f = matrix()
  for (const args of [[], ["--version"], ["--list-cmds=builtins,main"]]) {
    expect(f.run(args, { CORVUS_SMOKE_GIT_VERBS: undefined }).exitCode).toBe(23)
  }
  expect(f.failures()).toHaveLength(3)
  expect(f.failures().every(failure => failure.variable === "CORVUS_SMOKE_GIT_VERBS")).toBe(true)
})

test("a failure record is created when absent and retains arbitrary argv bytes", () => {
  const f = matrix()
  rmSync(f.failurePath)
  const result = Bun.spawnSync(["bash", "-c", 'exec "$1" log --grep $\'line\\n"quote"\\377\'', "bash", join(f.bin, "git")],
    { cwd: f.directory, env: { ...f.env, CORVUS_SMOKE_GIT_RECEIPTS: join(f.directory, "missing") } })
  expect(result.exitCode).toBe(23)
  const [failure] = f.failures()
  expect(failure.reason).toBe("receipt-write-failed")
  expect(Buffer.from(decodeReceiptBytes(failure.argv[2]).bytes)).toEqual(Buffer.concat([Buffer.from('line\n"quote"'), Buffer.from([255])]))
  expect([...readFileSync(f.failurePath)].every(byte => byte < 128)).toBe(true)
})

test("an unwritable failure record still preserves forwarding and blocks updates", () => {
  const f = matrix()
  rmSync(f.failurePath); mkdirSync(f.failurePath)
  const overrides = { CORVUS_SMOKE_GIT_RECEIPTS: join(f.directory, "missing") }
  expect(f.run(["status"], overrides).exitCode).toBe(23)
  expect(f.run(["push", "origin", "HEAD:main"], overrides).exitCode).toBe(1)
  expect(readFileSync(f.forwarded, "utf8")).toBe("ran\n")
})

test("concurrent failure appends retain separate lossless argument records", async () => {
  const f = matrix(), overrides = { ...f.env, CORVUS_SMOKE_GIT_RECEIPTS: join(f.directory, "missing") }
  const children = Array.from({ length: 20 }, (_, index) => Bun.spawn([join(f.bin, "git"), "log", "--grep", `quoted\n"é${index}`],
    { cwd: f.directory, env: overrides, stdout: "ignore", stderr: "ignore" }))
  expect(await Promise.all(children.map(child => child.exited))).toEqual(Array(20).fill(23))
  const failures = f.failures()
  expect(failures).toHaveLength(20)
  expect(new Set(failures.map(failure => failure.pid)).size).toBe(20)
  expect(new Set(failures.map(failure => decodeReceiptBytes(failure.argv[2]).display)))
    .toEqual(new Set(Array.from({ length: 20 }, (_, index) => `quoted\n"é${index}`)))
})

test("a real git path resolving to the guard itself fails without recursing", () => {
  const f = matrix()
  const result = f.run(["status"], { CORVUS_SMOKE_REAL_GIT: join(f.bin, "git") })
  expect(result.exitCode).toBe(1)
  expect(result.stderr.toString()).toContain("Real git resolves to the guard itself")
  expect(readdirSync(f.receiptPath)).toEqual([])
  expect(f.failures()).toEqual([expect.objectContaining({ reason: "required-environment-invalid", variable: "CORVUS_SMOKE_REAL_GIT" })])
})

test.each([1, 8])("receipt name collisions preserve %s existing entries and retries stay bounded", count => {
  const f = matrix()
  const result = Bun.spawnSync(["/bin/bash", "-c",
    'RANDOM=7; for ((i=0;i<$2;i++)); do printf -v invocation \'%04x%04x%04x\' "$RANDOM" "$RANDOM" "$RANDOM"; printf "occupied\\n" > "$CORVUS_SMOKE_GIT_RECEIPTS/cg-$CORVUS_SMOKE_GIT_NONCE-$$-$invocation.json"; done; RANDOM=7; source "$1" status',
    "bash", join(f.bin, "git"), String(count)], { cwd: f.directory, env: f.env })
  expect(result.exitCode).toBe(23)
  expect(result.stderr.toString()).toBe("forward stderr\n")
  const entries = readdirSync(f.receiptPath).map(name => readFileSync(join(f.receiptPath, name), "utf8"))
  expect(entries.filter(value => value === "occupied\n")).toHaveLength(count)
  expect(entries.filter(value => value !== "occupied\n")).toHaveLength(count === 1 ? 1 : 0)
  expect(f.failures().map(failure => failure.reason)).toEqual(count === 1 ? [] : ["receipt-write-failed"])
})

test("an unavailable physical cwd preserves forwarding but blocks updates", () => {
  const f = matrix(), cwd = join(f.directory, "removed")
  mkdirSync(cwd)
  const run = (verb: string) => Bun.spawnSync(["/bin/bash", "-c", 'cd "$1"; rmdir "$1"; exec /bin/bash "$2" "$3"', "bash", cwd, join(f.bin, "git"), verb],
    { cwd: f.directory, env: f.env })
  expect(run("status").exitCode).toBe(23)
  mkdirSync(cwd)
  const result = run("push")
  expect(result.exitCode).toBe(1)
  expect(result.stderr.toString()).toContain("CORVUS_SMOKE_GIT_BLOCKED cwd-unavailable")
  expect(f.receipts().map(receipt => [receipt.decision, receipt.cwd])).toEqual([["forward", ""], ["block", ""]])
})

test("receipts record the window state at invocation with close taking precedence", () => {
  const f = matrix()
  for (const state of ["pre", "open", "closed"] as const) {
    if (state !== "pre") writeFileSync(join(f.receiptPath, `window-${state === "open" ? "open" : "close"}.json`), "")
    expect(f.run(["log", "--grep", state]).exitCode).toBe(23)
  }
  rmSync(join(f.receiptPath, "window-open.json"))
  expect(f.run(["status"]).exitCode).toBe(23)
  rmSync(join(f.receiptPath, "window-close.json"))
  const receipts = f.receipts()
  for (const state of ["pre", "open", "closed"] as const) {
    expect(receipts.find(receipt => receipt.argv.at(-1) === state)?.window).toBe(state)
  }
  expect(receipts.find(receipt => receipt.verb === "status")?.window).toBe("closed")
})

test.each([64, 850, 4000])("concurrent receipts with %s byte arguments remain separate and complete", async size => {
  const f = matrix(), argument = "x".repeat(size)
  const children = Array.from({ length: 8 }, () => Bun.spawn(["/bin/bash", "-c",
    'for ((i=0;i<60;i++)); do /bin/bash "$1" log --grep "$2" >/dev/null 2>&1; [[ $? == 23 ]] || exit 1; done', "bash", join(f.bin, "git"), argument],
    { cwd: f.directory, env: f.env, stdout: "ignore", stderr: "pipe" }))
  expect(await Promise.all(children.map(child => child.exited))).toEqual(Array(8).fill(0))
  const names = readdirSync(f.receiptPath)
  expect(names).toHaveLength(480)
  for (const name of names) {
    const bytes = readFileSync(join(f.receiptPath, name))
    expect([...bytes].every(byte => byte < 128)).toBe(true)
    if (size === 850) expect(bytes.length).toBeGreaterThan(1024)
    if (size === 4000) expect(bytes.length).toBeGreaterThan(4096)
    expect(JSON.parse(bytes.toString()).argv.at(-1)).toBe(argument)
  }
  expect(f.receipts()).toHaveLength(480)
}, 30_000)

test("admitted pushes pin receive-pack, disable client hooks and tag following, and retain receiver evidence", () => {
  const f = matrix(), bare = join(f.directory, "bare.git"), other = join(f.directory, "other.git"), hooks = join(f.directory, "hooks")
  const redirect = join(f.directory, "redirected"), prePush = join(f.directory, "pre-push-ran")
  const git = (...args: string[]) => {
    const result = Bun.spawnSync([real, ...args], { cwd: f.directory, env: localEnv })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    return result.stdout.toString().trim()
  }
  git("init", "-q", "-b", "main"); git("-c", "commit.gpgsign=false", "commit", "-qm", "One", "--allow-empty")
  git("-c", "tag.gpgsign=false", "tag", "-a", "-m", "One", "v1")
  git("init", "-q", "--bare", bare); git("init", "-q", "--bare", other); git("remote", "add", "origin", bare)
  mkdirSync(hooks); copyFileSync(hook, join(hooks, "reference-transaction")); chmodSync(join(hooks, "reference-transaction"), 0o700)
  git("--git-dir", bare, "config", "core.hooksPath", hooks)
  git("config", "remote.origin.receivepack", `touch '${redirect}'; git-receive-pack '${other}' #`)
  git("config", "push.followTags", "true"); git("config", "push.recurseSubmodules", "on-demand")
  writeFileSync(join(f.directory, ".git/hooks/pre-push"), `#!/bin/sh\nprintf ran > '${prePush}'\n`, { mode: 0o700 })
  const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", { getsid: { args: [FFIType.i32], returns: FFIType.i32 } })
  const sid = libc.symbols.getsid(process.pid)
  libc.close()
  const start = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(process.pid)], { env: { ...localEnv, LC_ALL: "C" } })
  expect(start.exitCode).toBe(0)
  writeFileSync(f.env.CORVUS_SMOKE_GIT_POLICY,
    `service_pid=${process.pid}\nservice_sid=${sid}\nservice_start=${start.stdout.toString().replace(/\n+$/, "")}\nfixture=${f.directory}\nbare=${bare}\nbranch=main\nremote=origin\n`)
  const result = f.run(["push", "origin", "HEAD:main"], { CORVUS_SMOKE_REAL_GIT: real })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(git("--git-dir", bare, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main")
  expect(git("--git-dir", other, "for-each-ref", "--format=%(refname)")).toBe("")
  expect(existsSync(redirect)).toBe(false); expect(existsSync(prePush)).toBe(false)
  const receiver = readFileSync(join(f.directory, "receiver.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line))
  expect(receiver.map(transaction => transaction.state)).toEqual(["prepared", "committed"])
  expect(receiver[1].updates).toContainEqual({ old: "0".repeat(40), new: git("rev-parse", "HEAD"), ref: "refs/heads/main" })
  expect(f.receipts()).toEqual([expect.objectContaining({ decision: "admit", argv: ["push", "origin", "HEAD%3Amain"] })])
  expect(f.failures()).toEqual([])
})

function receiverFixture() {
  const directory = temporary(), fixture = join(directory, "fixture"), bare = join(directory, "bare.git"), hooks = join(directory, "hooks")
  const log = join(directory, "receiver.jsonl"), installed = join(hooks, "reference-transaction")
  mkdirSync(fixture); mkdirSync(hooks)
  const git = (...args: string[]) => {
    const result = Bun.spawnSync([real, ...args], { cwd: fixture, env: localEnv })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    return result.stdout.toString().trim()
  }
  git("init", "-q", "-b", "main"); git("-c", "commit.gpgsign=false", "commit", "-qm", "One", "--allow-empty")
  git("init", "-q", "--bare", "-b", "main", bare); git("remote", "add", "origin", bare); git("push", "-q", "origin", "HEAD:main")
  const before = git("rev-parse", "HEAD")
  copyFileSync(hook, installed); chmodSync(installed, 0o700); writeFileSync(log, "")
  git("--git-dir", bare, "config", "core.hooksPath", hooks)
  git("-c", "commit.gpgsign=false", "commit", "-qm", "Two", "--allow-empty")
  const target = git("rev-parse", "HEAD")
  const push = (overrides: Record<string, string> = {}) => Bun.spawnSync([real, "push", "-q", "origin", "HEAD:main"], { cwd: fixture, env: { ...localEnv, ...overrides } })
  return { directory, fixture, bare, hooks, log, installed, before, target, git, push }
}

test.each(["directory", "missing-target-link"])("receiver %s storage faults abort a push before the bare changes", fault => {
  const f = receiverFixture(), target = join(f.directory, "missing-target")
  rmSync(f.log)
  if (fault === "directory") mkdirSync(f.log)
  else symlinkSync(target, f.log)
  const result = f.push()
  expect(result.exitCode).not.toBe(0)
  expect(result.stderr.toString()).toContain("CORVUS_SMOKE_RECEIVER_WRITE_FAILED prepared")
  expect(f.git("--git-dir", f.bare, "rev-parse", "refs/heads/main")).toBe(f.before)
  expect(existsSync(target)).toBe(false)
})

test("a receiver append failure after preparation leaves the outcome unrecorded without undoing the update", () => {
  const f = receiverFixture(), implementation = join(f.hooks, "receiver"), prepared = join(f.directory, "receiver-prepared.jsonl")
  copyFileSync(hook, implementation); chmodSync(implementation, 0o700)
  writeFileSync(f.installed, '#!/bin/bash\nif [[ "$1" == committed ]]; then\n  mv "$RECEIVER_LOG" "$PREPARED_LOG" || exit 1\n  ln -s "$PREPARED_LOG" "$RECEIVER_LOG" || exit 1\nfi\nexec "$ACTUAL_RECEIVER_HOOK" "$@"\n', { mode: 0o700 })
  const result = f.push({ ACTUAL_RECEIVER_HOOK: implementation, RECEIVER_LOG: f.log, PREPARED_LOG: prepared })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(result.stderr.toString()).toContain("CORVUS_SMOKE_RECEIVER_WRITE_FAILED committed")
  expect(f.git("--git-dir", f.bare, "rev-parse", "refs/heads/main")).toBe(f.target)
  const entries = readFileSync(f.log, "utf8").trim().split("\n").map(line => JSON.parse(line))
  expect(entries.map(entry => entry.state)).toEqual(["prepared"])
  expect(entries[0].updates).toContainEqual({ old: f.before, new: f.target, ref: "refs/heads/main" })
})

test("receiver records omit configuration and push options and redact non-protocol input text", () => {
  const directory = temporary(), hooks = join(directory, "hooks"), installed = join(hooks, "reference-transaction")
  mkdirSync(hooks); copyFileSync(hook, installed); chmodSync(installed, 0o700)
  const result = Bun.spawnSync(["bash", installed, "Authorization: FAKE_STATE_SECRET"], { env: { GIT_ALLOW_PROTOCOL: "file",
    GIT_TRACE2_PARENT_SID: "https://user:FAKE_SID_SECRET@example.invalid/?token=FAKE_SID_TOKEN", GIT_PUSH_OPTION_COUNT: "1",
    GIT_PUSH_OPTION_0: "Authorization: FAKE_PUSH_OPTION", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: "FAKE_CONFIG_SECRET" },
    stdin: Buffer.from("https://user:FAKE_OLD_SECRET@example.invalid credential.helper=FAKE_NEW_SECRET refs/heads/topic?token=FAKE_REF_SECRET\n") })
  expect(result.exitCode).toBe(0)
  const bytes = readFileSync(join(directory, "receiver.jsonl")), entry = JSON.parse(bytes.toString())
  expect(entry).toMatchObject({ state: "<redacted>", parent_sid: "<redacted>", updates: [{ old: "<redacted>", new: "<redacted>", ref: "<redacted>" }] })
  expect(bytes.toString() + result.stderr.toString()).not.toContain("FAKE_")
  expect(result.stdout.length).toBe(0)
})

test("receiver transactions corroborate a local push but a receive-pack override can bypass the hook", () => {
  const directory = temporary(), fixture = join(directory, "fixture"), bare = join(directory, "bare.git"), hooks = join(directory, "hooks")
  mkdirSync(fixture); mkdirSync(hooks)
  copyFileSync(hook, join(hooks, "reference-transaction")); chmodSync(join(hooks, "reference-transaction"), 0o700)
  const git = (...args: string[]) => {
    const result = Bun.spawnSync([real, ...args], { cwd: fixture, env: localEnv })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    return result.stdout.toString().trim()
  }
  git("init", "-q", "-b", "main"); git("config", "commit.gpgsign", "false")
  writeFileSync(join(fixture, "state"), "one\n"); git("add", "state"); git("commit", "-qm", "One")
  git("init", "-q", "--bare", bare); git("--git-dir", bare, "config", "core.hooksPath", hooks)
  git("push", bare, "HEAD:main")
  const log = join(directory, "receiver.jsonl"), firstLog = readFileSync(log)
  const transactions = firstLog.toString().trim().split("\n").map(line => JSON.parse(line))
  expect(transactions.map(transaction => transaction.state)).toEqual(["prepared", "committed"])
  expect(transactions[1].updates).toEqual([{ old: "0".repeat(40), new: git("rev-parse", "HEAD"), ref: "refs/heads/main" }])
  writeFileSync(join(fixture, "state"), "two\n"); git("add", "state"); git("commit", "-qm", "Two")
  const escapedReal = `'${real.replaceAll("'", "'\\''")}'`
  git("push", `--receive-pack=${escapedReal} -c core.hooksPath=/dev/null receive-pack`, bare, "HEAD:main")
  expect(git("--git-dir", bare, "rev-parse", "refs/heads/main")).toBe(git("rev-parse", "HEAD"))
  expect(readFileSync(log)).toEqual(firstLog)
})

test("receiver logs escape ref names, retain symbolic values and redact unstructured identities", () => {
  const directory = temporary(), hooks = join(directory, "hooks"), installed = join(hooks, "reference-transaction")
  mkdirSync(hooks); copyFileSync(hook, installed); chmodSync(installed, 0o700)
  const parent = 'quoted"\\\n\té🪶', ref = 'refs/heads/quoted"é🪶'
  const result = Bun.spawnSync(["bash", installed, "prepared"], { env: { GIT_ALLOW_PROTOCOL: "file", GIT_TRACE2_PARENT_SID: parent },
    stdin: Buffer.from(`${"0".repeat(40)} ${"a".repeat(40)} ${ref}\nref:refs/heads/main ref:refs/heads/next HEAD\n`) })
  expect(result.exitCode).toBe(0)
  const bytes = readFileSync(join(directory, "receiver.jsonl"))
  expect([...bytes].every(byte => byte < 128)).toBe(true)
  const entry = JSON.parse(bytes.toString())
  expect(entry.parent_sid).toBe("<redacted>")
  expect(entry.updates[0].ref).toBe(ref)
  expect(entry.updates[1]).toEqual({ old: "ref:refs/heads/main", new: "ref:refs/heads/next", ref: "HEAD" })
  rmSync(join(directory, "receiver.jsonl")); mkdirSync(join(directory, "receiver.jsonl"))
  for (const [state, exit] of [["prepared", 1], ["committed", 0], ["aborted", 0]] as const) {
    const failed = Bun.spawnSync(["bash", installed, state], { env: { GIT_ALLOW_PROTOCOL: "file" }, stdin: Buffer.from("") })
    expect(failed.exitCode).toBe(exit)
    expect(failed.stderr.toString()).toBe(`CORVUS_SMOKE_RECEIVER_WRITE_FAILED ${state}\n`)
  }
})
