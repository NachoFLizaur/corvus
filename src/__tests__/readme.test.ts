import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const ROOT = resolve(import.meta.dir, "../..")
const readme = readFileSync(resolve(ROOT, "README.md"), "utf-8")
const fullReviewModels = readme.split("#### Full Review Models\n")[1]?.split("#### Light Review Models\n")[0] ?? ""
const modelExamples = [...fullReviewModels.matchAll(/```json\n([^]*?)\n```/g)].map(match => JSON.parse(match[1]))
const normalize = (text: string) => text.replace(/<!--[^]*?-->/g, "").replace(/[`*]/g, "").replace(/\s+/g, " ").trim()

describe("README.md", () => {
  test("mentions corvus-ai package name", () => {
    expect(readme).toContain("corvus-ai")
  })

  test("documents plugin installation", () => {
    // Should contain plugin config example
    expect(readme).toMatch(/plugin/i)
    expect(readme).toContain("corvus-ai")
  })

  test("documents manual installation", () => {
    // Should mention symlink or manual copy
    expect(readme).toMatch(/symlink|ln -s|manual|copy/i)
  })

  test("lists agents", () => {
    // Should mention key agents
    expect(readme).toMatch(/corvus/i)
    expect(readme).toMatch(/code-implementer|code.implementer/i)
  })

  test("lists commands", () => {
    // Should mention commands
    expect(readme).toMatch(/git-commit|git.commit/i)
  })

  test("includes development setup", () => {
    // Should have dev instructions
    expect(readme).toMatch(/bun (install|test|run build)/i)
  })

  test("recommends Terra xhigh for both full-review identities on v1 and v2 without a package default", () => {
    const terra = "amazon-bedrock/global.openai.gpt-6.1-terra#xhigh"
    const overrides = { "pr-code-reviewer": { model: terra }, "security-reviewer": { model: terra } }
    expect(modelExamples).toHaveLength(3)
    expect(modelExamples[0]).toEqual({ $schema: "https://opencode.ai/config.json", agent: overrides })
    expect(modelExamples[1]).toEqual({ $schema: "https://opencode.ai/config.json", agents: overrides })
    expect(fullReviewModels).toContain("Terra xhigh")
    expect(fullReviewModels).toContain("agent.<name>.model")
    expect(fullReviewModels).toContain("agents.<name>.model")
    expect(fullReviewModels).toContain("not a package default: your model wins on both hosts")
    expect(fullReviewModels).toContain("Both the plain and v3 passes of an identity use its configured model")
    expect(fullReviewModels).toContain("dispatches set no model override")
  })

  test("documents regional astra for Spec and independent security in both passes", () => {
    expect(modelExamples[2]).toEqual({
      $schema: "https://opencode.ai/config.json",
      agents: { "security-reviewer": { model: "amazon-bedrock/openai.gpt-6.2-astra#high" } },
    })
    expect(fullReviewModels).toContain("Use `agent` instead of `agents` on v1")
    expect(fullReviewModels).toContain("also changes independent security analysis, not just requirement checks, in both passes")
    expect(fullReviewModels).toContain("regional, so `AWS_REGION` must be set in OpenCode's environment")
    expect(fullReviewModels).toContain("AWS_REGION=us-east-1")
  })

  test("documents default full-review detection and its qualitative cost trade-off", () => {
    const detection = readme.split("### Full Review Detection\n")[1]?.split("### When to Use\n")[0] ?? ""
    expect(detection).toContain("Both `@corvus-review` and `@corvus-review-auto` use dual-pass detection by default, in PR and LOCAL mode")
    expect(detection).toContain("one initial concurrent batch")
    expect(detection).toContain("The plain pass is isolated")
    expect(detection).toContain("merges across passes only within the same axis and dimension")
    expect(detection).toContain("higher-severity original and both origins")
    expect(detection).toContain("Singletons, ambiguous pairs and distinct defects survive; configured filters run after the merge")
    expect(detection).toContain("never merged or reranked across axes")
    expect(detection).toContain("coverage incomplete without erasing validated sibling findings")
    expect(detection).toContain("more dispatches and more findings per review than the previous two-detector flow")
    expect(detection).toContain("not a guarantee of complete defect detection")
    expect(detection).toContain("#contract-pin-changes")
    expect(detection).not.toMatch(/\$\d|\d+(?:\.\d+)?\s*(?:%|times|minutes)/i)
    expect(readme).toContain("R2: Dual-Pass, Two-Axis Review [one concurrent batch]")
    expect(readme).not.toContain("The full path runs two detection children")
  })

  test("documents ID-reference checkpoints, dropped-unit detection and single-owner repair", () => {
    const text = normalize(readme)
    expect(text).toContain("Checkpoint unit rows reference finding IDs in axis_results rather than duplicating Finding objects")
    expect(text).toContain("the four pass_results records carry status, reason and summary only")
    expect(text).toContain('Immediately before dispatch, R2 writes {unit_plan: <tuple list>} through write_meta with name: "unit-plan.yaml" and headSha: code_head, producing <review_root>/<code_head>/unit-plan.yaml')
    expect(text).toContain("catching dropped units even when they found nothing or failed")
    expect(text).toContain("parent-only plan is stored separately and never sent to or read by detectors")
    expect(text).toContain("shared input stays byte-unchanged across dispatches and recovery")
    expect(text).toContain("undispatched control/separation errors also retain planned error rows")
    expect(text).toContain("review_context.coverage_gaps records a non-empty gap, so coverage is not full")
    expect(text).toContain("R3 owns the head verdict and one checkpoint-repair attempt")
    expect(text).toContain("changed bytes are established by finalize's SHA-256")
    expect(text).toContain("R4 reuses the result unless the document changed; bytes with a recorded result are not recomputed")
    expect(text).toContain("A failed warning-triggered repair still reaches the first compute over current on-disk bytes")
    expect(text).toContain("Metadata sets verdict_file only after successful compute")
    expect(text).toContain('Head verdict failed: "<exact diagnostic>"')
  })

  test("gives an actionable structural dispatch estimate without a price claim", () => {
    const cost = readme.split("#### Cost and Finding Volume\n")[1]?.split("### When to Use\n")[0] ?? ""
    expect(cost).toContain("D = 2 + M + Q + C_diff + C_consumers + B + T + X + I + 1")
    for (const term of [
      "`2` plain dispatches: Standards and Spec/security",
      "300–800 added+deleted executable lines, not total diff lines",
      "requirement groups of 3 or fewer; one dispatch per group",
      "one contract-diff and one consumer-check unit per coherent contract family",
      "cross-module boundary unit", "one unit per test/assertion/data area",
      "config/docs unit", "generated/vendor/data inventory unit", "`1` independent security unit",
    ]) expect(cost).toContain(term)
    expect(cost).toContain("Count only eligible work: verified no-work or disabled contributions are skipped")
    expect(cost).toContain("Packet sizes allow measured, justified exceptions; recovery can add dispatches")
    expect(cost).toContain("Gathering, synthesis and publication are outside this detector count")
    for (const lever of ["`passes` toggles", "`path_rules.skip_passes`", "model and variant", "`@corvus-review-light`"]) expect(cost).toContain(lever)
    expect(cost).toContain("narrower scope means less coverage")
    expect(cost).toContain("There is no v3 opt-out in full review")
    expect(cost).toContain("posted volume stays bounded by the existing budgets and filters")
    expect(cost).toContain("nit/minor allocation and mechanical size fitting")
    expect(cost).not.toMatch(/\$\d|\d+(?:\.\d+)?\s*(?:%|times|minutes)/i)
  })

  test("glosses v3 on first mention and distinguishes current IDs from legacy IDs", () => {
    expect(readme.slice(readme.indexOf("v3"), readme.indexOf("v3") + 140)).toContain("v3 = module/contract passes")
    const use = readme.split("### When to Use\n")[1]?.split("### Usage\n")[0] ?? ""
    expect(use).toContain("deeper module/contract context plus an independent plain pass")
    expect(use).toContain("same dual-pass depth and workload")
    expect(use).toContain("rather than full dual-pass orchestration")
    expect(readme).toContain("0.10 finding IDs `<dim>-<axis>-NNN` remain readable as legacy IDs")
    expect(readme).toContain("Current full-review IDs add pass and unit: `<dim>-<axis>-<pass_style>-<unit_id>-NNN`")
    for (const id of ["logic-standards-plain-std-001", "logic-spec-v3-q001-001"]) expect(readme).toContain(id)
    expect(readme).toContain("light retains its shard IDs")
  })

  test("discloses authoritative verdict history and the shared light-review bug fix", () => {
    const history = readme.split("### Verdict History\n")[1]?.split("### Light Review and Local Artifacts\n")[0] ?? ""
    expect(history).toContain("`corvus_review_verdict` fetches complete PR review history itself")
    expect(history).toContain("history_source: fetched | local | unavailable")
    expect(history).toContain("history_diagnostic")
    expect(history).toContain("is not substituted for a failed fetch")
    expect(history).toContain("LOCAL uses empty history without a PR fetch")
    expect(history).toContain("Unavailable history refuses delta and selects a fresh full review")
    expect(history).toContain("trusted invocation input supplies `force_delta` (the tool argument is `forceDelta`)")
    expect(history).toContain("shared bug fix that also affects light review's history-only round computation")
    expect(history).toContain("Light's detection prompts are unchanged")
  })
})

describe("README.md documentation contracts", () => {
  test("documents plugin.use distribution policy for local, Git, URL and alias sources", () => {
    expect(readme).toContain("Distribution Policy (`plugin.use`)")
    expect(readme).toContain("last matching `plugin.use` policy wins")
    expect(readme).toContain("cannot parse is blocked under any `plugin.use` deny policy")
    expect(readme).toContain("**Local plugins**")
    expect(readme).toContain("**Git and URL sources**")
    expect(readme).toContain("**Aliases**")
    expect(readme).toContain("github:acme/plugin")
    expect(readme).toContain("my-corvus@npm:corvus-ai@1.2.3")
  })

  test("documents effective V2 temperature behavior and precedence", () => {
    expect(readme).toContain('session.hook("context")')
    expect(readme).toContain("options.temperature")
    expect(readme).toContain("including `0`")
    expect(readme).toContain("independently of output-limit handling")
    expect(readme).toContain("unrelated agents stay untouched")
    expect(readme).toContain("v1 behavior is unchanged")
    expect(readme).not.toContain("| `temperature` | `request.body.temperature` |")
    expect(readme).not.toContain("`temperature` (`request.body.temperature` on v2)")
  })

  test("documents phase capabilities and cross-references", () => {
    expect(readme).toContain("### Phase Capabilities")
    expect(readme).toContain("corvus_phase_state")
    expect(readme).toContain("corvus_phase_gate")
    expect(readme).toContain("execute.before")
    expect(readme).toContain("execute.after")
    expect(readme).toContain('permission.hook("evaluate")')
    expect(readme).toContain("skill/corvus-extras/SKILL.md")
    expect(readme).toContain("docs/CORVUS-STATE-MACHINE.md")
  })

  test("states current host lines and keeps historical verification labelled", () => {
    expect(readme).toContain("OpenCode **2.5.1**")
    expect(readme).toContain("**1.19.6**")
    expect(readme).toContain("@opencode/plugin@2.5.1")
    expect(readme).toContain("@opencode-ai/plugin@1.19.6")
    expect(readme).toContain("Historical verification")
    expect(readme).toContain("Historical results (0.10.1 on OpenCode 2.0.20 / 1.18.33)")
    expect(readme).not.toContain("@opencode/plugin@2.0.20")
    expect(readme).not.toContain("@opencode-ai/plugin@1.18.3")
    expect(readme).not.toContain("@opencode/cli@2.0.20")
    expect(readme).not.toContain("oc2-2.0.20")
  })

  test("keeps the eight review tools distinct from phase tools", () => {
    expect(readme).toContain("eight review tools")
    expect(readme).toContain("outside the eight-review-tool set")
    expect(readme).toContain("8 V1 tools and 10 V2 tools")
  })
})
