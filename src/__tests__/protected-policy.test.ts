import { describe, expect, test } from "bun:test"
import { evaluateRules } from "../evaluate-rules"
import { loadAgents } from "../load-agents"
import { agentDir } from "../paths"
import { PROTECTED_AGENTS } from "../protected-agents"
import { toV2Permissions } from "../to-v2-permissions"
import type { Cleanup } from "../v2/types"
import { enforceProtected } from "../v2/enforce-protected"
import { enforceToolPolicy } from "../v2/enforce-tool-policy"
import { createFakeContext } from "./fake-context"

/**
 * The protected-agent security boundary (task 08, Requirement 5).
 *
 * The hooks are driven DIRECTLY, because that is the only way to observe the two
 * guarantees that matter: the boundary tightens a decision the host already made,
 * and it can never loosen one. The host short-circuits its own `deny` before the
 * hook fires (`core/src/permission.ts:251-252`), so every incoming effect here is
 * `allow` or `ask` — the reachable set.
 *
 * The context hook is checked as a PRESENCE guarantee only. Under v2 the authored
 * prompt is no longer immutable (accepted demotion, risk R1), so the assertions
 * deliberately do not claim more than "corvus's body is there, exactly once".
 */

const corpus = loadAgents(agentDir)

/** The authored prompt body, as `loadAgents` already trimmed it. */
const body = (id: string): string => {
  const prompt = corpus[id]?.prompt
  if (prompt === undefined) throw new Error(`missing prompt body for "${id}"`)
  return prompt
}

/** The presence probe `enforce-protected` derives: the first line of the body. */
const marker = (id: string) => body(id).split("\n", 1)[0].trim()

const boundaryMessage = (agent: string, action: string) =>
  `corvus: ${agent} is mechanically read-only; ${action} is denied by the plugin's security boundary.`

const asCleanup = (value: Cleanup | void): Cleanup => {
  if (typeof value !== "function") throw new Error("enforceProtected must return a cleanup")
  return value
}

describe("enforceProtected permission boundary", () => {
  test("discovery permissions default to allow without relaxing a writer ask", async () => {
    const fake = createFakeContext()
    await enforceProtected(fake.ctx)
    for (const op of ["find", "local"]) {
      for (const agent of ["pr-code-reviewer", "security-reviewer"]) {
        expect((await fake.evaluate({ agent, action: "corvus_review_pr", resources: [op], effect: "allow" })).effect).toBe("allow")
      }
      expect((await fake.evaluate({ agent: "pr-comment-writer", action: "corvus_review_pr", resources: [op], effect: "ask" })).effect).toBe("ask")
    }
  })

  test("resolves each reviewer action to its authored effect", async () => {
    const fake = createFakeContext()
    await enforceProtected(fake.ctx)

    // Default allow leaves tool ownership to the tools; only edit/write are denied here.
    const expected: readonly (readonly [string, "allow" | "deny"])[] = [
      ["read", "allow"],
      ["glob", "allow"],
      ["grep", "allow"],
      ["shell", "allow"],
      ["edit", "deny"],
      ["write", "deny"],
      ["subagent", "allow"],
      ["webfetch", "allow"],
      ["corvus_review_payload", "allow"],
      ["corvus_review_post", "allow"],
      ["corvus_review_persist", "allow"],
      ["corvus_review_lock", "allow"],
      ["corvus_review_pr", "allow"],
      ["corvus_review_verdict", "allow"],
      ["corvus_review_sync", "allow"],
    ]

    for (const agent of ["pr-code-reviewer", "security-reviewer"])
      for (const [action, effect] of expected) {
        const decision = await fake.evaluate({ agent, action, resources: ["src/index.ts"], effect: "allow" })

        expect({ agent, action, effect: decision.effect }).toEqual({ agent, action, effect })
        expect(decision.message).toBe(effect === "deny" ? boundaryMessage(agent, action) : undefined)
      }
  })

  test("names the requested action in the message while evaluating the renamed one", async () => {
    const fake = createFakeContext()
    await enforceProtected(fake.ctx)

    // A v1 action name is normalized to `edit` for evaluation, so it still hits
    // the authored deny — but the message must quote what was actually requested.
    const decision = await fake.evaluate({
      agent: "pr-code-reviewer",
      action: "write",
      resources: ["src/file"],
      effect: "allow",
    })

    expect(decision.effect).toBe("deny")
    expect(decision.message).toBe(
      "corvus: pr-code-reviewer is mechanically read-only; write is denied by the plugin's security boundary.",
    )
  })

  test("writer shell permissions allow commands without an allowlist", async () => {
    const fake = createFakeContext()
    await enforceProtected(fake.ctx)

    const commands = [
      "jq . .corvus/reviews/o__r__pr1/post-request.json",
      "python3 -m json.tool .corvus/reviews/o__r__pr1/post-request.json",
      "shasum -a 256 .corvus/reviews/o__r__pr1/post-request.json",
      "gh api --method GET repos/o/r/pulls/1 -H Accept:application/vnd.github+json",
      "gh api --method GET repos/o/r/pulls/1 -H Accept:application/vnd.github+json --jq .head.sha",
      "gh api --method GET repos/o/r/pulls/1 -H Accept:application/vnd.github.v3.diff",
      "gh api --method GET --paginate repos/o/r/pulls/1/files -H Accept:application/vnd.github+json",
      "gh api --method GET --paginate repos/o/r/pulls/1/files -H Accept:application/vnd.github+json --jq .",
      "gh api --method GET --paginate repos/o/r/pulls/1/files -H Accept:application/vnd.github.v3.diff",
      "gh api --method GET --paginate repos/o/r/issues/1/files -H Accept:application/vnd.github+json",
      "shasum -a 256 /tmp/post-request.json",
      "shasum -a 256 .corvus/tasks/1/post-request.json",
      "shasum -a 256 .corvus/reviews/o__r__pr1/other.json",
      "jq . /tmp/post-request.json",
      "python3 -m json.tool /tmp/post-request.json",
      "git log --oneline -5", "git show HEAD", "ls src",
    ]

    for (const command of commands) {
      const decision = await fake.evaluate({
        agent: "pr-comment-writer",
        action: "shell",
        resources: [command],
        effect: "allow",
      })

      expect({ command, effect: decision.effect }).toEqual({ command, effect: "allow" })
      expect(decision.message).toBeUndefined()
    }

    for (const command of [
      "gh api --method POST repos/o/r/pulls/1/reviews --input .corvus/reviews/o__r__pr1/post-request.json",
      "gh api --method POST --paginate repos/o/r/pulls/1/files -H Accept:application/vnd.github+json",
      "gh api --method DELETE repos/o/r/pulls/1",
      "gh api --method POST repos/o/r/issues/1/comments --input .corvus/reviews/o__r__pr1/post-request.json",
      "gh api --method POST repos/o/r/pulls/1/comments --input .corvus/reviews/o__r__pr1/post-request.json",
      "gh api --method POST repos/o/r/pulls/1/reviews --input .corvus/review-payload.json",
      "gh api --method POST repos/o/r/pulls/1/reviews --input /tmp/post-request.json",
      "gh pr review 1 --approve",
      "git branch -D main", "git remote remove origin", "git commit -m x", "rm file",
    ]) {
      const decision = await fake.evaluate({ agent: "pr-comment-writer", action: "shell", resources: [command], effect: "allow" })
      expect({ command, effect: decision.effect }).toEqual({ command, effect: "allow" })
      expect(decision.message).toBeUndefined()
    }

    // The edit deny applies to every resource in a multi-resource request.
    const mixed = await fake.evaluate({
      agent: "pr-comment-writer",
      action: "edit",
      resources: [".corvus/reviews/pr1/post-request.json", "src/file.ts"],
      effect: "allow",
    })

    expect(mixed.effect).toBe("deny")
  })

  test("both detectors default-allow shell commands, including formerly denied forms", async () => {
    const fake = createFakeContext()
    await enforceProtected(fake.ctx)
    for (const agent of ["pr-code-reviewer", "security-reviewer"]) {
      for (const command of ["git log --oneline -5", "git show HEAD", "git diff HEAD~1", "git blame src/index.ts", "ls src", "cat src/index.ts"]) {
        expect((await fake.evaluate({ agent, action: "shell", resources: [command], effect: "allow" })).effect).toBe("allow")
      }
      for (const command of ["gh pr view 1", "git branch -D main", "git remote remove origin", "git commit -m x", "rm file"]) {
        expect((await fake.evaluate({ agent, action: "shell", resources: [command], effect: "allow" })).effect).toBe("allow")
      }
    }
  })

  test("writer permissions allow review tools and reads but deny edit aliases", async () => {
    const fake = createFakeContext()
    await enforceProtected(fake.ctx)
    const artifact = ".corvus/reviews/o__r__pr1/post-request.json"
    const read = await fake.evaluate({ agent: "pr-comment-writer", action: "read", resources: [artifact], effect: "allow" })
    expect(read.effect).toBe("allow")
    for (const [action, effect] of [["corvus_review_post", "allow"], ["corvus_review_pr", "allow"],
      ["corvus_review_payload", "allow"], ["corvus_review_persist", "allow"], ["corvus_review_lock", "allow"], ["corvus_review_verdict", "allow"], ["corvus_review_sync", "allow"]] as const) {
      const decision = await fake.evaluate({ agent: "pr-comment-writer", action, resources: [artifact], effect: "allow" })
      expect({ action, effect: decision.effect }).toEqual({ action, effect })
    }
    for (const action of ["write", "edit", "patch"]) for (const path of [artifact, ".corvus/review-payload.json", "src/index.ts"]) {
      const decision = await fake.evaluate({ agent: "pr-comment-writer", action, resources: [path], effect: "allow" })
      expect({ action, path, effect: decision.effect }).toEqual({ action, path, effect: "deny" })
    }
  })

  test("leaves non-protected agents and agentless requests completely alone", async () => {
    const fake = createFakeContext()
    await enforceProtected(fake.ctx)

    for (const action of ["shell", "edit", "webfetch"]) {
      const other = await fake.evaluate({ agent: "researcher", action, resources: ["src/index.ts"], effect: "allow" })

      expect({ action, effect: other.effect, message: other.message }).toEqual({
        action,
        effect: "allow",
        message: undefined,
      })
    }

    const agentless = await fake.evaluate({ action: "shell", resources: ["rm -rf /"], effect: "allow" })

    expect(agentless.effect).toBe("allow")
    expect(agentless.message).toBeUndefined()
  })

  test("pins authored rule order as precedence for every protected policy", () => {
    for (const agent of PROTECTED_AGENTS) {
      const rules = toV2Permissions(corpus[agent].permission)

      expect({ agent, edit: evaluateRules(rules, "edit", "src/index.ts") }).toEqual({ agent, edit: "deny" })
      expect({ agent, read: evaluateRules(rules, "read", "src/index.ts") }).toEqual({ agent, read: "allow" })
      expect({ agent, reversedEdit: evaluateRules([...rules].reverse(), "edit", "src/index.ts") }).toEqual({
        agent,
        reversedEdit: "allow",
      })
    }
  })

  test("never writes `allow`: an incoming ask is never relaxed", async () => {
    const fake = createFakeContext()
    await enforceProtected(fake.ctx)

    // `read` is authored `allow` for every protected agent, so this is the exact
    // case where a naive "apply corvus's decision" hook would loosen a host `ask`.
    const actions = ["read", "glob", "grep", "shell", "edit", "subagent", "webfetch", "list", "skill", "bash", "write", "corvus_review_payload", "corvus_review_post", "corvus_review_persist", "corvus_review_lock", "corvus_review_pr", "corvus_review_verdict", "corvus_review_sync"]

    for (const agent of PROTECTED_AGENTS)
      for (const action of actions) {
        const decision = await fake.evaluate({ agent, action, resources: ["src/index.ts"], effect: "ask" })

        expect({ agent, action, relaxed: decision.effect === "allow" }).toEqual({ agent, action, relaxed: false })
        expect(["ask", "deny"]).toContain(decision.effect)
      }
  })
})

describe("enforceProtected context guard", () => {
  test("appends the authored body when no system part carries the marker", async () => {
    const fake = createFakeContext()
    await enforceProtected(fake.ctx)

    const context = await fake.context({ agent: "pr-code-reviewer", system: ["Host preamble."] })

    expect(context.system).toHaveLength(2)
    expect(context.system[0].text).toBe("Host preamble.")
    expect(context.system[1]).toEqual({ type: "text", text: body("pr-code-reviewer") })
  })

  test("pushes nothing more once the body is present, and stays inert for other agents", async () => {
    const fake = createFakeContext()
    await enforceProtected(fake.ctx)

    // Idempotent across replays: feeding the previous result back in must not
    // append a second copy.
    const first = await fake.context({ agent: "pr-comment-writer" })
    expect(first.system).toHaveLength(1)

    const second = await fake.context({
      agent: "pr-comment-writer",
      system: first.system.map((part) => part.text),
    })

    expect(second.system).toHaveLength(1)
    expect(second.system[0].text).toBe(body("pr-comment-writer"))

    // Presence, not equality — a part that merely CONTAINS the marker counts.
    const wrapped = await fake.context({
      agent: "security-reviewer",
      system: [`user preamble\n${marker("security-reviewer")}\nuser suffix`],
    })

    expect(wrapped.system).toHaveLength(1)

    const other = await fake.context({ agent: "researcher" })

    expect(other.system).toEqual([])
  })
})

describe("enforceProtected registration lifecycle", () => {
  test("registers all three hooks and disposes them on cleanup", async () => {
    const fake = createFakeContext()

    const cleanup = asCleanup(await enforceProtected(fake.ctx))

    expect(fake.registrations.map((registration) => registration.kind)).toEqual([
      "permission.hook",
      "session.hook",
      "tool.hook",
    ])

    await cleanup()

    expect(fake.registrations.every((registration) => registration.disposed)).toBe(true)
    // Teardown is the only thing that disables the boundary.
    const decision = await fake.evaluate({
      agent: "pr-code-reviewer",
      action: "edit",
      resources: ["src/file.ts"],
      effect: "allow",
    })
    expect(decision.effect).toBe("allow")
  })
})

describe("enforceProtected ordering with tool policy", () => {
  test("permission evaluation remains authoritative and tool policy cannot bypass it", async () => {
    const fake = createFakeContext()
    const cleanupProtected = asCleanup(await enforceProtected(fake.ctx))
    const cleanupTool = asCleanup(await enforceToolPolicy(fake.ctx))
    try {
      // The permission hook still denies a protected agent's edit.
      const denied = await fake.evaluate({
        agent: "pr-code-reviewer",
        action: "edit",
        resources: ["src/file.ts"],
        effect: "allow",
      })
      expect(denied.effect).toBe("deny")

      // Permission allows corvus_review_post for protected agents, but the
      // caller-policy hook still rejects a non-writer before execution.
      const allowedByPermission = await fake.evaluate({
        agent: "pr-code-reviewer",
        action: "corvus_review_post",
        resources: ["artifact"],
        effect: "allow",
      })
      expect(allowedByPermission.effect).toBe("allow")
      let caught: unknown
      try {
        await fake.toolBefore({
          tool: "corvus_review_post",
          input: {},
          agent: "pr-code-reviewer",
          codemode: true,
        })
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(Error)
      expect((caught as { _tag?: unknown })._tag).toBe("Tool.Error")
      expect((caught as Error).message).toContain("corvus_review_post")

      // The writer passes both the permission boundary and caller policy.
      const writer = await fake.evaluate({
        agent: "pr-comment-writer",
        action: "corvus_review_post",
        resources: ["artifact"],
        effect: "allow",
      })
      expect(writer.effect).toBe("allow")
      const event = await fake.toolBefore({
        tool: "corvus_review_post",
        input: {},
        agent: "pr-comment-writer",
        codemode: true,
      })
      expect(event.tool).toBe("corvus_review_post")
    } finally {
      await cleanupTool()
      await cleanupProtected()
    }
  })
})
