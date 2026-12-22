import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { evaluateRules } from "../evaluate-rules"
import { buildFixedDenyPolicies, FIXED_DENY_AGENTS, isFixedDenied } from "../fixed-denies"
import { loadAgents } from "../load-agents"
import { agentDir } from "../paths"
import { PROTECTED_AGENTS } from "../protected-agents"
import { isShellProfileDenied, shellProfileOf } from "../review-shell-profiles"
import { renameAction, toV2Permissions } from "../to-v2-permissions"
import { enforceProtected } from "../v2/enforce-protected"
import { registerAgents } from "../v2/register-agents"
import { createFakeContext, type EvaluationInput } from "./fake-context"
import { LIGHT_BASH_MAP, LIGHT_TASK_MAP, LIGHT_CHILDREN, LIGHT_MUTATIONS, LIGHT_READS, LIGHT_EXPANSIONS, LIGHT_TOOLS, LIGHT_DENIED_TOOLS } from "./fixtures/review-light"

const light = "corvus-review-light", detector = "pr-light-reviewer"
const corpus = loadAgents(agentDir)

/** Oracle: test-owned action cases and packaged policy read before host overrides.
 * Fake host changes are test-local. Widening, model loss or extra-denial loss fails;
 * no environment flag disables these assertions. Teardown alone disables v2 hooks. */
describe("light fixed policy", () => {
  test("default-denies tools despite user allows and preserves required tools and tighter asks", async () => {
    const fake = createFakeContext(process.cwd())
    const cleanup = await enforceProtected(fake.ctx)
    try {
      for (const tool of LIGHT_DENIED_TOOLS) {
        expect((await fake.evaluate({ agent: light, action: tool, resources: [], effect: "allow" })).effect).toBe("deny")
      }
      for (const tool of LIGHT_TOOLS) {
        expect((await fake.evaluate({ agent: light, action: tool, resources: ["*"], effect: "allow" })).effect).toBe("allow")
        expect((await fake.evaluate({ agent: light, action: tool, resources: ["*"], effect: "ask" })).effect).toBe("ask")
      }
    } finally { await cleanup?.() }
  })

  test("allows only realpath session repository top-level shell workdir", async () => {
    const temp = mkdtempSync(join(realpathSync(tmpdir()), "light-workdir-")), root = join(temp, "repo")
    mkdirSync(root); execFileSync("git", ["init", "-q", root])
    const nested = join(root, "nested"), sibling = join(temp, "repo.corvus-review"), other = join(temp, "other"), link = join(temp, "alias")
    for (const path of [nested, sibling, other]) mkdirSync(path)
    execFileSync("git", ["init", "-q", nested]) // PR-committed fake nested repo is not an oracle.
    symlinkSync(root, link)
    const fake = createFakeContext(root)
    const cleanup = await enforceProtected(fake.ctx)
    const callV2 = (workdir: unknown, agent = light) => fake.beforeTool({ agent: agent as Parameters<typeof fake.beforeTool>[0]["agent"], tool: "shell",
      input: { command: "git remote", ...(workdir === undefined ? {} : { workdir }) } })
    try {
      for (const workdir of [undefined, root, realpathSync(root), link, "."]) {
        await expect(callV2(workdir)).resolves.toBeUndefined()
      }
      for (const workdir of [sibling, nested, other, "nested", "missing", "", null, 42]) {
        await expect(callV2(workdir)).rejects.toThrow("fixed-deny boundary")
      }
      // Root is cached: a later nested repository never replaces the oracle.
      await expect(callV2(root)).resolves.toBeUndefined()
      await expect(callV2(sibling, detector)).resolves.toBeUndefined()
      const missing = createFakeContext(join(temp, "missing")), missingCleanup = await enforceProtected(missing.ctx)
      try { await expect(missing.beforeTool({ agent: light as Parameters<typeof missing.beforeTool>[0]["agent"], tool: "shell", input: { command: "git remote" } })).rejects.toThrow("fixed-deny boundary") }
      finally { await missingCleanup?.() }
    } finally { await cleanup?.(); rmSync(temp, { recursive: true, force: true }) }
  })

  test("derives fixed denies and closed maps from the packaged block; malformed policy fails closed", () => {
    expect(PROTECTED_AGENTS).toEqual(["pr-context-gatherer", "pr-code-reviewer", "security-reviewer", "pr-light-reviewer", "pr-comment-writer"])
    expect(PROTECTED_AGENTS).not.toContain(light)
    const policies = buildFixedDenyPolicies(corpus), policy = policies.get(light)!
    expect(policy.rules).toHaveLength(6 + LIGHT_TOOLS.length + Object.keys(LIGHT_BASH_MAP).length + Object.keys(LIGHT_TASK_MAP).length)
    expect(toV2Permissions(corpus[light].permission)).toHaveLength(policy.rules.length)
    expect([...policies.keys()]).toEqual([...FIXED_DENY_AGENTS])
    expect(policy.rules).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      ...LIGHT_TOOLS.map(action => ({ action, resource: "*", effect: "allow" as const })),
      { action: "question", resource: "*", effect: "deny" },
      ...["edit", "write", "patch"].map(action => ({ action: renameAction(action), resource: "*", effect: "deny" as const })),
      ...toV2Permissions({ bash: LIGHT_BASH_MAP, task: LIGHT_TASK_MAP }),
      ...toV2Permissions({ external_directory: corpus[light].permission!.external_directory }),
    ])
    for (const command of LIGHT_MUTATIONS) expect(evaluateRules(policy.rules, "shell", command), command).toBe("deny")
    for (const command of LIGHT_READS) expect(evaluateRules(policy.rules, "shell", command), command).toBe("allow")
    for (const action of ["bash", "shell", "task", "subagent"]) expect(isFixedDenied(policy, action, [])).toBe(true)
    const missing = { ...corpus }
    delete missing[light]
    expect(() => buildFixedDenyPolicies(missing)).toThrow()
    for (const permission of [{}, { question: "allow", bash: { "git push*": "deny" } },
      { question: "deny", bash: { "*": "allow" } }, { question: "deny", bash: { "git push*": "bogus" } }])
      expect(() => buildFixedDenyPolicies({ ...corpus, [light]: { ...corpus[light], permission } })).toThrow()
    for (const action of ["edit", "write", "patch"]) {
      const permission = { ...corpus[light].permission }
      delete permission[action]
      expect(() => buildFixedDenyPolicies({ ...corpus, [light]: { ...corpus[light], permission } })).toThrow()
    }
    for (const action of ["bash", "task"]) for (const value of ["allow", { "*": "allow" }, { "*": "deny" }, { "*": "deny", x: "ask" }])
      expect(() => buildFixedDenyPolicies({ ...corpus, [light]: { ...corpus[light], permission: { ...corpus[light].permission, [action]: value } } })).toThrow()

    const bash = corpus[light].permission!.bash as Record<string, unknown>
    const extended = { ...corpus, [light]: { ...corpus[light], permission: { ...corpus[light].permission,
      bash: { ...bash, "git synthetic-mutation*": "deny" } } } }
    const derived = buildFixedDenyPolicies(extended).get(light)!
    expect(evaluateRules(derived.rules, "shell", "git synthetic-mutation probe")).toBe("deny")
  })

  test.each(["bash", "shell"])("literal expansion guard scopes %s to light identity and keeps exact commit suffix usable", async action => {
    const fake = createFakeContext()
    await registerAgents(fake.ctx)
    const cleanup = await enforceProtected(fake.ctx)
    try {
      for (const command of LIGHT_EXPANSIONS) {
        expect((await fake.evaluate({ agent: light, action, resources: [command], effect: "allow" })).effect).toBe("deny")
      }
      for (const command of LIGHT_READS) {
        expect((await fake.evaluate({ agent: light, action, resources: [command], effect: "allow" })).effect).toBe("allow")
      }
      for (const agent of ["researcher", "other-plugin-agent"]) {
        for (const command of LIGHT_EXPANSIONS)
          expect((await fake.evaluate({ agent, action, resources: [command], effect: "allow" })).effect).toBe("allow")
      }
    } finally { await cleanup?.() }
  })

  test("preserves additional user denials on a protected detector across host replay", async () => {
    const fake = createFakeContext()
    const registration = await registerAgents(fake.ctx)
    const cleanup = await enforceProtected(fake.ctx)
    const denial = { action: "read", resource: "private/*", effect: "deny" } as const
    const userConfig = await fake.ctx.agent.transform(draft => draft.update("pr-code-reviewer", agent => {
      agent.permissions.push(denial)
    }))
    try {
      expect(evaluateRules(fake.agents.get("pr-code-reviewer")!.permissions, "read", "private/file.ts")).toBe("deny")
      fake.replay()
      const agent = fake.agents.get("pr-code-reviewer")!
      expect(agent.permissions).toContainEqual(denial)
      expect(evaluateRules(agent.permissions, "read", "private/file.ts")).toBe("deny")
      expect(evaluateRules(agent.permissions, "read", "public/file.ts")).toBe("allow")
      expect((await fake.evaluate({ agent: "pr-code-reviewer", action: "read", resources: ["public/file.ts"], effect: "allow" })).effect).toBe("allow")
      await userConfig.dispose()
      fake.replay()
      expect(fake.agents.get("pr-code-reviewer")!.permissions).toContainEqual(denial)
    } finally { await userConfig.dispose(); await cleanup?.(); await registration?.() }
  })

  test("preserves non-protected user permission overrides across host replay", async () => {
    const fake = createFakeContext()
    const registration = await registerAgents(fake.ctx)
    const cleanup = await enforceProtected(fake.ctx)
    const ask = { action: "shell", resource: "*", effect: "ask" } as const
    const denial = { action: "subagent", resource: "pr-comment-writer", effect: "deny" } as const
    const userConfig = await fake.ctx.agent.transform(draft => draft.update("researcher", agent => {
      agent.permissions.push(ask, denial)
    }))
    try {
      fake.replay()
      const agent = fake.agents.get("researcher")!
      expect(agent.permissions).toContainEqual(ask)
      expect(agent.permissions).toContainEqual(denial)
      expect(evaluateRules(agent.permissions, "shell", "git remote")).toBe("ask")
      expect(evaluateRules(agent.permissions, "subagent", "pr-comment-writer")).toBe("deny")
      expect((await fake.evaluate({ agent: "researcher", action: "shell", resources: ["git remote"], effect: "ask" })).effect).toBe("ask")
      await userConfig.dispose()
      fake.replay()
      expect(fake.agents.get("researcher")!.permissions).toContainEqual(ask)
      expect(fake.agents.get("researcher")!.permissions).toContainEqual(denial)
    } finally { await userConfig.dispose(); await cleanup?.(); await registration?.() }
  })

  test("v2 request hook denies later user allows without replacing permission arrays or model choices", async () => {
    const fake = createFakeContext()
    await registerAgents(fake.ctx)
    const cleanup = await enforceProtected(fake.ctx)
    if (!cleanup) throw new Error("Missing cleanup")
    try {
      const agent = fake.agents.get(light)!
      agent.model = { providerID: "test-provider", id: "user-chosen-fast-model" } as unknown as typeof agent.model
      agent.permissions.push({ action: "question", resource: "*", effect: "allow" },
        { action: "edit", resource: "*", effect: "allow" },
        { action: "shell", resource: "*", effect: "allow" }, { action: "shell", resource: "git push origin*", effect: "allow" },
        { action: "shell", resource: "cp *", effect: "allow" }, { action: "shell", resource: "python3*", effect: "allow" },
        { action: "subagent", resource: "*", effect: "allow" },
        { action: "subagent", resource: "pr-comment-writer", effect: "deny" }, { action: "shell", resource: "git remote get-url*", effect: "deny" })
      const beforeRules = JSON.stringify(agent.permissions), beforeModel = JSON.stringify(agent.model)
      // Mirror the host's deny short circuit: already-denied requests never reach
      // the evaluate hook. Only allow/ask decisions can be tightened there.
      const request = async (action: string, resources: string[]) => {
        const effects = resources.map(resource => evaluateRules(agent.permissions, action, resource))
        if (effects.includes("deny")) return { effect: "deny" }
        return fake.evaluate({ agent: light, action, resources, effect: effects.includes("ask") ? "ask" : "allow" })
      }
      const cases: [string, string[]][] = [["question", ["*"]], ["edit", [".corvus/reviews/pr42/post-request.json"]], ...LIGHT_MUTATIONS.map((command): [string, string[]] => ["shell", [command]]),
        ["shell", [LIGHT_READS[0], LIGHT_MUTATIONS[2]]]]
      for (const [action, resources] of cases) {
        expect(evaluateRules(agent.permissions, action, resources.at(-1)!)).toBe("allow")
        expect((await request(action, resources)).effect).toBe("deny")
      }
      expect((await request("subagent", ["pr-comment-writer"])).effect).toBe("deny")
      for (const command of LIGHT_READS) expect((await request("shell", [command])).effect).toBe(command.startsWith("git remote get-url") ? "deny" : "allow")
      expect((await request("subagent", ["pr-light-reviewer"])).effect).toBe("allow")
      for (const name of ["code-implementer", "general", "corvus-review"]) expect((await request("subagent", [name])).effect).toBe("deny")
      for (const action of ["subagent", "task"]) for (const name of LIGHT_CHILDREN)
        expect((await fake.evaluate({ agent: light, action, resources: [name], effect: "ask" })).effect).toBe("ask")
      for (const action of ["shell", "bash"]) for (const command of LIGHT_READS)
        expect((await fake.evaluate({ agent: light, action, resources: [command], effect: "allow" })).effect).toBe("allow")
      // Hosts may scan compound commands into several resources. Any denied
      // component still fails closed; whole-string input also hits meta denies.
      expect((await fake.evaluate({ agent: light, action: "shell", resources: [LIGHT_READS[0], "cp a b"], effect: "allow" })).effect).toBe("deny")
      for (const action of ["shell", "bash", "task", "subagent"])
        expect((await fake.evaluate({ agent: light, action, resources: [], effect: "allow" })).effect).toBe("deny")
      for (const effect of ["allow", "ask"] as const) for (const action of ["shell", "bash"])
        for (const command of LIGHT_MUTATIONS)
          expect((await fake.evaluate({ agent: light, action, resources: [command], effect })).effect, command).toBe("deny")
      expect((await fake.evaluate({ agent: light, action: "question", resources: [], effect: "allow" })).effect).toBe("deny")
      for (const action of ["edit", "write", "patch"]) for (const effect of ["allow", "ask"] as const)
        for (const resources of [[], [".corvus/reviews/pr42/post-request.json"]])
          expect((await fake.evaluate({ agent: light, action, resources, effect })).effect).toBe("deny")
      expect((await fake.evaluate({ agent: light, action: "read", resources: ["file"], effect: "ask" })).effect).toBe("ask")
      expect((await fake.context({ agent: light })).system).toEqual([])
      expect(JSON.stringify(agent.permissions)).toBe(beforeRules)
      expect(JSON.stringify(agent.model)).toBe(beforeModel)

      const child = fake.agents.get(detector)!
      child.permissions.push({ action: "edit", resource: "*", effect: "allow" })
      expect(evaluateRules(child.permissions, "edit", "src/file.ts")).toBe("allow")
      expect((await fake.evaluate({ agent: detector, action: "edit", resources: ["src/file.ts"], effect: "allow" })).effect).toBe("deny")
      const restored = await fake.context({ agent: detector })
      expect(restored.system.map(part => part.text)).toEqual([corpus[detector].prompt!])
      const marker = corpus[detector].prompt!.split("\n", 1)[0]
      expect(Object.values(corpus).filter(config => config.prompt!.includes(marker))).toHaveLength(1)

      for (const name of Object.keys(corpus).filter(name => name !== light))
        for (const action of ["question", "shell", "bash", "read", "edit", "subagent", "corvus_review_post"])
          for (const resource of ["*", LIGHT_MUTATIONS[2], LIGHT_READS[0], "src/file.ts", "pr-comment-writer"])
            for (const effect of ["allow", "ask"] as const) {
              const authored = PROTECTED_AGENTS.some(id => id === name) ? evaluateRules(toV2Permissions(corpus[name].permission), renameAction(action), resource) : undefined
              const profile = shellProfileOf(name)
              const profileDenied = profile && renameAction(action) === "shell" && isShellProfileDenied(profile, [resource])
              const expected = profileDenied || authored === "deny" ? "deny" : effect === "allow" && authored === "ask" ? "ask" : effect
              const input: EvaluationInput = { agent: name, action, resources: [resource], effect }
              expect((await fake.evaluate(input)).effect, JSON.stringify(input)).toBe(expected)
            }
      expect((await fake.evaluate({ action: "shell", resources: [LIGHT_MUTATIONS[2]], effect: "allow" })).effect).toBe("allow")
    } finally { await cleanup() }
    expect((await fake.evaluate({ agent: light, action: "question", resources: ["*"], effect: "allow" })).effect).toBe("allow")
  })
})
