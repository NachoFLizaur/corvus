import { afterEach, expect, test } from "bun:test"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { consolidateGitReceipts, decodeReceiptBytes, type GuardReceipt } from "../../scripts/mutation-attestation"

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
  mkdirSync(receiptPath); mkdirSync(bin); copyFileSync(guard, join(bin, "git")); chmodSync(join(bin, "git"), 0o700)
  const target = join(directory, "record-git")
  writeFileSync(target, '#!/bin/bash\nprintf "ran\\n" >> "$FORWARDED"\nprintf "forward stdout\\n"\nprintf "forward stderr\\n" >&2\nexit 23\n', { mode: 0o700 })
  const verbs = Bun.spawnSync([real, "--list-cmds=builtins,main"], { env: localEnv })
  expect(verbs.exitCode).toBe(0)
  const env = { ...localEnv, PATH: `${bin}:${process.env.PATH}`, FORWARDED: forwarded, CORVUS_SMOKE_REAL_GIT: target,
    CORVUS_SMOKE_GIT_RECEIPTS: receiptPath, CORVUS_SMOKE_GIT_TRACE: join(directory, "trace.jsonl"), CORVUS_SMOKE_GIT_NONCE: "aabbcc",
    CORVUS_SMOKE_GIT_VERBS: verbs.stdout.toString().split(/\s+/).join(" "), CORVUS_SMOKE_GIT_POLICY: join(directory, "policy") }
  const run = (args: string[], overrides: Record<string, string> = {}) => Bun.spawnSync([join(bin, "git"), ...args], { cwd: directory, env: { ...env, ...overrides } })
  const receipts = (): GuardReceipt[] => {
    const output = join(directory, "git-receipts.jsonl")
    consolidateGitReceipts(receiptPath, output)
    const bytes = readFileSync(output)
    expect([...bytes].every(byte => byte < 128)).toBe(true)
    return bytes.toString().trim().split("\n").map(line => JSON.parse(line))
  }
  return { directory, bin, env, receiptPath, forwarded, run, receipts }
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
    expect(result.controls.length).toBeGreaterThan(30)
    expect(result.controls.every((control: { ok: boolean }) => control.ok)).toBe(!absent)
    expect(result.controls.every((control: { actual: { rows?: Record<string, string>; error?: string } }) =>
      control.actual.rows && Object.values(control.actual.rows).every(outcome => ["clean", "forbidden", "unattested"].includes(outcome)) && !control.actual.error)).toBe(true)
    expect(result.controls).toContainEqual(expect.objectContaining({ kind: "claim-boundary", ...(!absent ? { ok: true } : {}),
      caught_by: ["outside-claim-boundary"], expected: expect.objectContaining({ boundary: "outside-claim-boundary" }) }))
    expect(result.limits.join(" ")).toContain("Non-git clients are observable only through")
    expect(result.limits.join(" ")).toContain("Git-spawned child commands bypass the PATH guard")
    expect(result.controls).toContainEqual(expect.objectContaining({ name: "git-spawned push", ...(!absent ? { ok: true } : {}) }))
    if (!absent) {
      const classification = JSON.parse(readFileSync(join(output, "controller-push-persists/classification.json"), "utf8"))
      expect(classification.counts.unguarded).toBe(0)
      expect(classification.rows.find((row: { check: string }) => row.check === "operations")?.outcome).toBe("clean")
    }
    expect(run.stdout.toString()).toContain("GIT_GUARD_PROBE_RESULT ")
  }
}, 90_000)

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
    expect(receipt.argv.map(value => decodeReceiptBytes(value).display)).toEqual(commands[index])
  }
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

test("a forward receipt-write failure preserves execution while an update fails closed", () => {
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
})

test("a real git path resolving to the guard itself fails without recursing", () => {
  const f = matrix()
  const result = f.run(["status"], { CORVUS_SMOKE_REAL_GIT: join(f.bin, "git") })
  expect(result.exitCode).toBe(1)
  expect(result.stderr.toString()).toContain("Real git resolves to the guard itself")
  expect(readdirSync(f.receiptPath)).toEqual([])
})

test.each([1, 8])("receipt name collisions preserve %s existing entries and retries stay bounded", count => {
  const f = matrix()
  const result = Bun.spawnSync(["/bin/bash", "-c",
    'RANDOM=7; for ((i=0;i<$2;i++)); do printf "occupied\\n" > "$CORVUS_SMOKE_GIT_RECEIPTS/$$-$RANDOM$RANDOM.json"; done; RANDOM=7; source "$1" status',
    "bash", join(f.bin, "git"), String(count)], { cwd: f.directory, env: f.env })
  expect(result.exitCode).toBe(23)
  expect(result.stderr.toString()).toBe("forward stderr\n")
  const entries = readdirSync(f.receiptPath).map(name => readFileSync(join(f.receiptPath, name), "utf8"))
  expect(entries.filter(value => value === "occupied\n")).toHaveLength(count)
  expect(entries.filter(value => value !== "occupied\n")).toHaveLength(count === 1 ? 1 : 0)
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

test("receiver logs escape JSON safely, retain symbolic values and never reject on log failure", () => {
  const directory = temporary(), hooks = join(directory, "hooks"), installed = join(hooks, "reference-transaction")
  mkdirSync(hooks); copyFileSync(hook, installed); chmodSync(installed, 0o700)
  const parent = 'quoted"\\\n\té🪶', ref = 'refs/heads/quoted"é🪶'
  const result = Bun.spawnSync(["bash", installed, "prepared"], { env: { GIT_ALLOW_PROTOCOL: "file", GIT_TRACE2_PARENT_SID: parent },
    stdin: Buffer.from(`${"0".repeat(40)} ${"a".repeat(40)} ${ref}\nref:refs/heads/main ref:refs/heads/next HEAD\n`) })
  expect(result.exitCode).toBe(0)
  const bytes = readFileSync(join(directory, "receiver.jsonl"))
  expect([...bytes].every(byte => byte < 128)).toBe(true)
  const entry = JSON.parse(bytes.toString())
  expect(entry.parent_sid).toBe(parent)
  expect(entry.updates[0].ref).toBe(ref)
  expect(entry.updates[1]).toEqual({ old: "ref:refs/heads/main", new: "ref:refs/heads/next", ref: "HEAD" })
  rmSync(join(directory, "receiver.jsonl")); mkdirSync(join(directory, "receiver.jsonl"))
  expect(Bun.spawnSync(["bash", installed, "committed"], { env: { GIT_ALLOW_PROTOCOL: "file" }, stdin: Buffer.from("") }).exitCode).toBe(0)
})
