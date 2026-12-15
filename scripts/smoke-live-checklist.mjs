// Repeatable isolated scripted-host harness for the OpenCode 2.5.1 live checklist.
//
// Boots `opencode serve` with isolated HOME/XDG dirs and a local OpenAI-compatible
// scripted provider (no paid inference). Covers:
//   a. effective temperature for authored Corvus agents (corvus 0.2,
//      code-explorer 0.1, ux-dx-quality 0.3)
//   b. instruction/compaction persistence (corvus.phase-state across compaction)
//   c. form gate round-trip and cancellation (corvus_phase_gate ask)
//   d. Code-Mode denial: BLOCKED/NOT RUN live because every Corvus tool registers
//      options { codemode: false } and host 2.5.1 excludes those tools from the
//      Code Mode catalog; supplementary direct unauthorized-caller denial is
//      verified live.
//   e. plugin.use loading allow/deny (model-free boots)
//
// Every assertion fails closed. The script never touches the user's live config
// or service: each boot uses a fresh temp root, isolated XDG dirs, and port 0.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const repoRoot = realpathSync(resolve(import.meta.dir, ".."))
const opencodeBin = process.env.CORVUS_SMOKE_OPENCODE_V2 || Bun.which("opencode")
assert(opencodeBin, "opencode not found in PATH (set CORVUS_SMOKE_OPENCODE_V2)")
const hostReal = realpathSync(opencodeBin)
const hostVersion = execFileSync(hostReal, ["--version"], { encoding: "utf8" }).trim()
assert.match(hostVersion, /2\.5\.1/, `expected OpenCode 2.5.1, got: ${hostVersion}`)
const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim()
const distServer = join(repoRoot, "dist", "server.js")
assert(existsSync(distServer), "dist/server.js missing — run `bun run build` first")
const buildMtime = statSync(distServer).mtime.toISOString()

const log = (message) => console.log(`[live-checklist] ${message}`)
log(`host: ${hostVersion} (${hostReal})`)
log(`repo: ${repoRoot}`)
log(`build: dist/server.js mtime=${buildMtime} commit=${commit}`)

const tmpBase = join(tmpdir(), "opencode")
mkdirSync(tmpBase, { recursive: true })

function makeRoot(label) {
  return mkdtempSync(join(tmpBase, `corvus-live-${label}-`))
}

function isolatedEnv(root) {
  const env = { HOME: root, PATH: process.env.PATH, TMPDIR: root }
  for (const key of ["CONFIG", "DATA", "CACHE", "STATE"]) env[`XDG_${key}_HOME`] = join(root, key)
  return env
}

function writeConfig(env, config) {
  const configDir = join(env.XDG_CONFIG_HOME, "opencode")
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, "opencode.json"), JSON.stringify(config))
}

function readAgentTemperature(name) {
  const text = readFileSync(join(repoRoot, "agent", `${name}.md`), "utf8")
  const match = text.match(/^temperature:\s*([0-9]+(?:\.[0-9]+)?)\s*$/m)
  assert(match, `agent/${name}.md has no temperature frontmatter`)
  return Number(match[1])
}

function chatResponse(payload, { content, toolCall } = {}) {
  const delta = toolCall
    ? {
        role: "assistant",
        tool_calls: [{
          index: 0,
          id: `call_${toolCall.id ?? "fixture"}`,
          type: "function",
          function: { name: toolCall.name, arguments: JSON.stringify(toolCall.args) },
        }],
      }
    : { role: "assistant", content: content ?? "Done" }
  const chunks = [
    { delta, finish_reason: null },
    { delta: {}, finish_reason: toolCall ? "tool_calls" : "stop" },
  ]
  const stream = chunks.map((chunk) => `data: ${JSON.stringify({
    id: "chatcmpl-fixture",
    model: payload.model,
    created: 1,
    object: "chat.completion.chunk",
    choices: [{ index: 0, ...chunk }],
  })}\n\n`).join("")
  return new Response(stream + "data: [DONE]\n\n", {
    headers: { "Content-Type": "text/event-stream" },
  })
}

function isTitleRequest(payload) {
  const system = payload.messages?.find((message) => message.role === "system")?.content ?? ""
  return !payload.tools?.length && system.includes("You name conversations")
}

function isCompactionRequest(payload) {
  const last = payload.messages?.at(-1)?.content ?? ""
  return String(last).includes("You MUST summarize the conversation above")
}

const COMPACTION_SUMMARY = `## Objective
- Verify phase state persistence across compaction.

## Requirements
- (none)

## Decisions
- (none)

## Work State
### Completed
- (none)

### Active
- (none)

### Blocked
- (none)

## Next Move
1. (none)

## Relevant Files
- (none)

## Important Context
- (none)`

function createProvider() {
  const requests = []
  let handler = async (payload) => chatResponse(payload, { content: "Done" })
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const payload = await request.json()
      requests.push(payload)
      return handler(payload)
    },
  })
  return {
    port: server.port,
    requests,
    setHandler(next) {
      handler = async (payload) => {
        if (isTitleRequest(payload)) return chatResponse(payload, { content: "Fixture title" })
        return next(payload)
      }
    },
    stop() {
      server.stop(true)
    },
  }
}

function providerConfig(port) {
  const settings = { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "fixture" }
  const pkg = "@opencode/ai/providers/openai-compatible"
  return {
    model: "probe/chat",
    providers: {
      probe: {
        name: "probe",
        package: pkg,
        settings,
        models: { chat: { name: "chat" } },
      },
    },
  }
}

async function bootHost({ root, env, dir, config, label }) {
  writeConfig(env, config)
  const host = Bun.spawn(
    [hostReal, "serve", "--hostname", "127.0.0.1", "--port", "0"],
    { cwd: dir, env, stdout: "pipe", stderr: "pipe" },
  )
  const stderrChunks = []
  const stderrDrain = (async () => {
    for await (const chunk of host.stderr) stderrChunks.push(new TextDecoder().decode(chunk))
  })()
  let banner = ""
  for await (const data of host.stdout) {
    banner += new TextDecoder().decode(data)
    if (/server password \S+\n/.test(banner)) break
  }
  const url = banner.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
  const password = banner.match(/server password (\S+)/)?.[1]
  assert(url && password, `${label}: expected private OpenCode v2 server banner, got: ${banner}`)
  const logDir = join(env.XDG_DATA_HOME, "opencode", "log")
  return {
    host,
    url,
    password,
    logDir,
    async stop() {
      host.kill()
      await host.exited
      await stderrDrain
      const stderr = stderrChunks.join("")
      if (stderr.trim()) log(`${label}: host stderr: ${stderr.trim().slice(0, 500)}`)
    },
  }
}

function makeApi(url, password) {
  return async function api(service, path, { method, body, headers } = {}) {
    const response = await fetch(`${url}/api/${service}${path}`, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        Authorization: "Basic " + btoa("opencode:" + password),
        ...(headers ?? {}),
      },
    })
    const text = await response.text()
    assert(
      response.ok,
      `${service}${path} failed with ${response.status}: ${text.slice(0, 300)}`,
    )
    return text ? JSON.parse(text).data : undefined
  }
}

async function waitFor(fn, { timeoutMs = 15000, intervalMs = 100, label = "condition" } = {}) {
  const start = Date.now()
  let lastError
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await Bun.sleep(intervalMs)
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`)
}

async function waitForRequest(provider, predicate, label) {
  return waitFor(() => provider.requests.find(predicate), { label })
}

async function waitForSessionIdle(api, sessionId) {
  return waitFor(async () => {
    const context = await api("session", `/${sessionId}/context`)
    return Array.isArray(context) && context.some((entry) => entry.type === "idle" || entry.type === "assistant")
  }, { label: `session ${sessionId} idle` })
}

function readLogs(logDir) {
  if (!existsSync(logDir)) return ""
  return readdirSync(logDir)
    .filter((name) => name.endsWith(".log"))
    .map((name) => readFileSync(join(logDir, name), "utf8"))
    .join("\n")
}

function setupProject(dir) {
  mkdirSync(dir, { recursive: true })
  const git = (...args) => execFileSync("git", args, { cwd: dir, env: { ...process.env, HOME: dir } })
  git("init", "-q", "-b", "main")
  writeFileSync(join(dir, "app.js"), "export const x = 1\n")
  git("add", "app.js")
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture")
}

const results = {}

async function runMainChecklist() {
  const root = makeRoot("main")
  const env = isolatedEnv(root)
  const dir = join(root, "project")
  setupProject(dir)
  const provider = createProvider()
  const config = { plugins: [repoRoot], ...providerConfig(provider.port) }
  const host = await bootHost({ root, env, dir, config, label: "main" })
  const api = makeApi(host.url, host.password)
  try {
    // a. Effective temperature
    const temperatureAgents = ["corvus", "code-explorer", "ux-dx-quality"]
    const observedTemperatures = {}
    for (const agent of temperatureAgents) {
      const expected = readAgentTemperature(agent)
      provider.requests.length = 0
      provider.setHandler(async (payload) => chatResponse(payload, { content: "Done" }))
      const session = await api("session", "", {
        body: { agent, model: { providerID: "probe", id: "chat" } },
      })
      await api("session", `/${session.id}/prompt`, { body: { text: "Temperature check" } })
      const request = await waitForRequest(
        provider,
        (payload) => Array.isArray(payload.tools) && payload.tools.length > 0,
        `agent request for ${agent}`,
      )
      const observed = request.temperature
      assert.equal(observed, expected, `${agent}: expected temperature ${expected}, observed ${observed}`)
      observedTemperatures[agent] = observed
      log(`a.temperature agent=${agent} expected=${expected} observed=${observed} PASS`)
      await waitForSessionIdle(api, session.id)
    }
    results.temperature = observedTemperatures

    // b. Instruction/compaction persistence
    provider.requests.length = 0
    provider.setHandler(async (payload) => {
      if (isCompactionRequest(payload)) return chatResponse(payload, { content: COMPACTION_SUMMARY })
      return chatResponse(payload, { content: "Done" })
    })
    const stateSession = await api("session", "", {
      body: { agent: "corvus", model: { providerID: "probe", id: "chat" } },
    })
    const phaseState = {
      phase: "Phase 3",
      task: "T9",
      planPath: "/Users/user/Projects/ivancasco/.corvus/tasks/opencode-2.5.1-p0-p1/PLAN.md",
      requirements: ["R1", "R2", "R3"],
    }
    await api("experimental", `/session/${stateSession.id}/instructions/entries/corvus.phase-state`, {
      method: "PUT",
      body: { value: phaseState },
    })
    const entriesBefore = await api("experimental", `/session/${stateSession.id}/instructions/entries`)
    assert.deepEqual(entriesBefore, [{ key: "corvus.phase-state", value: phaseState }])
    log(`b.instructions before-compaction entries=${JSON.stringify(entriesBefore)}`)

    for (const text of ["First message", "Second message", "Third message"]) {
      provider.requests.length = 0
      await api("session", `/${stateSession.id}/prompt`, { body: { text } })
      await waitForRequest(
        provider,
        (payload) => Array.isArray(payload.tools) && payload.tools.length > 0,
        `agent request for ${text}`,
      )
      await waitForSessionIdle(api, stateSession.id)
    }

    provider.requests.length = 0
    await api("session", `/${stateSession.id}/compact`, { body: {} })
    const compactionRequest = await waitForRequest(
      provider,
      (payload) => isCompactionRequest(payload),
      "compaction request",
    )
    const compactionSystem = compactionRequest.messages?.find((message) => message.role === "system")?.content ?? ""
    assert(
      compactionSystem.includes("corvus.phase-state") && compactionSystem.includes("Phase 3"),
      "compaction request system prompt did not include corvus.phase-state",
    )
    const compactionEntry = await waitFor(async () => {
      const context = await api("session", `/${stateSession.id}/context`)
      const entry = Array.isArray(context)
        ? context.find((item) => item.type === "compaction")
        : undefined
      if (entry?.status === "failed") {
        throw new Error(`compaction failed: ${JSON.stringify(entry.error ?? entry)}`)
      }
      return entry?.status === "completed" ? entry : undefined
    }, { label: "compaction completion" })
    log(`b.compaction status=${compactionEntry.status} summary=${JSON.stringify(compactionEntry.summary?.slice(0, 80))}`)

    const entriesAfter = await api("experimental", `/session/${stateSession.id}/instructions/entries`)
    assert.deepEqual(entriesAfter, [{ key: "corvus.phase-state", value: phaseState }])
    log(`b.instructions after-compaction entries=${JSON.stringify(entriesAfter)}`)

    provider.requests.length = 0
    await api("session", `/${stateSession.id}/prompt`, { body: { text: "After compaction" } })
    const afterRequest = await waitForRequest(
      provider,
      (payload) => {
        const last = payload.messages?.at(-1)?.content ?? ""
        return Array.isArray(payload.tools) && String(last).includes("After compaction")
      },
      "post-compaction agent request",
    )
    const afterSystem = afterRequest.messages?.find((message) => message.role === "system")?.content ?? ""
    assert(
      afterSystem.includes("corvus.phase-state") &&
        afterSystem.includes("Phase 3") &&
        afterSystem.includes("T9") &&
        afterSystem.includes("R1"),
      "post-compaction request system prompt did not include persisted phase state",
    )
    log("b.instructions post-compaction request system prompt includes corvus.phase-state PASS")
    await waitForSessionIdle(api, stateSession.id)
    results.instructions = { entriesBefore, entriesAfter, compactionStatus: compactionEntry.status }

    // c. Form gate round-trip and cancellation
    const askArgs = {
      op: "ask",
      title: "Phase 3 approval",
      fields: [{
        key: "decision",
        type: "string",
        title: "Decision",
        required: true,
        options: [
          { value: "start", label: "Start Implementation" },
          { value: "changes", label: "Request Changes" },
        ],
      }],
    }
    async function runFormScenario(mode) {
      const state = { turn: 0, toolResult: undefined }
      provider.requests.length = 0
      provider.setHandler(async (payload) => {
        const toolMessage = payload.messages?.findLast((message) => message.role === "tool")
        if (toolMessage) {
          state.toolResult = toolMessage.content
          return chatResponse(payload, { content: "Done" })
        }
        if (state.turn++ === 0) {
          return chatResponse(payload, {
            toolCall: { id: mode, name: "corvus_phase_gate", args: askArgs },
          })
        }
        return chatResponse(payload, { content: "Done" })
      })
      const session = await api("session", "", {
        body: { agent: "corvus", model: { providerID: "probe", id: "chat" } },
      })
      await api("session", `/${session.id}/prompt`, { body: { text: `Gate ${mode}` } })
      const form = await waitFor(async () => {
        const forms = await api("session", `/${session.id}/form`)
        return Array.isArray(forms) && forms.length > 0 ? forms[0] : undefined
      }, { label: `form for ${mode}` })
      assert.equal(form.title, "Phase 3 approval")
      assert.deepEqual(form.fields[0].options.map((option) => option.value), ["start", "changes"])
      if (mode === "reply") {
        await api("session", `/${session.id}/form/${form.id}/reply`, {
          body: { answer: { decision: "start" } },
        })
      } else {
        await api("session", `/${session.id}/form/${form.id}?message=user%20cancelled`, {
          method: "DELETE",
        })
      }
      const toolResult = await waitFor(() => state.toolResult, { label: `tool result for ${mode}` })
      const parsed = JSON.parse(toolResult)
      if (mode === "reply") {
        assert.deepEqual(parsed, { status: "answered", answers: { decision: "start" } })
      } else {
        assert.deepEqual(parsed, { status: "cancelled", reason: "form-cancelled" })
      }
      log(`c.form-gate mode=${mode} form=${form.id} result=${toolResult} PASS`)
      await waitForSessionIdle(api, session.id)
      return parsed
    }
    const replyResult = await runFormScenario("reply")
    const cancelResult = await runFormScenario("cancel")
    results.formGate = { reply: replyResult, cancel: cancelResult }

    // d. Code-Mode denial: live blocked/not run; supplementary direct denial.
    const catalogRequest = provider.requests.find((payload) => Array.isArray(payload.tools) && payload.tools.length > 0)
    const directTools = catalogRequest?.tools?.map((tool) => tool.function?.name ?? tool.name) ?? []
    assert(directTools.includes("corvus_phase_gate"), "direct tool list missing corvus_phase_gate")
    assert(directTools.includes("corvus_phase_state"), "direct tool list missing corvus_phase_state")
    const catalogSystem = catalogRequest?.messages?.find((message) => message.role === "system")?.content ?? ""
    const codeModeStart = catalogSystem.indexOf("# Code Mode")
    const codeModeSection = codeModeStart >= 0 ? catalogSystem.slice(codeModeStart) : ""
    assert(codeModeSection.length > 0, "Code Mode section missing from system prompt")
    assert(!codeModeSection.includes("corvus_"), "Code Mode catalog unexpectedly lists a Corvus tool")
    log("d.codemode-denial BLOCKED/NOT RUN live: all Corvus tools register options {codemode:false} (src/v2/register-tools.ts); host 2.5.1 excludes codemode:false tools from the Code Mode catalog, so live Code Mode cannot target a Corvus tool (fails before execute.before with tool-not-available, not the Corvus Tool.Error). Automated fake-host coverage: scripts/probe-tools.ts:323-332, src/__tests__/tool-hook-policy.test.ts.")
    log("d.codemode-catalog live: direct tools include corvus_phase_gate/corvus_phase_state; Code Mode section lists no corvus_* tool PASS")

    const denyState = { turn: 0, toolResult: undefined }
    provider.requests.length = 0
    provider.setHandler(async (payload) => {
      const toolMessage = payload.messages?.findLast((message) => message.role === "tool")
      if (toolMessage) {
        denyState.toolResult = toolMessage.content
        return chatResponse(payload, { content: "Done" })
      }
      if (denyState.turn++ === 0) {
        return chatResponse(payload, {
          toolCall: {
            id: "deny",
            name: "corvus_phase_state",
            args: { op: "set", phase: "Phase 3", task: "T9", planPath: "/tmp/PLAN.md", requirements: ["R1"] },
          },
        })
      }
      return chatResponse(payload, { content: "Done" })
    })
    const denySession = await api("session", "", {
      body: { agent: "code-explorer", model: { providerID: "probe", id: "chat" } },
    })
    await api("session", `/${denySession.id}/prompt`, { body: { text: "Try phase state" } })
    const denyResult = await waitFor(() => denyState.toolResult, { label: "unauthorized tool result" })
    assert(
      denyResult.includes("not allowed to call corvus_phase_state"),
      `expected caller-policy denial, got: ${denyResult}`,
    )
    log(`d.supplementary-direct-denial agent=code-explorer tool=corvus_phase_state result=${denyResult} PASS`)
    await waitForSessionIdle(api, denySession.id)
    results.codeMode = { live: "BLOCKED/NOT RUN", supplementaryDirectDenial: denyResult }
  } finally {
    await host.stop()
    provider.stop()
    rmSync(root, { recursive: true, force: true })
  }
}

async function runPluginUseCase(label, policies) {
  const root = makeRoot(`plugin-${label}`)
  const env = isolatedEnv(root)
  const dir = join(root, "project")
  mkdirSync(dir, { recursive: true })
  const config = { plugins: [repoRoot], ...(policies ? { policies } : {}) }
  const host = await bootHost({ root, env, dir, config, label: `plugin-${label}` })
  try {
    const location = encodeURIComponent(dir)
    const headers = { "x-opencode-directory": location }
    const api = makeApi(host.url, host.password)
    await api("agent", "", { headers })
    const pluginResponse = await waitFor(async () => {
      const response = await fetch(`${host.url}/api/plugin`, {
        headers: {
          Authorization: "Basic " + btoa("opencode:" + host.password),
          ...headers,
        },
      })
      assert(response.ok, `GET /api/plugin failed with ${response.status}`)
      const body = await response.json()
      const corvus = body.data?.find((entry) => entry.id === "corvus")
      if (label === "allow") return corvus ? body : undefined
      return body
    }, { label: `plugin state for ${label}` })
    const corvus = pluginResponse.data?.find((entry) => entry.id === "corvus")
    if (label === "allow") {
      assert(corvus, "allow: corvus missing from /api/plugin")
      assert.equal(corvus.state?.status, "active", `allow: corvus state ${JSON.stringify(corvus.state)}`)
      assert.equal(corvus.features?.server, true, "allow: corvus features.server is not true")
    } else {
      assert(!corvus, "deny: corvus unexpectedly present in /api/plugin")
    }
    let loadingLine
    if (label === "allow") {
      loadingLine = await waitFor(() => {
        const logs = readLogs(host.logDir)
        return logs.split("\n").find((line) => /loading plugin/.test(line) && line.includes(repoRoot))
      }, { label: "loading plugin log for allow", timeoutMs: 15000 })
      assert(loadingLine.includes("loading plugin"), "allow: missing loading plugin log line")
      assert(loadingLine.includes("dist/server.js"), "allow: loading plugin line missing dist/server.js entrypoint")
    } else {
      await Bun.sleep(2000)
      const logs = readLogs(host.logDir)
      const loadingLines = logs.split("\n").filter((line) => /loading plugin/.test(line) && line.includes(repoRoot))
      assert.equal(loadingLines.length, 0, `deny: unexpected loading plugin log line: ${loadingLines.join(" | ")}`)
      const response = await fetch(`${host.url}/api/plugin`, {
        headers: {
          Authorization: "Basic " + btoa("opencode:" + host.password),
          ...headers,
        },
      })
      assert(response.ok, `deny: GET /api/plugin failed with ${response.status}`)
      const body = await response.json()
      assert(!body.data?.some((entry) => entry.id === "corvus"), "deny: corvus appeared after settle")
    }
    const logs = readLogs(host.logDir)
    assert(!/failed to load plugin/i.test(logs), `${label}: host logged failed to load plugin`)
    assert(!/disabled plugin after transform failure/i.test(logs), `${label}: host logged transform failure`)
    if (label === "allow") {
      log(`e.plugin-use allow policy=deny-*+allow-exact plugin=active loading=${loadingLine.trim()} PASS`)
    } else {
      log(`e.plugin-use deny policy=deny-* plugin=absent loading-plugin-line=absent PASS`)
    }
    return { label, corvus: corvus ?? null, loadingLine: loadingLine ?? null }
  } finally {
    await host.stop()
    rmSync(root, { recursive: true, force: true })
  }
}

async function main() {
  await runMainChecklist()
  const allow = await runPluginUseCase("allow", [
    { action: "plugin.use", resource: "*", effect: "deny" },
    { action: "plugin.use", resource: repoRoot, effect: "allow" },
  ])
  const deny = await runPluginUseCase("deny", [
    { action: "plugin.use", resource: "*", effect: "deny" },
  ])
  results.pluginUse = { allow, deny }
  log("SUMMARY")
  log(`a.effective-temperature: VERIFIED ${JSON.stringify(results.temperature)}`)
  log(`b.instruction-compaction-persistence: VERIFIED compaction=${results.instructions.compactionStatus} entries-before=${JSON.stringify(results.instructions.entriesBefore)} entries-after=${JSON.stringify(results.instructions.entriesAfter)}`)
  log(`c.form-gate-roundtrip-cancel: VERIFIED reply=${JSON.stringify(results.formGate.reply)} cancel=${JSON.stringify(results.formGate.cancel)}`)
  log(`d.codemode-denial: BLOCKED/NOT RUN live (codemode:false excludes Corvus tools from the Code Mode catalog); supplementary direct denial VERIFIED ${results.codeMode.supplementaryDirectDenial}`)
  log(`e.plugin-use-loading: VERIFIED allow=${results.pluginUse.allow.corvus?.state?.status} deny=${results.pluginUse.deny.corvus === null ? "absent" : "present"}`)
  log("PASS")
}

try {
  await main()
} catch (error) {
  console.error(`[live-checklist] FAIL: ${error?.stack ?? error}`)
  process.exit(1)
}
