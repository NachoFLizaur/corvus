import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const ROOT = resolve(import.meta.dir, "../..")
const readme = readFileSync(resolve(ROOT, "README.md"), "utf-8")
const fullReviewModels = readme.split("#### Full Review Models\n")[1]?.split("#### Light Review Models\n")[0] ?? ""
const modelExamples = [...fullReviewModels.matchAll(/```json\n([^]*?)\n```/g)].map(match => JSON.parse(match[1]))
const normalize = (text: string) => text.replace(/<!--[^]*?-->/g, "").replace(/[`*]/g, "").replace(/\s+/g, " ").trim()

function withoutSections(text: string, titles: string[]): string {
  const rows = text.split("\n"), headings: { title: string; level: number; row: number }[] = []
  let fence = "", comment = false
  for (const [row, text] of rows.entries()) {
    if (fence) {
      const marker = text.match(/^ {0,3}(`{3,}|~{3,})/)
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && text.trim() === marker[1]) fence = ""
      continue
    }
    let visible = "", cursor = 0
    while (cursor < text.length) {
      if (comment) {
        const end = text.indexOf("-->", cursor)
        if (end < 0) break
        comment = false
        cursor = end + 3
      } else {
        const start = text.indexOf("<!--", cursor)
        visible += text.slice(cursor, start < 0 ? text.length : start)
        const marker = visible.match(/^ {0,3}(`{3,}|~{3,})/)
        if (marker) { fence = marker[1]; break }
        if (start < 0) break
        comment = true
        cursor = start + 4
      }
    }
    if (fence) continue
    const heading = visible.match(/^ {0,3}(#{1,6})(?:[ \t]+|$)(.*?)[ \t]*(?:(?<=[ \t])#+[ \t]*)?$/)
    if (heading) headings.push({ title: heading[2], level: heading[1].length, row })
  }
  const ranges = titles.map(title => {
    const start = headings.find(heading => heading.title === title)
    if (!start) throw new Error(`Missing README section: ${title}`)
    const end = headings.find(heading => heading.row > start.row && heading.level <= start.level)
    return { start: start.row, end: end?.row ?? rows.length }
  })
  return rows.filter((_, row) => !ranges.some(range => row >= range.start && row < range.end)).join("\n")
}

describe("README.md", () => {
  test("frozen requirements and tool delivery do not claim model reading", () => {
    const evidence = normalize(readme.split("### Captured Evidence and Workspaces\n")[1]?.split("### When to Use\n")[0] ?? "")
    expect(evidence).toContain("Delivered is not read: the coverage record proves that every page of a unit's evidence reached one detector session's context, not that the model considered every hunk.")
    for (const phrase of ["page 1 reports the total", "remaining pages are requested in parallel in one turn", "at most 10 issues, 16,384 bytes total", "review input references it rather than storing description or issue text", "truncation or spill requires the detector to read the complete output file"]) expect(evidence).toContain(phrase)
    expect(normalize(readme)).toContain("Files Corvus cannot verify — content filters, special files, case mismatches, nested repositories, oversized files — are disclosed and count as changed")
  })

  test("ignores shorter, mixed and info-bearing fences when finding section boundaries", () => {
    const fixture = [
      "# Keep", "visible", "## Remove", "hidden", "````markdown", "```", "## Heading",
      "````info", "## Info Heading", " `````  ", "   ~~~~text", "```", "## Tilde Heading",
      "   ~~~", "## Short Tilde Heading", "   ~~~~info", "## Tilde Info Heading", "   ~~~~~  ",
      "## After", "visible",
    ].join("\n")
    expect(withoutSections(fixture, ["Remove"])).toBe("# Keep\nvisible\n## After\nvisible")
    expect(withoutSections(fixture, ["After"])).toBe(fixture.split("\n## After\n")[0])
    for (const [rows, expected] of [
      [["# Keep", "## Remove", "hidden", "   ## After", "visible"], "# Keep\n   ## After\nvisible"],
      [["# Keep", "## Remove ##", "hidden", "    ## Not a heading", "hidden", "## After", "visible"], "# Keep\n## After\nvisible"],
      [["# Keep", "## Remove ## \t", "hidden", "## After", "visible"], "# Keep\n## After\nvisible"],
      [["# Keep", "##\tRemove\t", "hidden", "## After", "visible"], "# Keep\n## After\nvisible"],
      [["# Keep", "<!-- ## Remove -->", "visible", "## Remove <!-- note -->", "hidden", "## After", "visible"], "# Keep\n<!-- ## Remove -->\nvisible\n## After\nvisible"],
      [["# Keep", "<!--", "## Remove", "-->", "visible", "## Remove", "hidden", "## After", "visible"], "# Keep\n<!--\n## Remove\n-->\nvisible\n## After\nvisible"],
      [["# Keep", "<!--", "```", "## Remove", "-->", "visible", "## Remove", "hidden", "## After", "visible"], "# Keep\n<!--\n```\n## Remove\n-->\nvisible\n## After\nvisible"],
      [["# Keep", "```", "<!--", "```", "visible", "## Remove <!-- note -->", "hidden", "## After", "visible"], "# Keep\n```\n<!--\n```\nvisible\n## After\nvisible"],
      [["# Keep", "before <!-- first", "## Remove", "--> after <!-- second -->", "visible", "## Remove", "hidden", "## After", "visible"], "# Keep\nbefore <!-- first\n## Remove\n--> after <!-- second -->\nvisible\n## After\nvisible"],
      [["# Keep", "<!-- ## Remove -->", "visible", "## Remove", "hidden", "<!-- note -->## After", "visible"], "# Keep\n<!-- ## Remove -->\nvisible\n<!-- note -->## After\nvisible"],
    ] as const) {
      expect(withoutSections(rows.join("\n"), ["Remove"])).toBe(expected)
    }
  })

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

  test("documents the test cache preload and how other invocation contexts can bypass it", () => {
    const development = readme.split("## Development\n")[1]?.split("### Release Gates\n")[0] ?? ""
    for (const phrase of ["Tests preload `src/__tests__/test-cache-setup.ts`", "repository's `bunfig.toml`", "redirects `XDG_CACHE_HOME` to a temporary directory", "stay out of your real cache", "Another runner or working directory can bypass that preload", "use the root-level `bun test` command above"]) expect(development).toContain(phrase)
  })

  test("states the supported floor, SDK types and tested load-level hosts separately", () => {
    const requirements = readme.split("### Host Requirements\n")[1]?.split("### Plugin Install (Recommended)\n")[0] ?? ""
    expect(requirements).toContain("Corvus supports OpenCode 2 only, starting with 0.12.0")
    expect(requirements).toContain("**Supported floor:** OpenCode **2.0.20**")
    expect(requirements).toContain("**SDK types version:** `@opencode/plugin` **2.0.20**, a development-only dependency")
    expect(requirements).toContain("**Tested hosts:** OpenCode **2.0.20, 2.0.32 and 2.6.5**")
    expect(requirements).toContain("as npm-spec and local-directory installs")
    expect(requirements).toContain("packaged-plugin load-level registration checks")
    expect(requirements).toContain("not model-driven sessions")
    expect(requirements).toContain("other 2.x versions were not tested")
    expect(requirements).toContain('"engines": { "opencode": ">=2.0.20" }')
    expect(requirements).toContain("OpenCode 2 ignores this field")
    for (const phrase of ["**Git for full review:** shared floor **2.29.0**", "full LOCAL snapshots and in-place workspace verification require **2.36.0**", "Below 2.29.0 the version check reports `git-unsupported`", "PR review attempts degraded API capture without a workspace", "LOCAL refuses full capture and its explicit committed-range retry retains an identity but no canonical patch or workspace", "Git 2.29.0–2.35.x supports PR review with a snapshot workspace", "an explicit LOCAL retry captures only the committed range, disclosing omitted staged, unstaged and untracked work", "Upgrade to Git 2.36.0 or newer for full LOCAL capture and eligible exact-clean in-place reads"]) expect(requirements).toContain(phrase)
    expect(requirements).not.toContain("LOCAL capture is unavailable")
  })

  test("leads OpenCode 1 upgrade guidance with the exact pin and explains config rejection and duplicate IDs", () => {
    const upgrade = readme.split("## Upgrading from OpenCode 1\n")[1]?.split("## Upgrading from 0.9 to 0.10\n")[0] ?? ""
    expect(upgrade.trimStart()).toMatch(/^Keep `"plugin": \["corvus-ai@0\.11\.2"\]`/)
    expect(upgrade).toContain("an unpinned OpenCode 1 config resolves 0.12 or a later release on a fresh install or cache refresh")
    expect(upgrade).toContain("OpenCode 1.18.15 and older reject a config containing `plugins`")
    expect(upgrade).toContain("OpenCode 1.18.16 and later 1.x ignore it")
    expect(upgrade).toContain("a configuration error that names `plugins` as an unrecognized key")
    expect(upgrade).toContain("If you already ran the installer on a config OpenCode 1 reads, remove the `plugins` key it added and keep the 0.11.2 pin")
    expect(upgrade).toContain("To remove Corvus from OpenCode 1, delete its entry from `plugin` yourself; this installer never edits that key")
    expect(upgrade).toContain("the reliable remedy is the exact 0.11.2 pin")
    expect(upgrade).toContain("2. Remove older Corvus entries yourself, from the global config and from project configs (`opencode.json` or `opencode.jsonc`, in the project directory or its `.opencode/` directory); the installer never edits the legacy `plugin` key")
    const { version } = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf-8")) as { version: string }
    expect(upgrade).toContain(`3. Run \`npx corvus-ai@${version}\` to pin that version in global \`plugins\``)
    expect(upgrade).toContain("OpenCode 2 keeps the first Corvus entry it loads — global config before project config, and within one file the legacy `plugin` key before `plugins` — and marks any later, different Corvus spec failed with `Duplicate plugin ID: corvus`.")
    expect(upgrade).toContain("A legacy entry in the same file as the pinned entry therefore loads instead of it, even when it is older; a legacy entry left in a project file fails behind a pinned global entry.")
    expect(upgrade).toContain("Duplicate plugin ID: corvus")
    expect(upgrade).toContain("The error appears as `state.error` in `opencode api GET /api/plugin`")
    expect(upgrade).toContain("`opencode plugin list` only shows two Corvus rows")
    const troubleshooting = readme.split("## Troubleshooting\n")[1] ?? ""
    expect(troubleshooting).toContain("A legacy entry in the same file as the pinned entry can keep an older version active; a legacy entry in a project file fails behind a pinned global entry.")
    expect(troubleshooting).toContain("`opencode api GET /api/plugin` reports `Duplicate plugin ID: corvus` as the losing entry's `state.error`.")
    expect(troubleshooting).toContain("Remove older Corvus entries from global and project configs per [Moving to OpenCode 2](#moving-to-opencode-2).")
    expect(readme).not.toMatch(/`Duplicate plugin ID: corvus` in `opencode plugin list`|`opencode plugin list` reports `Duplicate plugin ID: corvus`/)
    expect(readme).toContain('<a id="upgrading-from-opencode-v1"></a>\n## Upgrading from OpenCode 1\n')
    expect(upgrade).toContain("The legacy `agent` key is still normalized into `agents`; native `agents` values win on conflict")
    const beforeInstall = readme.split("### Plugin Install (Recommended)\n")[1]?.split("```bash\n")[0] ?? ""
    expect(beforeInstall).toContain("OpenCode 1 users: do not run this installer")
    expect(beforeInstall).toContain("OpenCode 1.18.15 and older reject a config containing `plugins`")
  })

  test("pins upgrade installer commands while rejecting bare instructions", () => {
    const current = withoutSections(readme, [
      "Plugin Install (Recommended)", "Host Selection And Isolation", "Review Gates", "Optional Controlled Comparison",
    ])
    const hazard = "an unqualified `npx corvus-ai` can run an older copy installed in the current project."
    expect(current).toContain(hazard)
    expect(current.replace(hazard, "")).not.toMatch(/\bnpx corvus-ai(?![@\w-])/)
  })

  test("uses single-host instructions outside the upgrade guide and isolated release-gate sections", () => {
    const current = withoutSections(readme, [
      "Upgrading from OpenCode 1", "Host Selection And Isolation", "Review Gates", "Optional Controlled Comparison",
    ])
    expect(current).not.toMatch(/\bboth hosts\b|\beither host\b|\bOpenCode v[12]\b|--v2/i)
  })

  test("documents provider exceptions and that user output budgets win", () => {
    const precedence = readme.split("### Configuration Precedence\n")[1]?.split("### Customizing Models\n")[0] ?? ""
    expect(precedence).toContain("Corvus sets no default for the `openai` provider or for GitHub Copilot models whose ID contains `gpt`")
    expect(precedence).toContain("a budget you set always wins")
  })

  test("documents observed shim requirements without claiming a manual temperature effect", () => {
    expect(readme).toContain("The shipped root `server.js` shim is required for local-directory installs on OpenCode 2.0.20 and 2.0.32; 2.6.5 also loads a local directory without it")
    expect(readme).toContain("npm-spec installs loaded on all three tested hosts")
    expect(readme).not.toMatch(/temperature`? has no effect/i)
  })

  test("keeps model overrides separate from plugin installation", () => {
    const customModels = readme.split("### Customizing Models\n")[1]?.split("#### Full Review Models\n")[0] ?? ""
    const example = JSON.parse(customModels.match(/```json\n([^]*?)\n```/)?.[1] ?? "{}")
    expect(example).toEqual({
      agents: {
        corvus: { model: "anthropic/claude-opus-4" },
        "code-implementer": { model: "anthropic/claude-sonnet-4" },
        "code-explorer": { model: "anthropic/claude-haiku-4" },
      },
    })
  })

  test("recommends Terra xhigh for both full-review identities with native model keys and no package default", () => {
    const terra = "amazon-bedrock/global.openai.gpt-6.1-terra#xhigh"
    const overrides = { "pr-code-reviewer": { model: terra }, "security-reviewer": { model: terra } }
    expect(modelExamples).toHaveLength(2)
    expect(modelExamples[0]).toEqual({ $schema: "https://opencode.ai/config.json", agents: overrides })
    expect(modelExamples.every(example => "agents" in example && !("agent" in example))).toBe(true)
    expect(fullReviewModels).toContain("Terra xhigh")
    expect(fullReviewModels).not.toContain("agent.<name>.model")
    expect(fullReviewModels).toContain("agents.<name>.model")
    expect(fullReviewModels).toContain("not a package default: your model wins.")
    expect(fullReviewModels).toContain("Both the plain and v3 passes of an identity use its configured model")
    expect(fullReviewModels).toContain("dispatches set no model override")
  })

  test("documents regional astra for Spec and independent security in both passes", () => {
    expect(modelExamples[1]).toEqual({
      $schema: "https://opencode.ai/config.json",
      agents: { "security-reviewer": { model: "amazon-bedrock/openai.gpt-6.2-astra#high" } },
    })
    expect(fullReviewModels).toContain("change only `security-reviewer` under `agents`")
    expect(fullReviewModels).toContain("also changes independent security analysis, not just requirement checks, in both passes")
    expect(fullReviewModels).toContain("regional, so `AWS_REGION` must be set in OpenCode's environment")
    expect(fullReviewModels).toContain("AWS_REGION=us-east-1")
  })

  test("documents default full-review detection and its qualitative cost trade-off", () => {
    const detection = readme.split("### Full Review Detection\n")[1]?.split("### When to Use\n")[0] ?? ""
    expect(detection).toContain("Both `@corvus-review` and `@corvus-review-auto` use dual-pass detection by default, in PR and LOCAL mode")
    expect(detection).toContain("one initial concurrent batch")
    expect(detection).toContain("The plain pass is isolated")
    expect(detection).toContain("merges equivalent defects across passes and dimensions within each axis")
    expect(detection).toContain("higher-severity original (ties: R2 order)")
    expect(detection).toContain("Singletons, ambiguous pairs and distinct defects survive; comparisons stay non-transitive")
    expect(detection).toContain("filters and suppressions run per axis before cross-axis sharing")
    expect(detection).toContain("sharing uses the same defect rule before budgets")
    expect(detection).toContain("(+k shared)")
    expect(detection).toContain("grand total counts distinct defects")
    expect(detection).toContain("docs/decisions/0010-full-review-distinct-defect-presentation.md")
    expect(detection).toContain("`axis_results` and unit references remain lossless")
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
