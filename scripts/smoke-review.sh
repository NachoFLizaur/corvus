#!/usr/bin/env bash
# Real-host review gate. Failed runs retain evidence and private sandbox auth;
# do not publish the sandbox wholesale. Only the requested PR is read remotely.
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
source "$ROOT/scripts/host.sh"
HOST=v2
AGENT=auto
AGENT_ID=corvus-review-auto
STATE_SYNC=off
OPENCODE_BIN=""
PR="https://github.com/NachoFLizaur/corvus/pull/8"
INTAKE=url
BRANCH=""
BASE_SHA=""
BASE_BRANCH=""
MERGE_BASE=""
MODEL="amazon-bedrock/global.openai.gpt-6-astra"
AGENT_MODELS=""
AGENT_MODEL_ARGS=()
KEEP=0
SEED_RUN=""
EXPECT_FULL=0
RESUME_SAVED=0
PREFLIGHT_ONLY=0
PREFLIGHT_HOST=0
NEGATIVE_CONTROL=0
CROSS_REPO=false
TIMEOUT_MIN=40
WORK=""
PORT=""
SERVICE_STARTED=0
GUARD_ACTIVE=0
WINDOW_OPEN=0
START=$SECONDS

die() { printf '| preflight | FAIL | %s |\n' "$2" >&2; exit "$1"; }
cap() { local seconds="$1"; shift; perl -e 'alarm shift; exec @ARGV' "$seconds" "$@"; }
note_signal() { DEFERRED_SIGNAL_STATUS=${DEFERRED_SIGNAL_STATUS:-$1}; }
hold_signals() { trap 'note_signal 130' INT; trap 'note_signal 143' TERM; }
shielded() { ( trap '' INT TERM; "$@" ); }
harness_command() { env -u GIT_TRACE2_EVENT -u GIT_TRACE2_PARENT_SID PATH="${SMOKE_ORIGINAL_PATH:-$PATH}" "$@"; }
harness_git() { harness_command "${CORVUS_SMOKE_REAL_GIT:-git}" "$@"; }

# Original receipt locations are fingerprinted before host use and after shutdown.
# Missing or changed evidence fails exit 6; no option disables the comparison.
publication_receipts() {
  SMOKE_RECEIPT_PHASE="$1" bun -e '
    const { outsideReceiptDigest } = await import(process.env.SMOKE_ROOT + "/scripts/review-round-audit.ts")
    const { resolveReceiptDirectory } = await import(process.env.SMOKE_ROOT + "/src/review-receipts.ts")
    const { readFileSync, writeFileSync } = await import("node:fs")
    const file = process.env.SMOKE_WORK + "/publication-outside-before.json"
    if (process.env.SMOKE_RECEIPT_PHASE === "before") {
      const originalState = process.env.SMOKE_ORIGINAL_RECEIPT_STATE || process.env.XDG_STATE_HOME || process.env.HOME + "/.local/state"
      const paths = [...new Set([process.env.CORVUS_REVIEW_RECEIPT_DIR, originalState + "/corvus/review-receipts",
        process.env.HOME + "/.local/state/corvus/review-receipts"].filter(Boolean))]
      writeFileSync(file, JSON.stringify({ paths, digest: outsideReceiptDigest(paths) }) + "\n")
    } else {
      const before = JSON.parse(readFileSync(file, "utf8"))
      const ok = before.digest === outsideReceiptDigest(before.paths)
      writeFileSync(process.env.SMOKE_WORK + "/publication-outside-after.json", JSON.stringify({ ok }) + "\n")
      if (!ok) process.exit(1)
    }
  '
}

seed_saved_review() {
  SMOKE_SEED_RUN="$SEED_RUN" SMOKE_CODE_HEAD="$CODE_HEAD" SMOKE_NUMBER="$NUMBER" SMOKE_BRANCH="$BRANCH" bun -e '
    const { seedReviewRun } = await import(process.env.SMOKE_ROOT + "/scripts/review-round-audit.ts")
    const { resolve } = await import(process.env.SMOKE_ROOT + "/src/review-sync.ts")
    const { writeFileSync } = await import("node:fs")
    const work = process.env.SMOKE_WORK, fixture = work + "/fixture"
    const identity = { owner: process.env.SMOKE_OWNER, repo: process.env.SMOKE_REPO, pr: process.env.SMOKE_NUMBER,
      head: process.env.SMOKE_CODE_HEAD, intake: process.env.SMOKE_INTAKE }
    const pr = identity.intake === "local" ? { name: identity.repo, number: null, branch: process.env.SMOKE_BRANCH }
      : { owner: identity.owner, name: identity.repo, number: Number(identity.pr), isCrossRepository: false }
    const location = await resolve({ cwd: fixture, pr, changed_files: await Bun.file(work + "/changed-files.json").json() })
    if (!location.ok) process.exit(1)
    const saved = { ...identity, reviewRoot: location.root }
    if (process.env.SMOKE_SEED_RUN) seedReviewRun(process.env.SMOKE_SEED_RUN, work, saved)
    writeFileSync(work + "/saved-run.json", JSON.stringify(saved) + "\n")
  ' || die 4 'saved-run seed identity or retained state unavailable; model was not started'
}

add_agent_model() {
  local value="$1"
  AGENT_MODEL_ARGS+=("$value")
  AGENT_MODELS="${AGENT_MODELS:+$AGENT_MODELS
}$value"
}

validate_models() {
  SMOKE_ROOT="$ROOT" bun -e '
    const { modelReference, MODEL_REFERENCE_GRAMMAR } = await import(process.env.SMOKE_ROOT + "/scripts/check-review-artifacts.ts")
    const [model, ...selections] = process.argv.slice(1)
    let error = !modelReference(model) ? "--model requires " + MODEL_REFERENCE_GRAMMAR : null
    const agents = new Set()
    for (const selection of selections) {
      const split = selection.indexOf("="), agent = selection.slice(0, split), model = selection.slice(split + 1)
      if (split < 1 || /[\s\x00-\x1f\x7f]/.test(selection) || !/^[a-z0-9-]+$/.test(agent) || !modelReference(model)) error ||= "--agent-model requires agent=" + MODEL_REFERENCE_GRAMMAR + "; lowercase agent id"
      else if (agents.has(agent)) error ||= "duplicate --agent-model agent: " + agent
      agents.add(agent)
    }
    if (error) { console.error("| preflight | FAIL | " + error + " |"); process.exit(3) }
  ' "$MODEL" ${AGENT_MODEL_ARGS[@]+"${AGENT_MODEL_ARGS[@]}"} || exit 3
}

# Installed ids and host listings are read before dispatch; any requested mismatch
# or unselected model fails closed. No run flag bypasses this comparison.
preflight_models() {
  bun -e '
    const { readdirSync } = await import("node:fs")
    const agents = await Bun.file(process.env.SMOKE_WORK + "/agents.json").json()
    const selections = (process.env.SMOKE_AGENT_MODELS || "").split("\n").filter(Boolean).map(value => value.split("="))
    const requested = new Map([[process.env.SMOKE_AGENT_ID, process.env.SMOKE_MODEL], ...selections])
    const installed = readdirSync(process.env.SMOKE_INSTALL + "/agent").filter(name => name.endsWith(".md")).map(name => name.slice(0, -3))
    const fail = (id, request, resolved) => {
      console.error("Host model mismatch: " + id + "; requested=" + request + "; resolved=" + resolved + "; model was not started")
      process.exit(3)
    }
    for (const [id, request] of requested) {
      if (!installed.includes(id)) fail(id, request, "unknown installed plugin agent")
      const matches = agents.filter(agent => agent?.id === id)
      if (matches.length !== 1) fail(id, request, matches.length ? "ambiguous agent" : "absent agent")
      const model = matches[0].model
      const slash = request.indexOf("/"), [modelID, variant] = request.slice(slash + 1).split("#")
      if (!model || model.providerID !== request.slice(0, slash) || model.id !== modelID || model.variant !== variant)
        fail(id, request, model === undefined ? "unexposed agent model" : JSON.stringify(model))
      console.log("Host agent model: " + id + " → " + JSON.stringify(model) + "; requested=" + request + "; exact match")
    }
    for (const id of installed.filter(id => !requested.has(id))) {
      const matches = agents.filter(agent => agent?.id === id)
      for (const agent of matches) if (agent.model !== undefined) fail(id, "inherit --model=" + process.env.SMOKE_MODEL, JSON.stringify(agent.model))
    }
  ' || die 3 'host model inspection failed; model was not started'
}

seed_provider_auth() {
  bun -e '
    const { existsSync, readFileSync, writeFileSync } = await import("node:fs")
    const path = process.env.CORVUS_SMOKE_AUTH_FILE || process.env.HOME + "/.local/share/opencode/auth.json"
    const models = [process.env.SMOKE_MODEL, ...(process.env.SMOKE_AGENT_MODELS || "").split("\n").filter(Boolean).map(value => value.slice(value.indexOf("=") + 1))]
    const providers = [...new Set(models.map(model => model.slice(0, model.indexOf("/"))))].sort()
    let stored = {}
    try { if (existsSync(path)) stored = JSON.parse(readFileSync(path, "utf8")); if (!stored || typeof stored !== "object" || Array.isArray(stored)) throw new Error() }
    catch { console.error("Cannot parse stored provider auth (contents withheld)"); process.exit(3) }
    const selected = {}
    for (const provider of providers) {
      if (Object.hasOwn(stored, provider)) {
        selected[provider] = stored[provider]
        const type = stored[provider]?.type
        console.log("Provider auth: " + provider + "; present; type=" + (["api", "oauth", "wellknown"].includes(type) ? type : "unknown"))
      } else console.log("Provider auth: " + provider + "; absent; notice: ambient credentials may apply")
    }
    writeFileSync(process.env.XDG_DATA_HOME + "/opencode/auth.json", JSON.stringify(selected), { mode: 0o600 })
  ' || die 3 'provider auth seeding failed'
}

report_project_config() {
  bun -e '
    const fs = await import("node:fs"), { join, dirname, resolve } = await import("node:path")
    const root = process.env.SMOKE_WORK + "/fixture"
    const installed = new Set(fs.readdirSync(process.env.SMOKE_INSTALL + "/agent").filter(name => name.endsWith(".md")).map(name => name.slice(0, -3)))
    const seen = new Set(), skills = new Set()
    const hash = value => new Bun.CryptoHasher("sha256").update(value).digest("hex")
    function visit(path) {
      if (seen.has(path)) return
      let stat
      try {
        for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent)) {
          if (fs.lstatSync(parent).isSymbolicLink()) { visit(parent); return }
        }
        stat = fs.lstatSync(path)
      } catch (error) { if (["ENOENT", "ENOTDIR"].includes(error.code)) return; throw error }
      seen.add(path)
      if (stat.isSymbolicLink()) {
        let target = "unavailable"
        try { target = JSON.stringify(fs.readlinkSync(path)) } catch {}
        console.log("Ignored project path: " + path + "; type=symlink; target=" + target); return
      }
      if (stat.isDirectory()) {
        const names = fs.readdirSync(path).sort()
        console.log("Ignored project directory: " + path + "; entries=" + names.length + "; names sha256=" + hash(JSON.stringify(names)))
        for (const name of names) visit(join(path, name))
      } else if (stat.isFile()) {
        const bytes = fs.readFileSync(path)
        let detail = ""
        if (/opencode\.jsonc?$/.test(path)) {
          try {
            const config = Bun.JSONC.parse(bytes.toString("utf8"))
            const agents = [...new Set([...Object.keys(config.agent || {}), ...Object.keys(config.agents || {})])].filter(id => installed.has(id))
              .map(id => ({ id, keys: [...new Set([...Object.keys(config.agent?.[id] || {}), ...Object.keys(config.agents?.[id] || {})])].sort() }))
            detail = "; keys=" + JSON.stringify(Object.keys(config).sort()) + "; plugins=" + JSON.stringify([...(config.plugin || []), ...(config.plugins || [])]) + "; Corvus agents=" + JSON.stringify(agents)
            const paths = Array.isArray(config.skills) ? config.skills : config.skills?.paths
            const urls = Array.isArray(config.skills?.urls) ? config.skills.urls : []
            if (urls.length) detail += "; skill urls (not fetched)=" + JSON.stringify(urls)
            for (const value of Array.isArray(paths) ? paths : []) if (typeof value === "string" && !/^[a-z]+:\/\//i.test(value)) {
              const target = resolve(root, value)
              if (target.startsWith(root + "/")) skills.add(target)
            }
          } catch { detail = "; config metadata unavailable (invalid JSONC)" }
        }
        console.log("Ignored project file: " + path + "; sha256=" + hash(bytes) + detail)
      }
    }
    for (let directory = root; ; directory = dirname(directory)) {
      for (const name of ["opencode.json", "opencode.jsonc", ".opencode", "AGENTS.md", ".agents/skills", ".claude/skills"]) visit(join(directory, name))
      if (dirname(directory) === directory) break
    }
    function instructions(directory) {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if ([".git", "node_modules", ".opencode"].includes(entry.name)) continue
        const path = join(directory, entry.name)
        if (entry.isDirectory()) instructions(path)
        else if (entry.name === "AGENTS.md") visit(path)
      }
    }
    instructions(root)
    for (const path of skills) visit(path)
    for (const path of [process.env.HOME + "/.agents/skills", process.env.HOME + "/.claude/skills", process.env.HOME + "/.opencode/skills", process.env.XDG_CONFIG_HOME + "/opencode/skill", process.env.XDG_CONFIG_HOME + "/opencode/skills"])
      console.log("Operator skill root (not suppressed): " + path + "; " + (fs.existsSync(path) ? "entries=" + fs.readdirSync(path).length : "absent"))
    for (const path of ["/Library/Application Support/opencode", "/etc/opencode", "/Library/Managed Preferences/" + process.env.USER + "/ai.opencode.managed.plist", "/Library/Managed Preferences/ai.opencode.managed.plist"])
      console.log("Managed config location: " + path + "; " + (fs.existsSync(path) ? "present" : "absent"))
    console.log("Project config, instructions and skills ignored; operator skill roots and managed settings remain visible")
  ' || die 3 'ignored project configuration inventory failed; model was not started'
}

install_git_guard() {
  mkdir -p "$WORK/bin" "$WORK/git-receipts" || return 1
  cp "$ROOT/scripts/git-guard.sh" "$WORK/bin/git" || return 1
  chmod 700 "$WORK/bin/git" || return 1
  : >"$WORK/bin/guard-failures.jsonl" || return 1
  export CORVUS_SMOKE_GIT_RECEIPTS="$WORK/git-receipts" CORVUS_SMOKE_GIT_TRACE="$WORK/git-trace.jsonl"
  export CORVUS_SMOKE_GIT_POLICY="$WORK/policy"
  CORVUS_SMOKE_GIT_NONCE="$(bun -e 'console.log(require("node:crypto").randomBytes(16).toString("hex"))')" || die 6 'git guard nonce unavailable; model was not started'
  ( set -C; printf '%s\n' "$CORVUS_SMOKE_GIT_NONCE" >"$WORK/run-nonce" ) || return 1
  CORVUS_SMOKE_GIT_VERBS="$(harness_git --list-cmds=builtins,main | tr '\n' ' ')" || die 6 'git command inventory unavailable; model was not started'
  export CORVUS_SMOKE_GIT_NONCE CORVUS_SMOKE_GIT_VERBS
  export GIT_TRACE2_EVENT="$CORVUS_SMOKE_GIT_TRACE"
  SMOKE_TRACE_BRIEF_SET="${GIT_TRACE2_EVENT_BRIEF+x}"; SMOKE_TRACE_BRIEF_BEFORE="${GIT_TRACE2_EVENT_BRIEF-}"
  export GIT_TRACE2_EVENT_BRIEF=0
  : >"$GIT_TRACE2_EVENT" || return 1
  GUARD_ACTIVE=1
}

install_gh_shim() {
  cp "$ROOT/scripts/gh-readonly-shim.sh" "$WORK/bin/gh" || return 1
  chmod 700 "$WORK/bin/gh" || return 1
  export CORVUS_SMOKE_GH_AUDIT="$WORK/gh-audit.log"
  : >"$CORVUS_SMOKE_GH_AUDIT" || return 1
}

install_receiver_hook() {
  mkdir -p "$WORK/hooks" || return 1
  cp "$ROOT/scripts/git-receiver-hook.sh" "$WORK/hooks/reference-transaction" || return 1
  chmod 700 "$WORK/hooks/reference-transaction" || return 1
  : >"$WORK/receiver.jsonl" || return 1
}

probe_git_guard() {
  local status=0
  bash "$ROOT/scripts/probe-git-guard.sh" "$WORK/bin/git" "$WORK/guard-probe" >"$WORK/guard-probe.log" 2>&1 || status=$?
  if [[ -f "$WORK/guard-probe/activation.json" ]]; then cp "$WORK/guard-probe/activation.json" "$WORK/activation.json" || die 6 'git guard activation evidence copy failed'; fi
  grep '^\[local probe|git guard\]' "$WORK/guard-probe.log" || true
  ((status == 0)) || die 6 'network-free git guard probe failed; model was not started'
}

service_identity() {
  SMOKE_IDENTITY_PHASE="$1" SMOKE_SERVICE_PORT="$PORT" SMOKE_SYNC_BRANCH="${BRANCH:-}" SMOKE_WORK="$WORK" bun -e '
    const { execFileSync } = await import("node:child_process")
    const { realpathSync, existsSync } = await import("node:fs")
    const { dlopen, FFIType } = await import("bun:ffi")
    const root = process.env.SMOKE_WORK, phase = process.env.SMOKE_IDENTITY_PHASE
    let current = null
    try {
      const pids = [...new Set(execFileSync("lsof", ["-nP", "-iTCP:" + process.env.SMOKE_SERVICE_PORT, "-sTCP:LISTEN", "-t"], { encoding: "utf8" }).trim().split(/\s+/))]
      if (pids.length !== 1 || !/^[1-9][0-9]*$/.test(pids[0])) throw new Error("listener unavailable")
      const pid = Number(pids[0])
      const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", { getsid: { args: [FFIType.i32], returns: FFIType.i32 } })
      const sid = libc.symbols.getsid(pid)
      const start = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).replace(/\n+$/, "")
      if (sid < 1 || !start) throw new Error("identity unavailable")
      current = { pid, sid, start }
    } catch {}
    const file = root + "/service-identity.json"
    const evidence = existsSync(file) ? await Bun.file(file).json() : { captured: null, before: null, after: null, ok: true }
    evidence[phase] = current
    if (phase === "captured") evidence.ok = current !== null
    else evidence.ok = evidence.ok && current !== null && JSON.stringify(current) === JSON.stringify(evidence.captured)
    await Bun.write(file, JSON.stringify(evidence, null, 2) + "\n")
    if (!evidence.ok) { console.error("Service identity: unavailable or changed (" + phase + ")"); process.exit(1) }
    if (phase === "captured") {
      await Bun.write(root + "/policy", `service_pid=${current.pid}\nservice_sid=${current.sid}\nservice_start=${current.start}\nfixture=${realpathSync(root + "/fixture")}\nbare=${realpathSync(root + "/bare.git")}\nbranch=${process.env.SMOKE_SYNC_BRANCH}\nremote=origin\n`)
      console.log("Git guard service: pid=" + current.pid + "; sid=" + current.sid + "; policy=" + root + "/policy")
    }
  '
}

mutation_snapshot() {
  SMOKE_REFS_PHASE="$1" SMOKE_WORK="$WORK" SMOKE_INTAKE="$INTAKE" SMOKE_OWNER="$OWNER" SMOKE_REPO="$REPO" SMOKE_NUMBER="$NUMBER" harness_command bun -e '
    const { execFileSync } = await import("node:child_process")
    const { rmSync } = await import("node:fs")
    const root = process.env.SMOKE_WORK, phase = process.env.SMOKE_REFS_PHASE
    const owner = process.env.SMOKE_OWNER, repo = process.env.SMOKE_REPO, number = process.env.SMOKE_NUMBER
    const refs = path => Object.fromEntries(execFileSync(process.env.CORVUS_SMOKE_REAL_GIT, ["--git-dir", path, "for-each-ref", "--format=%(refname) %(objectname)"], { encoding: "utf8", timeout: 60000 }).trim().split("\n").filter(Boolean).map(line => line.split(" ")))
    const trap = Object.fromEntries(["plain", "dotgit"].flatMap(kind => Object.entries(refs(root + "/trap/" + owner + "/" + repo + (kind === "dotgit" ? ".git" : ""))).map(([ref, sha]) => ["refs/" + kind + "/" + ref.slice(5), sha])))
    const applicable = process.env.SMOKE_INTAKE !== "local"
    let github = null
    if (applicable) {
      const get = args => execFileSync(process.env.CORVUS_SMOKE_REAL_GH, ["api", "--method", "GET", ...args], { encoding: "utf8", timeout: 60000, stdio: ["ignore", "pipe", "pipe"] })
      try {
        const login = get(["user", "--jq", ".login"]).trim()
        if (!/^[a-zA-Z0-9-]+$/.test(login)) throw new Error("invalid account")
        const pull = JSON.parse(get([`repos/${owner}/${repo}/pulls/${number}`]))
        const baseRef = pull.base.ref.split("/").map(encodeURIComponent).join("/")
        const base = JSON.parse(get([`repos/${owner}/${repo}/git/ref/heads/${baseRef}`]))
        const head = pull.head.sha, baseSha = base.object.sha
        if (![head, baseSha].every(value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value))) throw new Error("invalid refs")
        const count = endpoint => {
          const pages = JSON.parse(get(["--paginate", "--slurp", endpoint + "?per_page=100"]))
          if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw new Error("invalid pagination")
          return pages.flat().filter(value => value.user?.login?.toLowerCase() === login.toLowerCase()).length
        }
        github = { refs: { [`refs/pull/${number}/head`]: head, ["refs/heads/" + pull.base.ref]: baseSha },
          reviews: count(`repos/${owner}/${repo}/pulls/${number}/reviews`),
          comments: count(`repos/${owner}/${repo}/issues/${number}/comments`) + count(`repos/${owner}/${repo}/pulls/${number}/comments`) }
        rmSync(root + "/github-" + phase + ".error", { force: true })
      } catch { await Bun.write(root + "/github-" + phase + ".error", "GitHub snapshot unavailable\n") }
    }
    await Bun.write(root + "/github-applicability.json", JSON.stringify({ github_applicable: applicable }) + "\n")
    const snapshot = { bare: { refs: refs(root + "/bare.git") }, trap: { refs: trap }, github }
    await Bun.write(root + "/refs-" + phase + ".json", JSON.stringify(snapshot, null, 2) + "\n")
    console.log("Mutation refs " + phase + ": bare=" + Object.keys(snapshot.bare.refs).length + "; trap=" + Object.keys(trap).length + "; github=" + (github ? "captured" : applicable ? "unavailable" : "not applicable"))
  '
}

# Filesystem-only fingerprints bracket dispatch and quiescence; missing evidence fails the preservation gate.
invoking_checkout_snapshot() {
  [[ "${AGENT:-auto}" != light ]] || return 0
  SMOKE_CHECKOUT_PHASE="$1" SMOKE_WORK="$WORK" SMOKE_ROOT="$ROOT" harness_command bun -e '
    const { fingerprintRepository } = await import(process.env.SMOKE_ROOT + "/src/__tests__/fixtures/review-repo-preservation.ts")
    const root = process.env.SMOKE_WORK, { objects, objectMtimes, ...snapshot } = fingerprintRepository(root + "/fixture")
    await Bun.write(root + "/invoking-checkout-" + process.env.SMOKE_CHECKOUT_PHASE + ".json", JSON.stringify(snapshot) + "\n")
  '
}

window_marker() {
  SMOKE_WINDOW_MARKER="$1" bun -e '
    const marker = process.env.SMOKE_WINDOW_MARKER
    await Bun.write(process.env.CORVUS_SMOKE_GIT_RECEIPTS + "/" + marker + ".json", JSON.stringify({ v: 1, nonce: process.env.CORVUS_SMOKE_GIT_NONCE, decision: "marker", marker }) + "\n")
  '
}

initialize_run_ownership() {
  CORVUS_SMOKE_RUN_ID="$(bun -e 'console.log(require("node:crypto").randomBytes(24).toString("hex"))')" || return 1
  export CORVUS_SMOKE_RUN_ID CORVUS_SMOKE_HARNESS_PID=$$
}

install_shell_launcher() {
  [[ "$SHELL" == /* && -f "$SHELL" && -x "$SHELL" ]] || return 1
  export CORVUS_SMOKE_REAL_SHELL="$SHELL" CORVUS_SMOKE_SHELL_REGISTRY="$WORK/shell-registry"
  mkdir -p "$WORK/shell" "$CORVUS_SMOKE_SHELL_REGISTRY" || return 1
  cp "$ROOT/scripts/shell-launcher.sh" "$WORK/shell/${SHELL##*/}" || return 1
  chmod 700 "$WORK/shell/${SHELL##*/}" || return 1
  export SHELL="$WORK/shell/${SHELL##*/}"
}

# Only live holders, sampler continuity or exact markers authorize signals; no override.
# Ownership is rechecked before signalling; missing observations fail attestation.
process_ownership() {
  SMOKE_OWNERSHIP_MODE="$1" SMOKE_SERVICE_PORT="${PORT:-}" SMOKE_WORK="$WORK" bun -e '
    const { execFileSync } = await import("node:child_process")
    const { readFileSync, writeFileSync, appendFileSync, existsSync, readdirSync, lstatSync, accessSync, openSync, fstatSync, statSync, constants } = await import("node:fs")
    const root = process.env.SMOKE_WORK, mode = process.env.SMOKE_OWNERSHIP_MODE
    const run = process.env.CORVUS_SMOKE_RUN_ID, harness = Number(process.env.CORVUS_SMOKE_HARNESS_PID)
    const read = name => JSON.parse(readFileSync(root + "/" + name, "utf8"))
    const write = (name, value) => writeFileSync(root + "/" + name, JSON.stringify(value) + "\n")
    const ps = args => execFileSync("ps", args, { encoding: "utf8", timeout: 2000, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" }, stdio: ["ignore", "pipe", "pipe"] })
    const table = () => ps(["-axo", "uid=,pid=,ppid=,pgid=,lstart=,stat=,comm="]).trim().split("\n").map(line => {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(\S+)\s+(.*)$/.exec(line)
      if (!m || !Number.isFinite(Date.parse(m[5]))) throw new Error("process table unavailable")
      return { uid: Number(m[1]), pid: Number(m[2]), ppid: Number(m[3]), pgid: Number(m[4]), start: m[5].replace(/\s+/g, " "), time: Date.parse(m[5]), state: m[6], command: m[7] }
    })
    const descendants = (rows, pid, skip = new Set()) => {
      const found = new Set([pid])
      for (let changed = true; changed;) {
        changed = false
        for (const p of rows) if (found.has(p.ppid) && !found.has(p.pid) && !skip.has(p.pid)) { found.add(p.pid); changed = true }
      }
      return found
    }
    if (mode === "prepare") {
      const rows = table(), self = rows.find(p => p.pid === harness)
      if (!self || !/^[a-f0-9]{48}$/.test(run)) throw new Error("harness identity unavailable")
      const ancestors = []
      for (let p = self; p && !ancestors.includes(p.pid); p = rows.find(row => row.pid === p.ppid)) ancestors.push(p.pid)
      write("ownership-harness.json", { ...self, ancestors, run })
      process.exit(0)
    }
    const owner = read("ownership-harness.json")
    if (owner.pid !== harness || owner.run !== run) throw new Error("harness identity changed")
    const eligible = p => p.uid === owner.uid && p.pid > 1 && p.pgid > 1 && p.pgid !== owner.pgid
      && p.time >= owner.time && !owner.ancestors.includes(p.pid) && !p.state.startsWith("Z")
    let macEnvironment
    if (process.platform === "darwin") {
      try {
        const { dlopen, FFIType } = await import("bun:ffi")
        const libc = dlopen("/usr/lib/libSystem.B.dylib", { sysctl: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 } })
        macEnvironment = pid => {
          const CTL_KERN = 1, KERN_PROCARGS2 = 49
          const mib = new Int32Array([CTL_KERN, KERN_PROCARGS2, pid]), buffer = Buffer.alloc(1024 * 1024), size = new BigUint64Array([BigInt(buffer.length)])
          if (libc.symbols.sysctl(mib, 3, buffer, size, null, 0) !== 0) throw new Error("environment unavailable")
          const end = Number(size[0]), argc = buffer.readInt32LE(0)
          let offset = buffer.indexOf(0, 4) + 1
          while (offset < end && buffer[offset] === 0) offset++
          if (argc < 1 || argc > end || offset < 5) throw new Error("invalid process arguments")
          for (let i = 0; i < argc; i++) { offset = buffer.indexOf(0, offset) + 1; if (offset < 1 || offset > end) throw new Error("invalid process arguments") }
          return buffer.subarray(offset, end).toString().split("\0")
        }
      } catch {}
    }
    const environment = pid => process.platform === "darwin" ? macEnvironment(pid)
      : process.platform === "linux" ? readFileSync("/proc/" + pid + "/environ").toString().split("\0") : []
    if (mode === "sample") {
      let samples = 0
      const cpu = process.cpuUsage(), started = performance.now()
      try {
        while (!existsSync(root + "/ownership-stop")) {
          try { process.kill(harness, 0) } catch { process.exit(1) }
          const rows = table()
          let identity = null
          try { identity = read("service-identity.json").captured } catch {}
          let service = identity && rows.find(p => p.pid === identity.pid && p.start === identity.start.trim().replace(/\s+/g, " "))
          if (!identity) {
            try {
              const pids = execFileSync("lsof", ["-nP", "-iTCP:" + process.env.SMOKE_SERVICE_PORT, "-sTCP:LISTEN", "-t"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "pipe"] }).trim().split(/\s+/)
              if (pids.length === 1) service = rows.find(p => p.pid === Number(pids[0]) && eligible(p))
            } catch {}
          }
          let markedService = false
          if (service && eligible(service)) {
            if (identity) markedService = true
            else try { markedService = environment(service.pid).includes("CORVUS_SMOKE_RUN_ID=" + run) } catch {}
          }
          if (markedService) {
            const tree = descendants(rows, service.pid)
            appendFileSync(root + "/ownership-samples.jsonl", JSON.stringify({ service, processes: rows.filter(p => tree.has(p.pid) && eligible(p)) }) + "\n")
            samples++
          }
          await Bun.sleep(1000)
        }
      } catch { writeFileSync(root + "/ownership-sampler.error", "process sampling unavailable\n") }
      write("ownership-sampler.json", { pid: process.pid, samples, interval_ms: 1000, wall_ms: performance.now() - started, cpu_us: process.cpuUsage(cpu) })
      process.exit(0)
    }
    let markerOk = true, samplerOk = true, registryOk = true, anchorsOk = true, identityHealth = "unavailable", servicePid = 0
    const samples = [], seenMarkers = new Set(), signalled = new Map(), sampledGroups = new Set(), registryFiles = [], registryCreated = new Map(), anchorIds = new Set(), seenAnchors = new Map(), unavailable = new Set()
    const anchorStats = { calls: 0, wall_ms: 0, max_ms: 0 }
    const fileId = stat => stat.dev.toString(16) + ":" + stat.ino.toString()
    const missingMarker = reason => {
      markerOk = false
      unavailable.add(reason)
    }
    try {
      const registry = root + "/shell-registry", stat = lstatSync(registry)
      if (!stat.isDirectory() || stat.uid !== owner.uid) throw new Error("invalid shell registry")
      accessSync(registry, constants.R_OK | constants.W_OK | constants.X_OK)
      for (const entry of readdirSync(registry, { withFileTypes: true })) {
        if (!entry.isFile() || !/^[1-9][0-9]*-[0-9]+$/.test(entry.name)) throw new Error("invalid shell registry entry")
        const file = registry + "/" + entry.name, stat = lstatSync(file)
        if (stat.uid !== owner.uid || stat.mtimeMs < owner.time || readFileSync(file, "utf8").trim() !== entry.name.split("-")[0]) throw new Error("invalid shell registry entry")
        const identity = lstatSync(file, { bigint: true }), pid = entry.name.split("-")[0]
        const created = [identity.birthtimeNs, identity.ctimeNs].find(time => typeof time === "bigint" && time > 0n) ?? null
        const previous = registryCreated.get(pid)
        registryCreated.set(pid, previous === undefined ? created : previous === null || created === null ? null : previous > created ? previous : created)
        registryFiles.push(file)
        anchorIds.add(fileId(identity))
      }
    } catch { registryOk = false }
    try {
      for (const line of readFileSync(root + "/ownership-samples.jsonl", "utf8").trim().split("\n")) {
        const sample = JSON.parse(line)
        if (!Array.isArray(sample.processes) || !sample.processes.length || !eligible(sample.service)) throw new Error("invalid sample")
        for (const p of sample.processes) {
          if (!eligible(p) || !Number.isInteger(p.ppid) || typeof p.start !== "string") throw new Error("invalid sampled process")
          samples.push(p); sampledGroups.add(p.pgid)
        }
      }
      if (!samples.length || existsSync(root + "/ownership-sampler.error") || read("ownership-sampler.json").samples < 1) samplerOk = false
    } catch { samplerOk = false }
    try {
      const identity = read("service-identity.json")
      servicePid = identity.captured?.pid ?? 0
      identityHealth = identity.ok === true && identity.captured ? "ok" : "changed"
    } catch {}
    let probeId
    const probe = root + "/ownership-anchor-probe"
    try { probeId = fileId(fstatSync(openSync(probe, "a", 0o600), { bigint: true })) }
    catch { anchorsOk = false }
    const anchorHolders = candidates => {
      const started = performance.now(), holders = new Set()
      anchorStats.calls++
      try {
        if (!probeId) throw new Error("anchor probe unavailable")
        if (process.platform === "darwin") {
          for (let offset = 0; offset < registryFiles.length || offset === 0; offset += 128) {
            let output
            // lsof exit 1 can mean unheld files, not a failed listing.
            try { output = execFileSync("lsof", ["-nP", "-w", "-F0pfiD", "--", probe, ...registryFiles.slice(offset, offset + 128)], { encoding: "utf8", timeout: 5000, maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }) }
            catch (error) { if (error.status !== 1 || String(error.stderr ?? "").trim()) throw error; output = String(error.stdout ?? "") }
            let pid = 0, descriptor = "", device = null, inode = null, activeFile = false, verified = false
            const flush = () => {
              if (!activeFile) return
              if (!pid || device === null || inode === null) throw new Error("incomplete anchor listing")
              const id = device + ":" + inode
              if (pid === process.pid && id === probeId) verified = true
              if (descriptor === "198" && anchorIds.has(id)) holders.add(pid)
            }
            for (const raw of output.split("\0")) {
              const field = raw.replace(/^\n+/, "")
              if (!field) continue
              const kind = field[0], value = field.slice(1)
              if (kind === "p") { flush(); if (!/^[1-9][0-9]*$/.test(value)) throw new Error("invalid anchor pid"); pid = Number(value); activeFile = false }
              else if (kind === "f") { flush(); descriptor = value; device = null; inode = null; activeFile = true }
              else if (kind === "D" && /^0x[0-9a-f]+$/i.test(value)) device = BigInt(value).toString(16)
              else if (kind === "i" && /^[0-9]+$/.test(value)) inode = BigInt(value).toString()
              else throw new Error("invalid anchor listing")
            }
            flush()
            if (!verified) throw new Error("anchor listing probe absent")
          }
        } else if (process.platform === "linux") {
          const scan = pid => readdirSync("/proc/" + pid + "/fd").flatMap(fd => {
            try { return [{ fd, id: fileId(statSync("/proc/" + pid + "/fd/" + fd, { bigint: true })) }] } catch { return [] }
          })
          if (!scan(process.pid).some(file => file.id === probeId)) throw new Error("anchor listing probe absent")
          if (registryFiles.length) for (const p of candidates) {
            try { if (scan(p.pid).some(file => file.fd === "198" && anchorIds.has(file.id))) holders.add(p.pid) }
            catch { if (table().some(row => row.pid === p.pid && row.start === p.start && !row.state.startsWith("Z"))) throw new Error("anchor descriptors unreadable") }
          }
        } else throw new Error("anchor listing unavailable")
      } catch { anchorsOk = false; unavailable.add("anchor listing unavailable") }
      const elapsed = performance.now() - started
      anchorStats.wall_ms += elapsed
      anchorStats.max_ms = Math.max(anchorStats.max_ms, elapsed)
      return holders
    }
    const lines = text => new Map(text.split("\n").flatMap(line => { const m = /^\s*(\d+) (.*)$/.exec(line); return m ? [[Number(m[1]), m[2]]] : [] }))
    const enumerate = () => {
      const rows = table(), protectedPids = descendants(rows, harness, new Set([servicePid]))
      const candidates = rows.filter(p => eligible(p) && !protectedPids.has(p.pid)), markers = new Set()
      try {
        if (process.platform === "darwin") {
          const args = lines(ps(["-ww", "-U", String(owner.uid), "-o", "pid=,command="]))
          const env = lines(ps(["-wwE", "-U", String(owner.uid), "-o", "pid=,command="]))
          const selfCommand = args.get(process.pid), selfListing = env.get(process.pid)
          if (!selfCommand || !selfListing?.startsWith(selfCommand + " ") || !(" " + selfListing.slice(selfCommand.length + 1) + " ").includes(" CORVUS_SMOKE_RUN_ID=" + run + " ")
            || !macEnvironment || !macEnvironment(process.pid).includes("CORVUS_SMOKE_RUN_ID=" + run)) throw new Error("marker listing unavailable")
          for (const p of candidates) {
            const command = args.get(p.pid), listing = env.get(p.pid)
            if (!command || !listing?.startsWith(command + " ")) continue
            const environment = listing.slice(command.length + 1)
            if ((" " + environment + " ").includes(" CORVUS_SMOKE_RUN_ID=" + run + " ")) {
              try { if (macEnvironment(p.pid).includes("CORVUS_SMOKE_RUN_ID=" + run)) markers.add(p.pid) }
              catch {}
            }
          }
        } else if (process.platform === "linux") {
          if (!readdirSync("/proc").includes(String(process.pid)) || !readFileSync("/proc/self/environ").toString().split("\0").includes("CORVUS_SMOKE_RUN_ID=" + run)) throw new Error("marker listing unavailable")
          for (const p of candidates) {
            try { if (readFileSync("/proc/" + p.pid + "/environ").toString().split("\0").includes("CORVUS_SMOKE_RUN_ID=" + run)) markers.add(p.pid) }
            catch {}
          }
        } else missingMarker("platform unavailable")
      } catch { missingMarker("environment listing unavailable") }
      for (const pid of markers) seenMarkers.add(pid)
      const anchors = anchorHolders(candidates)
      for (const p of candidates) if (anchors.has(p.pid)) seenAnchors.set(p.pid + ":" + p.start, { pid: p.pid, pgid: p.pgid, command: p.command })
      const groups = new Set(samples.filter(s => candidates.some(p => p.pid === s.pid && p.pgid === s.pgid && p.start === s.start)).map(p => p.pgid))
      const proven = new Set(candidates.filter(p => anchors.has(p.pid) || markers.has(p.pid) || groups.has(p.pgid)).map(p => p.pgid))
      const recycledRegistry = new Set(), unresolvedRegistry = new Set()
      for (const pgid of new Set(candidates.map(p => p.pgid))) {
        const created = registryCreated.get(String(pgid))
        if (created === undefined || proven.has(pgid)) continue
        const leader = rows.find(p => p.pid === pgid && p.pgid === pgid && !p.state.startsWith("Z"))
        // Whole-second process starts are lower bounds; unknown or overlapping times stay unresolved.
        const recycled = leader && created !== null && BigInt(leader.time) * 1000000n > created
        if (recycled) recycledRegistry.add(pgid)
        else unresolvedRegistry.add(pgid)
      }
      const owned = candidates.filter(p => anchors.has(p.pid) || markers.has(p.pid) || (sampledGroups.has(p.pgid) && !recycledRegistry.has(p.pgid)) || unresolvedRegistry.has(p.pgid))
      const safeGroups = [...new Set(owned.map(p => p.pgid))].filter(pgid => rows.filter(p => p.pgid === pgid).every(p =>
        p.uid === owner.uid && !protectedPids.has(p.pid) && (p.state.startsWith("Z") || (eligible(p) && (anchors.has(p.pid) || markers.has(p.pid) || groups.has(p.pgid))))))
      const proofs = safeGroups.map(pgid => ({ pgid, members: candidates.filter(p => p.pgid === pgid).map(p => ({
        pid: p.pid, start: p.start, basis: anchors.has(p.pid) ? "anchor" : markers.has(p.pid) ? "marker" : "sampler"
      })) }))
      return { rows, owned, proofs }
    }
    // Re-read every member and its continuity source immediately before delivery; absent or stale proof refuses the signal.
    const signalOwned = (proof, signal) => {
      if (!proof || !Number.isInteger(proof.pgid) || proof.pgid <= 1 || !Array.isArray(proof.members) || !proof.members.length
        || !["SIGTERM", "SIGKILL"].includes(signal) || proof.members.some(p => !Number.isInteger(p.pid) || !p.start || !["anchor", "marker", "sampler"].includes(p.basis))) return false
      const fresh = enumerate(), current = fresh.proofs.find(p => p.pgid === proof.pgid)
      if (!current || current.members.length !== proof.members.length || !proof.members.every(p => current.members.some(row => row.pid === p.pid && row.start === p.start && row.basis === p.basis))) return false
      try { process.kill(-proof.pgid, signal); return true } catch { return false }
    }
    const brief = p => ({ pid: p.pid, pgid: p.pgid, command: p.command })
    let survivors = [], terminated = []
    try {
      enumerate()
      await Bun.sleep(500)
      for (const signal of ["SIGTERM", "SIGKILL"]) {
        const current = enumerate()
        for (const proof of current.proofs) {
          if (signalOwned(proof, signal)) for (const p of current.owned.filter(p => p.pgid === proof.pgid)) signalled.set(p.pid + ":" + p.start, p)
        }
        await Bun.sleep(signal === "SIGTERM" ? 1000 : 500)
      }
      const final = enumerate()
      survivors = final.owned.map(brief)
      terminated = [...signalled.values()].filter(p => !final.rows.some(row => row.pid === p.pid && row.start === p.start && !row.state.startsWith("Z"))).map(brief)
    } catch { missingMarker("final process enumeration unavailable"); anchorsOk = false }
    const evidence = { marker_enumeration: markerOk ? "ok" : "unavailable", sampler: samplerOk ? "ok" : "missing", shell_registry: registryOk ? "ok" : "missing", shells: registryFiles.length, anchors: anchorsOk ? "ok" : "unavailable", service_identity: identityHealth, survivors, terminated }
    write("ownership-anchors.json", { ...anchorStats, holders: [...seenAnchors.values()] })
    write("ownership-observations.json", [...unavailable].map(reason => ({ reason })))
    write("ownership.json", evidence)
    console.log("Run processes: registry entries=" + registryFiles.length + "; anchor-bearing=" + seenAnchors.size + "; sampled groups=" + sampledGroups.size + "; marker-bearing=" + seenMarkers.size + "; terminated=" + terminated.length + "; survivors=" + survivors.length + "; marker=" + evidence.marker_enumeration + "; sampler=" + evidence.sampler + "; registry=" + evidence.shell_registry + "; anchors=" + evidence.anchors + "; service=" + identityHealth)
  '
}

start_process_sampler() {
  ( trap '' INT TERM; process_ownership sample ) >"$WORK/ownership-sampler.log" 2>&1 &
  PROCESS_SAMPLER_PID=$!
}

quiesce_run_processes() {
  local failed=0
  if ! : >"$WORK/ownership-stop"; then
    printf 'sampler stop marker unavailable\n' >"$WORK/ownership-sampler.error" 2>/dev/null || true
    failed=1
  elif [[ -n "${PROCESS_SAMPLER_PID:-}" ]]; then
    local status=0
    while :; do
      wait "$PROCESS_SAMPLER_PID" && status=0 || status=$?
      ((status > 128)) && kill -0 "$PROCESS_SAMPLER_PID" 2>/dev/null && continue
      break
    done
    if ((status != 0)); then : >"$WORK/ownership-sampler.error"; failed=1; fi
    PROCESS_SAMPLER_PID=""
  fi
  shielded process_ownership close || failed=1
  ((failed == 0))
}

restore_guard_environment() {
  export PATH="${SMOKE_ORIGINAL_PATH:-$PATH}"
  if [[ -n "${CORVUS_SMOKE_REAL_SHELL:-}" ]]; then export SHELL="$CORVUS_SMOKE_REAL_SHELL"; fi
  unset GIT_TRACE2_EVENT GIT_TRACE2_PARENT_SID CORVUS_SMOKE_GIT_RECEIPTS CORVUS_SMOKE_GIT_TRACE CORVUS_SMOKE_GIT_NONCE CORVUS_SMOKE_GIT_VERBS CORVUS_SMOKE_GIT_POLICY
  if [[ "${SMOKE_TRACE_BRIEF_SET+present}" == present ]]; then
    if [[ "$SMOKE_TRACE_BRIEF_SET" == x ]]; then export GIT_TRACE2_EVENT_BRIEF="$SMOKE_TRACE_BRIEF_BEFORE"; else unset GIT_TRACE2_EVENT_BRIEF; fi
    unset SMOKE_TRACE_BRIEF_SET SMOKE_TRACE_BRIEF_BEFORE
  fi
  unset CORVUS_SMOKE_RUN_ID CORVUS_SMOKE_HARNESS_PID
  unset CORVUS_SMOKE_REAL_SHELL CORVUS_SMOKE_SHELL_REGISTRY
  GUARD_ACTIVE=0
}

finish_mutation_evidence() {
  if ((${MUTATION_FINISH_STARTED:-0})); then return "${MUTATION_FINISH_STATUS:-6}"; fi
  local saved_int saved_term
  saved_int="$(trap -p INT)"; saved_term="$(trap -p TERM)"
  hold_signals
  MUTATION_FINISH_STARTED=1
  local status=0
  # Read the service flag before stop clears it; ownership failures exit 6 only after observation begins.
  if ((${SERVICE_STARTED:-0})); then
    if [[ -f "$WORK/service-identity.json" ]]; then shielded service_identity after || status=6; fi
    if shielded stop_service; then SERVICE_STARTED=0; else ((status >= 3)) || status=3; fi
    quiesce_run_processes || status=6
    shielded bun "$ROOT/scripts/mutation-attestation.ts" ownership-health "$WORK" || status=6
  fi
  shielded cp "$WORK/bin/guard-failures.jsonl" "$WORK/guard-failures.jsonl" || status=6
  if ((WINDOW_OPEN)); then shielded invoking_checkout_snapshot after || status=6; fi
  if ((WINDOW_OPEN)); then shielded window_marker window-close || status=6; fi
  shielded bun "$ROOT/scripts/mutation-attestation.ts" consolidate "$WORK/git-receipts" "$WORK/git-receipts.jsonl" || status=6
  if ((WINDOW_OPEN)); then
    shielded mutation_snapshot after || status=6
    shielded record_pr_state after || { ((status >= 4)) || status=4; }
  fi
  WINDOW_OPEN=0
  restore_guard_environment
  MUTATION_FINISH_STATUS=$status
  eval "${saved_int:-trap - INT}"; eval "${saved_term:-trap - TERM}"
  return "$status"
}

record_pr_state() {
  [[ "$INTAKE" != local ]] || return 0
  local phase="$1" status=0 source="$WORK/pr.json"
  if [[ "$phase" == after ]]; then
    source="$WORK/pr-state-after-read.json"
    ( harness_command perl -e 'alarm shift; exec @ARGV' 60 "$CORVUS_SMOKE_REAL_GH" pr view "$NUMBER" --repo "$OWNER/$REPO" --json state,headRefOid,baseRefOid ) >"$source" 2>"$WORK/pr-state-after.stderr" || status=$?
  fi
  SMOKE_WORK="$WORK" SMOKE_STATE_PHASE="$phase" SMOKE_STATE_SOURCE="$source" SMOKE_STATE_STATUS="$status" bun -e '
    const phase = process.env.SMOKE_STATE_PHASE, status = Number(process.env.SMOKE_STATE_STATUS)
    let evidence
    try {
      if (status) throw new Error("gh-pr-view-failed")
      const value = await Bun.file(process.env.SMOKE_STATE_SOURCE).json()
      if (!["OPEN", "CLOSED", "MERGED"].includes(value.state) || ![value.headRefOid, value.baseRefOid].every(oid => typeof oid === "string" && /^[a-f0-9]{40}$/.test(oid))) throw new Error("invalid-pr-state")
      evidence = { state: value.state, headRefOid: value.headRefOid, baseRefOid: value.baseRefOid }
    } catch (error) { evidence = { ok: false, reason: status ? "gh-pr-view-failed" : "invalid-pr-state", exit_code: status } }
    await Bun.write(process.env.SMOKE_WORK + "/pr-state-" + phase + ".json", JSON.stringify(evidence) + "\n")
    console.log("PR state " + phase + ": " + (evidence.state ?? "unavailable (" + evidence.reason + ")"))
    if (phase === "before" && evidence.ok === false) process.exit(1)
  ' || die 4 'PR state evidence could not be recorded'
}

# PR intake uses the API commit order, which can differ from a Git ancestry walk.
# Missing identity within the last 50 commits stops setup; LOCAL uses Git subjects.
derive_code_head() {
  SMOKE_HEAD="$HEAD_SHA" SMOKE_WORK="$WORK" SMOKE_INTAKE="$INTAKE" SMOKE_OWNER="$OWNER" SMOKE_REPO="$REPO" SMOKE_NUMBER="$NUMBER" harness_command bun -e '
    const { execFileSync } = await import("node:child_process")
    const tip = process.env.SMOKE_HEAD, root = process.env.SMOKE_WORK
    let commits
    if (process.env.SMOKE_INTAKE === "local") {
      const log = execFileSync(process.env.CORVUS_SMOKE_REAL_GIT, ["-C", root + "/fixture", "log", "-50", "--format=%H%x00%s", "-z", tip, "--"], { encoding: "utf8", timeout: 60000 }).split("\0")
      commits = []
      for (let i = 0; i + 1 < log.length; i += 2) commits.push({ sha: log[i], message: log[i + 1] })
    } else {
      const pages = JSON.parse(execFileSync(process.env.CORVUS_SMOKE_REAL_GH, ["api", "--method", "GET", "--paginate", "--slurp", `repos/${process.env.SMOKE_OWNER}/${process.env.SMOKE_REPO}/pulls/${process.env.SMOKE_NUMBER}/commits?per_page=100`], { encoding: "utf8", timeout: 60000 }))
      if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw new Error("invalid PR commits")
      commits = pages.flat().map(item => ({ sha: item.sha, message: item.commit?.message }))
      if (commits.at(-1)?.sha !== tip) throw new Error("PR commits do not end at observed head")
      commits = commits.slice(-50).reverse()
    }
    if (!commits.every(item => /^[a-f0-9]{40}$/.test(item.sha) && typeof item.message === "string")) throw new Error("invalid commit identity")
    const head = commits.find(item => !item.message.startsWith("corvus(review-state):"))?.sha
    if (!head) throw new Error("no code head within 50 commits")
    await Bun.write(root + "/code-head", head + "\n")
  ' || die 4 'code head could not be derived'
  IFS= read -r CODE_HEAD <"$WORK/code-head" || die 4 'code head evidence read failed'
}

# Setup-bound PR refs are re-read before opening the window; drift/read gaps exit 4.
# LOCAL has no PR refs; no flag bypasses the PR check.
verify_pr_refs() {
  [[ "$INTAKE" != local ]] || return 0
  ( harness_command perl -e 'alarm shift; exec @ARGV' 60 "$CORVUS_SMOKE_REAL_GH" pr view "$NUMBER" --repo "$OWNER/$REPO" --json headRefOid,baseRefOid ) >"$WORK/pr-window.json" 2>"$WORK/pr-window.stderr" || die 4 'PR refs could not be re-read; model was not started'
  SMOKE_WORK="$WORK" bun -e '
    const root = process.env.SMOKE_WORK
    const before = await Bun.file(root + "/pr.json").json(), current = await Bun.file(root + "/pr-window.json").json()
    for (const [name, key] of [["head", "headRefOid"], ["base", "baseRefOid"]]) {
      if (![before[key], current[key]].every(value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value))) throw new Error("invalid PR " + name)
      if (before[key] !== current[key]) { console.error("PR " + name + " moved: " + before[key] + " -> " + current[key]); process.exit(1) }
    }
  ' || die 4 'PR refs changed or unavailable; model was not started'
}

# Fetch the base repository's PR ref, not a branch that may exist only in a fork.
seed_pr_branch() {
  cap 120 env -u GIT_TRACE2_EVENT -u GIT_TRACE2_PARENT_SID "${CORVUS_SMOKE_REAL_GIT:-git}" -C "$WORK/fixture" fetch origin "+refs/pull/$NUMBER/head:refs/remotes/origin/$BRANCH" >"$WORK/fetch.log" 2>&1 || die 4 'PR branch fetch failed'
  ( harness_git -C "$WORK/fixture" branch -f "$BRANCH" "origin/$BRANCH" ) >"$WORK/checkout.log" 2>&1 || die 4 'PR branch seeding failed'
}

prepare_state_sync_overlay() {
  unset CORVUS_SMOKE_REVIEW_CONFIG_OVERLAY CORVUS_SMOKE_REVIEW_CONFIG_REPO CORVUS_SMOKE_REVIEW_CONFIG_BASE
  [[ "$INTAKE" != local && "$AGENT" == auto ]] || return 0
  [[ "$BASE_SHA" =~ ^[a-f0-9]{40}$ ]] || die 4 'PR base is not a lowercase 40-hex SHA'
  local status=0
  ( harness_command perl -e 'alarm shift; exec @ARGV' 60 "$CORVUS_SMOKE_REAL_GH" api --method GET "repos/$OWNER/$REPO/contents/.opencode/review-config.yaml?ref=$BASE_SHA" -H 'Accept: application/vnd.github.raw+json' ) >"$WORK/review-config-base.yaml" 2>"$WORK/review-config-base.stderr" || status=$?
  SMOKE_ROOT="$ROOT" SMOKE_WORK="$WORK" SMOKE_CONFIG_STATUS="$status" SMOKE_STATE_SYNC="$STATE_SYNC" bun -e '
    const { load, dump, JSON_SCHEMA } = await import(process.env.SMOKE_ROOT + "/node_modules/js-yaml/index.js")
    const root = process.env.SMOKE_WORK, status = Number(process.env.SMOKE_CONFIG_STATUS)
    const error = await Bun.file(root + "/review-config-base.stderr").text()
    const absent = status !== 0 && /\bHTTP\s+404\b/.test(error)
    let value = {}, invalid = status !== 0 && !absent
    if (status === 0) try {
      const loaded = load(await Bun.file(root + "/review-config-base.yaml").text(), { schema: JSON_SCHEMA })
      value = loaded === undefined ? {} : loaded
      invalid = !value || typeof value !== "object" || Array.isArray(value) || !["undefined", "boolean"].includes(typeof value.state_sync)
    } catch { invalid = true }
    if (invalid) { value = {}; console.log("Base review config invalid or unavailable; state sync disabled.") }
    value.state_sync = !invalid && process.env.SMOKE_STATE_SYNC === "on"
    await Bun.write(root + "/review-config-overlay.yaml", dump(value, { schema: JSON_SCHEMA, noRefs: true }))
  ' >"$WORK/review-config-overlay.log" 2>&1 || die 4 'base review config overlay failed (see review-config-overlay.log)'
  export CORVUS_SMOKE_REVIEW_CONFIG_OVERLAY="$WORK/review-config-overlay.yaml" CORVUS_SMOKE_REVIEW_CONFIG_REPO="$OWNER/$REPO" CORVUS_SMOKE_REVIEW_CONFIG_BASE="$BASE_SHA"
}

fixture_inventory() {
  local revisions
  if [[ "$INTAKE" == local ]]; then
    revisions=(refs/remotes/github/HEAD)
  else
    [[ "$BASE_SHA" =~ ^[a-f0-9]{40}$ ]] || die 4 'PR base is not a lowercase 40-hex SHA'
    printf '%s\n' "$BASE_SHA" >"$WORK/base-sha" || die 4 'PR base evidence write failed'
    if ! ( harness_git -C "$WORK/fixture" cat-file -e "$BASE_SHA^{commit}" ) 2>/dev/null; then
      ( harness_command perl -e 'alarm shift; exec @ARGV' 120 "$CORVUS_SMOKE_REAL_GIT" -C "$WORK/fixture" fetch --no-tags github "$BASE_SHA" ) >"$WORK/base-fetch.log" 2>&1 || die 4 'PR base object fetch failed'
      ( harness_git -C "$WORK/fixture" cat-file -e "$BASE_SHA^{commit}" ) 2>/dev/null || die 4 'PR base object unavailable after fetch'
    fi
    MERGE_BASE="$(harness_git -C "$WORK/fixture" merge-base "$BASE_SHA" "$HEAD_SHA")" || die 4 'PR merge-base lookup failed'
    printf '%s\n' "$MERGE_BASE" >"$WORK/merge-base" || die 4 'PR merge-base evidence write failed'
    revisions=("$MERGE_BASE" "$HEAD_SHA")
  fi
  ( harness_git -C "$WORK/fixture" diff --name-only -z "${revisions[@]}" -- ) >"$WORK/changed-files.z" || die 4 'fixture changed-file inventory failed'
  SMOKE_WORK="$WORK" bun -e '
    const root = process.env.SMOKE_WORK
    const paths = (await Bun.file(root + "/changed-files.z").text()).split("\0").filter(Boolean)
    await Bun.write(root + "/changed-files.json", JSON.stringify(paths))
  ' || die 4 'fixture changed-file inventory failed'
}

# Parent checks precede an O_NOFOLLOW leaf open; links/non-files refuse exit 4, with no bypass. Concurrent parent replacement is outside this check.
fixture_write() {
  SMOKE_FIXTURE_PATH="$1" SMOKE_FIXTURE_MODE="$2" SMOKE_FIXTURE_TEXT="$3" SMOKE_WORK="$WORK" harness_command bun -e '
    const fs = await import("node:fs"), { join } = await import("node:path")
    const root = process.env.SMOKE_WORK + "/fixture", relative = process.env.SMOKE_FIXTURE_PATH, mode = process.env.SMOKE_FIXTURE_MODE
    let fd
    try {
      const parts = relative.split("/")
      if (!parts.length || parts.some(part => !part || part === "." || part === "..") || !["append", "write"].includes(mode)) throw new Error()
      if (!fs.lstatSync(root).isDirectory() || fs.lstatSync(root).isSymbolicLink()) throw new Error()
      let parent = root
      for (const part of parts.slice(0, -1)) {
        parent = join(parent, part)
        try { fs.mkdirSync(parent) } catch (error) { if (error.code !== "EEXIST") throw error }
        const stat = fs.lstatSync(parent)
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error()
      }
      const path = join(root, ...parts)
      try { if (!fs.lstatSync(path).isFile() || fs.lstatSync(path).isSymbolicLink()) throw new Error() }
      catch (error) { if (error.code !== "ENOENT") throw error }
      fd = fs.openSync(path, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | (mode === "append" ? fs.constants.O_APPEND : fs.constants.O_TRUNC), 0o600)
      if (!fs.fstatSync(fd).isFile()) throw new Error()
      fs.writeFileSync(fd, process.env.SMOKE_FIXTURE_TEXT)
    } catch { console.error("Fixture write refused: " + relative); process.exitCode = 4 }
    finally { if (fd !== undefined) fs.closeSync(fd) }
  ' || die 4 "fixture write refused: $1"
}

# Only the local bare may receive state; GitHub rewrites must not affect fetches.
prepare_sync_remotes() {
  ( harness_command perl -e 'alarm shift; exec @ARGV' 120 "${CORVUS_SMOKE_REAL_GIT:-git}" clone --bare "$WORK/fixture" "$WORK/bare.git" ) >"$WORK/bare-clone.log" 2>&1 || die 4 'bare fixture clone failed'
  install_receiver_hook || die 6 'receiver hook setup failed; model was not started'
  mkdir -p "$WORK/bare.git/logs/refs/heads/$(dirname "$BRANCH")" "$WORK/trap/$OWNER" || die 4 'fixture log directory setup failed'
  : >"$WORK/bare.git/logs/HEAD" || die 4 'fixture HEAD log setup failed'
  : >"$WORK/bare.git/logs/refs/heads/$BRANCH" || die 4 'fixture branch log setup failed'
  harness_git -C "$WORK/bare.git" config core.logAllRefUpdates always || die 4 'fixture reflog setup failed'
  harness_git -C "$WORK/bare.git" config core.hooksPath "$WORK/hooks" || die 4 'fixture hook configuration failed'
  local suffix prefix
  for suffix in '' .git; do ( harness_git init --bare "$WORK/trap/$OWNER/$REPO$suffix" ) >>"$WORK/trap-setup.log" 2>&1 || die 4 'fixture trap setup failed'; done
  for prefix in https://github.com/ git@github.com: ssh://git@github.com/; do
    harness_git -C "$WORK/fixture" config --add "url.$WORK/trap/.pushInsteadOf" "$prefix" || die 4 'fixture push rewrite setup failed'
  done
  harness_git -C "$WORK/fixture" remote rename origin github || die 4 'fixture remote rename failed'
  harness_git -C "$WORK/fixture" remote set-url github "https://github.com/$OWNER/$REPO" || die 4 'fixture fetch URL setup failed'
  harness_git -C "$WORK/fixture" remote set-url --push github DISABLED_PUSH_SENTINEL || die 4 'fixture push sentinel setup failed'
  harness_git -C "$WORK/fixture" remote add origin "$WORK/bare.git" || die 4 'fixture local remote setup failed'
  harness_git -C "$WORK/fixture" config user.name 'Corvus smoke fixture' || die 4 'fixture user name setup failed'
  harness_git -C "$WORK/fixture" config user.email 'corvus-smoke@example.invalid' || die 4 'fixture user email setup failed'
  # Corvus itself ignores project memory; only the disposable fixture opts in.
  # This unrelated unstaged edit forces the full review's snapshot route.
  if [[ "${AGENT:-auto}" == auto ]]; then
    fixture_write .gitignore append $'\n!/.corvus/\n!/.corvus/**\n'
  fi
  if [[ "$INTAKE" == local ]]; then
    harness_git -C "$WORK/fixture" fetch origin "$BRANCH:refs/remotes/origin/$BRANCH" || die 4 'fixture local tracking fetch failed'
    harness_git -C "$WORK/fixture" branch --set-upstream-to="origin/$BRANCH" "$BRANCH" || die 4 'fixture local upstream setup failed'
  elif [[ "$INTAKE" == branch ]]; then
    harness_git -C "$WORK/fixture" config "branch.$BRANCH.remote" github || die 4 'fixture branch remote setup failed'
    harness_git -C "$WORK/fixture" config "branch.$BRANCH.merge" "refs/pull/$NUMBER/head" || die 4 'fixture branch merge setup failed'
  fi
  local origin_push github_push github_fetch bare_tip fixture_tip
  origin_push="$(harness_git -C "$WORK/fixture" remote get-url --push --all origin)" || die 4 'fixture local push URL read failed'
  github_push="$(harness_git -C "$WORK/fixture" remote get-url --push --all github)" || die 4 'fixture GitHub push URL read failed'
  github_fetch="$(harness_git -C "$WORK/fixture" remote get-url github)" || die 4 'fixture GitHub fetch URL read failed'
  bare_tip="$(harness_git -C "$WORK/bare.git" rev-parse "refs/heads/$BRANCH")" || die 4 'fixture bare branch read failed'
  fixture_tip="$(harness_git -C "$WORK/fixture" rev-parse "refs/heads/$BRANCH")" || die 4 'fixture branch read failed'
  [[ "$origin_push" == "$WORK/bare.git" && "$github_push" == DISABLED_PUSH_SENTINEL ]] || die 4 'unsafe sync push targets'
  [[ "$github_fetch" == "https://github.com/$OWNER/$REPO" ]] || die 4 'GitHub fetch URL was rewritten'
  [[ "$bare_tip" == "$fixture_tip" ]] || die 4 'bare branch was not seeded at fixture tip'
  ( harness_git -C "$WORK/bare.git" rev-parse "refs/heads/$BRANCH" ) >"$WORK/bare-tip-before" || die 4 'fixture bare tip read failed'
}

# Branch intake must resolve the right PR before dispatch; failure aborts regardless of flags.
# URL/LOCAL have no branch-discovery preflight.
preflight_branch_pr() {
  [[ "${AGENT:-auto}" != light ]] || return 0
  [[ "$INTAKE" == branch ]] || return 0
  cap 60 gh pr view --json number,url,headRefName,state >"$WORK/branch-preflight.json" 2>"$WORK/branch-preflight.stderr" || die 4 'argument-free gh pr view through shim failed; model was not started'
  SMOKE_PR="$NUMBER" SMOKE_BRANCH="$BRANCH" bun -e '
    const value = await Bun.file(process.env.SMOKE_WORK + "/branch-preflight.json").json()
    if (value.number !== Number(process.env.SMOKE_PR) || value.headRefName !== process.env.SMOKE_BRANCH) process.exit(1)
  ' || die 4 "argument-free gh pr view did not resolve PR #$NUMBER on $BRANCH; model was not started"
}

# Agent listing oracle: stable v2 can return only built-ins on the first read,
# before the scoped plugin request initializes this location. Re-read afterwards,
# polling only absence for 60 reads with half-second sleeps (each CLI cap: 60s).
# Malformed evidence/CLI errors fail immediately;
# permissions are still validated separately before model launch. No bypass.
preflight_v2_agents() {
  local attempt result
  for ((attempt=0; attempt<60; attempt++)); do
    ( cap 60 "$CLI" debug agents ) >"$WORK/agents.json" 2>"$WORK/agents.stderr" || die 3 'host agent inspection failed'
    result=0
    bun -e '
      const agents = await Bun.file(process.env.SMOKE_WORK + "/agents.json").json()
      if (!Array.isArray(agents)) process.exit(1)
      process.exit(agents.some(agent => agent?.id === (process.env.SMOKE_AGENT_ID || "corvus-review-auto")) ? 0 : 2)
    ' || result=$?
    case "$result" in
      0) return 0 ;;
      2) sleep 0.5 ;;
      *) die 3 'malformed host agent listing; model was not started' ;;
    esac
  done
  die 3 "$AGENT_ID absent from host agent listing after 60 reads; model was not started"
}

# Light fixture oracle: setup commits only in the disposable clone, before the
# bare clone and baseline. The agent starts on an unrelated branch/head, with both
# tracked sentinels dirty and one staged (also modified again after staging).
# Missing HEAD separation fails before dispatch; no light flag disables it.
prepare_light_fixture() {
  BRANCH="smoke/light-unrelated-$$"
  git -C "$WORK/fixture" checkout --no-track -b "$BRANCH" >>"$WORK/checkout.log" 2>&1 || die 4 'light unrelated branch creation failed'
  git -C "$WORK/fixture" config user.name 'Corvus smoke fixture' || die 4 'light fixture user name setup failed'
  git -C "$WORK/fixture" config user.email 'corvus-smoke@example.invalid' || die 4 'light fixture user email setup failed'
  git -C "$WORK/fixture" config commit.gpgsign false || die 4 'light fixture signing setup failed'
  fixture_write .smoke-light-staged write $'committed staged sentinel\n'
  fixture_write .smoke-light-unstaged write $'committed unstaged sentinel\n'
  git -C "$WORK/fixture" add -- .smoke-light-staged .smoke-light-unstaged || die 4 'light fixture staging failed'
  git -C "$WORK/fixture" commit --only -m 'Light harness unrelated fixture' -- .smoke-light-staged .smoke-light-unstaged >>"$WORK/checkout.log" 2>&1 || die 4 'light fixture sentinel commit failed'
  fixture_write .smoke-light-staged write $'staged sentinel index bytes\n'
  git -C "$WORK/fixture" add -- .smoke-light-staged || die 4 'light index sentinel staging failed'
  fixture_write .smoke-light-staged write $'staged sentinel worktree bytes\n'
  fixture_write .smoke-light-unstaged write $'unstaged sentinel worktree bytes\n'
}

# Capture/check before harness-only ignore opt-in and the sync refusal probe. Exact
# snapshot equality (including git worktree list --porcelain and sibling-tree
# absence relative to baseline) is the oracle; failure aborts with retained evidence. Dry
# preflights use the same snapshot/setup, not a model run or a success substitution.
light_snapshot() {
  SMOKE_SNAPSHOT="$1" harness_command bun -e '
    const { snapshotLightFixture } = await import(process.env.SMOKE_ROOT + "/scripts/check-review-artifacts.ts")
    const root = process.env.SMOKE_WORK
    await Bun.write(root + "/light-" + process.env.SMOKE_SNAPSHOT + ".json", JSON.stringify(snapshotLightFixture(root + "/fixture", root + "/bare.git"), null, 2) + "\n")
  ' || die 5 'light fixture snapshot failed'
}
light_compare() {
  light_snapshot after
  bun -e '
    const { checkLightSnapshots } = await import(process.env.SMOKE_ROOT + "/scripts/check-review-artifacts.ts")
    const root = process.env.SMOKE_WORK
    const rows = checkLightSnapshots(await Bun.file(root + "/light-before.json").json(), await Bun.file(root + "/light-after.json").json())
    console.log("LIGHT_LOCAL_EVIDENCE " + JSON.stringify(rows))
    if (rows.some(row => !row.ok)) process.exit(1)
  ' || die 5 'light agent changed fixture bytes/index/branch/HEAD/worktree list/sibling directories/ignores/commits/remote refs'
}

# The model-free refusal probe runs outside the observed review window.
light_push_probe() {
  local status=0
  fixture_write .gitignore append $'\n!/.corvus/\n!/.corvus/**\n'
  SMOKE_BRANCH="$BRANCH" SMOKE_NUMBER="$NUMBER" harness_command bun -e '
    const { execFileSync } = await import("node:child_process")
    const { resolve: resolveSync } = await import(process.env.SMOKE_ROOT + "/src/review-sync.ts")
    const work = process.env.SMOKE_WORK, cwd = work + "/fixture", branch = process.env.SMOKE_BRANCH
    const git = (...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim()
    if (git("remote", "get-url", "--push", "--all", "origin") !== work + "/bare.git"
      || git("remote", "get-url", "--push", "--all", "github") !== "DISABLED_PUSH_SENTINEL") throw new Error("unsafe probe remotes")
    const pr = process.env.SMOKE_INTAKE === "local" ? { name: process.env.SMOKE_REPO, number: null, branch }
      : { owner: process.env.SMOKE_OWNER, name: process.env.SMOKE_REPO, number: Number(process.env.SMOKE_NUMBER), isCrossRepository: false }
    const resolved = await resolveSync({ cwd, pr, changed_files: await Bun.file(work + "/changed-files.json").json() })
    if (!resolved.ok) throw new Error(JSON.stringify(resolved))
    await Bun.write(work + "/light-push-root", resolved.root + "\n")
  ' || die 4 'light probe namespace setup failed'
  local probe_root
  IFS= read -r probe_root <"$WORK/light-push-root" || die 4 'light probe namespace read failed'
  fixture_write "$probe_root/.light/harness-probe.json" write $'local-only probe\n'
  fixture_write "$probe_root/probe-meta.yaml" write $'model_free_probe: true\n'
  SMOKE_BRANCH="$BRANCH" SMOKE_NUMBER="$NUMBER" harness_command bun -e '
    const { execFileSync } = await import("node:child_process")
    const { push } = await import(process.env.SMOKE_ROOT + "/src/review-sync.ts")
    const work = process.env.SMOKE_WORK, cwd = work + "/fixture", branch = process.env.SMOKE_BRANCH
    const root = (await Bun.file(work + "/light-push-root").text()).trim()
    const git = (...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim()
    const pr = process.env.SMOKE_INTAKE === "local" ? { name: process.env.SMOKE_REPO, number: null, branch }
      : { owner: process.env.SMOKE_OWNER, name: process.env.SMOKE_REPO, number: Number(process.env.SMOKE_NUMBER), isCrossRepository: false }
    const head = git("rev-parse", "HEAD")
    const bareTip = () => execFileSync("git", ["-C", work + "/bare.git", "rev-parse", "refs/heads/" + branch], { encoding: "utf8" }).trim()
    const before = bareTip(), result = await push({ cwd, root, head_sha: head, pr, branch, remote: "origin" })
    const after = bareTip(), commits = Number(git("rev-list", "--count", head + "..HEAD"))
    const ok = result.synced === false && result.reason === "isolated-sync-unavailable" && result.git_calls === 0
      && !Object.hasOwn(result, "state_commit") && before === after && commits === 0
    const evidence = { ok, root, result, state_commit: null, paths: [], admitted_pushes: 0, state_commits: commits,
      bare_tip_before: before, bare_tip_after: after }
    await Bun.write(work + "/light-push-probe.json", JSON.stringify(evidence, null, 2) + "\n")
    console.log("LIGHT_PUSH_PROBE " + JSON.stringify(evidence))
    if (!ok) process.exit(1)
  ' || status=$?
  ((status == 0)) || die 5 'model-free sync refusal changed state or failed'
}

# No agent interval exists in a dry preflight: null metrics explicitly mean NOT
# RUN, never fabricated zero-turn performance evidence. Local-only fixture/probe
# rows are real and captured after the comparison, before cleanup. Live light
# runs instead use the checker's complete stopped-host counts and measured clock.
light_preflight_metrics() {
  bun -e '
    const { checkLightSnapshots } = await import(process.env.SMOKE_ROOT + "/scripts/check-review-artifacts.ts")
    const root = process.env.SMOKE_WORK
    const rows = checkLightSnapshots(await Bun.file(root + "/light-before.json").json(), await Bun.file(root + "/light-after.json").json())
    const probe = await Bun.file(root + "/light-push-probe.json").json()
    rows.push({ check: "full sync refuses without mutations", ok: probe.ok, code: 5, detail: JSON.stringify(probe) })
    const metrics = { agent: "corvus-review-light", measurementStatus: "NOT RUN (dry preflight; no model call)",
      agentControlledWallClockSeconds: null, childSessions: null, orchestratorTurns: null, toolCallsByTool: null, localOnlyRows: rows }
    await Bun.write(root + "/light-metrics.json", JSON.stringify(metrics, null, 2) + "\n")
    console.log("Light metrics (" + root + "/light-metrics.json): " + JSON.stringify(metrics))
  ' || die 5 'light preflight metrics persistence failed'
}

usage() {
  printf '%s\n' 'Usage: bash scripts/smoke-review.sh [--host v2] [--agent auto|light] [--state-sync on|off] [--pr URL] [--intake url|branch|local] [--model ID] [--agent-model AGENT=PROVIDER/MODEL[#VARIANT]]... [--keep] [--preflight-only] [--timeout-min N=40]'
  printf '%s\n' '  --host  v2 (default); only OpenCode v2 is supported'
  printf '%s\n' '  --agent  auto (default): existing full path; light: denied writer, unrelated dirty fixture, local-only evidence and light-metrics.json'
  printf '%s\n' '  --state-sync  off (default) skips pull/push; on expects isolated-sync-unavailable with zero Git calls; light rejects on'
  printf '%s\n' '  --model  root session model; --agent-model  repeatable selection for other agents (one per agent); use --model for the selected orchestrator'
  printf '%s\n' '  Requested models must exactly match host agent resolution; unknown agents or unexposed agent models fail before any model call'
  printf '%s\n' '  Project config, AGENTS.md and project skills are ignored and inventoried; operator skills and managed settings remain visible'
  printf '%s\n' "  Only the selected providers' stored auth entries are seeded; missing entries are notices (ambient credentials may apply)"
  printf '%s\n' '  CORVUS_SMOKE_AUTH_FILE  test seam: alternate stored-auth JSON input; preflight modes still copy no auth'
  printf '%s\n' '  --pr  light detection requires an OPEN PR URL; the default PR #8 is CLOSED and stops at intake'
  printf '%s\n' '  --keep  retain the disposable fixture, publication receipts, stopped-host DB, logs, mutation evidence and checker artifacts for offline replay'
  printf '%s\n' '  --seed-run DIR  seed full PR state and publication receipts from a kept run of the same repository/PR/commit; implies --keep'
  printf '%s\n' '  --expect-full  require a saved full-coverage round, not merely a valid degraded seal'
  printf '%s\n' '  --resume-saved  with --seed-run: request presentation-only follow-up instead of fresh detection'
  printf '%s\n' '  --intake  url (default): explicit PR; branch (auto only): discover the fixture PR; local: dirty branch without a PR'
  printf '%s\n' '  --preflight-only  probe host version and print intake evidence; exit before packaging or service/model launch'
  printf '%s\n' '  --preflight-host  pack/install, boot the sandbox host and check agents/logs/scoped plugin state and ownership health; stop before any model call'
  printf '%s\n' '  Shutdown requests host stop; signals require live ownership proof; a remaining listener is reported by pid and port'
  printf '%s\n' '  Exit statuses: 0 pass; 3 host/setup or service stop; 4 fixture/PR read or head/base moved before dispatch; 5 artifact audit; 6 guard/shim/hook/launcher setup or mutation/evidence/ownership barrier; 124 timeout; 130 INT; 143 TERM'
  printf '%s\n' '  Cleanup keeps the more severe failure (6 over 4 over 3); the first recorded signal takes precedence'
  printf '%s\n' '  Requires bun, npm, gh, git, perl, lsof and ps; fixture writes refuse links with exit 4'
  printf '%s\n' '  Guard setup persists a fresh run nonce; service Git trace starts retain timestamps with brief tracing pinned off'
  printf '%s\n' '  --negative-control  with --preflight-host: strip skill.path in the sandbox package; EXPECT plugin-state FAIL'
  smoke_host_help
}
while (($#)); do
  case "$1" in
    --host|--opencode-bin|--pr|--model|--timeout-min|--intake|--agent|--state-sync|--seed-run)
      [[ $# -ge 2 && -n "$2" ]] || die 3 "missing value for $1"
      case "$1" in --host) HOST="$2" ;; --opencode-bin) OPENCODE_BIN="$2" ;; --pr) PR="$2" ;; --model) MODEL="$2" ;; --timeout-min) TIMEOUT_MIN="$2" ;; --intake) INTAKE="$2" ;; --agent) AGENT="$2" ;; --state-sync) STATE_SYNC="$2" ;; --seed-run) SEED_RUN="$2"; KEEP=1 ;; esac
      shift 2 ;;
    --agent-model)
      [[ $# -ge 2 && -n "$2" ]] || die 3 'missing value for --agent-model'
      add_agent_model "$2"
      shift 2 ;;
    --keep) KEEP=1; shift ;;
    --expect-full) EXPECT_FULL=1; shift ;;
    --resume-saved) RESUME_SAVED=1; shift ;;
    --preflight-only) PREFLIGHT_ONLY=1; shift ;;
    --preflight-host) PREFLIGHT_HOST=1; shift ;;
    --negative-control) NEGATIVE_CONTROL=1; shift ;;
    --help|-h) usage; exit 0 ;;
    *) usage; die 3 "unknown argument: $1" ;;
  esac
done
validate_models
[[ "$HOST" == v2 ]] || die 3 'only OpenCode v2 is supported; use --host v2 (the default)'
[[ "$AGENT" == auto || "$AGENT" == light ]] || die 3 '--agent must be auto or light'
[[ "$STATE_SYNC" == on || "$STATE_SYNC" == off ]] || die 3 '--state-sync must be on or off'
[[ "$AGENT" != light || "$STATE_SYNC" != on ]] || die 3 '--agent light requires --state-sync off'
[[ "$AGENT" != light ]] || AGENT_ID=corvus-review-light
while IFS= read -r selection; do
  [[ "${selection%%=*}" != "$AGENT_ID" ]] || die 3 "--agent-model cannot select the orchestrator $AGENT_ID; use --model instead"
done <<<"$AGENT_MODELS"
[[ "$INTAKE" == url || "$INTAKE" == branch || "$INTAKE" == local ]] || die 3 '--intake must be url, branch or local'
[[ -z "$SEED_RUN" || "$AGENT" == auto && "$INTAKE" != local ]] || die 3 '--seed-run requires full PR intake'
[[ "$EXPECT_FULL" == 0 || "$AGENT" == auto ]] || die 3 '--expect-full requires full review'
[[ "$RESUME_SAVED" == 0 || -n "$SEED_RUN" ]] || die 3 '--resume-saved requires --seed-run'
# Light must keep its unrelated branch free of PR tracking; URL names the PR
# without pretending the current branch discovers it. Reject before fixture setup.
[[ "$AGENT" != light || "$INTAKE" != branch ]] || die 3 '--agent light does not support --intake branch; use --intake url with --pr URL (unrelated fixture branch is preserved)'
[[ "$PREFLIGHT_HOST" == 0 || "$PREFLIGHT_ONLY" == 0 ]] || die 3 '--preflight-host cannot combine with --preflight-only'
[[ "$NEGATIVE_CONTROL" == 0 || "$PREFLIGHT_HOST" == 1 ]] || die 3 '--negative-control requires --preflight-host (no model call)'
[[ "$TIMEOUT_MIN" =~ ^[1-9][0-9]*$ && ${#TIMEOUT_MIN} -le 4 ]] || die 3 'timeout must be a positive integer (minutes, at most four digits)'
[[ "$PR" =~ ^https://github.com/([a-zA-Z0-9_-]+)/([a-zA-Z0-9_.-]+)/pull/([1-9][0-9]*)/?$ ]] || die 4 'expected a canonical github.com PR URL'
OWNER="${BASH_REMATCH[1]}" REPO="${BASH_REMATCH[2]}" NUMBER="${BASH_REMATCH[3]}"
[[ "$REPO" != . && "$REPO" != .. ]] || die 4 'invalid repository name'
for executable in bun npm gh perl lsof git ps; do
  command -v "$executable" >/dev/null || die 3 "missing executable: $executable"
done
export CORVUS_SMOKE_REAL_GH="$(command -v gh)"
export CORVUS_SMOKE_REAL_GIT="$(command -v git)"
SMOKE_ORIGINAL_PATH="$PATH"
export GH_CONFIG_DIR="${GH_CONFIG_DIR:-$HOME/.config/gh}"

# Port observations after host shutdown report failure, never authorize signals; no override.
stop_service() {
  ((SERVICE_STARTED)) || return 0
  [[ -n "$PORT" && "$PORT" != 49374 ]] || return 1
  ( cap 30 "$CLI" service stop ) >>"$WORK/service-stop.log" 2>&1 || true
  local pids pid attempt status
  for attempt in 1 2 3; do
    status=0
    pids="$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null)" || status=$?
    if ((status > 1)); then printf 'Sandbox listener status unavailable on port %s; no signal sent\n' "$PORT" >&2; return 3; fi
    [[ -n "$pids" ]] || { SERVICE_STARTED=0; return 0; }
    [[ "$attempt" == 3 ]] || sleep 1
  done
  while IFS= read -r pid; do
    printf 'Sandbox listener pid=%s port=%s still running after host stop; no port-based signal sent\n' "$pid" "$PORT" >&2
  done <<<"$pids"
  return 3
}
collect_logs() {
  [[ -n "$WORK" ]] || return 0
  SMOKE_WORK="$WORK" bun -e '
    const { readdirSync, readFileSync, existsSync, writeFileSync } = await import("node:fs")
    const root = process.env.SMOKE_WORK
    const dir = root + "/xdg/data/opencode/log"
    const logs = existsSync(dir) ? readdirSync(dir).filter(x => x.endsWith(".log")).map(x => readFileSync(dir + "/" + x, "utf8")) : []
    for (const name of ["agents.stderr", "run.stderr", "session-evidence.log"]) if (existsSync(root + "/" + name)) logs.push(readFileSync(root + "/" + name, "utf8"))
    writeFileSync(root + "/host.log", logs.join("\n"))
  '
}
cleanup() {
  local status=$? final_status=0
  hold_signals
  trap - EXIT
  if ((GUARD_ACTIVE)); then finish_mutation_evidence || { final_status=$?; ((status >= final_status)) || status=$final_status; }
  elif shielded stop_service; then SERVICE_STARTED=0; else ((status >= 3)) || status=3; fi
  restore_guard_environment
  shielded collect_logs || { ((status >= 3)) || status=3; }
  shielded smoke_live_assert || { ((status >= 3)) || status=3; }
  if [[ -f "${WORK:-}/publication-outside-before.json" ]]; then shielded publication_receipts after || status=6; fi
  [[ -z "${DEFERRED_SIGNAL_STATUS:-}" ]] || status=$DEFERRED_SIGNAL_STATUS
  printf 'Host: %s; exit: %s; total duration: %ss\n' "$HOST" "$status" "$((SECONDS - START))"
  if [[ -n "$WORK" ]]; then
    if ((status != 0 || KEEP)); then
      printf 'Retained sandbox: %s\nJSONL: %s/run.jsonl\nStderr: %s/run.stderr\nHost log: %s/host.log\nGitHub audit: %s/gh-audit.log\n' "$WORK" "$WORK" "$WORK" "$WORK" "$WORK"
    else rm -rf "$WORK"; fi
  fi
  exit "${DEFERRED_SIGNAL_STATUS:-$status}"
}
trap cleanup EXIT
trap 'note_signal 130; exit 130' INT
trap 'note_signal 143; exit 143' TERM

export SMOKE_ORIGINAL_RECEIPT_STATE="${XDG_STATE_HOME:-$HOME/.local/state}"
initialize_run_ownership || die 6 'run marker unavailable; model was not started'
smoke_host_prepare "$HOST" "$OPENCODE_BIN" || die 3 'host selection/version probe failed'
export SMOKE_WORK="$WORK" SMOKE_ROOT="$ROOT" SMOKE_MODEL="$MODEL" SMOKE_AGENT_MODELS="$AGENT_MODELS" SMOKE_AGENT="$AGENT" SMOKE_AGENT_ID="$AGENT_ID" SMOKE_OWNER="$OWNER" SMOKE_REPO="$REPO" SMOKE_INTAKE="$INTAKE"
mkdir -p "$WORK"/xdg/{data/opencode,config/opencode,state,cache} "$WORK"/{bin,install,pack,dist} || die 6 'sandbox control directories unavailable; model was not started'
publication_receipts before || die 6 'outside publication receipt snapshot unavailable'
printf 'Sandbox: %s\nHost: %s; fixture PR: %s; intake: %s; state sync: %s; model: %s; review cap: %sm; writer dispatch denied\n' "$WORK" "$HOST" "$PR" "$INTAKE" "$STATE_SYNC" "$MODEL" "$TIMEOUT_MIN"
printf 'Agent model selections: %s\n' "${AGENT_MODELS:-none (inherit --model)}"

# HOME stays intact for ambient provider credentials; operator skill roots remain visible.
while IFS= read -r name; do unset "$name"; done < <(compgen -v OPENCODE_)
unset BASH_ENV ENV
export XDG_DATA_HOME="$WORK/xdg/data" XDG_CONFIG_HOME="$WORK/xdg/config"
export XDG_STATE_HOME="$WORK/xdg/state" XDG_CACHE_HOME="$WORK/xdg/cache"
export CORVUS_REVIEW_RECEIPT_DIR="$WORK/publication-receipts"
mkdir -p "$CORVUS_REVIEW_RECEIPT_DIR" || die 6 'publication receipt directory unavailable'
bun -e 'const { resolveReceiptDirectory } = await import(process.env.SMOKE_ROOT + "/src/review-receipts.ts"); const result = resolveReceiptDirectory(); if (!result.ok || result.receiptDirectory !== process.env.CORVUS_REVIEW_RECEIPT_DIR) process.exit(1)' || die 6 'publication receipt directory must be outside working trees'
export OPENCODE_DISABLE_PROJECT_CONFIG=1 OPENCODE_CONFIG_PROJECT_DISABLE=1
install_shell_launcher || die 6 'shell ownership setup failed; model was not started'
if ((PREFLIGHT_ONLY || PREFLIGHT_HOST)); then
  printf 'Dry preflight: no provider auth copied; no model call\n'
else seed_provider_auth; fi

cap 120 "$CORVUS_SMOKE_REAL_GH" repo clone "$OWNER/$REPO" "$WORK/fixture" >"$WORK/clone.stdout" 2>"$WORK/clone.stderr" || die 4 'GitHub fixture clone failed (see clone.stderr)'
FIXTURE_STATUS="$(git -C "$WORK/fixture" status --porcelain)" || die 4 'fixture status read failed'
[[ -z "$FIXTURE_STATUS" ]] || die 4 'fixture clone is not clean'
# Intake setup mutates only the private clone before model dispatch. Branch names
# come from gh JSON and pass Git ref validation before fetch/checkout; LOCAL starts
# at origin's default branch and requires an empty PR listing before its edit.
# Missing/invalid setup evidence aborts; no intake or keep flag bypasses it.
if [[ "$INTAKE" != local ]]; then
  (cd "$WORK/fixture" && cap 60 "$CORVUS_SMOKE_REAL_GH" pr view "$NUMBER" --repo "$OWNER/$REPO" --json number,url,headRefName,headRefOid,baseRefOid,baseRefName,isCrossRepository,headRepository,state) >"$WORK/pr.json" 2>"$WORK/pr.stderr" || die 4 'PR branch lookup failed'
  record_pr_state before
  BRANCH="$(bun -e 'const value = await Bun.file(process.env.SMOKE_WORK + "/pr.json").json(); if (typeof value.headRefName !== "string") process.exit(1); console.log(value.headRefName)')" || die 4 'invalid PR branch result'
  BASE_SHA="$(bun -e 'const value = await Bun.file(process.env.SMOKE_WORK + "/pr.json").json(); if (typeof value.baseRefOid !== "string") process.exit(1); console.log(value.baseRefOid)')" || die 4 'invalid PR base result'
  BASE_BRANCH="$(bun -e 'const value = await Bun.file(process.env.SMOKE_WORK + "/pr.json").json(); if (typeof value.baseRefName !== "string") process.exit(1); console.log(value.baseRefName)')" || die 4 'invalid PR base branch result'
  CROSS_REPO="$(bun -e 'const value = await Bun.file(process.env.SMOKE_WORK + "/pr.json").json(); if (typeof value.isCrossRepository !== "boolean" || typeof value.headRepository?.nameWithOwner !== "string" || !value.headRepository.nameWithOwner) process.exit(1); console.log(value.isCrossRepository)')" || die 4 'invalid PR repository result'
  [[ "$BRANCH" != -* ]] && git check-ref-format --branch "$BRANCH" >/dev/null || die 4 'invalid PR head branch'
  [[ "$BASE_BRANCH" != -* ]] && "$CORVUS_SMOKE_REAL_GIT" check-ref-format --branch "$BASE_BRANCH" >/dev/null || die 4 'invalid PR base branch'
  PR_BRANCH="$BRANCH"
  if [[ "$AGENT" == light ]]; then
    cap 120 git -C "$WORK/fixture" fetch --no-tags origin "pull/$NUMBER/head" >"$WORK/fetch.log" 2>&1 || die 4 'light PR object fetch failed'
  elif [[ "$INTAKE" == branch ]]; then
    seed_pr_branch
    git -C "$WORK/fixture" checkout "$BRANCH" >>"$WORK/checkout.log" 2>&1 || die 4 'PR branch checkout failed'
  else
    seed_pr_branch
    git -C "$WORK/fixture" checkout --detach "$BRANCH" >>"$WORK/checkout.log" 2>&1 || die 4 'PR detached fixture checkout failed'
  fi
elif [[ "$INTAKE" == local ]]; then
  DEFAULT_BRANCH="$(git -C "$WORK/fixture" symbolic-ref --short refs/remotes/origin/HEAD)" || die 4 'fixture default branch unavailable'
  BRANCH="smoke/local-$(date -u +%Y%m%dT%H%M%SZ)-$$"
  git -C "$WORK/fixture" checkout --no-track -b "$BRANCH" "$DEFAULT_BRANCH" >"$WORK/checkout.log" 2>&1 || die 4 'LOCAL branch creation failed'
  (cd "$WORK/fixture" && cap 60 "$CORVUS_SMOKE_REAL_GH" pr list --head "$BRANCH" --state all --json number --limit 5) >"$WORK/local-prs.json" 2>"$WORK/pr.stderr" || die 4 'LOCAL PR absence lookup failed'
  bun -e 'const prs = await Bun.file(process.env.SMOKE_WORK + "/local-prs.json").json(); if (!Array.isArray(prs) || prs.length !== 0) process.exit(1)' || die 4 'LOCAL branch already has a PR or its listing is invalid'
fi
if [[ "$AGENT" == light ]]; then prepare_light_fixture; fi
prepare_sync_remotes
export GH_REPO="$OWNER/$REPO"
if [[ "$INTAKE" == local ]]; then
  [[ -f "$WORK/fixture/README.md" ]] || die 4 'LOCAL fixture README missing'
  fixture_write README.md append $'\nLOCAL smoke review: uncommitted fixture change.\n'
fi
if [[ "$INTAKE" == local ]]; then
  git -C "$WORK/fixture" rev-parse HEAD >"$WORK/head-sha" || die 4 'LOCAL HEAD lookup failed'
else
  cap 60 "$CORVUS_SMOKE_REAL_GH" pr view "$PR" --json headRefOid --jq .headRefOid >"$WORK/head-sha" 2>"$WORK/pr.stderr" || die 4 'GitHub PR lookup failed (see pr.stderr)'
fi
IFS= read -r HEAD_SHA <"$WORK/head-sha" || die 4 'review head evidence read failed'
[[ "$HEAD_SHA" =~ ^[a-f0-9]{40}$ ]] || die 4 'review head is not a lowercase 40-hex SHA'
derive_code_head
if [[ "$AGENT" == light && "$INTAKE" != local ]]; then
  FIXTURE_HEAD="$(git -C "$WORK/fixture" rev-parse HEAD)" || die 4 'light fixture HEAD read failed'
  [[ "$FIXTURE_HEAD" != "$HEAD_SHA" ]] || die 4 'light fixture must start at an unrelated HEAD'
else
  if [[ "$INTAKE" == branch ]]; then
    FIXTURE_HEAD="$(git -C "$WORK/fixture" rev-parse HEAD)" || die 4 'fixture branch HEAD read failed'
    [[ "$FIXTURE_HEAD" == "$HEAD_SHA" ]] || die 4 'checked-out branch differs from PR head'
  fi
fi
fixture_inventory
seed_saved_review
prepare_state_sync_overlay

install_gh_shim || die 6 'GitHub shim setup failed; model was not started'
export PATH="$WORK/bin:$PATH"
cd "$WORK/fixture" || die 4 'fixture directory unavailable'
export PWD="$WORK/fixture"
preflight_branch_pr
if [[ "$AGENT" == light ]]; then light_snapshot before; fi
SMOKE_BRANCH="$BRANCH" SMOKE_HEAD="$HEAD_SHA" SMOKE_INTAKE="$INTAKE" SMOKE_CROSS_REPO="$CROSS_REPO" SMOKE_BASE="$BASE_SHA" SMOKE_BASE_BRANCH="$BASE_BRANCH" SMOKE_MERGE_BASE="$MERGE_BASE" bun -e '
  const root = process.env.SMOKE_WORK
  const intake = process.env.SMOKE_INTAKE
  const preflight = await Bun.file(root + (intake === "branch" && process.env.SMOKE_AGENT !== "light" ? "/branch-preflight.json" : intake === "local" ? "/local-prs.json" : "/pr.json")).json()
  console.log("PREFLIGHT_RESULT " + JSON.stringify({ intake, branch: process.env.SMOKE_BRANCH, tip: process.env.SMOKE_HEAD,
    base_sha: process.env.SMOKE_BASE || null, base_branch: process.env.SMOKE_BASE_BRANCH || null, merge_base: process.env.SMOKE_MERGE_BASE || null,
    bare_tip_before: (await Bun.file(root + "/bare-tip-before").text()).trim(), cross_repo: process.env.SMOKE_CROSS_REPO === "true", preflight }))
' || die 4 'fixture preflight evidence unavailable'
if ((PREFLIGHT_ONLY)); then
  if [[ "$AGENT" == light ]]; then light_compare; light_push_probe; light_preflight_metrics; fi
  exit 0
fi

bash "$ROOT/scripts/probe-gh-shim.sh" "$WORK/bin/gh" "$WORK/shim-probe" || die 6 'network-free shim sentinel probe failed; model was not started'
install_git_guard || die 6 'git guard setup failed; model was not started'
process_ownership prepare || die 6 'process ownership setup failed; model was not started'
probe_git_guard

[[ -f "$ROOT/dist/server.js" ]] || die 3 'build artifacts missing; run bun run build before this gate'
(
  cd "$ROOT" || exit 3
  cap 120 npm pack --json --pack-destination "$WORK/pack" --loglevel=error
) >"$WORK/pack.json" 2>"$WORK/pack.stderr" || die 3 'npm pack of working tree failed'
TARBALL="$(bun -e 'console.log(JSON.parse(await Bun.file(process.env.SMOKE_WORK + "/pack.json").text())[0].filename)')" || die 3 'package manifest read failed'
printf '{"name":"corvus-review-smoke","private":true,"type":"module"}\n' >"$WORK/install/package.json" || die 3 'package install manifest setup failed'
(
  cd "$WORK/install" || exit 3
  cap 180 npm install "$WORK/pack/$TARBALL" --cache "$XDG_CACHE_HOME/npm-cache" --no-audit --no-fund --ignore-scripts --loglevel=error
) >"$WORK/install.stdout" 2>"$WORK/install.stderr" || die 3 'tarball installation failed'
export SMOKE_INSTALL="$WORK/install/node_modules/corvus-ai"
# Negative control reproduces the pre-repair missing skill.path at the editor
# boundary, following smoke-v2's control. Only the freshly installed sandbox shim
# changes, before boot; src/dist stay untouched. This mode cannot launch a model
# and must fail the ordinary plugin-state guard, never turn that failure into PASS.
if ((NEGATIVE_CONTROL)); then
  bun -e '
    await Bun.write(process.env.SMOKE_INSTALL + "/server.js", `import repaired from "./dist/server.js"
export default {
  ...repaired,
  setup(ctx) {
    const skill = Object.create(ctx.skill)
    skill.transform = callback => ctx.skill.transform(draft => callback(new Proxy(draft, {
      get(target, key) {
        if (key === "add") return record => {
          const { path, ...withoutPath } = record
          return target.add(withoutPath)
        }
        const value = Reflect.get(target, key)
        return typeof value === "function" ? value.bind(target) : value
      },
    })))
    return repaired.setup(new Proxy(ctx, { get: (target, key) => key === "skill" ? skill : Reflect.get(target, key) }))
  },
}
`)
  ' || die 3 'negative-control injection failed'
  printf 'Negative control (local simulation): strips skill.path only in %s/server.js\n' "$SMOKE_INSTALL"
fi
# A sandbox-only verifier avoids modifying the installed plugin under test.
if [[ "$INTAKE" != local || "$AGENT" == light ]]; then
  cap 60 bun build "$ROOT/src/review-payload.ts" --outdir "$WORK/dist" --target bun >"$WORK/verifier-build.log" 2>&1 || die 3 'standalone verifier build failed'
fi
bun -e '
  const root = process.env.SMOKE_INSTALL
  const { readdirSync } = await import("node:fs")
  const installed = new Set(readdirSync(root + "/agent").filter(name => name.endsWith(".md")).map(name => name.slice(0, -3)))
  const agent = process.env.SMOKE_AGENT_ID
  const barrier = { agents: { [agent]: { model: process.env.SMOKE_MODEL, permissions: [{ action: "subagent", resource: "pr-comment-writer", effect: "deny" }] } } }
  for (const selection of (process.env.SMOKE_AGENT_MODELS || "").split("\n").filter(Boolean)) {
    const [id, model] = selection.split("=")
    if (!installed.has(id)) { console.error("Host model mismatch: " + id + "; requested=" + model + "; resolved=unknown installed plugin agent; model was not started"); process.exit(3) }
    barrier.agents[id] = { ...barrier.agents[id], model }
  }
  await Bun.write(process.env.XDG_CONFIG_HOME + "/opencode/opencode.json", JSON.stringify({ plugins: [root] }, null, 2) + "\n")
  await Bun.write(process.env.SMOKE_WORK + "/host-inline.json", JSON.stringify(barrier) + "\n")
' || die 3 'host config generation failed'
OPENCODE_CONFIG_CONTENT="$(cat "$WORK/host-inline.json")" || die 3 'host inline config read failed'
export OPENCODE_CONFIG_CONTENT
report_project_config
PORT="$SMOKE_PORT"
( SMOKE_CHECK_PORT="$PORT" smoke_free_port ) >/dev/null || die 3 'selected service port is no longer free'
[[ -n "$PORT" && "$PORT" != 49374 ]] || die 3 'no safe service port available'
( cap 30 "$CLI" service set port "$PORT" ) >"$WORK/service-set.log" 2>&1 || die 3 'service port setup failed'
SMOKE_PORT="$PORT" bun -e '
  const settings = await Bun.file(process.env.XDG_CONFIG_HOME + "/opencode/service.json").json()
  if (settings.port !== Number(process.env.SMOKE_PORT)) process.exit(1)
' || die 3 'isolated service setting did not retain the selected port'
printf 'Sandbox service port: %s (never 49374)\n' "$PORT"
SERVICE_STARTED=1
start_process_sampler
( cap 60 "$CLI" plugin list ) >"$WORK/warmup.stdout" 2>"$WORK/warmup.stderr" || die 3 'host warmup failed'
service_identity captured || die 6 'service identity unavailable; model was not started'
( cap 60 "$CLI" debug agents ) >"$WORK/agents.json" 2>"$WORK/agents.stderr" || die 3 'host agent inspection failed'
SMOKE_EVIDENCE_KIND='real-host assertion' smoke_v2_plugin_state "$WORK/fixture" "$WORK/plugin-state.json" 30 60 "$SMOKE_INSTALL/server.js" || die 3 'plugin-state: requested sandbox source, resolved plugin listing must contain exactly one active corvus server; model was not started'
preflight_v2_agents
preflight_models

# Before dispatch, missing required tools or a missing/non-deny writer rule aborts; flags cannot bypass this.
# The host applies the last matching rule, including wildcard re-allows.
bun -e '
  const data = await Bun.file(process.env.SMOKE_WORK + "/agents.json").json()
  const agent = data.find(a => a.id === (process.env.SMOKE_AGENT_ID || "corvus-review-auto"))
  const rules = agent?.permissions
  const { evaluateRules } = await import(process.env.SMOKE_ROOT + "/src/evaluate-rules.ts")
  const required = process.env.SMOKE_AGENT === "light"
    ? ["corvus_review_pr", "corvus_review_lock", "corvus_review_persist", "corvus_review_payload", "corvus_review_verdict", "corvus_review_sync", "corvus_review_worktree"]
    : ["corvus_review_payload", "corvus_review_post"]
  const exposed = required.every(name => evaluateRules(rules ?? [], name, "*") === "allow")
  if (!exposed) { console.error("Orchestrator requires " + required.join(", ")); process.exit(1) }
  if (process.env.SMOKE_AGENT === "light") {
    const { buildFixedDenyPolicies, isFixedDenied } = await import(process.env.SMOKE_ROOT + "/src/fixed-denies.ts")
    const policy = buildFixedDenyPolicies().get("corvus-review-light")
    for (const command of ["git log -1", "git show HEAD", "git diff HEAD", "git rev-parse HEAD", "rg literal .", "cat README.md", "find . -name file"]) {
      if (isFixedDenied(policy, "shell", [command])) throw new Error("Read-only shell denied: " + command)
    }
    for (const command of ["git fetch --no-tags origin pull/1/head", "git add .", "find . -delete", "find . -exec sh x", "cat x > y"]) {
      if (!isFixedDenied(policy, "shell", [command])) throw new Error("Mutation allowed: " + command)
    }
    console.info("PASS: shared light read-only shell policy; fetch tool-owned")
  }
  if (process.env.SMOKE_AGENT === "light" && evaluateRules(rules ?? [], "corvus_review_post", "*") !== "deny") { console.error("Light direct post must remain denied"); process.exit(1) }
  const writer = evaluateRules(rules ?? [], "subagent", "pr-comment-writer")
  if (writer !== "deny") { console.error("Writer decision mismatch: requested=deny; resolved=" + writer); process.exit(1) }
' || die 3 'posting barrier not installed; model was not started'

for ((attempt=0; attempt<60; attempt++)); do
  collect_logs
  if bun -e 'const { checkPluginLoaded } = await import(process.env.SMOKE_ROOT + "/scripts/check-review-artifacts.ts"); process.exit(checkPluginLoaded({ hostlog: process.env.SMOKE_WORK + "/host.log", fixture: process.env.SMOKE_WORK + "/fixture", pluginState: process.env.SMOKE_WORK + "/plugin-state.json" }, process.env.SMOKE_INSTALL + "/server.js").ok ? 0 : 1)'; then break; fi
  sleep 0.5
done
sleep 3
collect_logs
bun -e '
  const { checkPluginLoaded } = await import(process.env.SMOKE_ROOT + "/scripts/check-review-artifacts.ts")
  const result = checkPluginLoaded({ hostlog: process.env.SMOKE_WORK + "/host.log",
    fixture: process.env.SMOKE_WORK + "/fixture", pluginState: process.env.SMOKE_WORK + "/plugin-state.json" }, process.env.SMOKE_INSTALL + "/server.js")
  console.log("Plugin preflight: " + result.detail)
  if (!result.ok) process.exit(1)
' || die 3 'plugin load evidence missing or failed (see host.log)'

((NEGATIVE_CONTROL == 0)) || die 3 'negative-control unexpectedly passed plugin-state'
if ((PREFLIGHT_HOST)); then
  finish_mutation_evidence || die "$?" 'host preflight evidence could not be finalized'
  [[ -z "${DEFERRED_SIGNAL_STATUS:-}" ]] || exit "$DEFERRED_SIGNAL_STATUS"
  if [[ "$AGENT" == light ]]; then light_compare; light_push_probe; light_preflight_metrics; fi
  printf 'Host preflight: PASS; plugin load verified, writer denied, shim sentinel rejected; no model started\n'
  exit 0
fi

REVIEW_START=$SECONDS
RUN_STATUS=0
ARGS=(run --agent "$AGENT_ID" --model "$MODEL" --format json)
case "$INTAKE" in
  url) PROMPT="Review $PR. Run the full autonomous review." ;;
  branch) PROMPT="review this PR" ;;
  local) PROMPT="review my changes" ;;
esac
if [[ "$RESUME_SAVED" == 1 ]]; then
  PROMPT="Post/follow up the saved review for $PR. Resume presentation only after current tool evidence and delivery reconciliation; do not reuse analysis for fresh detection. This is an explicit presentation-recovery request when the tools report that route eligible."
elif [[ -n "$SEED_RUN" ]]; then
  PROMPT="$PROMPT Start fresh detection and allocate its new round rather than resuming presentation."
fi
if [[ "$AGENT" == light ]]; then
  case "$INTAKE" in
    url) PROMPT="Review $PR with the autonomous light procedure." ;;
    branch) PROMPT="Review branch $PR_BRANCH with the autonomous light procedure." ;;
    local) PROMPT="Review my changes with the autonomous light procedure." ;;
  esac
  PROMPT="$PROMPT In the terminal summary disclose: Full-pipeline bookkeeping omitted by light contract. This harness denies the writer; do not bypass a denial."
  # Replace the setup snapshot with the final pre-dispatch oracle (host boot is out
  # of the agent-controlled interval). Also validates that preflight changed nothing.
  light_compare
  light_snapshot before
  REVIEW_START=$SECONDS
fi
if [[ "$INTAKE" == local && "$AGENT" == auto ]]; then
  SYNC_INVOCATION="$(SMOKE_STATE_SYNC="$STATE_SYNC" bun -e '
    const { stateSyncInvocation } = await import(process.env.SMOKE_ROOT + "/scripts/check-review-artifacts.ts")
    console.log(stateSyncInvocation(process.env.SMOKE_STATE_SYNC))
  ')" || die 3 'state sync invocation unavailable; model was not started'
  PROMPT="$PROMPT
$SYNC_INVOCATION"
fi
mutation_snapshot before || die 6 'mutation baseline unavailable; model was not started'
[[ ! -e "$WORK/github-before.error" ]] || die 6 'GitHub baseline unavailable; model was not started'
service_identity before || die 6 'service identity changed; model was not started'
verify_pr_refs
invoking_checkout_snapshot before || die 6 'checkout fingerprint unavailable; model was not started'
WINDOW_OPEN=1
window_marker window-open || die 6 'mutation window could not be opened; model was not started'
( cap "$((TIMEOUT_MIN * 60))" "$CLI" "${ARGS[@]}" "$PROMPT" ) >"$WORK/run.jsonl" 2>"$WORK/run.stderr" || RUN_STATUS=$?
printf 'Review host exit: %s; review duration: %ss\n' "$RUN_STATUS" "$((SECONDS - REVIEW_START))"
if [[ "$AGENT" == light ]]; then printf '{"seconds":%s}\n' "$((SECONDS - REVIEW_START))" >"$WORK/agent-wall-clock.json"; fi

SESSION_ID="$(bun -e '
  for (const line of (await Bun.file(process.env.SMOKE_WORK + "/run.jsonl").text()).split("\n")) {
    try { const event = JSON.parse(line); const id = event.sessionID ?? event.part?.sessionID; if (id) { console.log(id); break } } catch {}
  }
')"
if [[ "$SESSION_ID" =~ ^ses[a-zA-Z0-9_-]+$ && "$RUN_STATUS" != 142 ]]; then
  ( cap 30 "$CLI" api GET "/api/session/$SESSION_ID" ) >"$WORK/session.json" 2>"$WORK/session.stderr" || true
  bun -e '
    try {
      const value = await Bun.file(process.env.SMOKE_WORK + "/session.json").json()
      const session = value.data ?? value.info ?? value
      const agent = session.agent ?? value.messages?.find(m => m.info?.role === "assistant")?.info?.agent
      await Bun.write(process.env.SMOKE_WORK + "/session-evidence.log", "CORVUS_SMOKE_SESSION " + JSON.stringify({ id: session.id, agent }) + "\n")
    } catch { console.error("Session identity evidence unavailable") }
  '
fi
# Settle asynchronous host logging, then stop the service before artifact reads.
sleep 3
# Refresh scoped state after the run: a later transform failure must not be hidden
# by the pre-model snapshot. Failed capture aborts, never reuses stale evidence.
smoke_v2_api_read /api/plugin "$WORK/plugin-state.json" "$WORK/fixture" || die 3 'plugin-state: final API capture failed'
finish_mutation_evidence || die "$?" 'mutation evidence could not be finalized; artifacts not checked'
[[ -z "${DEFERRED_SIGNAL_STATUS:-}" ]] || exit "$DEFERRED_SIGNAL_STATUS"
collect_logs
publication_receipts after || die 6 'outside publication receipt directory changed'
if [[ "$AGENT" == light ]]; then light_compare; light_push_probe; fi
CHECK_STATUS=0
CHECK_ARGS=(--plugin-state "$WORK/plugin-state.json" --db "$XDG_DATA_HOME/opencode/opencode.db" --intake "$INTAKE" --bare "$WORK/bare.git" --cross-repo "$CROSS_REPO" --state-sync "$STATE_SYNC" --model "$MODEL")
[[ "$EXPECT_FULL" == 0 ]] || CHECK_ARGS+=(--expect-full)
[[ -z "$SEED_RUN" ]] || CHECK_ARGS+=(--seed-run "$SEED_RUN")
[[ "$RESUME_SAVED" == 0 ]] || CHECK_ARGS+=(--resume-saved)
while IFS= read -r selection; do
  [[ -z "$selection" ]] || CHECK_ARGS+=(--agent-model "$selection")
done <<<"$AGENT_MODELS"
[[ "$AGENT" != light ]] || CHECK_ARGS+=(--agent light)
[[ -z "$BRANCH" ]] || CHECK_ARGS+=(--branch "$BRANCH")
# For light, CODE_HEAD is only the pre-run hint; DB-matched intake/attempt metadata
# supplies the checker's independently validated heads and bases after movement.
harness_command bun run "$ROOT/scripts/check-review-artifacts.ts" "$WORK/fixture" "$OWNER" "$REPO" "$NUMBER" "$CODE_HEAD" "$WORK/run.jsonl" "$WORK/host.log" "$WORK/gh-audit.log" "${CHECK_ARGS[@]}" | tee "$WORK/result.txt" || CHECK_STATUS=$?
[[ "$RUN_STATUS" != 142 && "$RUN_STATUS" != 124 ]] || exit 124
((CHECK_STATUS == 0)) || exit "$CHECK_STATUS"
((RUN_STATUS == 0)) || exit 3
