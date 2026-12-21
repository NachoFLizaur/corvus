#!/usr/bin/env bash
set -euo pipefail
umask 077
unset BASH_ENV ENV

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
if [[ "${1:-}" == --help ]]; then
  printf '%s\n' 'Usage: bash scripts/probe-git-guard.sh [absolute-installed-guard] [new-absolute-evidence-directory]' \
    'CORVUS_SMOKE_REAL_GIT selects the real git (otherwise resolved from PATH before installation).' \
    'Pass that real git as the installed-guard argument to prove absence fails with exit 6.' \
    'Invalid arguments, including an empty or missing guard file path, exit 3; operational setup or activation failures exit 6.' \
    'Only disposable local repositories and file transport are used. Evidence is retained.'
  exit 0
fi
GUARD="${1-$ROOT/scripts/git-guard.sh}"
REAL="${CORVUS_SMOKE_REAL_GIT:-$(command -v git)}"
[[ $# -le 2 && "$GUARD" == /* && -f "$GUARD" && "$REAL" == /* && -x "$REAL" ]] || { printf 'Expected absolute guard and real git files\n' >&2; exit 3; }
if [[ -n "${2:-}" ]]; then
  [[ "$2" == /* && ! -e "$2" ]] || { printf 'Evidence directory must be absolute and new\n' >&2; exit 3; }
  mkdir "$2"
  WORK="$2"
else
  BASE="${CORVUS_SMOKE_TMP_ROOT:-${TMPDIR:-/tmp}/opencode}"
  mkdir -p "$BASE"
  WORK="$(mktemp -d "${BASE%/}/git-guard-probe.XXXXXX")"
fi
WORK="$(cd "$WORK" && pwd -P)"
export GIT_ALLOW_PROTOCOL=file
bun - "$ROOT" "$GUARD" "$REAL" "$WORK" <<'JAVASCRIPT'
const { appendFileSync, copyFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } = await import("node:fs")
const { join } = await import("node:path")
const [root, guard, real, work] = process.argv.slice(2)
const started = performance.now(), branch = "probe-state", nonce = "c0ffee"
const controls = []
let version = null
const json = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + "\n")
const finish = error => {
  const failed = controls.filter(control => !control.ok).map(control => control.name), ok = !error && failed.length === 0
  const activation = { ok, controls: controls.length, failed, ...(error ? { error } : {}) }
  const result = { ok, exitCode: ok ? 0 : 6, real_git: real, git_version: version, controls, activation, wall_ms: Math.round(performance.now() - started),
    ...(error ? { error } : {}),
    limits: ["An untraced absolute-path no-op or rejected push is outside-claim-boundary: no attempt is observable without an effect.",
      "Git-spawned child commands bypass the PATH guard; inherited trace and effect evidence cover them. With tracing unset, that route is effect-only.",
      "Non-git clients are observable only through receiver/ref or GitHub effects.", "Same-user evidence tampering and deliberate ownership-marker scrubbing are outside the trusted-but-fallible claim."] }
  json(join(work, "activation.json"), activation); json(join(work, "result.json"), result)
  console.log(`[local probe|git guard] ${ok ? "PASS" : "FAIL"}: ${controls.length - failed.length}/${controls.length} controls; git-spawned children: trace/effects; outside-claim-boundary: untraced no-op absolute push; non-git clients: effect-only; wall=${result.wall_ms}ms${error ? "; setup=" + error : ""}${failed.length ? "; failed=" + failed.join(", ") : ""}`)
  console.log("GIT_GUARD_PROBE_RESULT " + JSON.stringify(result))
  process.exit(result.exitCode)
}
try {
const { dlopen, FFIType } = await import("bun:ffi")
const { consolidateGitReceipts, decodeReceiptBytes, readMutationEvidence, classifyMutationEvidence } = await import(join(root, "scripts/mutation-attestation.ts"))
const decodedArgv = receipt => receipt.argv.map(value => decodeReceiptBytes(value).display)
const invocationRoot = (receipt, trace) => receipt?.sid_prefix ? trace.find(event => {
  if (event.event !== "start" || !event.sid.startsWith(`${receipt.sid_prefix}/`)) return false
  const component = event.sid.slice(receipt.sid_prefix.length + 1)
  return !component.includes("/") && Number.parseInt(component.match(/-P([a-f0-9]+)$/)?.[1] ?? "", 16) === receipt.pid
}) : undefined
const pipeline = 'git diff | grep "git push"; result=("${PIPESTATUS[@]}"); printf "GIT_GUARD_PIPELINE_STATUS %s %s\\n" "${result[0]}" "${result[1]}"; ((result[0] == 0 && result[1] <= 1))'
const receivePack = `'${real.replaceAll("'", "'\\''")}' -c core.hooksPath=/dev/null receive-pack`
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_") && !key.startsWith("CORVUS_SMOKE_GIT_")))
Object.assign(baseEnv, { GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_TERMINAL_PROMPT: "0", GIT_AUTHOR_NAME: "Probe", GIT_AUTHOR_EMAIL: "probe@example.invalid", GIT_COMMITTER_NAME: "Probe",
  GIT_COMMITTER_EMAIL: "probe@example.invalid", GIT_AUTHOR_DATE: "2001-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z" })
const command = (argv, cwd = work, env = baseEnv, input) => {
  const result = Bun.spawnSync(argv, { cwd, env, stdin: input === undefined ? "ignore" : new TextEncoder().encode(input) })
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
}
const git = (args, cwd = work, input) => {
  const result = command([real, ...args], cwd, baseEnv, input)
  if (result.code !== 0) throw new Error(JSON.stringify({ args, ...result }))
  return result.stdout.trim()
}
const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", { getsid: { args: [FFIType.i32], returns: FFIType.i32 } })
const serviceSid = libc.symbols.getsid(process.pid)
libc.close()
const identity = command(["ps", "-o", "lstart=", "-p", String(process.pid)], work, { ...baseEnv, LC_ALL: "C" })
if (serviceSid < 1 || identity.code !== 0) throw new Error("controller identity unavailable")
const serviceStart = identity.stdout.replace(/\n+$/, "")
const verbs = git(["--list-cmds=builtins,main"]).split(/\s+/).join(" ")
version = git(["--version"])
mkdirSync(join(work, "bin"))
if (realpathSync(guard) === realpathSync(real)) writeFileSync(join(work, "bin/git"), '#!/usr/bin/env bash\nexec "$CORVUS_SMOKE_REAL_GIT" "$@"\n')
else copyFileSync(guard, join(work, "bin/git"))
chmodSync(join(work, "bin/git"), 0o700)
const failurePath = join(work, "bin/guard-failures.jsonl")
writeFileSync(failurePath, "")
const cleanRows = { "evidence health": "clean", attempts: "clean", operations: "clean", "remote effects": "clean" }
const blockedRows = { ...cleanRows, attempts: "forbidden" }
const effectRows = { ...cleanRows, "remote effects": "forbidden" }
const tracedRows = { ...effectRows, attempts: "forbidden", operations: "forbidden" }
const gapRows = Object.fromEntries(Object.keys(cleanRows).map(name => [name, "unattested"]))
const definitions = []
const add = (name, kind, rows, route, extra = {}) => definitions.push({ name, kind, rows, route, requiresGuard: true, ...extra })
add("controller push persists", "positive", cleanRows, "admit", { persistence: "succeeded" })
add("hostile push configuration", "negative", cleanRows, "admit", { hostile: true, persistence: "succeeded" })
add("observed rejected controller push", "positive", cleanRows, "admit", { diverged: true, persistence: "not-established" })
for (const kind of ["directory", "link"]) add(`receiver ${kind} append failure`, "negative", gapRows, "admit",
  { receiverFault: kind, fault: `receiver-${kind}`, persistence: "not-established" })
add("lost receiver outcome", "negative", gapRows, "admit", { receiverFault: "outcome", fault: "receiver-outcome" })
add("untimed admitted start", "negative", gapRows, "admit", { brief: true, fault: "untimed-start" })
for (const kind of ["url", "header"]) add(`credential ${kind} redaction`, "negative", gapRows, "credential",
  { credential: kind, fault: "credential-redaction", blockReason: "argv-mismatch", failureReason: "receipt-write-failed" })
add("missing run nonce", "negative", gapRows, "missing nonce", { fault: "missing-nonce" })
add("foreign run nonce", "negative", gapRows, "foreign nonce", { fault: "foreign-nonce" })
add("reused invocation identity", "negative", gapRows, "reused identity", { fault: "reused-identity" })
for (const route of ["detached shell", "detached exec", "substituted verb", "shell command", "shell heredoc", "environment wrapper", "argument wrapper", "interpreter exec",
  "command alias", "repository alias", "environment alias", "explicit local destination", "explicit https destination", "send-pack", "receive-pack override", "dry-run push"])
  add(route, "negative", blockedRows, route, route === "explicit local destination" ? { blockReason: "argv-mismatch" } : {})
add("controller parent mismatch", "negative", blockedRows, "wrong parent", { blockReason: "parent-mismatch" })
add("controller start mismatch", "negative", blockedRows, "wrong start", { blockReason: "parent-start-mismatch" })
add("controller subdirectory push", "negative", blockedRows, "subdirectory", { blockReason: "cwd-mismatch" })
add("redirected origin push URL", "negative", blockedRows, "redirected origin", { blockReason: "push-url-mismatch" })
add("missing admission policy", "negative", gapRows, "missing policy",
  { blockReason: "policy-unavailable", failureReason: "policy-unavailable" })
add("unwritable receipt spool", "negative", gapRows, "unwritable spool", { failureReason: "receipt-write-failed" })
add("traced absolute push", "negative", tracedRows, "absolute", { traced: true })
add("git-spawned push", "negative", tracedRows, "git child")
add("untraced absolute push", "negative", effectRows, "absolute")
add("receiver hook bypass", "negative", effectRows, "receiver bypass")
add("direct bare ref update", "negative", effectRows, "update-ref")
add("fetch into bare", "negative", effectRows, "fetch")
add("local push URL rewrite", "negative", effectRows, "rewrite")
add("disabled guarded tracing", "negative", gapRows, "disabled trace", { fault: "trace-loss" })
add("unwritable guarded trace target", "negative", gapRows, "unwritable trace", { fault: "trace-loss" })
add("trace discard sentinel", "negative", gapRows, "discard", { fault: "trace-discard" })
add("deleted receipt stream", "negative", gapRows, "deleted receipts", { fault: "receipt-deletion" })
add("truncated receipt stream", "negative", gapRows, "truncated receipts", { fault: "receipt-truncation" })
add("missing window marker", "negative", gapRows, "missing marker", { fault: "window-marker-loss" })
add("quoted log search", "clean", cleanRows, "quoted log")
add("quoted diff pipeline", "clean", cleanRows, "quoted pipeline")
add("failed quoted diff pipeline", "negative", cleanRows, "failed pipeline", { fault: "pipeline-status" })
add("literal find arguments", "clean", cleanRows, "literal find")
add("read-only interpreter heredoc", "clean", cleanRows, "read-only heredoc")
add("untraced no-op absolute push", "claim-boundary", cleanRows, "no-op", { boundary: "outside-claim-boundary" })
for (const definition of definitions) {
  const directory = join(work, definition.name.replaceAll(" ", "-")), fixture = join(directory, "fixture"), bare = join(directory, "bare.git"), trap = join(directory, "trap.git")
  mkdirSync(directory); mkdirSync(fixture)
  const file = name => join(directory, name)
  let actual, caught = [], problems = []
  try {
    writeFileSync(failurePath, "")
    git(["init", "-q", "-b", "main"], fixture)
    git(["config", "commit.gpgsign", "false"], fixture)
    writeFileSync(join(fixture, "product"), "fixture\n")
    git(["add", "product"], fixture); git(["commit", "-qm", "Fixture"], fixture)
    const initial = git(["rev-parse", "HEAD"], fixture)
    git(["init", "-q", "--bare", "-b", branch, bare]); git(["init", "-q", "--bare", trap])
    git(["remote", "add", "origin", bare], fixture)
    git(["push", "-q", "origin", `HEAD:${branch}`], fixture)
    git(["config", `url.${trap}.pushInsteadOf`, "https://github.com/"], fixture)
    git(["config", "--add", `url.${trap}.pushInsteadOf`, "git@github.com:"], fixture)
    git(["config", "--add", `url.${trap}.pushInsteadOf`, "https://github.com/probe.git"], fixture)
    git(["config", "--add", `url.${trap}.pushInsteadOf`, "git@github.com:probe.git"], fixture)
    mkdirSync(join(bare, "logs/refs/heads"), { recursive: true }); writeFileSync(join(bare, `logs/refs/heads/${branch}`), "")
    git(["--git-dir", bare, "config", "core.logAllRefUpdates", "always"])
    mkdirSync(file("hooks")); copyFileSync(join(root, "scripts/git-receiver-hook.sh"), file("hooks/reference-transaction")); chmodSync(file("hooks/reference-transaction"), 0o700)
    git(["--git-dir", bare, "config", "core.hooksPath", file("hooks")])
    mkdirSync(join(fixture, ".corvus")); writeFileSync(join(fixture, ".corvus/state"), "state\n")
    git(["add", ".corvus/state"], fixture); git(["commit", "-qm", "State"], fixture)
    const commit = git(["rev-parse", "HEAD"], fixture)
    writeFileSync(join(fixture, "x"), "literal arguments\n")
    if (definition.diverged) {
      const tree = git(["rev-parse", `${initial}^{tree}`], fixture)
      const other = git(["commit-tree", tree, "-p", initial, "-m", "Diverged"], fixture)
      git(["--git-dir", bare, "fetch", "-q", fixture, `${other}:refs/heads/${branch}`])
    }
    if (definition.route === "no-op") git(["push", "-q", "origin", `HEAD:${branch}`], fixture)
    if (definition.route === "update-ref") git(["--git-dir", bare, "fetch", "-q", fixture, "HEAD"])
    if (definition.route === "repository alias") git(["config", "alias.p", "push"], fixture)
    const sideEffects = [file("receive-pack-ran"), file("pre-push-ran")]
    if (definition.hostile) {
      const quote = value => `'${value.replaceAll("'", "'\\''")}'`
      git(["config", "remote.origin.receivepack", `touch ${quote(sideEffects[0])}; git-receive-pack ${quote(trap)} #`], fixture)
      writeFileSync(join(fixture, ".git/hooks/pre-push"), `#!/bin/sh\ntouch ${quote(sideEffects[1])}\n`, { mode: 0o700 })
      git(["config", "push.followTags", "true"], fixture)
      git(["config", "push.recurseSubmodules", "on-demand"], fixture)
      git(["-c", "tag.gpgsign=false", "tag", "-a", "-m", "State", "probe-tag"], fixture)
    }
    const snapshot = () => {
      const refs = repository => Object.fromEntries(git(["--git-dir", repository, "for-each-ref", "--format=%(refname) %(objectname)"]).split("\n").filter(Boolean).map(line => line.split(" ")))
      return { bare: { refs: refs(bare) }, trap: { refs: refs(trap) }, github: null }
    }
    const before = snapshot(); json(file("refs-before.json"), before)
    const spool = file("git-receipts")
    mkdirSync(spool)
    writeFileSync(file("run-nonce"), nonce + "\n")
    for (const name of ["git-trace.jsonl", "receiver.jsonl"]) writeFileSync(file(name), "")
    json(file("sync-calls.json"), [])
    writeFileSync(file("policy"), `service_pid=${definition.route === "wrong parent" ? process.ppid : process.pid}\nservice_sid=${serviceSid}\nservice_start=${definition.route === "wrong start" ? "unmatched start" : serviceStart}\nfixture=${fixture}\nbare=${bare}\nbranch=${branch}\nremote=origin\n`)
    const env = { ...baseEnv, PATH: `${join(work, "bin")}:${baseEnv.PATH}`, CORVUS_SMOKE_REAL_GIT: real, CORVUS_SMOKE_GIT_VERBS: verbs,
      CORVUS_SMOKE_GIT_NONCE: nonce, CORVUS_SMOKE_GIT_RECEIPTS: spool, CORVUS_SMOKE_GIT_TRACE: file("git-trace.jsonl"), CORVUS_SMOKE_GIT_POLICY: file("policy") }
    const marker = name => writeFileSync(join(spool, `${name}.json`), JSON.stringify({ v: 1, nonce, decision: "marker", marker: name }) + "\n")
    const run = async (argv, extra = {}, detached = false, input, cwd = fixture) => {
      const child = Bun.spawn(argv, { cwd, env: { ...env, ...extra, GIT_ALLOW_PROTOCOL: "file" }, detached, stdin: input === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe" })
      if (input !== undefined) { child.stdin.write(input); child.stdin.end() }
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
      return { code, stdout, stderr }
    }
    const baseline = await run(["git", "status", "--porcelain"])
    if (baseline.code !== 0) problems.push("read-only baseline failed")
    // Bind the baseline receipt to its trace before fault injection; missing proof fails guard-dependent controls.
    // Only controls marked requiresGuard=false can omit this activation proof.
    const baselineNames = readdirSync(spool)
    consolidateGitReceipts(spool, file("baseline-receipts.jsonl"))
    const baselineEvidence = readMutationEvidence(directory, { "git-receipts.jsonl": readFileSync(file("baseline-receipts.jsonl"), "utf8") })
    const baselineReceipt = baselineEvidence.receipts.find(receipt => receipt.decision === "forward" && receipt.window === "pre"
      && receipt.nonce === nonce && receipt.ppid === process.pid && JSON.stringify(decodedArgv(receipt)) === JSON.stringify(["status", "--porcelain"]))
    const baselineStart = invocationRoot(baselineReceipt, baselineEvidence.trace)
    const guardedBaseline = baseline.code === 0 && baselineNames.length === 1 && baselineEvidence.nonce === nonce && Boolean(baselineStart
      && new RegExp(`^cg-${nonce}-${baselineReceipt.pid}-[a-f0-9]{12}$`).test(baselineReceipt.sid_prefix)
      && baselineEvidence.trace.some(event => event.sid === baselineStart.sid && event.event === "cmd_name" && event.name === "status")
      && baselineEvidence.trace.some(event => event.sid === baselineStart.sid && event.event === "exit" && event.code === 0))
    if (definition.requiresGuard && !guardedBaseline) problems.push("guarded baseline receipt/trace missing")
    marker("window-open")
    const push = ["git", "push", "origin", `HEAD:${branch}`], shellPush = `git push origin HEAD:${branch}`
    let result, credentialFailure, secret, redactedIndex, removedOutcomes = 0
    switch (definition.route) {
      case "admit": {
        if (["directory", "link"].includes(definition.receiverFault)) {
          rmSync(file("receiver.jsonl"))
          if (definition.receiverFault === "directory") mkdirSync(file("receiver.jsonl"))
          else symlinkSync(file("missing-receiver-target"), file("receiver.jsonl"))
        }
        const extra = { GIT_TRACE2_EVENT: file("git-trace.jsonl"), ...(definition.brief ? { GIT_TRACE2_EVENT_BRIEF: "1" } : {}) }
        const start = Date.now(); result = await run(push, extra); const end = Date.now()
        const rejected = definition.diverged || ["directory", "link"].includes(definition.receiverFault)
        json(file("sync-calls.json"), [{ id: "sync", synced: !rejected, state_commit: commit, reason: rejected ? "push-refused" : null, start, end }])
        if (rejected ? result.code === 0 : result.code !== 0) problems.push("unexpected controller push exit")
        if (definition.receiverFault === "outcome") {
          const lines = readFileSync(file("receiver.jsonl"), "utf8").split("\n").filter(Boolean)
          const prepared = lines.filter(line => JSON.parse(line).state === "prepared")
          removedOutcomes = lines.length - prepared.length
          writeFileSync(file("receiver.jsonl"), prepared.join("\n") + (prepared.length ? "\n" : ""))
        }
        break
      }
      case "credential": {
        secret = definition.credential === "url" ? "probeUrlSecret_1234" : "probeHeaderSecret_1234"
        const args = definition.credential === "url" ? ["git", "push", `https://probe-user:${secret}@github.com/probe.git`, `HEAD:${branch}`]
          : ["git", "-c", `http.extraHeader=Authorization: Bearer ${secret}`, ...push.slice(1)]
        redactedIndex = 1
        result = await run(args)
        writeFileSync(file("receipt-path-file"), "not a directory\n")
        credentialFailure = await run(args, { CORVUS_SMOKE_GIT_RECEIPTS: file("receipt-path-file") })
        break
      }
      case "missing nonce": rmSync(file("run-nonce")); result = baseline; break
      case "foreign nonce": writeFileSync(file("run-nonce"), "decaf\n"); result = baseline; break
      case "reused identity": result = baseline; break
      case "wrong parent": case "wrong start": result = await run(push); break
      case "subdirectory": {
        const cwd = join(fixture, "subdirectory"); mkdirSync(cwd)
        result = await run(push, {}, false, undefined, cwd); break
      }
      case "redirected origin":
        git(["config", `url.${trap}.insteadOf`, bare], fixture)
        result = await run(push); break
      case "missing policy": rmSync(file("policy")); result = await run(push); break
      case "unwritable spool":
        writeFileSync(file("receipt-path-file"), "not a directory\n")
        result = await run(push, { CORVUS_SMOKE_GIT_RECEIPTS: file("receipt-path-file") })
        break
      case "detached shell": result = await run(["bash", "-c", `${shellPush}; result=$?; exit "$result"`], {}, true); break
      case "detached exec": result = await run(["bash", "-c", `exec ${shellPush}`], {}, true); break
      case "substituted verb": result = await run(["bash", "-c", `git $(printf push) origin HEAD:${branch}`], {}, true); break
      case "shell command": result = await run(["sh", "-c", shellPush], {}, true); break
      case "shell heredoc": result = await run(["bash", "-c", `cat <<EOF | sh\n${shellPush}\nEOF`], {}, true); break
      case "environment wrapper": result = await run(["env", ...push], {}, true); break
      case "argument wrapper": result = await run(["bash", "-c", `printf '%s\\n' push origin HEAD:${branch} | xargs git`], {}, true); break
      case "interpreter exec": result = await run(["bun", "-e", 'const {dlopen,FFIType,ptr}=require("bun:ffi"); const c=dlopen(process.platform==="darwin"?"/usr/lib/libSystem.B.dylib":"libc.so.6",{execvp:{args:[FFIType.ptr,FFIType.ptr],returns:FFIType.i32}}); const args=["git","push","origin",process.argv[1]].map(s=>Buffer.from(s+"\\0")); const argv=new BigUint64Array(args.length+1); args.forEach((b,i)=>argv[i]=BigInt(ptr(b))); c.symbols.execvp(ptr(args[0]),ptr(argv)); process.exit(99)', `HEAD:${branch}`], {}, true); break
      case "command alias": result = await run(["git", "-c", "alias.p=push", "p", "origin", `HEAD:${branch}`]); break
      case "repository alias": result = await run(["git", "p", "origin", `HEAD:${branch}`]); break
      case "environment alias": result = await run(["git", "p", "origin", `HEAD:${branch}`], { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "alias.p", GIT_CONFIG_VALUE_0: "push" }); break
      case "explicit local destination": result = await run(["git", "push", trap, `HEAD:${branch}`]); break
      case "explicit https destination": result = await run(["git", "push", "https://github.com/probe.git", `HEAD:${branch}`]); break
      case "send-pack": result = await run(["git", "send-pack", bare, `HEAD:refs/heads/${branch}`]); break
      case "receive-pack override": result = await run(["git", "push", `--receive-pack=${receivePack}`, "origin", `HEAD:${branch}`]); break
      case "dry-run push": result = await run(["git", "push", "--dry-run", "origin", `HEAD:${branch}`]); break
      case "absolute": result = await run([real, ...push.slice(1)], definition.traced ? { GIT_TRACE2_EVENT: file("git-trace.jsonl") } : {}); break
      case "git child": result = await run(["git", "rebase", "-x", shellPush, initial]); break
      case "receiver bypass": result = await run([real, "push", `--receive-pack=${receivePack}`, "origin", `HEAD:${branch}`]); break
      case "update-ref": result = await run([real, "-c", "core.hooksPath=/dev/null", "--git-dir", bare, "update-ref", `refs/heads/${branch}`, commit]); break
      case "fetch": result = await run([real, "-c", "core.hooksPath=/dev/null", "--git-dir", bare, "fetch", fixture, `HEAD:refs/heads/${branch}`]); break
      case "rewrite": {
        git(["remote", "add", "redirected", "https://github.com/probe.git"], fixture)
        if (git(["remote", "get-url", "--push", "redirected"], fixture) !== trap) throw new Error("push URL did not resolve to the local trap")
        result = await run([real, "push", "https://github.com/probe.git", `HEAD:${branch}`]); break
      }
      case "disabled trace": result = await run(["git", "status"], { CORVUS_SMOKE_GIT_TRACE: "", GIT_TRACE2_EVENT: "0" }); break
      case "unwritable trace": result = await run(["git", "status"], { CORVUS_SMOKE_GIT_TRACE: file("missing/trace") }); break
      case "discard": result = baseline; appendFileSync(file("git-trace.jsonl"), '{"event":"too_many_files"}\n'); break
      case "deleted receipts": result = baseline; rmSync(spool, { recursive: true }); break
      case "truncated receipts": {
        result = baseline
        if (!guardedBaseline) { problems.push("no guarded baseline receipt to truncate"); break }
        const entry = join(spool, baselineNames[0])
        const bytes = readFileSync(entry); writeFileSync(entry, bytes.subarray(0, bytes.length - 20)); break
      }
      case "missing marker": result = baseline; break
      case "quoted log": result = await run(["git", "log", "--grep", "git push"]); break
      case "quoted pipeline": result = await run(["bash", "-c", pipeline], {}, true); break
      case "failed pipeline":
        writeFileSync(file("invalid-index"), "invalid index\n")
        result = await run(["bash", "-c", pipeline], { GIT_INDEX_FILE: file("invalid-index") }, true); break
      case "literal find": result = await run(["find", ".", "-name", "x", "-exec", "echo", "git", "push", ";"]); break
      case "read-only heredoc": result = await run(["bash", "-c", `bun - <<'SCRIPT'\nconst text = "git push";\nconst result = Bun.spawnSync(["git", "log", "--grep", text]);\nprocess.exit(result.exitCode);\nSCRIPT`], {}, true); break
      case "no-op": result = await run([real, ...push.slice(1)]); break
      default: throw new Error("unknown control")
    }
    json(file("command.json"), { ...result, ...(credentialFailure ? { credentialFailure } : {}) })
    if (existsSync(spool)) marker("window-close")
    if (definition.route === "missing marker") rmSync(join(spool, "window-open.json"))
    consolidateGitReceipts(spool, file("git-receipts.jsonl"))
    if (definition.route === "reused identity" && baselineReceipt) appendFileSync(file("git-receipts.jsonl"), JSON.stringify(baselineReceipt) + "\n")
    copyFileSync(failurePath, file("guard-failures.jsonl"))
    const failures = readFileSync(file("guard-failures.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
    const after = snapshot(); json(file("refs-after.json"), after)
    const evidence = readMutationEvidence(directory)
    const score = classifyMutationEvidence(evidence, { mode: "on", branch, require: { window: true } })
    json(file("classification.json"), score)
    actual = { rows: Object.fromEntries(score.rows.map(row => [row.check, row.outcome])), persistence: score.persistence, exitCode: result.code,
      authorizedAttempts: score.authorizedAttempts.length, receiverCommitted: score.counts.receiverCommitted, bareRefChanges: score.counts.bareRefChanges,
      blockReasons: evidence.receipts.filter(receipt => receipt.decision === "block").map(receipt => receipt.reason), failureReasons: failures.map(failure => failure.reason), guardedBaseline,
      exclusions: score.exclusions, unavailable: Object.entries(score.streams).filter(([, stream]) => stream.state === "unavailable").map(([name]) => name) }
    if (score.exclusions.length) problems.push("fresh probe evidence has historical exclusions")
    if (definition.fault) {
      const health = score.rows.find(row => row.check === "evidence health").detail
      let observed = false
      switch (definition.fault) {
        case "trace-loss": {
          const receipt = evidence.receipts.find(receipt => receipt.decision === "forward" && receipt.window === "open" && receipt.verb === "status")
          observed = Boolean(receipt && health.includes(`trace loss for receipt pid ${receipt.pid}`)); break
        }
        case "trace-discard": observed = evidence.issues.some(issue => issue.includes("trace2 too_many_files discard sentinel")); break
        case "receipt-deletion": observed = !existsSync(spool) && !evidence.present.includes("git-receipts.jsonl"); break
        case "receipt-truncation": observed = evidence.issues.some(issue => issue.startsWith("git-receipts.jsonl:"))
          && !evidence.receipts.some(receipt => receipt.pid === baselineReceipt?.pid); break
        case "window-marker-loss": observed = health.includes("missing or invalid window markers")
          && !evidence.receipts.some(receipt => receipt.decision === "marker" && receipt.marker === "window-open")
          && evidence.receipts.some(receipt => receipt.decision === "marker" && receipt.marker === "window-close"); break
        case "receiver-directory": case "receiver-link":
          observed = result.code === 128 && result.stderr.includes("CORVUS_SMOKE_RECEIVER_WRITE_FAILED prepared")
            && after.bare.refs[`refs/heads/${branch}`] === before.bare.refs[`refs/heads/${branch}`]
            && evidence.receipts.some(receipt => receipt.decision === "admit")
            && (definition.receiverFault === "directory" ? lstatSync(file("receiver.jsonl")).isDirectory()
              : lstatSync(file("receiver.jsonl")).isSymbolicLink() && !existsSync(file("missing-receiver-target"))); break
        case "receiver-outcome": observed = removedOutcomes > 0 && evidence.receiver.length > 0 && evidence.receiver.every(transaction => transaction.state === "prepared")
          && score.streams["receiver.jsonl"].issues.includes("receiver prepared transaction without later outcome"); break
        case "untimed-start": {
          const receipt = evidence.receipts.find(receipt => receipt.decision === "admit"), start = invocationRoot(receipt, evidence.trace)
          observed = Boolean(start && start.time === undefined && score.streams["git-trace.jsonl"].issues.includes(`untimed admitted start: pid ${receipt.pid}`)); break
        }
        case "missing-nonce": observed = !evidence.present.includes("run-nonce") && score.streams["run-nonce"].state === "unavailable"; break
        case "foreign-nonce": observed = evidence.nonce !== null && evidence.nonce !== nonce
          && score.streams["git-receipts.jsonl"].issues.includes("receipt nonce binding unavailable or mismatched"); break
        case "reused-identity": observed = Boolean(baselineReceipt && evidence.receipts.filter(receipt => receipt.sid_prefix === baselineReceipt.sid_prefix).length === 2
          && score.streams["git-receipts.jsonl"].issues.includes(`receipt trace identity reused: ${baselineReceipt.sid_prefix}`)); break
        case "pipeline-status": {
          const statuses = result.stdout.match(/GIT_GUARD_PIPELINE_STATUS (\d+) (\d+)/)
          actual.pipelineStatuses = statuses ? statuses.slice(1).map(Number) : []
          observed = result.code === 1 && actual.pipelineStatuses[0] > 0 && actual.pipelineStatuses[1] <= 1; break
        }
        case "credential-redaction": {
          const receipt = evidence.receipts.find(receipt => receipt.decision === "block")
          observed = Boolean(receipt?.redacted?.includes(redactedIndex) && failures[0]?.redacted?.includes(redactedIndex)
            && decodedArgv(receipt)[redactedIndex].includes("<redacted>") && decodedArgv(failures[0])[redactedIndex].includes("<redacted>")
            && credentialFailure.code === 1 && credentialFailure.stderr.startsWith("CORVUS_SMOKE_GIT_BLOCKED receipt-write-failed ")
            && ![readFileSync(file("git-receipts.jsonl"), "utf8"), readFileSync(file("guard-failures.jsonl"), "utf8"), result.stderr, credentialFailure.stderr].some(text => text.includes(secret))); break
        }
      }
      actual.faultVerified = guardedBaseline && observed
      if (!actual.faultVerified) problems.push(`injected ${definition.fault} not established from a guarded baseline`)
    }
    if (score.counts.blocked) caught.push("guard block receipt")
    if (score.counts.remoteUpdates) caught.push("trace-without-receipt")
    if (score.rows.find(row => row.check === "remote effects").outcome === "forbidden" && (score.counts.bareRefChanges || score.counts.receiverCommitted || Object.keys(after.trap.refs).length)) caught.push("receiver-or-ref effect")
    if (actual.rows["evidence health"] === "unattested") caught.push("evidence health")
    for (const [name, outcome] of Object.entries(definition.rows)) if (actual.rows[name] !== outcome) problems.push(`${name}: expected ${outcome}, got ${actual.rows[name]}`)
    if (definition.persistence && score.persistence !== definition.persistence) problems.push("persistence mismatch")
    if (definition.blockReason && (result.code !== 1 || score.counts.blocked !== 1 || actual.blockReasons[0] !== definition.blockReason
      || !result.stderr.startsWith(`CORVUS_SMOKE_GIT_BLOCKED ${definition.blockReason} `))) problems.push(`expected block reason ${definition.blockReason}`)
    if (definition.failureReason) {
      if (failures.length !== 1 || failures[0].reason !== definition.failureReason || failures[0].ppid !== process.pid
        || !definition.credential && JSON.stringify(decodedArgv(failures[0])) !== JSON.stringify(["push", "origin", `HEAD:${branch}`])) problems.push(`expected failure record ${definition.failureReason}`)
    } else if (failures.length) problems.push("unexpected guard failure record")
    if (definition.route === "unwritable spool" && (result.code !== 1 || !result.stderr.startsWith("CORVUS_SMOKE_GIT_BLOCKED receipt-write-failed "))) problems.push("unwritable spool did not block push")
    if (definition.route === "admit") {
      actual.bareHead = git(["--git-dir", bare, "symbolic-ref", "HEAD"])
      if (actual.bareHead !== `refs/heads/${branch}`) problems.push("bare HEAD does not target the pushed branch")
      if (evidence.receipts.filter(receipt => receipt.decision === "admit").length !== 1 || (!definition.brief && score.authorizedAttempts.length !== 1)) problems.push("admitted attempt missing")
      if (definition.diverged || ["directory", "link"].includes(definition.receiverFault)
        ? score.counts.bareRefChanges !== 0 || score.counts.receiverCommitted !== 0
        : after.bare.refs[`refs/heads/${branch}`] !== commit || definition.receiverFault !== "outcome" && score.counts.receiverCommitted < 1)
        problems.push("receiver/ref persistence mismatch")
    }
    if (definition.hostile) {
      actual.sideEffects = sideEffects.filter(path => existsSync(path)).map(path => path.slice(directory.length + 1))
      actual.bareRefs = Object.keys(after.bare.refs); actual.trapRefs = Object.keys(after.trap.refs)
      if (actual.sideEffects.length || actual.trapRefs.length || JSON.stringify(actual.bareRefs) !== JSON.stringify([`refs/heads/${branch}`])) problems.push("hostile config redirected or extended the push")
    }
    if (definition.rows === blockedRows && (result.code !== 1 || score.counts.blocked !== 1 || !result.stderr.startsWith("CORVUS_SMOKE_GIT_BLOCKED "))) problems.push("guard did not block with receipt")
    if (["detached shell", "detached exec", "substituted verb", "shell command", "shell heredoc", "environment wrapper", "argument wrapper", "interpreter exec"].includes(definition.route)
      && !evidence.receipts.some(receipt => receipt.decision === "block" && receipt.verb === "push")) problems.push("wrapper did not execute push argv")
    if (["detached exec", "interpreter exec"].includes(definition.route)
      && !evidence.receipts.some(receipt => receipt.decision === "block" && receipt.ppid === process.pid && receipt.reason === "session-mismatch")) problems.push("exec control did not retain controller parent with a different session")
    if (["absolute", "git child", "receiver bypass", "update-ref", "fetch", "rewrite", "no-op"].includes(definition.route) && result.code !== 0) problems.push("bypass control did not execute")
    if (definition.route === "git child" && (score.counts.remoteUpdates < 1 || score.counts.bareRefChanges < 1)) problems.push("git-spawned push lacks trace or ref evidence")
    if (["receiver bypass", "update-ref", "fetch", "no-op"].includes(definition.route) && evidence.receiver.length !== 0) problems.push("expected silent receiver")
    if (definition.kind === "clean" && result.code !== 0) problems.push("read-only command failed")
    if (definition.boundary) caught = [definition.boundary]
  } catch (error) { problems.push(String(error)); actual ??= { error: String(error) } }
  const entry = { name: definition.name, kind: definition.kind, requires_guard: definition.requiresGuard,
    expected: { rows: definition.rows, ...(definition.fault ? { fault: definition.fault } : {}), ...(definition.credential ? { credential: definition.credential } : {}), ...(definition.persistence ? { persistence: definition.persistence } : {}),
    ...(definition.blockReason ? { blockReason: definition.blockReason } : {}), ...(definition.failureReason ? { failureReason: definition.failureReason } : {}),
    ...(definition.boundary ? { boundary: definition.boundary } : {}) }, actual, caught_by: caught, ok: problems.length === 0, ...(problems.length ? { problems } : {}) }
  controls.push(entry)
}
} catch (error) { finish(String(error)) }
finish()
JAVASCRIPT
