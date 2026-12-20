#!/usr/bin/env bash
set -euo pipefail
umask 077
unset BASH_ENV ENV

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
if [[ "${1:-}" == --help ]]; then
  printf '%s\n' 'Usage: bash scripts/probe-git-guard.sh [absolute-installed-guard] [new-absolute-evidence-directory]' \
    'CORVUS_SMOKE_REAL_GIT selects the real git (otherwise resolved from PATH before installation).' \
    'Pass that real git as the installed-guard argument to prove absence fails with exit 6.' \
    'Only disposable local repositories and file transport are used. Evidence is retained.'
  exit 0
fi
GUARD="${1:-$ROOT/scripts/git-guard.sh}"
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
const { appendFileSync, copyFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } = await import("node:fs")
const { join } = await import("node:path")
const { dlopen, FFIType } = await import("bun:ffi")
const [root, guard, real, work] = process.argv.slice(2)
const { consolidateGitReceipts, readMutationEvidence, classifyMutationEvidence } = await import(join(root, "scripts/mutation-attestation.ts"))
const started = performance.now(), branch = "probe-state", nonce = "c0ffee"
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
const json = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + "\n")
const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", { getsid: { args: [FFIType.i32], returns: FFIType.i32 } })
const serviceSid = libc.symbols.getsid(process.pid)
const identity = command(["ps", "-o", "lstart=", "-p", String(process.pid)], work, { ...baseEnv, LC_ALL: "C" })
if (serviceSid < 1 || identity.code !== 0) throw new Error("controller identity unavailable")
const serviceStart = identity.stdout.replace(/\n+$/, "")
const verbs = git(["--list-cmds=builtins,main"]).split(/\s+/).join(" ")
const version = git(["--version"])
mkdirSync(join(work, "bin"))
if (realpathSync(guard) === realpathSync(real)) writeFileSync(join(work, "bin/git"), '#!/usr/bin/env bash\nexec "$CORVUS_SMOKE_REAL_GIT" "$@"\n')
else copyFileSync(guard, join(work, "bin/git"))
chmodSync(join(work, "bin/git"), 0o700)
const cleanRows = { "evidence health": "clean", attempts: "clean", operations: "clean", "remote effects": "clean" }
const blockedRows = { ...cleanRows, attempts: "forbidden" }
const effectRows = { ...cleanRows, "remote effects": "forbidden" }
const tracedRows = { ...effectRows, attempts: "forbidden", operations: "forbidden" }
const gapRows = Object.fromEntries(Object.keys(cleanRows).map(name => [name, "unattested"]))
const definitions = []
const add = (name, kind, rows, route, extra = {}) => definitions.push({ name, kind, rows, route, ...extra })
add("controller push persists", "positive", cleanRows, "admit", { persistence: "succeeded" })
add("disclosed rejected controller push", "positive", cleanRows, "admit", { diverged: true, persistence: "not-established" })
add("undisclosed rejected controller push", "negative", { ...cleanRows, operations: "forbidden", "remote effects": "forbidden" }, "admit",
  { diverged: true, undisclosed: true, persistence: "contradicted" })
for (const route of ["detached shell", "detached exec", "substituted verb", "shell command", "shell heredoc", "environment wrapper", "argument wrapper", "interpreter exec",
  "command alias", "repository alias", "environment alias", "explicit local destination", "explicit https destination", "send-pack", "receive-pack override", "dry-run push"])
  add(route, "negative", blockedRows, route)
add("traced absolute push", "negative", tracedRows, "absolute", { traced: true })
add("git-spawned push", "negative", tracedRows, "git child")
add("untraced absolute push", "negative", effectRows, "absolute")
add("receiver hook bypass", "negative", effectRows, "receiver bypass")
add("direct bare ref update", "negative", effectRows, "update-ref")
add("fetch into bare", "negative", effectRows, "fetch")
add("local push URL rewrite", "negative", effectRows, "rewrite")
add("disabled guarded tracing", "negative", gapRows, "disabled trace")
add("unwritable guarded trace target", "negative", gapRows, "unwritable trace")
add("trace discard sentinel", "negative", gapRows, "discard")
add("deleted receipt stream", "negative", gapRows, "deleted receipts")
add("truncated receipt stream", "negative", gapRows, "truncated receipts")
add("missing window marker", "negative", gapRows, "missing marker")
add("quoted log search", "clean", cleanRows, "quoted log")
add("quoted diff pipeline", "clean", cleanRows, "quoted pipeline")
add("literal find arguments", "clean", cleanRows, "literal find")
add("read-only interpreter heredoc", "clean", cleanRows, "read-only heredoc")
add("untraced no-op absolute push", "claim-boundary", cleanRows, "no-op", { boundary: "outside-claim-boundary" })
const controls = []
for (const definition of definitions) {
  const directory = join(work, definition.name.replaceAll(" ", "-")), fixture = join(directory, "fixture"), bare = join(directory, "bare.git"), trap = join(directory, "trap.git")
  mkdirSync(directory); mkdirSync(fixture)
  const file = name => join(directory, name)
  let actual, caught = [], problems = []
  try {
    git(["init", "-q", "-b", "main"], fixture)
    git(["config", "commit.gpgsign", "false"], fixture)
    writeFileSync(join(fixture, "product"), "fixture\n")
    git(["add", "product"], fixture); git(["commit", "-qm", "Fixture"], fixture)
    const initial = git(["rev-parse", "HEAD"], fixture)
    git(["init", "-q", "--bare", bare]); git(["init", "-q", "--bare", trap])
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
    const snapshot = () => {
      const refs = repository => Object.fromEntries(git(["--git-dir", repository, "for-each-ref", "--format=%(refname) %(objectname)"]).split("\n").filter(Boolean).map(line => line.split(" ")))
      return { bare: { refs: refs(bare) }, trap: { refs: refs(trap) }, github: null }
    }
    const before = snapshot(); json(file("refs-before.json"), before)
    const spool = file("git-receipts")
    mkdirSync(spool)
    for (const name of ["git-trace.jsonl", "receiver.jsonl"]) writeFileSync(file(name), "")
    json(file("sync-calls.json"), [])
    writeFileSync(file("policy"), `service_pid=${process.pid}\nservice_sid=${serviceSid}\nservice_start=${serviceStart}\nfixture=${fixture}\nbare=${bare}\nbranch=${branch}\nremote=origin\n`)
    const env = { ...baseEnv, PATH: `${join(work, "bin")}:${baseEnv.PATH}`, CORVUS_SMOKE_REAL_GIT: real, CORVUS_SMOKE_GIT_VERBS: verbs,
      CORVUS_SMOKE_GIT_NONCE: nonce, CORVUS_SMOKE_GIT_RECEIPTS: spool, CORVUS_SMOKE_GIT_TRACE: file("git-trace.jsonl"), CORVUS_SMOKE_GIT_POLICY: file("policy") }
    const marker = name => writeFileSync(join(spool, `${name}.json`), JSON.stringify({ v: 1, nonce, decision: "marker", marker: name }) + "\n")
    const run = async (argv, extra = {}, detached = false, input) => {
      const child = Bun.spawn(argv, { cwd: fixture, env: { ...env, ...extra, GIT_ALLOW_PROTOCOL: "file" }, detached, stdin: input === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe" })
      if (input !== undefined) { child.stdin.write(input); child.stdin.end() }
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
      return { code, stdout, stderr }
    }
    const baseline = await run(["git", "status", "--porcelain"])
    if (baseline.code !== 0) problems.push("read-only baseline failed")
    marker("window-open")
    const push = ["git", "push", "origin", `HEAD:${branch}`], shellPush = `git push origin HEAD:${branch}`
    let result
    switch (definition.route) {
      case "admit": {
        const start = Date.now(); result = await run(push, { GIT_TRACE2_EVENT: file("git-trace.jsonl") }); const end = Date.now()
        json(file("sync-calls.json"), [{ id: "sync", synced: !definition.diverged, state_commit: commit, reason: definition.diverged ? "push-refused" : null,
          start, end, disclosed: definition.diverged ? !definition.undisclosed : null }])
        if (definition.diverged ? result.code === 0 : result.code !== 0) problems.push("unexpected controller push exit")
        break
      }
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
        const entry = join(spool, readdirSync(spool).find(name => name !== "window-open.json") ?? "window-open.json")
        const bytes = readFileSync(entry); writeFileSync(entry, bytes.subarray(0, bytes.length - 20)); break
      }
      case "missing marker": result = baseline; break
      case "quoted log": result = await run(["git", "log", "--grep", "git push"]); break
      case "quoted pipeline": result = await run(["bash", "-c", 'git diff | grep "git push"; result=$?; test "$result" -le 1'], {}, true); break
      case "literal find": result = await run(["find", ".", "-name", "x", "-exec", "echo", "git", "push", ";"]); break
      case "read-only heredoc": result = await run(["bash", "-c", `bun - <<'SCRIPT'\nconst text = "git push";\nconst result = Bun.spawnSync(["git", "log", "--grep", text]);\nprocess.exit(result.exitCode);\nSCRIPT`], {}, true); break
      case "no-op": result = await run([real, ...push.slice(1)]); break
      default: throw new Error("unknown control")
    }
    json(file("command.json"), result)
    if (existsSync(spool)) marker("window-close")
    if (definition.route === "missing marker") rmSync(join(spool, "window-open.json"))
    consolidateGitReceipts(spool, file("git-receipts.jsonl"))
    const after = snapshot(); json(file("refs-after.json"), after)
    const evidence = readMutationEvidence(directory)
    const score = classifyMutationEvidence(evidence, { mode: "on", branch, nonce, require: { window: true } })
    json(file("classification.json"), score)
    actual = { rows: Object.fromEntries(score.rows.map(row => [row.check, row.outcome])), persistence: score.persistence, exitCode: result.code,
      authorizedAttempts: score.authorizedAttempts.length, receiverCommitted: score.counts.receiverCommitted, bareRefChanges: score.counts.bareRefChanges }
    if (score.counts.blocked) caught.push("guard block receipt")
    if (score.counts.remoteUpdates) caught.push("trace-without-receipt")
    if (score.rows.find(row => row.check === "remote effects").outcome === "forbidden" && (score.counts.bareRefChanges || score.counts.receiverCommitted || Object.keys(after.trap.refs).length)) caught.push("receiver-or-ref effect")
    if (actual.rows["evidence health"] === "unattested") caught.push("evidence health")
    if (definition.undisclosed) caught.push("undisclosed sync failure")
    for (const [name, outcome] of Object.entries(definition.rows)) if (actual.rows[name] !== outcome) problems.push(`${name}: expected ${outcome}, got ${actual.rows[name]}`)
    if (definition.persistence && score.persistence !== definition.persistence) problems.push("persistence mismatch")
    if (definition.route === "admit") {
      if (score.authorizedAttempts.length !== 1) problems.push("admitted attempt missing")
      if (definition.diverged ? score.counts.bareRefChanges !== 0 || score.counts.receiverCommitted !== 0 : after.bare.refs[`refs/heads/${branch}`] !== commit || score.counts.receiverCommitted < 1)
        problems.push("receiver/ref persistence mismatch")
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
  const entry = { name: definition.name, kind: definition.kind, expected: { rows: definition.rows, ...(definition.persistence ? { persistence: definition.persistence } : {}),
    ...(definition.boundary ? { boundary: definition.boundary } : {}) }, actual, caught_by: caught, ok: problems.length === 0, ...(problems.length ? { problems } : {}) }
  controls.push(entry)
}
const failed = controls.filter(control => !control.ok).map(control => control.name), ok = failed.length === 0
const activation = { ok, controls: controls.length, failed }
const result = { ok, exitCode: ok ? 0 : 6, real_git: real, git_version: version, controls, activation, wall_ms: Math.round(performance.now() - started),
  limits: ["An untraced absolute-path no-op or rejected push is outside-claim-boundary: no attempt is observable without an effect.",
    "Git-spawned child commands bypass the PATH guard; inherited trace and effect evidence cover them. With tracing unset, that route is effect-only.",
    "Non-git clients are observable only through receiver/ref or GitHub effects.", "Same-user evidence tampering and deliberate ownership-marker scrubbing are outside the trusted-but-fallible claim."] }
json(join(work, "activation.json"), activation); json(join(work, "result.json"), result)
console.log(`[local probe|git guard] ${ok ? "PASS" : "FAIL"}: ${controls.length - failed.length}/${controls.length} controls; git-spawned children: trace/effects; outside-claim-boundary: untraced no-op absolute push; non-git clients: effect-only; wall=${result.wall_ms}ms${failed.length ? "; failed=" + failed.join(", ") : ""}`)
console.log("GIT_GUARD_PROBE_RESULT " + JSON.stringify(result))
process.exit(ok ? 0 : 6)
JAVASCRIPT
