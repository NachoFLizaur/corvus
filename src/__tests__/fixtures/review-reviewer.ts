import assert from "node:assert/strict"
import * as fs from "node:fs"
import { join } from "node:path"
import { registerHooks } from "../../v2/register-hooks"
import { registerTools } from "../../v2/register-tools"
import { createFakeContext, type ContextInput, type FakeContext } from "../fake-context"
import { withLocalEnvironment } from "./review-local-states"
import { commitFiles, createFixtureRepository, withTemporaryDirectory } from "./review-repo-preservation"

export type Value = Record<string, any>
type Run = (tool: string, args: object, agent: string, session: string, call: string) => Promise<string>
export const done = { summary: "Reviewed.", limitations: ["Runtime not executed."], probes: [], unfinished: [] as Value[] }
export const finding = { axis: "standards", dimension: "correctness", label: "major", origin: "pr-code", file: "a.ts", line_start: 1, title: "Keep the value", body: "The value is lost.", confidence: 0.9 }
let calls = 0

/** Plays one reviewer session: every turn starts with the model request that shows its earlier results, as on the host. */
export const createReviewer = (fake: Pick<FakeContext, "context">, run: Run, evidence_id: string) => (unit: string, session = `child-${unit}`, agent = /sec|q[0-9]/.test(unit) ? "security-reviewer" : "pr-code-reviewer") => {
  let results: { id: string; value: string }[] = []
  const turn = async (...requests: Value[]): Promise<Value[]> => {
    await fake.context({ agent, sessionID: session, messages: results.map(({ id, value }) => ({ role: "tool", content: [{ type: "tool-result", id, name: "corvus_review_pr", result: { type: "text", value } }] })) as unknown as ContextInput["messages"] })
    const made = await Promise.all(requests.map(async args => {
      const id = `call-${calls++}`
      return { id, value: await run("corvus_review_pr", { unit, ...(args.op === "evidence" ? {} : { evidence_id }), ...args }, agent, session, id) }
    }))
    results.push(...made)
    return made.map(({ value }) => JSON.parse(value))
  }
  const page = (capture: string, page: number) => ({ op: "evidence", capture, page })
  const brief = async () => (await turn({ op: "brief" }))[0], report = async (args: Value = {}) => (await turn({ op: "report", ...args }))[0]
  const read = async () => {
    const assignment = await brief(), pages: Value[] = []
    for (const { capture } of assignment.captures) {
      const [first] = await turn(page(capture, 1))
      pages.push(first, ...first.pages > 1 ? await turn(...Array.from({ length: first.pages - 1 }, (_, index) => page(capture, index + 2))) : [])
    }
    return { ...assignment, read: pages } as Value
  }
  return { turn, page, brief, read, report, compact: () => { results = [] } }
}

/** A real LOCAL capture behind the registered tools and hooks. */
export async function withReview(use: (review: Awaited<ReturnType<typeof open>>) => Promise<void>, staged = false) {
  const repo = createFixtureRepository({ files: { "a.ts": "before\n" } })
  try { await withTemporaryDirectory(directory => withLocalEnvironment({ ...repo.env, XDG_CACHE_HOME: join(directory, "cache"), CORVUS_REVIEW_RECEIPT_DIR: join(directory, "receipts") }, async () => {
    const review = await open(repo, staged)
    try { await use(review) } finally { for (const cleanup of review.cleanups) await cleanup?.() }
  })) } finally { repo.cleanup() }
}

async function open(repo: ReturnType<typeof createFixtureRepository>, staged: boolean) {
  const base = repo.git(["rev-parse", "HEAD"]).toString().trim(), head = commitFiles(repo, { "a.ts": "after\n", "b.ts": "line of code\n".repeat(3000) })
  if (staged) { fs.writeFileSync(join(repo.root, "a.ts"), "staged\n"); repo.git(["add", "a.ts"]); fs.writeFileSync(join(repo.root, "a.ts"), "disk\n") }
  const fake = createFakeContext(repo.root), cleanups = [await registerTools(fake.ctx), await registerHooks(fake.ctx)], runId = "run", reviewRoot = "reviews/local-main", identity = { name: "project", pr: null, branch: "main" }
  const run: Run = async (name, args, agent, sessionID, id) => {
    const tool = fake.tools.get(name)!
    return (await tool.execute(args, { agent, sessionID, id } as Parameters<typeof tool.execute>[1])).content as string
  }
  const call = async (name: string, args: object): Promise<Value> => JSON.parse(await run(name, args, "corvus-review", "main", `call-${calls++}`)), pr = (args: object) => call("corvus_review_pr", args)
  assert((await call("corvus_review_lock", { op: "acquire", reviewRoot, runId })).ok)
  const captured = await pr({ op: "capture", mode: "local", name: "project", runId, base }), { evidence_id } = captured
  const input = (evidence: string) => call("corvus_review_persist", { op: "write_input", reviewRoot, input: { schema: "review-input/1", mode: "local", repo: "project", pr_number: null, evidence: { evidence_id: evidence }, description: { source: "local" } } })
  assert((await input(evidence_id)).ok)
  const plan = (extra: Value = {}) => call("corvus_review_persist", { op: "write_meta", reviewRoot, headSha: head, name: "unit-plan.yaml", meta: { evidence_id, final: true,
    groups: { m001: ["a.ts#*", "b.ts#*"], q001: ["a.ts#*"] }, focus: { q001: "R1: the value must be kept." }, ...extra } })
  const candidate = (round: number, text: string) => call("corvus_review_persist", { op: "write_candidate", reviewRoot, candidate: { commit_id: head, event: "COMMENT", comments: [], body: `<!-- corvus-review v2 path=.corvus/${reviewRoot} head=${head} round=${round} -->\n\n${text}` } })
  const revise = async ({ round, generation_id }: Value, text: string) => {
    await candidate(round, text)
    return call("corvus_review_verdict", { op: "compute", reviewRoot, ...identity, config: {}, intent: "revision", runId, code_head: head, round, base_generation: generation_id })
  }
  const seal = async (extra: Value = {}) => {
    const { round } = await call("corvus_review_verdict", { op: "compute", reviewRoot, ...identity, config: {}, intent: "history", runId })
    await candidate(round, "Reviewed.")
    const args = { op: "compute", reviewRoot, ...identity, config: {}, intent: "fresh", runId, code_head: head, evidence: { evidence_id }, scope: "full", aliases: [], aliases_omitted: 0, ...extra }
    return { ...await call("corvus_review_verdict", args), again: (change: Value = {}) => call("corvus_review_verdict", { ...args, ...change }) } as Value
  }
  const state = (args: Value = {}) => pr({ op: "state", ...args }), unit = async (name: string, args?: Value) => (await state(args)).rows.find((row: Value) => row.unit === name && row.status) as Value
  return { repo, captured, evidence_id, runId, reviewRoot, call, pr, input, plan, seal, revise, state, unit, reviewer: createReviewer(fake, run, evidence_id), cleanups,
    workspace: (op: string, mode?: string) => call("corvus_review_worktree", { op, runId, ...(op === "acquire" ? { evidence_id, mode } : {}) }) }
}
