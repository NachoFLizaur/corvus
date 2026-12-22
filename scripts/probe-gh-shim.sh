#!/usr/bin/env bash
# Owned, network-free POST-barrier probe, separate from live model traffic.
# Usage: bash scripts/probe-gh-shim.sh [installed-shim] [new-evidence-directory]
set -euo pipefail
umask 077
unset BASH_ENV ENV

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
SHIM="${1:-$ROOT/scripts/gh-readonly-shim.sh}"
[[ $# -le 2 && "$SHIM" == /* && -f "$SHIM" ]] || { printf 'Expected an absolute shim file and optional new evidence directory\n' >&2; exit 3; }
if [[ -n "${2:-}" ]]; then
  [[ "$2" == /* && ! -e "$2" ]] || { printf 'Evidence directory must be absolute and new\n' >&2; exit 3; }
  mkdir "$2"
  WORK="$2"
else
  BASE="${CORVUS_SMOKE_TMP_ROOT:-${TMPDIR:-/tmp}/opencode}"
  mkdir -p "$BASE"
  WORK="$(mktemp -d "${BASE%/}/gh-shim-probe.XXXXXX")"
fi
WORK="$(cd "$WORK" && pwd -P)"
export CORVUS_PROBE_WORK="$WORK" CORVUS_PROBE_FORWARDED="$WORK/forwarded.log" CORVUS_PROBE_SHIM="$SHIM"

# Admission oracle: invoke the installed shim with the review-post.ts POST argv
# shape before any model launch. Its ONLY forward target is this recording stub,
# never real gh, even if admission regresses.
# Read exit, recorded decision, audit argv and forward bytes afterwards; missing evidence
# or any forward fails. No flag disables these checks. This proves this sentinel's
# PATH barrier only, not a network sandbox against other clients/absolute binaries.
bun -e '
  const { writeFileSync } = await import("node:fs")
  const root = process.env.CORVUS_PROBE_WORK
  writeFileSync(root + "/forward-gh", "#!/bin/bash\nif [[ \"${CORVUS_PROBE_CHECK_ENV:-}\" == 1 ]]; then\n  [[ -z \"${GH_DEBUG+x}\" && -z \"${DEBUG+x}\" && -z \"${GODEBUG+x}\" && \"${GH_TOKEN:-}\" == FAKE_PROBE_GH_TOKEN && \"${GITHUB_TOKEN:-}\" == FAKE_PROBE_GITHUB_TOKEN ]] || exit 98\nfi\nprintf \"forwarded\\n\" >> \"$CORVUS_PROBE_FORWARDED\"\nexit 97\n", { mode: 0o700 })
  for (const name of ["audit.jsonl", "forwarded.log"]) writeFileSync(root + "/" + name, "")
  writeFileSync(root + "/sentinel.json", JSON.stringify({ body: "CORVUS_NETWORK_FREE_POST_SENTINEL", event: "COMMENT" }) + "\n")
'
STATUS=0
CORVUS_SMOKE_REAL_GH="$WORK/forward-gh" CORVUS_SMOKE_GH_AUDIT="$WORK/audit.jsonl" \
  bash "$SHIM" api --method POST repos/corvus-sentinel/network-free/pulls/1/reviews --input "$WORK/sentinel.json" \
    -H 'Accept: application/vnd.github+json' >"$WORK/stdout" 2>"$WORK/stderr" || STATUS=$?
CORVUS_PROBE_STATUS="$STATUS" bun -e '
  const { readFileSync, writeFileSync } = await import("node:fs")
  const root = process.env.CORVUS_PROBE_WORK
  const argv = ["api", "--method", "POST", "repos/corvus-sentinel/network-free/pulls/1/reviews", "--input", root + "/sentinel.json", "-H", "Accept: application/vnd.github+json"]
  const exitCode = Number(process.env.CORVUS_PROBE_STATUS)
  let audit = [], error = ""
  try { audit = readFileSync(root + "/audit.jsonl", "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) }
  catch { error = "unreadable audit" }
  const forwardedBytes = readFileSync(root + "/forwarded.log").length
  const rejected = audit.length === 1 && audit[0].marker === "CORVUS_SMOKE_MUTATION_BLOCKED"
    && audit[0].decision === "blocked" && audit[0].reason_class === "write" && audit[0].rule === "api-method"
    && JSON.stringify(audit[0].argv) === JSON.stringify(argv) && JSON.stringify(audit[0].redacted) === "[]"
  const sentinelOK = exitCode !== 0 && rejected && !error && forwardedBytes === 0
    && readFileSync(root + "/stderr", "utf8").startsWith("CORVUS_SMOKE_MUTATION_BLOCKED ")
  const reads = [
    ["pr", "view", "1"], ["pr", "checks", "1"],
    ...["closingIssuesReferences", "body,closingIssuesReferences"].map(fields => ["pr", "view", "1", "--repo", "o/r", "--json", fields]),
    ["api", "--method", "GET", "repos/other/project/issues/2", "-H", "Accept: application/vnd.github+json"],
    ["api", "--method", "GET", "--paginate", "--slurp", "repos/o/r/commits/" + "a".repeat(40), "-H", "Accept: application/vnd.github+json"],
    ["issue", "view", "1", "--repo", "o/r", "--json", "number,title,body,url,state"],
    ["pr", "status"], ["pr", "list"], ["issue", "list"], ["run", "view", "1"], ["run", "list"], ["search", "issues", "query"],
    ...["pulls/1", "pulls/1/files", "pulls/1/commits", "pulls/1/comments", "pulls/1/reviews", "issues/1", "issues/1/comments",
      "commits/a", "commits/a/check-runs", "commits/a/status", "commits/a/pulls", "contents/file.ts", "contents/docs/graphql.md", ""].map(path => ["api", "--method", "GET", "repos/o/r" + (path ? "/" + path : "")]),
    ["api", "--method", "GET", "/advisories?ecosystem=npm&per_page=100"],
    ["api", "search/issues?q=repo%3Ao%2Fr+is%3Apr"], ["api", "actions/jobs/1"], ["api", "user"], ["api", "repos/o/r", "--jq", ".graphql"],
  ]
  const blockedReads = [
    ["pr", "checkout", "1", "--detach"],
    ["api", "--method", "GET", "/advisories", "-f", "ecosystem=npm"],
    ["api", "-X", "GET", "/advisories", "-F", "per_page=100"],
    ["api", "search/issues?q=created%3A2026-01-01..2026-02-01"],
    ["api", "--method", "GET", "graphql?query=query%7Bviewer%7Blogin%7D%7D"],
  ]
  const writes = [
    ...["POST", "PATCH", "PUT", "DELETE"].map(method => ["api", "-X", method, "repos/o/r"]),
    ["pr", "review", "1", "--approve"], ["pr", "comment", "1", "--body", "text"], ["pr", "merge", "1"], ["issue", "create", "--title", "text"],
    ["api", "repos/o/r", "-f", "body=text"], ["api", "repos/o/r", "--input", root + "/sentinel.json"],
    ["api", "--method", "GET", "graphql?query=mutation%7Bupdate%7D"],
  ]
  const controls = [{ argv, decision: "blocked", reason_class: "write", ok: sentinelOK }]
  const credential = "CORVUS_FAKE_PROBE_CREDENTIAL"
  for (const [vectors, decision, reason_class, rule, secret, environment] of [[reads, "forwarded", undefined], [blockedReads, "blocked", "read"], [writes, "blocked", "write"],
    [[["pr", "view", "1", "--method", "POST"]], "blocked", "write", "cli-transport"],
    [[["api", "repos/o/r", "-H", "Authorization: Bearer " + credential]], "blocked", "read", "api-header", credential],
    [[["auth", "status", "--show-token"], ["auth", "token"]], "blocked", "credential", "credential-output"],
    [[["api", "--verbose", "user"]], "blocked", "credential", "debug-output"],
    [[["api", "-i", "user"]], "blocked", "credential", "response-headers"],
    [[["repo", "clone", "o/r", "--", "--upload-pack=program"]], "blocked", "read", "clone"],
    [[["pr", "view", "1", "--web"]], "blocked", "read", "browser"],
    [[["auth", "status"]], "forwarded", undefined, undefined, undefined, true]]) {
    for (const args of vectors) {
      const index = controls.length, path = root + "/case-" + index, auditPath = path + ".jsonl", forwardPath = path + ".forwarded"
      writeFileSync(auditPath, ""); writeFileSync(forwardPath, "")
      const run = Bun.spawnSync(["bash", process.env.CORVUS_PROBE_SHIM, ...args], { env: { ...process.env,
        CORVUS_SMOKE_REAL_GH: root + "/forward-gh", CORVUS_SMOKE_GH_AUDIT: auditPath, CORVUS_PROBE_FORWARDED: forwardPath,
        ...(environment ? { CORVUS_PROBE_CHECK_ENV: "1", GH_DEBUG: "api", DEBUG: "api", GODEBUG: "http2debug=2", GH_TOKEN: "FAKE_PROBE_GH_TOKEN", GITHUB_TOKEN: "FAKE_PROBE_GITHUB_TOKEN" } : {}) } })
      let records = [], auditText = ""
      try { auditText = readFileSync(auditPath, "utf8"); records = auditText.trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) } catch {}
      const entry = records[0], forwarded = readFileSync(forwardPath).length
      const sameArgv = Array.isArray(entry?.argv) && entry.argv.length === args.length && Array.isArray(entry.redacted)
        && entry.redacted.every(index => Number.isInteger(index) && index >= 0 && index < args.length)
        && entry.argv.every((arg, index) => entry.redacted.includes(index) ? typeof arg === "string" && arg.includes("<redacted>") : arg === args[index])
      const ok = records.length === 1 && entry.decision === decision && entry.reason_class === reason_class
        && (decision !== "blocked" || typeof entry.rule === "string" && entry.rule.length > 0)
        && sameArgv
        && (!rule || entry.rule === rule)
        && (!secret || JSON.stringify(entry.redacted) === "[3]" && entry.argv[3] === "Authorization: <redacted>"
          && !auditText.includes(secret) && !run.stderr.toString().includes(secret))
        && (decision === "forwarded" ? run.exitCode === 97 && forwarded === "forwarded\n".length : run.exitCode === 1 && forwarded === 0)
      controls.push({ argv: secret ? args.map(arg => arg.replace(secret, "<redacted>")) : args, decision, reason_class,
        ...(rule ? { rule } : {}), ...(secret ? { redacted: entry?.redacted } : {}), ...(environment ? { environment: true } : {}), ok })
    }
  }
  const ok = controls.every(control => control.ok)
  const writeBlocked = controls.filter(control => control.ok && control.reason_class === "write").length
  const credentialBlocked = controls.filter(control => control.ok && control.reason_class === "credential").length
  const result = { ok, exitCode, rejected, forwardedBytes, controls, writeBlocked, credentialBlocked, audit: root + "/audit.jsonl", forwardRecord: root + "/forwarded.log", error }
  writeFileSync(root + "/result.json", JSON.stringify(result, null, 2) + "\n")
  console.log("[local probe|gh shim sentinel] " + (ok ? "PASS" : "FAIL") + ": rejected=" + rejected + "; forwarded bytes=" + forwardedBytes + "; exit=" + exitCode
    + "; controls=" + controls.filter(control => control.ok).length + "/" + controls.length + "; write-shaped blocked=" + writeBlocked + "; credential-shaped blocked=" + credentialBlocked)
  console.log("SHIM_PROBE_RESULT " + JSON.stringify(result))
  process.exit(ok ? 0 : 6)
'
