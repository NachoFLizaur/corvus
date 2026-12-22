import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import { compileRules } from "../evaluate-rules"
import { loadAgents } from "../load-agents"
import { agentDir } from "../paths"
import { createGitRunner } from "../review-git"
import { createRunArea, listRepositoryWorkspaces, openEvidenceStore, registerWorkspace, releaseRunArea } from "../review-run-area"
import { createShellWorkdirOracle, EVIDENCE_READER_AGENTS, isOrchestratorShellCommand, isReaderShellCommand, isShellProfileDenied, REVIEW_ORCHESTRATOR_AGENTS, shellProfileDenialMessage, shellProfileOf } from "../review-shell-profiles"
import { reviewStateDirectory } from "../review-state-root"
import { runWorkspace } from "../review-workspace"
import { toV2Permissions } from "../to-v2-permissions"
import { enforceProtected } from "../v2/enforce-protected"
import { registerAgents } from "../v2/register-agents"
import { createFakeContext, fakeModel } from "./fake-context"
import { withLocalEnvironment } from "./fixtures/review-local-states"
import { createFixtureRepository, createLinkedWorktree, withTemporaryDirectory } from "./fixtures/review-repo-preservation"

const a = "a".repeat(40), b = "b".repeat(40)
const readers = EVIDENCE_READER_AGENTS, orchestrators = REVIEW_ORCHESTRATOR_AGENTS
const agents = [...readers, ...orchestrators]
const fixtures = loadAgents(join(import.meta.dir, "fixtures/shell-profile-corpus"))
const corpus = loadAgents(agentDir)
const utilities = ["ls", "ls -la .", "cat file.txt", "cat -n file.txt", "head -n 5 file.txt", "tail -n 5 file.txt", "wc -l file.txt", "rg --no-config -n symbol src", "rg --no-config -niu symbol src", "rg --no-config --context=2 symbol file.txt", "grep -n symbol file.txt", "find . -type f", "date -u +%Y-%m-%dT%H:%M:%SZ", "cat 'file with spaces.txt'"]
const objectReads = [
  `git log --oneline -5 ${a} -- file.txt`, `git show ${a}:file.txt`, `git show --no-ext-diff --no-textconv ${a}`, `git diff ${a} ${b}`,
  `git diff --no-ext-diff --no-textconv ${a} ${b} -- file.txt`, `git rev-parse --verify ${a}`, `git merge-base --all ${a} ${b}`, `git cat-file -p ${a}:file.txt`,
  `git blame --line-porcelain -L 1,5 ${a} -- file.txt`, `git grep -n symbol ${a} -- file.txt`, `git ls-tree -r ${a}`, `git rev-list --count ${a}`,
]
const forbidden = [
  "gh auth status", "gh api repos/example/project", "git fetch origin", "git push origin HEAD", "git checkout HEAD", "git status --porcelain", "git ls-files", "git config core.pager x",
  "git -c core.pager=x log", "git --git-dir=/x log", `git log ${a} --output=f`, `git log --out=f ${a}`, "git diff --no-index a b",
  `git show --textconv ${a}`, `git grep -O sh ${a}`, `git grep --open-files-in-pager=sh pattern ${a}`, `git log -Oorder ${a}`,
  `git log --upload-pack=sh ${a}`, `git log --receive-pack=sh ${a}`, `git log --exec=sh ${a}`, `git -p log ${a}`,
  `git diff ${a}`, `git diff ${a}..${b}`, `git diff ${a}...${b}`, "git blame file.txt", "git cat-file --batch",
  `git log --format ${a}`, `git log --grep=${a}`, `git diff --format=${a} ${b}`, `git grep ${a}`, `git grep -e ${a}`, `git show -- ${a}`, `git ls-tree -- ${a}`,
  `git blame --contents=file.txt ${a} -- file.txt`, "find . -exec sh x", "find . -delete", "find . -fprint output", "rg --pre sh x", "rg --pre=sh x", "rg -z x",
  "cat file.txt > output", "cat $(whoami)", "cat `whoami`", "cat file.txt; date", "cat file.txt && date", "cat file.txt | head", "X=1 cat file.txt", "env X=1 cat file.txt",
  "cat '*'", "cat '$HOME'", "cat 'x;y'", "cat 'x>y'", "cat 'x?y'", "cat 'x\\y'", "cat\nfile.txt", "cat\tfile.txt", "cat 'unterminated", "cat f\"ile\"", "cat ''\u0000", "'cat' file.txt",
  "rg symbol file.txt", "rg -n --no-config symbol file.txt", "rg '--no-config' symbol file.txt", "rg --no-config -z symbol file.txt", "rg --no-config -nz symbol file.txt", "rg --no-config -zn symbol file.txt", "rg --no-config -uuz symbol file.txt",
  "rg --no-config --pre sh symbol file.txt", "rg --no-config --pre=sh symbol file.txt", "rg --no-config --pre-glob=x symbol file.txt", "rg --no-config --search-zip symbol file.txt", "rg --no-config --hostname-bin=sh symbol file.txt",
  "rg --no-config --file=patterns file.txt", "rg --no-config -fpatterns file.txt", "rg --no-config --ignore-file=options symbol file.txt", "rg --no-config -ne symbol file.txt", "rg --no-config -n2 symbol file.txt",
  "git rev-parse  HEAD", "git rev-parse HEAD --verify", "git rev-parse 'HEAD'", "head --unknown file.txt", "find . -execfoo", "find . -fprintf output format", "wc --files0-from=paths", "grep -f patterns file.txt", "toString", "__proto__",
]
const orchestratorAllowed = ["gh auth status", "git rev-parse HEAD", "date -u +%Y-%m-%dT%H:%M:%SZ", "shasum -a 256 reviews/post-request.json", "shasum -a 256 'review files/post-request.json'"]
const orchestratorDenied = ["gh pr checkout 1 --repo o/r --detach", "gh auth status --hostname example.invalid", "git diff", "date", "date -u", "shasum -a 512 reviews/post-request.json", "shasum -a 256 post-request.json", "shasum -a 256 ../reviews/post-request.json", "shasum -a 256 reviews/../post-request.json", "shasum -a 256 ./reviews/post-request.json", "shasum -a 256 -reviews/post-request.json", "shasum -a 256 reviews/post-request.json extra", "shasum '-a' 256 reviews/post-request.json", "shasum -a 256 reviews/other.json", "gh auth status; date", "shasum -a 256 '$HOME/post-request.json'"]
type Shape = "root" | "linked" | "non-repository"

async function withShape(shape: Shape, fn: (input: { session: string; state: string; repository: string; store: string; snapshot: string; foreign: string; foreignStore: string; foreignSnapshot: string; releasedStore: string; head: string }) => Promise<void>) {
  const repo = createFixtureRepository({ files: { "file.txt": "content\n", "nested/file.txt": "nested\n" } }), foreign = createFixtureRepository()
  const linked = shape === "linked" ? createLinkedWorktree(repo) : undefined
  try {
    await withTemporaryDirectory(async directory => {
      const session = shape === "root" ? repo.root : shape === "linked" ? linked!.root : directory
      await withLocalEnvironment({ ...process.env, XDG_CACHE_HOME: join(directory, "cache") }, async () => {
        const state = await reviewStateDirectory(session), head = repo.git(["rev-parse", "HEAD"]).toString().trim()
        const own = await runWorkspace({ op: "acquire", runId: "owned", commit: head, mode: "isolated" }, { cwd: repo.root, stateDirectory: state })
        const other = await runWorkspace({ op: "acquire", runId: "foreign", commit: foreign.git(["rev-parse", "HEAD"]).toString().trim(), mode: "isolated" }, { cwd: foreign.root, stateDirectory: foreign.root })
        if (!own.ok || !("path" in own) || !other.ok || !("path" in other)) throw new Error("Could not acquire fixture snapshots")
        const expired = createRunArea(state, "released"), expiredStore = await openEvidenceStore(expired, createGitRunner(), { commonDir: join(repo.root, ".git") })
        releaseRunArea(state, "released")
        try {
          await fn({ session, state, repository: repo.root, store: own.store, snapshot: own.path, foreign: foreign.root, foreignStore: other.store, foreignSnapshot: other.path, releasedStore: expiredStore.gitDir, head })
        } finally {
          expect((await runWorkspace({ op: "release", runId: "owned" }, { cwd: repo.root, stateDirectory: state })).ok).toBe(true)
          expect((await runWorkspace({ op: "release", runId: "foreign" }, { cwd: foreign.root, stateDirectory: foreign.root })).ok).toBe(true)
        }
      })
    })
  } finally { linked?.cleanup(); foreign.cleanup(); repo.cleanup() }
}

async function configured(session: string) {
  const fake = createFakeContext(session)
  await registerAgents(fake.ctx)
  await fake.ctx.agent.transform(draft => {
    for (const id of agents) draft.update(id, agent => {
      agent.permissions.push(...toV2Permissions(fixtures[id].permission), { action: "shell", resource: "*", effect: "allow" })
      agent.model = fakeModel("user-provider", "user-model")
    })
  })
  const cleanup = await enforceProtected(fake.ctx)
  return { fake, cleanup }
}

describe("review shell command profiles", () => {
  test.each([
    ["git show HEAD:file.txt", true, "command form not in the profile"],
    ["cat '[ab]'", true, "argument with a pattern or expansion character"],
    ["rg --no-config -nz symbol .", true, "option outside the closed set"],
    ["head --unknown file.txt", true, "option outside the closed set"],
    ["cat file.txt", false, "working directory not an exact workspace or session root"],
  ] as const)("explains denied reader forms without echoing input: %s", (command, exactRoot, cause) => {
    const message = shellProfileDenialMessage("evidence-reader", [command], exactRoot)
    expect(message).toContain(`evidence-reader boundary: ${cause}; allowed:`)
    expect(message).toContain("rg --no-config first (closed options), git rev-parse HEAD")
    expect(message).not.toContain(command)
  })

  test("only the named full-review identities have profiles", () => {
    for (const agent of readers) expect(shellProfileOf(agent)).toBe("evidence-reader")
    for (const agent of orchestrators) expect(shellProfileOf(agent)).toBe("review-orchestrator")
    for (const agent of ["pr-light-reviewer", "corvus-review-light", "code-quality", ""]) expect(shellProfileOf(agent)).toBeUndefined()
  })
  test("the reader grammar admits only literal utilities and the symbolic HEAD read", () => {
    for (const command of [...utilities, "git rev-parse HEAD"]) expect(isReaderShellCommand(command, "snapshot"), command).toBe(true)
    for (const command of [...forbidden, ...objectReads]) expect(isReaderShellCommand(command, "snapshot"), command).toBe(false)
  })

  test("the orchestrator grammar admits only its closed forms in a repository", () => {
    for (const command of orchestratorAllowed) expect(isOrchestratorShellCommand(command), command).toBe(true)
    for (const command of orchestratorDenied) expect(isOrchestratorShellCommand(command), command).toBe(false)
    expect(isShellProfileDenied("review-orchestrator", [orchestratorAllowed[0]], "snapshot")).toBe(true)
  })

  test("every requested resource must be admitted and an empty request is denied", () => {
    expect(isShellProfileDenied("evidence-reader", ["git rev-parse HEAD"])).toBe(false)
    expect(isShellProfileDenied("evidence-reader", ["cat file.txt", "git push"])).toBe(true)
    expect(isShellProfileDenied("evidence-reader", [])).toBe(true)
  })

  test("packaged maps match the authored corpus and cover every permitted command", () => {
    expect(Object.keys(fixtures).sort()).toEqual([...agents].sort())
    for (const id of agents) {
      expect(corpus[id].permission).toEqual(fixtures[id].permission)
      const policy = compileRules(toV2Permissions(corpus[id].permission))
      for (const command of shellProfileOf(id) === "evidence-reader" ? [...utilities, "git rev-parse HEAD"] : orchestratorAllowed)
        expect(policy("shell", command)).toBe("allow")
      expect(policy("shell", "git push")).toBe("deny")
      expect(policy("read", "file.txt")).toBe("allow")
      for (const action of ["read", "glob", "grep", "external_directory"]) expect(policy(action, "/snapshot/file.txt")).toBe("allow")
      if (shellProfileOf(id) === "evidence-reader") for (const command of [...objectReads, "gh auth status", "rg symbol file.txt"]) expect(policy("shell", command)).toBe("deny")
    }
  })
})

describe("receipt-derived shell working directories", () => {
  test.each(["root", "linked", "non-repository"] as const)("classifies exact live owned roots from a %s session", async shape => {
    await withShape(shape, async input => {
      const oracle = createShellWorkdirOracle(input.session, { stateDirectory: () => input.state })
      expect(oracle(undefined)).toEqual({ kind: "repository" })
      expect(oracle(input.store)).toBeUndefined()
      expect(oracle(input.snapshot)).toEqual({ kind: "snapshot" })
      for (const path of [input.foreign, input.foreignStore, input.foreignSnapshot, input.releasedStore, join(input.store, "objects"), join(input.snapshot, "nested")]) expect(oracle(path)).toBeUndefined()
      for (const path of [null, 1, "", {}, "missing"]) expect(oracle(path)).toBeUndefined()
      if (shape === "root") expect(oracle(input.repository)).toEqual({ kind: "repository" })
      else expect(oracle(input.repository)).toBeUndefined()
      const alias = join(dirname(input.snapshot), "snapshot-alias")
      fs.symlinkSync(input.snapshot, alias)
      try { expect(oracle(alias)).toEqual({ kind: "snapshot" }) } finally { fs.unlinkSync(alias) }
      const owned = listRepositoryWorkspaces(input.state).find(item => item.registration.path === input.snapshot)!
      registerWorkspace(owned.area, { ...owned.registration, path: input.foreign })
      expect(oracle(input.foreign)).toBeUndefined()
      registerWorkspace(owned.area, owned.registration)
      expect((await runWorkspace({ op: "release", runId: "owned" }, { cwd: input.repository, stateDirectory: input.state })).ok).toBe(true)
      expect(oracle(input.store)).toBeUndefined()
      expect(oracle(input.snapshot)).toBeUndefined()
    })
  })
  test("missing state discovery grants no receipt authority", () => {
    const oracle = createShellWorkdirOracle(undefined)
    expect(oracle(undefined)).toBeUndefined()
  })
})

describe("installed shell enforcement hooks", () => {
  test("tightens allow-all shell config for every profiled identity through both hooks", async () => {
    await withShape("linked", async input => {
      const { fake, cleanup } = await configured(input.session)
      const effect = async (agent: string, command: string, effect: "allow" | "ask" = "allow") => (await fake.evaluate({ agent, action: "shell", resources: [command], effect })).effect
      const hostDecision = async (agent: string, command: string) => {
        const decided = compileRules(fake.agents.get(agent)!.permissions)("shell", command) ?? "ask"
        return decided === "deny" ? decided : effect(agent, command, decided)
      }
      const run = (agent: string, command: string, workdir?: string) => fake.beforeTool({ agent, tool: "shell", input: { command, ...(workdir ? { workdir } : {}) } })
      for (const agent of readers) {
        for (const command of ["git push origin HEAD", `git show ${input.head}:file.txt`, "rg content file.txt"]) {
          expect(await effect(agent, command)).toBe("deny")
          await expect(run(agent, command, input.snapshot)).rejects.toThrow("evidence-reader")
        }
        for (const command of ["cat file.txt", "rg --no-config -n content file.txt"]) await run(agent, command, input.snapshot)
        await run(agent, "git rev-parse HEAD")
        for (const workdir of [input.store, input.foreign, input.foreignSnapshot, input.releasedStore]) await expect(run(agent, "cat file.txt", workdir)).rejects.toThrow("evidence-reader")
        for (const malformed of [{}, null, { command: 1 }, { command: "cat file.txt", workdir: 1 }]) await expect(fake.beforeTool({ agent, tool: "shell", input: malformed })).rejects.toThrow()
        expect((await fake.evaluate({ agent, action: "edit", resources: ["file.txt"], effect: "allow" })).effect).toBe("deny")
      }
      for (const agent of orchestrators) {
        expect(await effect(agent, orchestratorAllowed[0])).toBe("allow")
        await run(agent, orchestratorAllowed[0])
        for (const command of [orchestratorDenied[0], "git push origin HEAD"]) {
          expect(await effect(agent, command)).toBe("deny")
          await expect(run(agent, command)).rejects.toThrow("review-orchestrator")
        }
        for (const workdir of [input.foreign, input.snapshot]) await expect(run(agent, orchestratorAllowed[0], workdir)).rejects.toThrow("review-orchestrator")
      }
      for (const agent of agents) {
        expect(await effect(agent, "git rev-parse HEAD", "ask")).toBe("ask")
        expect(await hostDecision(agent, "git rev-parse HEAD")).toBe("allow")
        await fake.ctx.agent.transform(draft => draft.update(agent, current => current.permissions.push({ action: "shell", resource: "git rev-parse HEAD", effect: "deny" })))
        expect(await hostDecision(agent, "git rev-parse HEAD")).toBe("deny")
        expect(fake.agents.get(agent)!.model).toEqual(fakeModel("user-provider", "user-model"))
      }
      for (const agent of ["code-quality", "pr-light-reviewer"]) await run(agent, "gh api anything", input.foreign)
      await cleanup?.()
      await run(readers[0], "git push", input.foreign)
    })
  })
})
