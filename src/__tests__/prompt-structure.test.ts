import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { posix, resolve } from "node:path"
import { evaluateRules } from "../evaluate-rules"
import { loadAgents } from "../load-agents"
import { parseFrontmatter } from "../parse-frontmatter"
import { root } from "../paths"
import { PLAN_REVIEW_MODELS_OP, PLAN_REVIEW_MODELS_REASONS, PLAN_REVIEW_MODELS_TOOL } from "../plan-review-models"
import v2Plugin from "../server"
import { toV2Permissions } from "../to-v2-permissions"
import { createFakeContext } from "./fake-context"
import { LIGHT_BASH_MAP, LIGHT_TASK_MAP, LIGHT_MUTATIONS, LIGHT_READS, LIGHT_TOOLS } from "./fixtures/review-light"

type Corpus = Record<string, string>
type Kind = "agent" | "command" | "skill" | "reference"
type FileRule = { class: string; budget: string; headings: string[] }
type Definition = { owner: string; heading?: string; field?: string; values?: string[] }
type Contract = {
  version: number; totalLines: number; mustNotPerFile: number
  budgetClasses: Record<string, number>
  enforcementClasses: Record<string, { enforced: boolean }>
  frontmatter: Record<Kind, { allowed: string[]; required: string[] }>
  files: Record<string, FileRule>
  definitions: Record<string, Definition>
  sections: Record<string, { maxLines: number; owners: { file: string; heading: string }[]; requiredHeadings: string[] }>
  dispatches: Record<string, string[]>
}
const budgets: Contract = JSON.parse(readFileSync(resolve(root, "prompt-budgets.json"), "utf8"))
const identities = {
  agent: ["code-explorer", "code-implementer", "code-quality", "corvus", "corvus-auto", "corvus-review", "corvus-review-auto", "corvus-review-light", "plan-reviewer", "pr-code-reviewer", "pr-comment-writer", "pr-context-gatherer", "pr-light-reviewer", "requirements-analyst", "researcher", "security-reviewer", "task-planner", "ux-dx-quality"],
  command: ["cleanup-subagents", "git-commit", "readme", "summary"],
  skill: ["corvus-extras", "corvus-phase-0", "corvus-phase-1", "corvus-phase-2", "corvus-phase-4", "corvus-phase-5", "corvus-phase-6", "corvus-phase-7", "corvus-review-extras", "corvus-review-light", "corvus-review-r0", "corvus-review-r1", "corvus-review-r2", "corvus-review-r3", "corvus-review-r4", "corvus-review-r5", "deep-research", "frontend-design", "web-search"],
}
const expectedFiles = Object.entries(identities).flatMap(([kind, names]) => names.map(name =>
  kind === "skill" ? `skill/${name}/SKILL.md` : `${kind}/${name}.md`))
const sameNames = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort())
const lines = (text: string) => text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n")
const countLines = (text: string) => text === "" ? 0 : lines(text).length
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const kindOf = (path: string): Kind => path.startsWith("skill/") && !/^skill\/[^/]+\/SKILL\.md$/.test(path)
  ? "reference" : path.split("/")[0] as Kind
const entryOf = (path: string) => kindOf(path) === "reference" ? `${path.split("/").slice(0, 2).join("/")}/SKILL.md` : path
const ruleOf = (path: string, c: Contract) => c.files[entryOf(path)]
const enabled = (path: string, c: Contract) => c.enforcementClasses[ruleOf(path, c)?.class]?.enforced === true

function readCorpus(dir = root, prefix = ""): Corpus {
  return Object.fromEntries(readdirSync(resolve(dir, prefix), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((entry): [string, string][] => {
    const path = posix.join(prefix, entry.name)
    if (!prefix && !["agent", "command", "skill"].includes(entry.name)) return []
    if (entry.isSymbolicLink()) throw new Error(`Symlink in prompt corpus: ${path}`)
    return entry.isDirectory() ? Object.entries(readCorpus(dir, path)) : path.endsWith(".md") ? [[path, readFileSync(resolve(dir, path), "utf8")]] : []
  }))
}

function sections(text: string, title: string): string[] {
  const rows = lines(text), headings: { title: string; level: number; row: number }[] = []
  let fence = ""
  rows.forEach((line, row) => {
    const marker = line.match(/^\s{0,3}(`{3,}|~{3,})/)
    if (marker) {
      if (!fence) fence = marker[1]
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && line.trim() === marker[1]) fence = ""
    } else if (!fence) {
      const match = line.match(/^(#{1,6})\s+(.+?)\s*#*$/)
      if (match) headings.push({ title: match[2].toLowerCase(), level: match[1].length, row })
    }
  })
  return headings.flatMap((h, i) => h.title !== title.toLowerCase() ? [] : [rows.slice(h.row,
    headings.slice(i + 1).find(next => next.level <= h.level)?.row ?? rows.length).join("\n").trimEnd()])
}
const substantive = (section: string) => lines(section).slice(1).some(line => line.trim() && !/^\s*(?:#|<!--|```|~~~)/.test(line))
function requiredSection(text: string, title: string): string {
  const found = sections(text, title)
  expect(found, title).toHaveLength(1)
  expect(substantive(found[0]), title).toBe(true)
  return found[0].replace(/<!--[\s\S]*?-->/g, "")
}
const writer = "agent/pr-comment-writer.md", r2 = "skill/corvus-review-r2/SKILL.md", r4 = "skill/corvus-review-r4/SKILL.md", r5 = "skill/corvus-review-r5/SKILL.md"
const lightOrchestrator = "agent/corvus-review-light.md"
const fullReviewOrchestrators = ["agent/corvus-review.md", "agent/corvus-review-auto.md"]
const reviewOrchestrators = [...fullReviewOrchestrators, lightOrchestrator]
const reviewStateResources = [".corvus/reviews/x/lock.yaml", ".corvus/reviews/x/.lock",
  `.corvus/reviews/x/${"a".repeat(40)}/REVIEW_DOCUMENT.md`, ".corvus/reviews/x/candidate.json", ".corvus/reviews/x/review-input.json",
  ".corvus/tasks/topic/reviews/pr1/lock.yaml", ".corvus/tasks/topic/reviews/local-topic/review-input.json"]
const externalSkillReferences = [
  "/cache/opencode/packages/corvus-ai@0.10.0-beta.1/node_modules/corvus-ai/skill/corvus-review-extras/schemas.md",
  "/home/user/.cache/opencode/packages/corvus-ai@0.10.0-beta.2/node_modules/corvus-ai/skill/corvus-review-extras/config.md",
  "C:\\Users\\user\\AppData\\Local\\opencode\\packages\\corvus-ai@0.10.0-beta.2\\node_modules\\corvus-ai\\skill\\corvus-review-extras\\state.md",
  "/cache/opencode2/plugins/corvus-ai/skill/corvus-review-extras/schemas.md",
  "/home/user/.cache/opencode/npm/corvus-ai/123/node_modules/corvus-ai/skill/corvus-review-extras/schemas.md",
  "/home/user/.config/opencode/skill/corvus-review-extras/config.md",
  "/home/user/.config/opencode/skills/corvus-review-extras/state.md",
  "/custom/config/opencode/skills/corvus-review-extras/schemas.md",
]
const externalSkillResources = externalSkillReferences.flatMap(path => [path, `${posix.dirname(path.replaceAll("\\", "/"))}/*`])
const reviewTools = ["corvus_review_payload", "corvus_review_post", "corvus_review_persist", "corvus_review_lock", "corvus_review_pr", "corvus_review_verdict", "corvus_review_sync", "corvus_review_worktree"]
const fullDetectors = ["agent/pr-code-reviewer.md", "agent/security-reviewer.md"]
const detectors = [...fullDetectors, "agent/pr-light-reviewer.md"]
const leafReviewers = [...detectors, writer, "agent/pr-context-gatherer.md"]
const autonomous = ["agent/corvus-auto.md", "agent/corvus-review-auto.md", lightOrchestrator]
const orchestrators = ["agent/corvus.md", "agent/corvus-auto.md"]
const gitDenies: Record<string, string[]> = {
  "git init*": ["git init", "git init --bare repo"],
  "git reset --hard*": ["git reset --hard", "git reset --hard HEAD~1"],
  "git push --force*": ["git push --force", "git push --force-with-lease origin HEAD"],
  "git push -f*": ["git push -f", "git push -f origin HEAD"],
  "git rebase*": ["git rebase", "git rebase origin/topic"],
  "rm -rf *": ["rm -rf build", "rm -rf build cache"],
  "rm -rf /*": ["rm -rf /tmp/example"],
  "rm -fr *": ["rm -fr build"],
  "rm -r *": ["rm -r build"],
  "sudo *": ["sudo command"],
}
const reviewShellCorpus = loadAgents(resolve(root, "src/__tests__/fixtures/shell-profile-corpus"))
const permissionFor = (path: string): Record<string, unknown> => ({
  "*": path === lightOrchestrator ? "deny" : "allow",
  ...(path === lightOrchestrator ? Object.fromEntries(LIGHT_TOOLS.map(tool => [tool, "allow"])) : {}),
  ...(leafReviewers.includes(path) ? { edit: "deny", write: "deny" } : {}),
  ...(path === lightOrchestrator ? { edit: "deny", write: "deny", patch: "deny" } : {}),
  ...(autonomous.includes(path) ? { question: "deny" } : {}),
  ...(orchestrators.includes(path) ? { bash: { "*": "allow", ...Object.fromEntries(Object.keys(gitDenies).map(pattern => [pattern, "deny"])) } } : {}),
  ...(path === lightOrchestrator ? { bash: LIGHT_BASH_MAP, task: LIGHT_TASK_MAP } : {}),
  ...(reviewShellCorpus[posix.basename(path, ".md")] ? { bash: reviewShellCorpus[posix.basename(path, ".md")].permission!.bash } : {}),
})
const permissionEntries = (permission: Record<string, unknown>): [string, unknown][] => Object.entries(permission)
  .flatMap(([action, effect]): [string, unknown][] => record(effect) ? Object.entries(effect).map(([pattern, value]) => [`${action}:${pattern}`, value]) : [[action, effect]])
type BodyPin = { name: string; required?: RegExp; forbidden?: RegExp; section?: string }
const bodyPins: Record<string, BodyPin[]> = {
  [r2]: [
    { name: "evidence-file", section: "Evidence Envelope", required: /<review_root>\/review-input\.json/ },
    { name: "dispatch-cap", section: "Evidence Envelope", required: /<400 words.*≤12,000 characters/i },
    { name: "compaction", section: "Evidence Envelope", required: /Compact redundant instructions\/selectors, split oversized coordinate assignments.*remeasure/i },
  ],
  [r4]: [
    { name: "authorized-artifact", section: "Exit", required: /For authorized post\/auto_post, hand R5 only the current frozen descriptor with authorization bound to its previewed digest/i },
    { name: "freeze-success", section: "Preflight", required: /Only ok:true supplies the artifact path, digest and measurements for POST_ARTIFACT/i },
    { name: "preview-before-authorization", section: "Preflight", required: /stage candidate → measure .*→ freeze → preview op → authorization → R5/ },
    { name: "frozen-preview", section: "Preflight", required: /op: "preview", artifactPath: <artifact_path>, expectedSha256: <expected_sha256>/ },
    { name: "no-host-preview", section: "Preflight", required: /Preview via this op, not host file reads/ },
  ],
  [r5]: [
    { name: "metadata-controls", section: "Revalidate Immediately Before Dispatch", required: /Call corvus_review_pr op metadata with \{owner, name, pr\} before dispatch; compare ONLY code_head, base_sha, and state for posting-authorization revalidation.*CLOSED\/MERGED selects the Delivery Principle exception/i },
    { name: "metadata-notes", section: "Revalidate Immediately Before Dispatch", required: /Mergeability \(mergeable\/mergeStateStatus\) never invalidates posting; record its changes and CI\/check changes only as notes in the terminal summary, never as posting controls\./i },
    { name: "artifact-descriptor", section: "Dispatch One Artifact", required: /authorization bound to its previewed digest.*expected_sha256 unchanged for dispatch, including each permitted re-dispatch/ },
    { name: "post-integrity-owner", section: "Dispatch One Artifact", required: /R3\/R4 own payload measure\/freeze\/preview; the writer's corvus_review_post owns posting integrity/ },
  ],
  [writer]: [
    { name: "inline-schema", section: "Closed Field Sets", required: /POST_ARTIFACT.*POST_REQUEST.*Comment.*POST_RESULT/ },
    { name: "no-skill-read", forbidden: /\.\.\/skill\// },
    { name: "digest-failure", section: "Error Handling", required: /artifact-verify-failed:.*return not_posted\s*, reason verify: <tool diagnostic>\s*, remote_state not_posted/ },
    { name: "anchor-failure", required: /Any false\/missing result.*makes that anchor unverifiable, never guessed.*hand off to R5's relocation.*only unresolved anchors.*no POST attempted.*Retain the artifact unchanged/i },
    { name: "no-retyping", required: /Never re-type, copy, rewrite, relocate or re-encode review content\./i },
    { name: "post-integrity-owner", section: "1. Validate Descriptor and Controls", required: /content and size verification reserved for the post tool/ },
    { name: "tool-preflight", section: "Preflight Tools", required: /before reading the artifact, confirm corvus_review_pr and corvus_review_post are callable/ },
    { name: "capability-evidence", section: "Preflight Tools", required: /Record absent tools as not-exposed, cause unknown with the observed inventory/ },
    { name: "post-tool", required: /Call corvus_review_post once with \{artifactPath: <artifact_path>, expectedSha256: <expected_sha256>, repo: <repository>, prNumber: <pr_number>, headSha: <head_sha>, event: <event>\}/i },
    { name: "no-shell-post", forbidden: /gh api --method POST/ },
    { name: "shell-diagnostic-only", required: /shell diagnostic only — never satisfies verification; POST stays tool-only/ },
    { name: "controls-only-read", section: "1. Validate Descriptor and Controls", required: /controls-only read.*Body-line truncation is expected, not an incomplete controls read.*not supply verification/, forbidden: /incomplete read fails local-only|consecutive windows/i },
  ],
  "command/git-commit.md": [
    { name: "staged-only", required: /\b(?:commit|operates?)\s+only\s+(?:on\s+)?(?:the\s+)?user['’]s\s+already\s+staged\s+(?:set|changes)\b/i },
    { name: "confirmation", required: /\b(?:ask\s+for|request)\s+(?:an?\s+)?explicit\s+(?:user\s+)?confirmation\b/i },
    { name: "no-staging", required: /\b(?:must\s+not|never)\s+stage\s+files\b/i, forbidden: /\bgit\s+add\b/i },
  ],
  "command/cleanup-subagents.md": [
    { name: "list-preview-only", required: /\b(?:with|if)\s+--list\b[^.]*\b(?:must\s+not|never)\b[^.]*\b(?:invoke|perform)\s+deletion\b[^.]*\.\s*(?:terminate|stop|end)\b[^.]*\bafter\s+(?:the\s+)?preview\b/i },
    { name: "confirmation", required: /\b(?:ask\s+for|request)\s+(?:an?\s+)?explicit\s+confirmation\s+only\s+after\s+(?:the\s+)?complete\s+preview\b/i },
  ],
  "agent/corvus-auto.md": [
    { name: "no-bulk-staging", forbidden: /\bgit\s+add\s+(?:-A\b|\.(?=\s|$))/i },
    { name: "discovered-base", forbidden: /--base(?:\s+|=)["']?(?:main|master)\b/i },
    { name: "no-per-phase-commits", section: "Git Delivery", forbidden: /\b(?:commit(?:s|[_ -](?:mode|granularity))?\b[^.]*\bper[- ]phase\b|per[- ]phase\s+commits?\b|commit(?:s|ting)?\s+(?:after|at\s+the\s+end\s+of|for)\s+(?:each|every)\s+phase\b|after\s+(?:each|every)\s+phase\b[^.]*\bcommit)\b/i },
  ],
}
const safetyFixtureBodies: Corpus = {
  [r2]: "## Evidence Envelope\n<review_root>/review-input.json\n<400 words AND ≤12,000 characters. Compact redundant instructions/selectors, split oversized coordinate assignments into coherent units, then remeasure.",
  [r4]: [
    '## Preflight',
    'stage candidate → measure (size violations are expected input to freeze, not a stop) → freeze → `preview` op → authorization → R5.',
    'Only `ok:true` supplies the artifact path, digest and measurements for POST_ARTIFACT.',
    'Call corvus_review_payload with {op: "preview", artifactPath: <artifact_path>, expectedSha256: <expected_sha256>}. Preview via this op, not host file reads.',
    '## Exit',
    'For authorized post/auto_post, hand R5 only the current frozen descriptor with authorization bound to its previewed digest.',
  ].join("\n"),
  [r5]: '## Dispatch One Artifact\nKeep authorization bound to its previewed digest. Keep expected_sha256 unchanged for dispatch, including each permitted re-dispatch. R3/R4 own payload measure/freeze/preview; the writer\'s corvus_review_post owns posting integrity.\n```json\n{"artifact_path":"<path>","expected_sha256":"<digest>","repository":{"owner":"<owner>","name":"<name>"},"pr_number":<pr_number>,"head_sha":"<head>","event":"<event>"}\n```'
    + '\n## Revalidate Immediately Before Dispatch\nCall corvus_review_pr op metadata with {owner, name, pr} before dispatch; compare ONLY code_head, base_sha, and state for posting-authorization revalidation. CLOSED/MERGED selects the Delivery Principle exception. Mergeability (mergeable/mergeStateStatus) never invalidates posting; record its changes and CI/check changes only as notes in the terminal summary, never as posting controls.',
  [writer]: [
    '## Closed Field Sets\nPOST_ARTIFACT POST_REQUEST Comment POST_RESULT',
    'Use a shell diagnostic only — never satisfies verification; POST stays tool-only.',
    '### Preflight Tools',
    'Preflight: before reading the artifact, confirm `corvus_review_pr` and `corvus_review_post` are callable. Record absent tools as `not-exposed, cause unknown` with the observed inventory.',
    '### 1. Validate Descriptor and Controls',
    'Use a controls-only read. Body-line truncation is expected, not an incomplete controls read. Never re-type, copy, rewrite, relocate or re-encode review content. Granted JSON diagnostics may inspect the unchanged file, not supply verification.',
    'Keep content and size verification reserved for the post tool.',
    '### 2. Read Current Head\nRead the current head before inline anchors.',
    "### 3. Validate Inline Locations\nAny false/missing result makes that anchor unverifiable, never guessed; hand off to R5's relocation for only unresolved anchors with no POST attempted. Retain the artifact unchanged.",
    '### 4. Look Up Marker\nReuse a matching review before posting.',
    '### 5. Submit Through the Tool',
    'Call corvus_review_post once with {artifactPath: <artifact_path>, expectedSha256: <expected_sha256>, repo: <repository>, prNumber: <pr_number>, headSha: <head_sha>, event: <event>}.',
    '### 6. Map Remote Truth\nReturn POST_RESULT.',
    '## Error Handling',
    'Treat artifact-verify-failed:* as local: return not_posted, reason verify: <tool diagnostic>, remote_state not_posted. R4 owns artifact repair (re-stage → measure → freeze → preview → re-authorize).',
  ].join("\n"),
  "command/git-commit.md": "Commit only the user's already staged changes. Never stage files. Request explicit confirmation.",
  "command/cleanup-subagents.md": "With --list, never invoke deletion. Stop after the preview. Request explicit confirmation only after the complete preview.",
  "agent/corvus-auto.md": "## Git Delivery\nStage exact task-owned paths; use the discovered base and commit after final validation.",
}
const safetyText = (text: string) => text.replace(/`+/g, " ").replace(/\*/g, "").replace(/\s+/g, " ").trim()
const schemaValue = (value: string) => value.replace(/[`*]/g, "").replace(/\s+/g, " ").trim().toLowerCase()
function definitionMatches(body: string, d: Definition): { valid: boolean }[] {
  if (d.heading) return sections(body, d.heading).map(text => ({ valid: substantive(text) }))
  const pattern = new RegExp(`^\\*\\*${escape(d.field!)}\\*\\*:([^\\n]*(?:\\n[ \\t]+[^\\n]+)*)`, "gm")
  return [...body.matchAll(pattern)].filter(m => m[1].includes("|")).map(m => ({
    valid: sameNames(m[1].split("|").map(schemaValue), d.values!.map(schemaValue)),
  }))
}

/**
 * Oracle: the supplied corpus snapshot, JSON contract and test-owned safety pins, read before validation;
 * validation never mutates its inputs. Missing files, malformed metadata, identity/dispatch
 * loss and permission-contract drift fail in every mode. A false cohort flag disables
 * its size/heading/definition/prohibition checks, not those unconditional checks. References inherit
 * their entry's cohort. Total size binds when all cohorts are on or final mode is requested;
 * final mode additionally rejects every false flag. No consumer treats an absent file as
 * an exemption. Fixtures clone inputs before seeding violations; no fixture writes disk.
 * Safety pins inspect parsed permission maps and whitespace-normalized prompt bodies
 * before any rollout skip; comments cannot satisfy required clauses. Missing clauses, unexpected rules or
 * ineffective destructive-bash denies fail for every consumer; no flag disables them.
 * The top-level wildcard allows all actions except the exact test-owned deny set. Ordered
 * translation must preserve those denies. R5's dispatch keys and writer artifact guards are pinned before any skip;
 * a missing guard or body-bearing descriptor fails regardless of rollout flags.
 * Posting and shell discipline are prompt contracts, not frontmatter tool ownership.
 * Skill-reference access uses the default allow and the host-mirrored ordered evaluator
 * over test-owned install paths, before any corpus mutation or rollout skip. Every consumer
 * fails on ineffective read or external-directory access; no flag disables this pin.
 */
function validate(corpus: Corpus, c: Contract, final = false): string[] {
  const errors: string[] = [], check = (ok: boolean, code: string) => { if (!ok) errors.push(code) }
  check(c.version === 1 && [c.totalLines, c.mustNotPerFile, ...Object.values(c.budgetClasses)].every(n => Number.isInteger(n) && n > 0), "config:budgets")
  check(sameNames(Object.keys(c.files), expectedFiles), "config:inventory")
  check(sameNames(Object.keys(c.definitions), ["plan-format", "frontier", "slice", "gate", "depth", "tests", "status"]), "config:definitions")
  check(sameNames(Object.keys(c.dispatches), ["AMEND_PLAN", "PLAN_FIX", "PROGRESS_UPDATE", "FAILURE_ANALYSIS", "SUCCESS_EXTRACTION", "REMEDIATION_LEDGER"]) && Object.values(c.dispatches).every(targets => targets.length > 0), "config:dispatches")
  check(sameNames(Object.keys(c.sections), ["plan-template", "review-machinery"]) && Object.values(c.sections).every(s => Number.isInteger(s.maxLines) && s.maxLines > 0 && s.owners.length > 0), "config:sections")
  check(Object.values(c.definitions).every(d => !!d.heading !== !!d.field && (d.heading || d.values?.length)), "config:definitions")
  for (const [name, flag] of Object.entries(c.enforcementClasses)) {
    check(typeof flag.enforced === "boolean" && Object.values(c.files).some(f => f.class === name), `config:class:${name}`)
    if (final) check(flag.enforced === true, `final:class:${name}`)
  }
  for (const [path, rule] of Object.entries(c.files)) check(!!c.enforcementClasses[rule.class] && rule.budget in c.budgetClasses, `config:file:${path}`)
  const owners = [...Object.values(c.definitions).map(d => d.owner), ...Object.values(c.sections).flatMap(s => s.owners.map(o => o.file)), ...Object.values(c.dispatches).flat()]
  for (const owner of owners) check(!!ruleOf(owner, c), `config:owner:${owner}`)
  if (errors.some(error => error.startsWith("config:"))) return errors
  check(sameNames(Object.keys(corpus).filter(p => kindOf(p) !== "reference"), expectedFiles), "inventory")
  for (const owner of owners) check(owner in corpus, `missing:${owner}`)
  const bodies: Corpus = {}, links = new Map<string, string[]>()
  for (const [path, text] of Object.entries(corpus)) {
    const kind = kindOf(path), rule = ruleOf(path, c)
    check(!!rule, `inventory:${path}`)
    if (!rule) continue
    let fm: Record<string, unknown> = {}, body = text
    try {
      if (kind !== "reference" || /^---\r?\n/.test(text)) {
        const parsed = parseFrontmatter(text)
        if (!record(parsed.frontmatter)) throw new Error("Expected a mapping")
        fm = parsed.frontmatter; body = parsed.body
      }
      const schema = c.frontmatter[kind]
      check(Object.keys(fm).every(k => schema.allowed.includes(k)) && schema.required.every(k => k in fm), `frontmatter:${path}`)
      if (kind !== "reference") check(typeof fm.description === "string" && !!fm.description.trim() && !!body.trim(), `frontmatter:${path}`)
      if (kind === "skill") check(fm.name === path.split("/")[1], `identity:${path}`)
      if (kind === "agent") {
        check(fm.mode === (posix.basename(path).startsWith("corvus") ? "primary" : "subagent") && typeof fm.temperature === "number" && Number.isFinite(fm.temperature) && record(fm.permission), `frontmatter:${path}`)
        check(fm.color === undefined || typeof fm.color === "string" && /^#[\da-f]{6}$/i.test(fm.color), `frontmatter:${path}`)
        const permission = record(fm.permission) ? fm.permission : {}
        const expected = permissionFor(path), entries = permissionEntries(permission), rules = toV2Permissions(permission)
        check(permission["*"] === expected["*"] && Object.keys(permission)[0] === "*"
          && sameNames(Object.keys(permission), Object.keys(expected))
          && (!(orchestrators.includes(path) || path === lightOrchestrator) || record(permission.bash) && Object.keys(permission.bash)[0] === "*")
          && sameNames(entries.filter(([, effect]) => effect === "deny").map(([key]) => key),
            permissionEntries(expected).filter(([, effect]) => effect === "deny").map(([key]) => key))
          && entries.every(([key, effect]) => effect === new Map(permissionEntries(expected)).get(key)), `safety:${path}`)
        check(externalSkillResources.every(resource => ["read", "external_directory"].every(action =>
          evaluateRules(rules, action, resource) === (path === lightOrchestrator && action === "external_directory" ? "deny" : "allow"))), `safety:${path}:skill-references`)
        check(evaluateRules(rules, "edit", "src/file.ts") === (leafReviewers.includes(path) || path === lightOrchestrator ? "deny" : "allow")
          && evaluateRules(rules, "question", "*") === (autonomous.includes(path) ? "deny" : "allow"), `safety:${path}`)
        if (orchestrators.includes(path)) {
          const bash = record(permission.bash) ? permission.bash : {}, rules = toV2Permissions(permission)
          for (const [pattern, commands] of Object.entries(gitDenies)) check(bash[pattern] === "deny"
            && bash["*"] === "allow" && Object.keys(bash)[0] === "*" && commands.every(command => evaluateRules(rules, "shell", command) === "deny"), `safety:${path}:${pattern}`)
        }
        if (path === lightOrchestrator) {
          check(record(permission.bash) && Object.keys(permission.bash).length === Object.keys(LIGHT_BASH_MAP).length
            && LIGHT_MUTATIONS.every(command => evaluateRules(rules, "shell", command) === "deny"), `safety:${path}:fixed-denies`)
          check(LIGHT_READS.every(command => evaluateRules(rules, "shell", command) === "allow"), `safety:${path}:shell-reads`)
        }
      }
    } catch { check(false, `frontmatter:${path}`) }
    bodies[path] = body
    if (path === r5) {
      const blocks = [...sections(body, "Dispatch One Artifact").join("\n").matchAll(/```json\n([\s\S]*?)\n```/g)]
      let descriptor: unknown
      try { descriptor = JSON.parse(blocks[0]?.[1].replaceAll("<pr_number>", "1") ?? "") } catch { descriptor = null }
      check(blocks.length === 1 && record(descriptor)
        && sameNames(Object.keys(descriptor), ["artifact_path", "expected_sha256", "repository", "pr_number", "head_sha", "event"])
        && record(descriptor.repository) && sameNames(Object.keys(descriptor.repository), ["owner", "name"]), `safety:${path}:artifact-dispatch`)
    }
    if (kind === "command") check(!/!`\s*(?:git\s+(?:add|commit|push|checkout|switch|branch|reset|clean)\b|gh\s+pr\s+create\b|(?:rm|mv|cp)\s)/i.test(body), `safety:${path}`)
    for (const pin of bodyPins[path] ?? []) {
      const parts = pin.section ? sections(body, pin.section) : [body]
      const text = parts.join("\n"), instructions = safetyText(text.replace(/<!--[\s\S]*?-->/g, ""))
      check(parts.length === 1 && (!pin.required || pin.required.test(instructions))
        && (!pin.forbidden || !pin.forbidden.test(safetyText(text))), `safety:${path}:${pin.name}`)
    }
    for (const link of body.matchAll(/\]\(([^\s)]+\.md)(?:#[^\s)]*)?\)/g)) {
      if (/^(?:[a-z]+:|\/)|[<{]/i.test(link[1])) continue
      const target = posix.normalize(posix.join(posix.dirname(path), link[1]))
      if (/^(?:agent|command|skill)\//.test(target)) {
        check(target in corpus, `reference:${target}`)
        links.set(path, [...(links.get(path) ?? []), target])
      }
    }
    if (!enabled(path, c)) continue
    const limit = c.budgetClasses[kind === "reference" ? "reference" : rule.budget]
    check(countLines(text) <= limit, `lines:${path}`)
    check((text.match(/\bMUST\s+NOT\b/g) ?? []).length <= c.mustNotPerFile, `must-not:${path}`)
    for (const heading of kind === "reference" ? [] : rule.headings) check(sections(body, heading).some(substantive), `heading:${path}:${heading}`)
  }
  const reachable = new Set(expectedFiles.filter(path => path in corpus))
  for (const path of reachable) for (const target of links.get(path) ?? []) if (target in corpus) reachable.add(target)
  for (const path of Object.keys(corpus)) if (kindOf(path) === "reference") check(reachable.has(path), `reference-unlinked:${path}`)
  for (const [token, targets] of Object.entries(c.dispatches)) for (const target of targets) {
    const family = Object.entries(bodies).filter(([path]) => path === target || entryOf(path) === target).map(([, body]) => body).join("\n")
    check(target in corpus && new RegExp(`\\b${escape(token)}\\b`).test(family), `dispatch:${target}:${token}`)
  }
  for (const [name, d] of Object.entries(c.definitions)) {
    const occurrences = Object.entries(bodies).filter(([p]) => enabled(p, c))
      .flatMap(([path, body]) => definitionMatches(body, d).map(match => ({ path, ...match })))
    check(occurrences.every(o => o.path === d.owner && o.valid) && occurrences.length === (enabled(d.owner, c) ? 1 : 0), `definition:${name}`)
  }
  for (const [name, section] of Object.entries(c.sections)) {
    if (!section.owners.every(o => enabled(o.file, c))) continue
    const found = section.owners.flatMap(o => sections(bodies[o.file] ?? "", o.heading))
    check(section.owners.every(o => sections(bodies[o.file] ?? "", o.heading).length === 1) && found.every(substantive), `section:${name}`)
    check(found.reduce((sum, text) => sum + countLines(text), 0) <= section.maxLines, `section-lines:${name}`)
    for (const heading of section.requiredHeadings) check(new RegExp(`^#{1,6}\\s+${escape(heading)}\\s*$`, "mi").test(found.join("\n")), `schema:${name}:${heading}`)
  }
  if (final || Object.values(c.enforcementClasses).every(flag => flag.enforced)) check(Object.values(corpus).reduce((sum, text) => sum + countLines(text), 0) <= c.totalLines, "lines:total")
  return [...new Set(errors)].sort()
}

function fixture(): { corpus: Corpus; contract: Contract } {
  const contract = structuredClone(budgets), corpus: Corpus = {}
  for (const flag of Object.values(contract.enforcementClasses)) flag.enforced = true
  for (const [path, rule] of Object.entries(contract.files)) {
    const kind = kindOf(path), name = path.split("/")[1].replace(/\.md$/, "")
    const permission = permissionFor(path)
    const fm = kind === "agent" ? { description: "Fixture", mode: name.startsWith("corvus") ? "primary" : "subagent", temperature: 0.1, permission }
      : kind === "skill" ? { name, description: "Fixture" } : { description: "Fixture" }
    const parts = new Map(rule.headings.map(h => [h, "Fixture content."]))
    for (const d of Object.values(contract.definitions)) if (d.owner === path && d.heading) parts.set(d.heading, "Fixture definition.")
    for (const s of Object.values(contract.sections)) for (const o of s.owners) if (o.file === path) parts.set(o.heading,
      s.requiredHeadings.length ? "```markdown\n" + s.requiredHeadings.map(h => `## ${h}\nFixture content.`).join("\n") + "\n```" : "Fixture procedure.")
    const fields = Object.values(contract.definitions).filter(d => d.owner === path && d.field).map(d => `**${d.field}**: ${d.values!.join(" | ")}`)
    const dispatch = Object.entries(contract.dispatches).filter(([, owners]) => owners.includes(path)).map(([token]) => token)
    corpus[path] = `---\n${JSON.stringify(fm)}\n---\n# ${name}\n${fields.join("\n")}\n${dispatch.join("\n")}\n` + [...parts].map(([h, body]) => `## ${h}\n${body}\n`).join("\n")
    if (path in safetyFixtureBodies) corpus[path] += `\n${safetyFixtureBodies[path]}\n`
  }
  return { corpus, contract }
}
const withLines = (text: string, count: number) => text + "\n".repeat(count - countLines(text))
const planner = "agent/task-planner.md", phase4 = "skill/corvus-phase-4/SKILL.md"

function mutatePermission(corpus: Corpus, path: string, mutate: (permission: Record<string, unknown>) => void): Corpus {
  const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(corpus[path])
  if (!record(frontmatter.permission)) throw new Error(`Missing permission map: ${path}`)
  const before = JSON.stringify(frontmatter.permission)
  mutate(frontmatter.permission)
  expect(JSON.stringify(frontmatter.permission)).not.toBe(before)
  return { ...corpus, [path]: `---\n${JSON.stringify(frontmatter)}\n---\n${body}` }
}

describe("prompt structure", () => {
  test("plan-review model check calls the tool and propagates uncertainty", () => {
    const corpus = readCorpus(), owner = "skill/corvus-phase-0/SKILL.md"
    const check = requiredSection(corpus[owner], "Plan-Review Model Check")
    expect(check).toContain("review_mode: cross-model | same-model | unverified")
    expect(check).toContain("`WARNING: plan review will run on the same model as the planner (degraded — cross-model collision unavailable); set distinct models via agents.task-planner.model / agents.plan-reviewer.model`")
    expect(check).toContain("`WARNING: plan-review model selection unverified (<reason>); cross-model review is not confirmed`")
    for (const outcome of ["`same-model`", "`cross-model`", "`unverified`"])
      expect(check, outcome).toContain(outcome)
    const tool = `\`${PLAN_REVIEW_MODELS_TOOL}\``, input = `\`{op: "${PLAN_REVIEW_MODELS_OP}"}\``, degraded = "tool-unavailable"
    const mentions = (text: string) => text.split(PLAN_REVIEW_MODELS_TOOL).length - 1
    const callShape = (section: string) => {
      const flat = section.replace(/\s+/g, " ")
      return { tool: flat.includes(tool), input: flat.includes(input), mentions: mentions(section) }
    }
    expect(callShape(check)).toEqual({ tool: true, input: true, mentions: 1 })
    expect(Object.entries(corpus).filter(([, text]) => mentions(text) > 0).map(([path]) => path)).toEqual([owner])
    expect(mentions(check)).toBe(mentions(corpus[owner]))
    expect(check).toContain(`\`${degraded}\``)
    const toolReasons: readonly string[] = PLAN_REVIEW_MODELS_REASONS
    expect(toolReasons.length).toBeGreaterThan(0)
    expect(toolReasons).not.toContain(degraded)
    for (const reason of toolReasons) expect(check, `reason meanings live only in README: ${reason}`).not.toContain(reason)
    expect(lines(check).filter(line => /^\s*[-*+] /.test(line))).toEqual([])
    const handoff = requiredSection(corpus["skill/corvus-phase-2/SKILL.md"], "Phase 3.5: High Accuracy Plan Review")
    expect(handoff).toContain("`corvus-phase-0` §Plan-Review Model Check")
    expect(handoff).toMatch(/^\*\*Review Round\*\*: [^\n]*review_mode: <cross-model \| same-model \| unverified>[^\n]*reason: <unverified reason, or none>$/m)
    const pointers = orchestrators.map(path => corpus[path].split("\n").filter(line => line.includes("`corvus-phase-0` §Plan-Review Model Check")))
    for (const found of pointers) expect(found, orchestrators[pointers.indexOf(found)]).toHaveLength(1)
    expect(new Set(pointers.flat()).size).toBe(1)
    for (const path of orchestrators) expect(corpus[path], path).not.toContain("WARNING: plan")
    const configTokens = ["opencode.json", "XDG_CONFIG_HOME", "OPENCODE_CONFIG", "OPENCODE_DISABLE_PROJECT_CONFIG", "OPENCODE_FLAGS", "{env:", "{file:", "agents.<name>"]
    const planning = Object.keys(corpus).filter(path => orchestrators.includes(path) || path.startsWith("skill/corvus-phase-"))
    for (const path of [...orchestrators, owner]) expect(planning, path).toContain(path)
    expect(planning.filter(path => kindOf(path) === "reference").length).toBeGreaterThan(0)
    for (const path of planning) for (const token of configTokens)
      expect(corpus[path], `${path}: ${token}`).not.toContain(token)
    expect(Object.entries(corpus).filter(([, text]) => text.includes("WARNING: plan review will run"))
      .map(([path]) => path)).toEqual([owner])
    for (const path of ["agent/plan-reviewer.md", "skill/corvus-phase-2/SKILL.md"]) {
      const lists = corpus[path].split("\n").filter(line => line.includes("review_mode:"))
      expect(lists.length, path).toBeGreaterThan(0)
      for (const line of lists) for (const value of ["cross-model", "same-model", "unverified"])
        expect(line, path).toContain(value)
      for (const line of lists.filter(line => line.includes("review_mode: <")))
        expect(line, path).toContain("review_mode: <cross-model | same-model | unverified>")
    }
  })
  test("delivery principle is canonical and rejects an added coverage no-post trigger", () => {
    const corpus = readCorpus(), extras = "skill/corvus-review-extras/SKILL.md"
    const principle = "Delivery is the default."
    const reasons = ["LOCAL mode (no PR)", "PR state CLOSED/MERGED at R5 revalidation", "the writer agent or its required tools are not exposed by the host", "GitHub rejected the POST after the writer's attempt", "the post tool rejects the artifact bytes and repair stalls"]
    const delivery = requiredSection(corpus[extras], "Delivery Principle")
    expect(delivery).toContain(principle)
    expect(delivery).toMatch(/Once R3 synthesis exists, the review IS posted in autonomous mode/)
    expect(delivery).toContain("(the configured default_action governs the event)")
    expect(delivery.match(/The ONLY reasons not to post: ([^]*?)\. Everything else/)?.[1].split("; ")).toEqual(reasons)
    expect(delivery).toContain("stop retrying only when two consecutive attempts yield the identical result, then proceed with what exists")
    expect(Object.values(corpus).filter(text => text.includes(principle))).toHaveLength(1)
    // The owning R4 prose is the oracle before in-memory seeding; unlisted no-post
    // clauses reject, with no rollout exemption and no writes from this check.
    const invalidTrigger = (text: string) => text.split(/\n/).some(line => /local_only/.test(line)
      && !/For LOCAL,.*Emit REVIEW_ACTION `local_only`, reason `LOCAL review — posting is not applicable`/.test(line))
    expect(invalidTrigger(corpus[r4])).toBe(false)
    expect(invalidTrigger(corpus[r4] + "\nIf coverage is incomplete, emit local_only.\n")).toBe(true)
    expect(corpus[r4]).toContain("writer_capability_not_exposed")
    for (let phase = 0; phase <= 5; phase++) expect(corpus[`skill/corvus-review-r${phase}/SKILL.md`]).toContain("Delivery Principle")
    expect(corpus[r2]).toContain('description: {"source": "pr-body"}')
    for (const path of fullDetectors) {
      const sentence = "Additional `corvus_review_pr` metadata/head/files/diff/reviews/checks reads are context/anchor checks, never replacement captured evidence."
      expect(corpus[path]).toContain(sentence)
      expect(corpus[path].replace(sentence, "")).not.toContain(sentence)
    }
  })
  test("review recovery removes old stop rails and fixed retry limits at every consumer", () => {
    const corpus = readCorpus()
    const obsolete = /stop locally|terminate|local[- ]only unless|at most (one|once|two)|single (retry|correction)|exactly one retry/i
    for (const [path, text] of Object.entries(corpus).filter(([path]) => path.startsWith("skill/corvus-review-")
      || /^agent\/(?:corvus-review.*|pr-.*|security-reviewer)\.md$/.test(path))) expect(text, path).not.toMatch(obsolete)
    for (const seed of ["stop locally", "terminate", "local-only unless", "at most once", "single retry", "single correction", "exactly one retry"])
      expect(corpus[r4] + `\nOn a coverage gap, ${seed}.`).toMatch(obsolete)
  })
  test("post rejection routes to R4 repair and ambiguous transport recovery preserves remote truth", () => {
    const corpus = readCorpus()
    // Owning prose is read before seeded changes; missing recovery, marker identity,
    // or posting-integrity ownership fails regardless of rollout flags. These probes never write files.
    const cases: [string, string, RegExp, string, string][] = [
      [writer, "2. Read Current Head", /op: "head".*Missing head evidence is fetched.*retry while progress is made.*post tool perform its independent head read/,
        "retry while progress is made", "give up immediately"],
      [writer, "Error Handling", /artifact-verify-failed:.*return not_posted\s*, reason verify: <tool diagnostic>.*R4 owns artifact repair/,
        "artifact-verify-failed:*", "accept-invalid-artifact"],
      [r4, "Artifact Repair", /R4 owns artifact repair \(re-stage → measure → freeze → preview → re-authorize\)/,
        "preview → re-authorize", "reuse prior authorization"],
      [r4, "Artifact Repair", /artifact-verify-failed:<detail>.*invalidate the descriptor.*Every replacement needs the mode's fresh authorization/,
        "invalidate the descriptor", "retain the descriptor"],
      [writer, "4. Look Up Marker", /Before POST, check corvus_review_pr op reviews.*exact body_marker and commit_id with matching event.*return a matching usable html_url instead of posting again/,
        "commit_id with matching event", "marker alone"],
      [r5, "Reconcile Writer Transport", /Require ok:true and complete_pagination:true to prove absence.*Complete evidence proving no matching review after unknown\/malformed transport: make ONE more writer dispatch.*transport_repost_attempted.*without another ambiguous-transport POST/,
        "complete_pagination:true to prove absence", "incomplete pagination proves absence"],
    ]
    for (const [path, section, pattern, before, after] of cases) {
      const text = requiredSection(corpus[path], section)
      expect(safetyText(text), `${path}: ${section}`).toMatch(pattern)
      const changed = text.replace(before, after)
      expect(changed).not.toBe(text)
      expect(safetyText(changed)).not.toMatch(pattern)
    }
    expect(corpus[writer]).toContain("not an idempotency guarantee")
  })
  test("writer descriptor permits an absolute located-root prefix only for the light PR artifact", () => {
    const controls = requiredSection(readCorpus()[writer], "1. Validate Descriptor and Controls")
    const absoluteLight = /light-class PR post request: the same PR root followed by `\/\.light\/post-request\.json`, optionally prefixed by an absolute repository root/
    expect(controls).toMatch(absoluteLight)
    expect(controls.replace("optionally prefixed by an absolute repository root", "relative paths only")).not.toMatch(absoluteLight)
    expect(controls).toContain("session root or a repository root recorded by its in-process locate registry")
    for (const token of ["pr<pr_number>", "excluding `.` and `..`", "Reject traversal", "backslashes", "digest"])
      expect(controls).toContain(token)
  })
  /** Oracle: every entry and sibling reference on disk, read before in-memory seeding.
   * Retired workflow tokens or a changed tool set fail independently of rollout flags;
   * no mode disables these corpus-wide checks and no probe writes prompt files. */
  test("the whole corpus retires standalone verification, state caps and the numbered size loop", () => {
    const corpus = readCorpus()
    const retired: [RegExp, string][] = [
      [/\bcorvus_review_verify\b/, "corvus_review_verify"],
      [/\bverification_refreeze_attempted\b/, "verification_refreeze_attempted"],
      [/\b1\.\s+\**Collapse\b|\b2\.\s+\**If still over budget\b|\b3\.\s+\**Never drop blockers\/critical/i, "1. Collapse findings for size"],
      [/content is unchanged, only placement|needs no new authorization/i, "content is unchanged, only placement"],
      [/State caps|safe cap|unknown-identity .*cap|COMMENT_ONLY cap/i, "State caps"],
    ]
    for (const [path, text] of Object.entries(corpus)) for (const [forbidden, seed] of retired) {
      expect(text, path).not.toMatch(forbidden)
      expect(text + "\n" + seed, path).toMatch(forbidden)
    }
    const namedTools = [...new Set(Object.values(corpus).flatMap(text => text.match(/\bcorvus_review_[a-z_]+\b/g) ?? []))].sort()
    expect(reviewTools).toHaveLength(8)
    expect(namedTools).toEqual([...reviewTools].sort())
  })
  /** Oracle: the owning schema and precedence sections, read before seeding.
   * Missing notices or a fifth layer fails with no rollout/mode exemption; no disk writes. */
  test("state notices leave exactly four action-precedence layers", () => {
    const corpus = readCorpus(), extras = "skill/corvus-review-extras/"
    const precedence = requiredSection(corpus[`${extras}SKILL.md`], "Fail-Closed Precedence")
    const numbered = (text: string) => text.match(/^\d+\..*$/gm) ?? []
    const layers = ["Delivery", "Coverage caps", "Trusted override", "Configured action"]
    expect(numbered(precedence)).toHaveLength(layers.length)
    layers.forEach((layer, i) => expect(numbered(precedence)[i]).toContain(`${i + 1}. **${layer}**:`))
    expect(numbered(precedence + "\n5. **State caps**: downgrade identity.")).not.toHaveLength(layers.length)
    const document = requiredSection(corpus[`${extras}schemas.md`], "REVIEW_DOCUMENT — R3")
    const notices = document.match(/^\s+state_notices:.*$/m)?.[0]
    expect(notices).toBeDefined()
    for (const token of ["draft_pr", "self_review", "identity_unknown"]) {
      expect(notices).toContain(token)
      expect(notices!.replaceAll(token, "removed")).not.toContain(token)
    }
    const informational = "state notices do not select the event"
    for (const text of [precedence, document]) {
      expect(text).toContain(informational)
      expect(text.replace(informational, "state notices select the event")).not.toContain(informational)
    }
  })
  test("validates the corpus at its rollout flags; CORVUS_PROMPT_FINAL=1 requires convergence", () => {
    const corpus = readCorpus()
    expect(validate(corpus, budgets, process.env.CORVUS_PROMPT_FINAL === "1")).toEqual([])
    const total = Object.values(corpus).reduce((sum, text) => sum + countLines(text), 0)
    expect(total).toBeLessThanOrEqual(budgets.totalLines)
    if (process.env.CORVUS_PROMPT_FINAL === "1") {
      console.info(`Prompt corpus: ${total}/${budgets.totalLines} lines`)
      for (const [path, text] of Object.entries(corpus).filter(([path]) => reviewOrchestrators.includes(path)
        || [...detectors, writer, "agent/pr-context-gatherer.md"].includes(path) || /^skill\/corvus-review-(?:light\/SKILL|r[0-5]\/SKILL|extras\/(?:SKILL|state|schemas|config|interactive|dual-pass))\.md$/.test(path))) {
        const rule = ruleOf(path, budgets), cap = budgets.budgetClasses[kindOf(path) === "reference" ? "reference" : rule.budget]
        console.info(`${path}: ${countLines(text)}/${cap} lines`)
      }
    }
  })
  test("v2 registration retains authored identities and permission rules (ADR-0011)", async () => {
    const fake = createFakeContext(), cleanup = await v2Plugin.setup(fake.ctx)
    try {
      const v2 = { agent: [...fake.agents.keys()], command: [...fake.commands.keys()], skill: [...fake.skills.keys()] }
      for (const kind of ["agent", "command", "skill"] as const) {
        expect(sameNames(v2[kind], identities[kind])).toBe(true)
      }
      for (const name of identities.agent) {
        const v2Rules = fake.agents.get(name)!.permissions
        const authored = toV2Permissions(parseFrontmatter(readFileSync(resolve(root, `agent/${name}.md`), "utf8")).frontmatter.permission)
        const start = v2Rules.findLastIndex(rule => rule.action === "*" && rule.resource === "*")
        expect(authored.length).toBeGreaterThan(0)
        expect(start).toBeGreaterThanOrEqual(0)
        expect(v2Rules.slice(start, start + authored.length)).toEqual(authored)
        if (detectors.includes(`agent/${name}.md`)) {
          expect(evaluateRules(v2Rules, "read", ".corvus/reviews/x/review-input.json")).toBe("allow")
        }
        for (const tool of reviewTools) {
          const expected = name === "corvus-review-light" && !LIGHT_TOOLS.includes(tool) ? "deny" : "allow"
          expect(evaluateRules(v2Rules, tool, "*")).toBe(expected)
        }
      }
    } finally { await cleanup() }
  })
  test("the all-on fixture passes without freezing prose or ordinary uses of canonical words", () => {
    const { corpus, contract } = fixture()
    corpus[planner] += "\nUse the frontier, slice and gate; see the canonical plan format.\n**Depth**: quick\n**Tests**: deferred\n**Status**: [~] In Progress\n"
    corpus[planner] = corpus[planner].replace("## Workflow", "## WORKFLOW").replace("quick | standard | deep", "quick |\n  standard | deep")
    corpus[phase4] = corpus[phase4].replace("Fixture definition.", "A differently wrapped\ndefinition still has substance.")
    for (const field of ["status", "Status", "**status**"]) corpus[phase4] += `\n${field}: "completed | skipped | error"\n`
    expect(definitionMatches(corpus[phase4], contract.definitions.status)).toEqual([])
    expect(validate(corpus, contract, true)).toEqual([])
  })
  test("each metadata class rejects extra keys, missing keys, malformed YAML and identity loss even with flags off", () => {
    for (const path of [planner, "command/summary.md", phase4]) for (const mutation of ["extra", "missing", "yaml", "delete", "rename"]) {
      const { corpus, contract } = fixture()
      for (const f of Object.values(contract.enforcementClasses)) f.enforced = false
      if (mutation === "extra") corpus[path] = corpus[path].replace('"description":', '"unsupported":true,"description":')
      if (mutation === "missing") corpus[path] = corpus[path].replace('"description":"Fixture",', "").replace('"description":"Fixture"', "")
      if (mutation === "yaml") corpus[path] = "---\ninvalid: [\n---\nBody"
      if (mutation === "rename") corpus[path.replace(/\.md$/, "-renamed.md")] = corpus[path]
      if (["delete", "rename"].includes(mutation)) delete corpus[path]
      expect(validate(corpus, contract)).toContain(["delete", "rename"].includes(mutation) ? "inventory" : `frontmatter:${path}`)
    }
    const { corpus, contract } = fixture()
    corpus[phase4] = corpus[phase4].replace('"name":"corvus-phase-4"', '"name":"other"')
    expect(validate(corpus, contract)).toContain(`identity:${phase4}`)
    expect(sameNames(identities.agent.slice(1), identities.agent)).toBe(false)
    expect(sameNames([...identities.command, "extra"], identities.command)).toBe(false)
    for (const [before, after] of [['"mode":"subagent"', '"mode":"primary"'], ['"temperature":0.1', '"temperature":"cold"'], [`"permission":${JSON.stringify(permissionFor(planner))}`, '"permission":null'], ['"description":"Fixture"', '"description":""']]) {
      const f = fixture(); f.corpus[planner] = f.corpus[planner].replace(before, after)
      expect(validate(f.corpus, f.contract)).toContain(`frontmatter:${planner}`)
    }
    const f = fixture(); f.corpus[planner] = f.corpus[planner].replace('"description":', '"color":"not-hex","description":')
    expect(validate(f.corpus, f.contract)).toContain(`frontmatter:${planner}`)
  })
  test("every cohort independently activates budgets, headings and the prohibition ceiling at their boundaries", () => {
    for (const cohort of Object.keys(budgets.enforcementClasses)) {
      const { corpus, contract } = fixture()
      for (const flag of Object.values(contract.enforcementClasses)) flag.enforced = false
      const paths = Object.keys(contract.files).filter(p => contract.files[p].class === cohort)
      for (const path of paths) {
        const rule = contract.files[path], limit = contract.budgetClasses[rule.budget]
        corpus[path] += "\n" + "MUST NOT repeat. ".repeat(contract.mustNotPerFile)
        corpus[path] = withLines(corpus[path] + "\n", limit)
        contract.enforcementClasses[cohort].enforced = true
        expect(validate(corpus, contract)).not.toContain(`lines:${path}`)
        expect(validate(corpus, contract)).not.toContain(`must-not:${path}`)
        corpus[path] += "MUST NOT overflow.\n"
        for (const h of rule.headings) corpus[path] = corpus[path].replace(`## ${h}\n`, "## Removed\n")
        const active = validate(corpus, contract)
        expect(active).toContain(`lines:${path}`)
        expect(active).toContain(`must-not:${path}`)
        for (const h of rule.headings) expect(active).toContain(`heading:${path}:${h}`)
        contract.enforcementClasses[cohort].enforced = false
        expect(validate(corpus, contract)).toEqual([])
      }
    }
  })
  test("references inherit flags, consume both budgets, reject frontmatter and cannot hide missing targets", () => {
    const { corpus, contract } = fixture(), ref = "skill/corvus-phase-4/references/dispatch.md"
    corpus[phase4] += "\n[Dispatch](references/dispatch.md)\n"
    expect(validate(corpus, contract)).toContain(`reference:${ref}`)
    corpus[ref] = withLines("# Dispatch\n", contract.budgetClasses.reference)
    expect(validate(corpus, contract)).toEqual([])
    const unlinked = { ...corpus, [phase4]: corpus[phase4].replace("[Dispatch](references/dispatch.md)", "Dispatch") }
    expect(validate(unlinked, contract)).toContain(`reference-unlinked:${ref}`)
    const total = Object.values(corpus).reduce((sum, text) => sum + countLines(text), 0)
    contract.totalLines = total
    expect(validate(corpus, contract, true)).toEqual([])
    corpus[ref] += "overflow\n"
    expect(validate(corpus, contract)).toEqual([`lines:${ref}`, "lines:total"].sort())
    contract.enforcementClasses.execution.enforced = false
    expect(validate(corpus, contract)).toEqual([])
    expect(validate(corpus, contract, true)).toContain("final:class:execution")
    expect(validate(corpus, contract, true)).toContain("lines:total")
    corpus[ref] = '---\nname: hidden\n---\nBody'
    expect(validate(corpus, contract)).toContain(`frontmatter:${ref}`)
    delete corpus[phase4]
    expect(validate(corpus, contract, true)).toContain("inventory")
  })
  test("every canonical definition rejects omission, duplication, wrong ownership and empty or malformed definitions", () => {
    for (const [name, d] of Object.entries(budgets.definitions)) for (const mutation of ["missing", "duplicate", "moved", "invalid"]) {
      const { corpus, contract } = fixture()
      const original = d.heading ? sections(corpus[d.owner], d.heading)[0] : `**${d.field}**: ${d.values!.join(" | ")}`
      if (mutation !== "duplicate") corpus[d.owner] = corpus[d.owner].replace(original, "")
      if (mutation === "duplicate") corpus[d.owner] += `\n${original}\n`
      if (mutation === "moved") corpus["agent/code-explorer.md"] += `\n${original}\n`
      if (mutation === "invalid") corpus[d.owner] += d.heading ? `\n## ${d.heading}\n` : `\n**${d.field}**: invalid | values\n`
      expect(validate(corpus, contract)).toContain(`definition:${name}`)
    }
    const f = fixture(); f.corpus[planner] = f.corpus[planner].replace("quick | standard | deep", "quick | standard | deep | unknown")
    expect(validate(f.corpus, f.contract)).toContain("definition:depth")
  })
  test("section budgets and the plan schema reject overflow, omission and headings hidden in code examples", () => {
    for (const [name, s] of Object.entries(budgets.sections)) {
      const { corpus, contract } = fixture(), owner = s.owners[0]
      const original = sections(corpus[owner.file], owner.heading)[0]
      corpus[owner.file] = corpus[owner.file].replace(original, original + "\nexcess".repeat(s.maxLines))
      expect(validate(corpus, contract)).toContain(`section-lines:${name}`)
      corpus[owner.file] = corpus[owner.file].replace(sections(corpus[owner.file], owner.heading)[0], `\`\`\`markdown\n${original}\n\`\`\``)
      expect(validate(corpus, contract)).toContain(`section:${name}`)
      for (const h of s.requiredHeadings) {
        const f = fixture(); f.corpus[owner.file] = f.corpus[owner.file].replace(`## ${h}\n`, "## Removed\n")
        expect(validate(f.corpus, f.contract)).toContain(`schema:${name}:${h}`)
      }
    }
  })
  test("dispatch pins survive moving to references but each required endpoint rejects removal or suffix-only matches", () => {
    for (const [token, owners] of Object.entries(budgets.dispatches)) for (const owner of owners) {
      const { corpus, contract } = fixture()
      corpus[owner] = corpus[owner].replaceAll(token, `${token}_REMOVED`)
      expect(validate(corpus, contract)).toContain(`dispatch:${owner}:${token}`)
      if (owner.startsWith("skill/")) {
        corpus[owner.replace("SKILL.md", "dispatch.md")] = `# Dispatch\n${token}\n`
        corpus[owner] += "\n[Dispatch](dispatch.md)\n"
        expect(validate(corpus, contract)).not.toContain(`dispatch:${owner}:${token}`)
      }
    }
    const { corpus, contract } = fixture()
    for (const [token, pin] of [["review-input.json", "evidence-file"], ["12,000", "dispatch-cap"], ["Compact redundant instructions/selectors", "compaction"]]) {
      const changed = corpus[r2].replace(token, "removed")
      expect(changed).not.toBe(corpus[r2])
      expect(validate({ ...corpus, [r2]: changed }, contract)).toContain(`safety:${r2}:${pin}`)
    }
  })
  test("capability widening and eager command mutations fail before rollout", () => {
    for (const path of [...autonomous, ...leafReviewers, ...orchestrators]) {
      const { corpus, contract } = fixture()
      contract.enforcementClasses[contract.files[path].class].enforced = false
      corpus[path] = corpus[path].replaceAll('"deny"', '"allow"')
      expect(validate(corpus, contract)).toContain(`safety:${path}`)
    }
    const { corpus, contract } = fixture(), command = "command/git-commit.md"
    corpus[command] += '\n!`git commit -m unsafe`\n'
    expect(validate(corpus, contract)).toContain(`safety:${command}`)
    contract.enforcementClasses.planner.enforced = false
    expect(validate(corpus, contract, true)).toContain("final:class:planner")
    delete contract.enforcementClasses.planner
    expect(validate(corpus, contract)).toContain(`config:file:${planner}`)
  })
  describe("safety", () => {
    const contract = structuredClone(budgets)
    for (const flag of Object.values(contract.enforcementClasses)) flag.enforced = false

    test.each(fullReviewOrchestrators)("full review-state access inherits default allow without path maps: %s", path => {
      const { permission } = parseFrontmatter(readCorpus()[path]).frontmatter
      const rules = toV2Permissions(permission)
      for (const resource of [...reviewStateResources, "src/foo.ts", ".corvus/tasks/x/PLAN.md"])
        for (const target of [resource, `../${resource}`]) expect(evaluateRules(rules, "edit", target)).toBe("allow")
      expect(permission).not.toHaveProperty("edit")
      expect(permission).not.toHaveProperty("write")
    })

    test("light review-state writes use review tools rather than edit/write/patch", () => {
      const { permission } = parseFrontmatter(readCorpus()[lightOrchestrator]).frontmatter
      const rules = toV2Permissions(permission)
      for (const resource of [...reviewStateResources, "src/foo.ts", ".corvus/tasks/x/PLAN.md"])
        for (const target of [resource, `../${resource}`]) expect(evaluateRules(rules, "edit", target)).toBe("deny")
      for (const action of ["edit", "write", "patch"]) expect(permission).toHaveProperty(action, "deny")
      for (const tool of reviewTools) expect(evaluateRules(rules, tool, "*")).toBe(LIGHT_TOOLS.includes(tool) ? "allow" : "deny")
    })

    test("lock acquisition checks both names and denial preserves evidence without halting analysis", () => {
      const lock = sections(readCorpus()["skill/corvus-review-extras/state.md"], "Namespace and Lock")[0]
      expect(lock).toContain("lock_path = <review_root>/lock.yaml")
      expect(lock).toContain("legacy_lock_path = <review_root>/.lock")
      const instructions = safetyText(lock.replace(/<!--[\s\S]*?-->/g, ""))
      expect(instructions).toMatch(/corvus_review_lock with \{op: "acquire", reviewRoot: review_root, runId\}/)
      expect(instructions).toMatch(/Only interactive question explicitly authorizes force:true/)
      expect(lock).toContain("[Workspace Lifecycle](#workspace-lifecycle)")
      const lifecycle = safetyText(sections(readCorpus()["skill/corvus-review-extras/state.md"], "Workspace Lifecycle")[0])
      expect(lifecycle).toMatch(/On every terminal route.*For an acquired lock, follow with corvus_review_lock \{op: "release", reviewRoot: review_root, runId, mode: "complete"\}/)
      const completion = safetyText(sections(readCorpus()[r5], "Complete Locally or Remotely")[0])
      expect(completion).toMatch(/\[Workspace Lifecycle\].*every terminal route.*only after all final state writes/)
      expect(instructions).not.toMatch(/date -u|write the active YAML|Read BOTH/)
      const denial = safetyText(sections(lock, "Lock Permission Denial")[0])
      expect(denial).toMatch(/disclose and continue analysis in memory/)
      for (const field of ["attempted path", "resolved path/resource", "session/workspace root", "verbatim denial text", "unverified"])
        expect(denial).toContain(field)
      expect(denial).toContain("without claiming lock ownership or durability")
    })

    test("every agent has exactly its expected capability policy and no extra rules", () => {
      const corpus = readCorpus()
      expect(validate(corpus, contract)).toEqual([])
      for (const name of identities.agent) {
        const path = `agent/${name}.md`, { permission } = parseFrontmatter(corpus[path]).frontmatter
        const rules = toV2Permissions(permission)
        for (const tool of reviewTools) expect(evaluateRules(rules, tool, "*")).toBe(path === lightOrchestrator && !LIGHT_TOOLS.includes(tool) ? "deny" : "allow")
        for (const mutate of [
          (p: Record<string, unknown>) => { delete p["*"] },
          (p: Record<string, unknown>) => { p["*"] = path === lightOrchestrator ? "allow" : "deny" },
          (p: Record<string, unknown>) => { p.skill = "deny" },
          (p: Record<string, unknown>) => { p.corvus_review_pr = path === lightOrchestrator ? "deny" : "allow" },
          (p: Record<string, unknown>) => { p.external_directory = { "/cache/*": "deny" } },
          (p: Record<string, unknown>) => { p.task = "ask" },
        ]) expect(validate(mutatePermission(corpus, path, mutate), contract)).toContain(`safety:${path}`)
        if (!orchestrators.includes(path)) expect(validate(mutatePermission(corpus, path, p => { p.bash = { "*": "allow" } }), contract)).toContain(`safety:${path}`)
        for (const key of [...(leafReviewers.includes(path) ? ["edit", "write"] : []), ...(path === lightOrchestrator ? ["edit", "write", "patch"] : []), ...(autonomous.includes(path) ? ["question"] : [])]) {
          for (const effect of [undefined, "allow", "ask"]) expect(validate(mutatePermission(corpus, path, p => {
            if (effect === undefined) delete p[key]
            else p[key] = effect
          }), contract)).toContain(`safety:${path}`)
        }
      }
    })

    test.each(reviewOrchestrators)("review orchestrators read external skill references: %s", path => {
      const { frontmatter } = parseFrontmatter(readCorpus()[path])
      const permission = frontmatter.permission as Record<string, unknown>
      const resource = externalSkillReferences[0]
      const hostAllows = toV2Permissions({ external_directory: { [`${posix.dirname(resource)}/*`]: "allow" } })
      const beforeRules = [...hostAllows, ...toV2Permissions({ ...permission, "*": "deny" })]
      const rules = [...hostAllows, ...toV2Permissions(permission)]
      for (const target of [resource, `${posix.dirname(resource)}/*`]) {
        expect(evaluateRules(hostAllows, "external_directory", target)).toBe("allow")
        expect(evaluateRules(beforeRules, "external_directory", target)).toBe("deny")
        expect({ path, target, effect: evaluateRules(rules, "external_directory", target) })
          .toEqual({ path, target, effect: path === lightOrchestrator ? "deny" : "allow" })
      }
      for (const target of externalSkillResources) {
        expect(evaluateRules(rules, "external_directory", target)).toBe(path === lightOrchestrator ? "deny" : "allow")
        expect(evaluateRules(rules, "read", target)).toBe("allow")
        expect(evaluateRules(rules, "edit", target)).toBe(path === lightOrchestrator ? "deny" : "allow")
      }
      expect(evaluateRules(rules, "shell", "git rev-parse HEAD")).toBe("allow")
      expect(evaluateRules(rules, "shell", "git rev-parse --show-toplevel")).toBe(path === lightOrchestrator ? "allow" : "deny")
      for (const target of ["/etc/passwd", "/home/user/.ssh/id_ed25519", "/home/user/.config/opencode/opencode.json",
        "/cache/opencode/packages-other/secret", "/cache/opencode2-other/secret", "/custom/config/opencode/agents/reviewer.md"]) {
        expect(evaluateRules(rules, "external_directory", target)).toBe(path === lightOrchestrator ? "deny" : "allow")
      }
    })

    test("every agent reads installed references without injected grants with rollout flags off", () => {
      const corpus = readCorpus()
      for (const name of identities.agent) {
        const path = `agent/${name}.md`
        const code = `safety:${path}:skill-references`
        expect(validate(corpus, contract)).not.toContain(code)
        for (const action of path === lightOrchestrator ? ["read", "*"] : ["read", "external_directory", "*"]) {
          const changed = mutatePermission(corpus, path, p => {
            p[action] = path === lightOrchestrator && action === "*" ? "allow" : "deny"
          })
          expect(validate(changed, contract)).toContain(code)
        }
      }
    })

    test("artifact handoff guards reject retyped dispatches and fail-open writer procedures", () => {
      const corpus = readCorpus()
      const cases: [string, string, string, string][] = [
        [r4, "authorized-artifact", "For authorized post/auto_post", "For any decision"],
        [r5, "artifact-dispatch", '"expected_sha256": "<current artifact SHA-256>",', '"body": "<review_body>",'],
        [r5, "artifact-dispatch", '"event": "<approved event>"', '"event": "<approved event>", "comments": []'],
        [writer, "inline-schema", "## Closed Field Sets", "## Read the Shared Schema"],
        [writer, "no-skill-read", "no skill-directory read is needed", "read ../skill/corvus-review-extras/schemas.md"],
        [r4, "freeze-success", "Only `ok:true` supplies", "Any result supplies"],
        [r4, "preview-before-authorization", "→ freeze → `preview` op → authorization → R5", "→ authorization → freeze → `preview` op → R5"],
        [r4, "frozen-preview", 'op: "preview"', 'op: "measure"'],
        [r4, "frozen-preview", "expectedSha256: <expected_sha256>", "expectedSha256: <candidate_digest>"],
        [r4, "no-host-preview", "Preview via this op, not host file reads", "Preview via host file reads"],
        [r5, "artifact-descriptor", "authorization bound to its previewed digest", "authorization bound to the candidate"],
        [r5, "artifact-descriptor", "expected_sha256 unchanged for dispatch, including each permitted re-dispatch", "use a new digest on re-dispatch"],
        [r5, "post-integrity-owner", "`corvus_review_post` owns posting integrity", "the writer supplies posting integrity"],
        [r5, "metadata-controls", "compare ONLY code_head, base_sha, and state for posting-authorization revalidation", "unchanged code_head/base, state, draft and mergeability controls;"],
        [r5, "metadata-controls", "code_head, base_sha, and state", "code_head, base_sha, state, and mergeability"],
        [r5, "metadata-controls", "code_head, base_sha, and state", "code_head, base_sha, state, and draft"],
        [r5, "metadata-controls", "code_head, base_sha, and state", "code_head and state"],
        [r5, "metadata-controls", "CLOSED/MERGED selects the Delivery Principle exception", "CLOSED/MERGED never selects an exception"],
        [r5, "metadata-notes", "Mergeability (mergeable/mergeStateStatus) never invalidates posting", "Mergeability (mergeable/mergeStateStatus) invalidates posting"],
        [r5, "metadata-notes", "CI/check changes only as notes in the terminal summary", "CI/check changes as posting controls"],
        [writer, "digest-failure", "artifact-verify-failed:*", "accept-invalid-artifact"],
        [writer, "digest-failure", "reason `verify: <tool diagnostic>`", "reason `anchors-unverifiable`"],
        [writer, "anchor-failure", "Any false/missing result", "Accept false/missing result"],
        [writer, "no-retyping", "Never re-type, copy, rewrite, relocate or re-encode review content.", "Reconstruct the payload with the write tool."],
        [writer, "post-integrity-owner", "content and size verification reserved for the post tool", "content and size verification supplied by the writer"],
        [writer, "tool-preflight", "confirm `corvus_review_pr` and `corvus_review_post` are callable", "assume all tools are callable"],
        [writer, "tool-preflight", "and `corvus_review_post` are callable", "and an optional tool is callable"],
        [writer, "capability-evidence", "Record absent tools as `not-exposed, cause unknown`", "Record absent tools as `anchors-unverifiable`"],
        [writer, "shell-diagnostic-only", "never satisfies verification", "may satisfy verification"],
        [writer, "shell-diagnostic-only", "POST stays tool-only.", "POST may use shell commands."],
        [writer, "post-tool", "Call `corvus_review_post` once with", "Construct a posting command with"],
        [writer, "post-tool", "repo: <repository>", "repo: <override>"],
        [writer, "no-shell-post", "The tool submits the file", "Run gh api --method POST"],
        [writer, "controls-only-read", "Body-line truncation is expected, not an incomplete controls read", "an incomplete read fails local-only"],
        [writer, "controls-only-read", "controls-only read", "body reconstruction"],
        [writer, "controls-only-read", "not supply verification", "supply verification"],
        [writer, "controls-only-read", "Use a controls-only read of the artifact", "Use consecutive windows for a controls-only read of the artifact"],
      ]
      expect(validate(corpus, contract)).toEqual([])
      for (const [path, pin, before, after] of cases) {
        const changed = corpus[path].replace(before, after)
        expect(changed).not.toBe(corpus[path])
        expect(validate({ ...corpus, [path]: changed }, contract)).toContain(`safety:${path}:${pin}`)
      }
    })

    test("writer maps transport outcomes into the closed result and R5 reconciles before a recovery POST", () => {
      const corpus = readCorpus()
      const mapping = safetyText(requiredSection(corpus[writer], "6. Map Remote Truth"))
      for (const row of [
        /posted \| status posted, remote_state posted, review_url from tool \(require usable URL\), reason null/,
        /rejected \| status local_only, remote_state not_posted, review_url null, reason <reason> \(HTTP <http_status>\) when supplied, otherwise tool reason/,
        /unknown \| status local_only, remote_state unknown, review_url null, reason from tool/,
        /api_calls = sum of corvus_review_pr result api_calls \+ post tool_api_calls/,
        /Body-only success includes commit-history reads; use reported counts, not a fixed total/,
        /When newly posted, inline_comments_posted is the artifact's comments count; otherwise 0, including marker reuse\. comments_moved_to_body is always 0/,
      ]) expect(mapping).toMatch(row)
      const reconcile = safetyText(sections(corpus[r5], "Reconcile Writer Transport").join("\n"))
      expect(reconcile).toMatch(/confirmed GitHub POST rejection is the delivery exception/)
      expect(reconcile).toMatch(/disclose uncertainty rather than claiming rejection or absence/)
      expect(reconcile).toMatch(/Empty\/malformed\/truncated\/schema-invalid result \| Child-transport failure/)
      expect(reconcile).toMatch(/Complete evidence proving no matching review after unknown\/malformed transport: make ONE more writer dispatch/)
    })

    test("large-diff recovery keeps evidence, progress-based relocation and bounded persistence payloads", () => {
      const corpus = readCorpus(), schemas = "skill/corvus-review-extras/schemas.md"
      const cases: [string, string, RegExp, string, string][] = [
        [writer, "3. Validate Inline Locations", /corvus_review_pr op files.*paginate: true, anchors: <comment path\/line\/start_line controls>.*primary anchor verification path.*batch at most 50 anchors per call and omit paths so no patches are returned/,
          "primary anchor verification path", "optional diagnostic"],
        [writer, "3. Validate Inline Locations", /Match every returned anchor's path\/line\/start_line exactly.*require postable:true and complete_pagination:true/,
          "postable:true", "postable:false"],
        [writer, "3. Validate Inline Locations", /tool checks path membership, complete hunk counts and every added\/context RIGHT-side line in one hunk, independent of patch output size/,
          "added/context RIGHT-side line", "estimated local lines"],
        [writer, "3. Validate Inline Locations", /Any false\/missing result, truncated hunk or incomplete pagination makes that anchor unverifiable.*If ALL anchors verify, proceed; otherwise finish available anchor diagnostics and hand off to R5's relocation with status not_posted\s*, reason anchors-unverifiable\s*, and unverifiable_anchors: \[\{path,line_start,line_end\}\].*only unresolved anchors.*no POST attempted/,
          "only unresolved anchors", "all anchors"],
        [writer, "3. Validate Inline Locations", /Accept either source: api or source: local as verified; local means the tool's stable Git object diff, not a writer shell diagnostic/,
          "source: local", "source: guessed"],
        [writer, "3. Validate Inline Locations", /If ALL anchors verify, proceed; otherwise finish available anchor diagnostics and hand off to R5's relocation/,
          "If ALL anchors verify, proceed", "Proceed even with unverifiable anchors"],
        [writer, "Closed Field Sets", /Status not_posted requires remote_state not_posted, null URL, zero inline_comments_posted and a reason: anchors-unverifiable, verify: <diagnostic>, head-moved or not-exposed: <inventory>.*Only anchors-unverifiable includes a non-empty unverifiable_anchors array/,
          "Only anchors-unverifiable", "Every reason"],
        [schemas, "POST_REQUEST and POST_RESULT — R5/Writer", /status: "posted \| not_posted \| local_only".*unverifiable_anchors:.*line_start:.*line_end:.*required only for reason anchors-unverifiable; otherwise omitted/,
          "unverifiable_anchors:", "missing_positions:"],
        [r5, "Reconcile Writer Transport", /Valid POST_RESULT not_posted, reason anchors-unverifiable \| Follow Anchor Relocation, not transport recovery/,
          "Follow Anchor Relocation", "Terminate local_only"],
        [r5, "Anchor Relocation", /match each unique \{path,line_start,line_end\} in unverifiable_anchors.*frozen artifact's previewed comments and REVIEW_DOCUMENT.*reject unknown positions.*Relocate ONLY those matching inline comments.*own axis's review body.*preserving each entire comment body, identity and suggestion unchanged/,
          "Relocate ONLY those matching inline comments", "Relocate every inline comment"],
        [r5, "Anchor Relocation", /increment R5's cumulative comments_moved_to_body by the number moved, not the number of unique anchors.*independently of the writer's zero count and freeze's omitted counts/,
          "number moved, not the number of unique anchors", "number of unique anchors"],
        [r5, "Anchor Relocation", /renew authorization \(interactive: question on the previewed replacement; autonomous: re-emit auto_post bound to the new digest\)/,
          "question on the previewed replacement", "reuse prior consent"],
        [r5, "Anchor Relocation", /re-emit auto_post bound to the new digest/,
          "re-emit `auto_post` bound to the new digest", "retain the previous auto_post"],
        [r5, "Anchor Relocation", /invalidate the old descriptor.*stage → measure → freeze → preview → renew authorization.*→ revalidate → dispatch.*Retry while progress is made/,
          "Retry while progress is made", "Abandon delivery after a fixed count"],
        [r5, "Anchor Relocation", /Use R3 for the best-effort revised complete checkpoint and candidate staging\/measurement.*R4 Preflight/,
          "candidate staging/measurement", "reuse the old candidate"],
        ["skill/corvus-review-r3/SKILL.md", "Render and Persist", /R1 reports oversized\/truncated\/unavailable patch evidence.*prefer body placement.*per-capture coverage_gaps.*R4 needs no new payload-tool preflight/,
          "prefer body placement", "guess inline positions"],
        [r2, "Evidence Envelope", /corvus_review_persist.*op: "write_input".*Require ok:true.*before advertising it/,
          'op: "write_input"', 'op: "write_document"'],
      ]
      for (const [path, section, guard, before, after] of cases) {
        const prose = requiredSection(corpus[path], section)
        expect(safetyText(prose)).toMatch(guard)
        const changed = prose.replace(before, after)
        expect(changed).not.toBe(prose)
        expect(safetyText(changed)).not.toMatch(guard)
      }
      const command = "gh api --method GET --paginate repos/o/r/pulls/1/files -H Accept:application/vnd.github+json"
      expect(evaluateRules(toV2Permissions(parseFrontmatter(corpus[writer]).frontmatter.permission), "shell", command)).toBe("allow")
      expect(sections(corpus[r2], "Evidence Envelope").join("\n")).not.toMatch(/in ONE call|whole-JSON retry|never write JSON in two halves/)
    })

    test("tool-owned state and PR operations are pinned at each owner with negative controls", () => {
      const corpus = readCorpus(), extras = "skill/corvus-review-extras/", r0 = "skill/corvus-review-r0/SKILL.md", r3 = "skill/corvus-review-r3/SKILL.md"
      const owners: Array<[string, string, string, string[]]> = [
        [r0, "Validate the Locator", "corvus_review_pr", ["repo", "find", "local"]],
        [r0, "Fetch Immutable Metadata", "corvus_review_pr", ["metadata", "files"]],
        [r0, "Resolve and Pull State", "corvus_review_sync", ["resolve", "pull"]],
        [r0, "Establish State and Gather Rail Inputs", "corvus_review_pr", ["identity", "checks"]],
        [r0, "Prior-Review Evidence", "corvus_review_pr", ["reviews"]],
        [r0, "Load Config", "corvus_review_pr", ["config"]],
        [r0, "Capture and Workspace", "corvus_review_pr", ["capture"]],
        [`${extras}state.md`, "Workspace Lifecycle", "corvus_review_worktree", ["acquire", "release"]],
        [r2, "Evidence Envelope", "corvus_review_persist", ["write_input", "begin", "append", "finalize"]],
        [`${extras}schemas.md`, "Frozen Context", "corvus_review_pr", ["metadata"]],
        [r3, "Render and Persist", "corvus_review_persist", ["begin", "append", "finalize", "read_document", "write_meta"]],
        [r3, "Measure Candidate", "corvus_review_persist", ["write_candidate", "candidate"]],
        [r4, "Preflight", "corvus_review_payload", ["freeze", "preview"]],
        [r5, "Revalidate Immediately Before Dispatch", "corvus_review_pr", ["metadata"]],
        [r5, "Reconcile Writer Transport", "corvus_review_pr", ["reviews"]],
        [r5, "Complete Locally or Remotely", "corvus_review_sync", ["push"]],
        [`${extras}state.md`, "Namespace and Lock", "corvus_review_lock", ["acquire"]],
        [`${extras}state.md`, "Workspace Lifecycle", "corvus_review_lock", ["release"]],
        [`${extras}state.md`, "Persist at R3", "corvus_review_persist", ["begin", "append", "finalize", "read_document", "write_meta", "candidate", "write_candidate"]],
        [writer, "2. Read Current Head", "corvus_review_pr", ["head"]],
        [writer, "3. Validate Inline Locations", "corvus_review_pr", ["files"]],
      ]
      for (const [path, section, tool, ops] of owners) {
        const prose = requiredSection(corpus[path], section)
        for (const token of [tool, ...ops.map(op => `"${op}"`)]) {
          const literal = token.startsWith('"') ? new RegExp(`(?:"|\x60)${escape(token.slice(1, -1))}(?:"|\x60)`) : new RegExp(escape(token))
          expect(prose, `${path} ${section}`).toMatch(literal)
          expect(prose.replace(new RegExp(literal.source, "g"), "removed")).not.toMatch(literal)
        }
      }
      // Oracle: authored clauses, checked before in-memory mutation. Missing order, identity,
      // layout or receipt separation fails regardless of rollout flags; no option disables these pins.
      const syncCases: [string, string, RegExp, string, string][] = [
        [r0, "Fetch Immutable Metadata", /op: "metadata".*op files.*include_corvus: true, names_only: true.*unfiltered layout inventory.*before lock\/resume\/verdict/,
          "include_corvus: true", "include_corvus: false"],
        [r0, "Resolve and Pull State", /op: "resolve".*changed_files: <unfiltered inventory>.*Then, only when effective.*is true, call corvus_review_sync with \{op: "pull"/,
          'op: "resolve"', 'op: "pull"'],
        [r0, "Resolve and Pull State", /otherwise skip pull with a note, preserving root resolution and local persistence/,
          "skip pull", "skip resolve"],
        [r0, "Resolve and Pull State", /unavailable branch skips pull with its diagnostic/,
          "skips pull", "runs pull"],
        [r0, "Resolve and Pull State", /isolated-sync-unavailable.*isolated sync is not available yet.*keep local state.*linked worktrees included/,
          "isolated-sync-unavailable", "synced"],
        [r0, "LOCAL Intake", /Resolve and Pull State with pr\.local\.changed_files/,
          "pr.local.changed_files", "filtered_files"],
        [r5, "Complete Locally or Remotely", /write_meta records code_head\s*, observed head_sha\s*, verdict_file: verdict\.yaml.*Never store state_commit in meta.*After lifecycle cleanup, only when effective.*is true, call corvus_review_sync with \{op: "push".*head_sha: code_head.*remote\}/,
          "After lifecycle cleanup", "Before lifecycle cleanup"],
        [r5, "Complete Locally or Remotely", /every outcome: posted, local-only, not-posted, unknown and LOCAL.*Otherwise skip push with a note, keeping local persistence and release.*Report synced plus returned state_commit or the reason/,
          "unknown and LOCAL", "unknown"],
        [r5, "Complete Locally or Remotely", /isolated-sync-unavailable.*isolated sync is not available yet.*keep local state/,
          "isolated-sync-unavailable", "synced"],
        [r5, "Complete Locally or Remotely", /Never store state_commit in meta/,
          "Never store state_commit in meta", "Store state_commit in meta"],
        [`${extras}state.md`, "Namespace and Lock", /corvus_review_sync.*\.corvus\/tasks\/<task>\/reviews\/pr<N>.*local-<slug>.*\.corvus\/reviews\/pr<N>.*legacy_root is read-only for resume.*never a write\/lock target/,
          "read-only for resume", "writable for resume"],
        [`${extras}state.md`, "Namespace and Lock", /head_review_dir = <review_root>\/<code_head>/,
          "<review_root>/<code_head>", "<review_root>/<head_sha>"],
        [`${extras}state.md`, "Namespace and Lock", /valid pull\/push calls return isolated-sync-unavailable with git_calls: 0 for every checkout shape/,
          "git_calls: 0", "git_calls: 1"],
        [`${extras}config.md`, "Defaults and Validation", /state_sync \| false \| Boolean; only explicit schema-valid true from base config or trusted invocation opts in/,
          "state_sync |", "removed_sync |"],
        [`${extras}config.md`, "Defaults and Validation", /missing, invalid or unavailable config never enables it.*False skips pull\/push, not root resolution or local persistence/,
          "never enables it", "enables it"],
        [writer, "1. Validate Descriptor and Controls", /R5 derives artifact_path from PR_CONTEXT\.review_root.*\.corvus\/reviews\/pr<pr_number>\/post-request\.json.*\.corvus\/tasks\/<task>\/reviews\/pr<pr_number>\/post-request\.json/,
          "PR_CONTEXT.review_root", "review_text.path"],
        [writer, "2. Read Current Head", /require ok:true and lowercase 40-hex code_head equal to commit_id/,
          "code_head equal to commit_id", "head_sha equal to commit_id"],
        [r5, "Reconcile Writer Transport", /commit_id equal to code_head/,
          "commit_id equal to code_head", "commit_id equal to head_sha"],
        ...reviewOrchestrators.map((path): [string, string, RegExp, string, string] => [path, "Operating Rules",
          /A state commit at the tip is not a head move; compare code_head/,
          "not a head move", "a head move"]),
      ]
      for (const [path, section, guard, before, after] of syncCases) {
        const prose = sections(corpus[path], section).join("\n").replace(/<!--[\s\S]*?-->/g, "")
        expect(safetyText(prose), `${path}: ${section}`).toMatch(guard)
        const changed = prose.replace(before, after)
        expect(changed).not.toBe(prose)
        expect(safetyText(changed)).not.toMatch(guard)
      }
      const marker = "<!-- corvus-review v2 path=<root> head=<code_head> round=<n> -->"
      const rendering = sections(corpus[r3], "Render and Persist").join("\n")
      expect(rendering).toContain("```markdown\n" + marker + "\n```")
      expect(rendering.replace(marker, "<!-- corvus-review v1 head:<head_sha> -->")).not.toContain(marker)
      const completion = safetyText(sections(corpus[r5], "Complete Locally or Remotely").join("\n"))
      const metaFields = (text: string) => /write_meta records (.*?) — never copy counts/.exec(text)?.[1]
      expect(metaFields(completion)).toBeDefined()
      expect(metaFields(completion)).not.toContain("state_commit")
      expect(metaFields(completion.replace("write_meta records", "write_meta records state_commit,"))).toContain("state_commit")
      const legacyRoot = /\.corvus\/reviews\/<owner>__|\breview_root\s*=\s*[^\n]*local__/
      for (const path of Object.keys(corpus).filter(path => path.startsWith("skill/corvus-review-")
        || reviewOrchestrators.includes(path) || [writer, "agent/pr-context-gatherer.md"].includes(path))) {
        const body = kindOf(path) === "reference" ? corpus[path] : parseFrontmatter(corpus[path]).body
        expect(body, path).not.toMatch(legacyRoot)
        expect(body + "\nreview_root = .corvus/reviews/local__repo__slug").toMatch(legacyRoot)
      }
      for (const [path, section, forbidden, seed] of [
        [r0, "", /gh api|gh pr view|gh pr checks/, "gh api"],
        [r0, "Validate the Locator", /stops without a question call|terminates locally/, "Missing input stops without a question call; autonomous mode terminates locally."],
        ...detectors.flatMap(path => [
          [path, "Trust and Capability Boundary", /Use only read, glob, and grep/, "Use only read, glob, and grep."],
          [path, "Trust and Capability Boundary", /execute commands/, "Never execute commands."],
        ] as const),
        [r5, "", /gh api|gh pr view|date -u/, "gh api"],
        [writer, "", /gh api|gh pr view/, "gh api"],
        [`${extras}state.md`, "Persist at R3", /apply_patch|bounded sequential patches|date -u/, "apply_patch"],
        [`${extras}state.md`, "Namespace and Lock", /date -u|write the active YAML/, "date -u"],
      ] as const) {
        const prose = section ? sections(corpus[path], section).join("\n") : parseFrontmatter(corpus[path]).body
        expect(prose).not.toMatch(forbidden)
        expect(prose + "\n" + seed).toMatch(forbidden)
      }
    })

    test("hash diagnostics cover arbitrary paths while writer edit/write denies stay pinned", () => {
      const corpus = readCorpus()
      for (const path of [...reviewOrchestrators, writer]) {
        const { frontmatter } = parseFrontmatter(corpus[path]), rules = toV2Permissions(frontmatter.permission)
        const expected = path === lightOrchestrator ? "deny" : "allow"
        expect(evaluateRules(rules, "shell", "shasum -a 256 .corvus/reviews/o__r__pr1/post-request.json")).toBe(expected)
        for (const root of [".corvus/reviews/pr1", ".corvus/tasks/topic/reviews/pr1"]) {
          for (const diagnostic of ["shasum -a 256", "jq .", "python3 -m json.tool"]) {
            expect(evaluateRules(rules, "shell", `${diagnostic} ${root}/post-request.json`)).toBe(fullReviewOrchestrators.includes(path) && diagnostic !== "shasum -a 256" ? "deny" : expected)
          }
        }
        for (const command of ["shasum -a 256 /tmp/post-request.json", "shasum -a 256 .corvus/tasks/1/post-request.json",
          "shasum -a 256 .corvus/reviews/o__r__pr1/other.json"]) {
          expect(evaluateRules(rules, "shell", command)).toBe(expected)
        }
      }
      for (const key of ["edit", "write"]) {
        expect(validate(mutatePermission(corpus, writer, p => { p[key] = "allow" }), contract)).toContain(`safety:${writer}`)
      }
      expect(validate(mutatePermission(corpus, writer, p => { p["unlisted-tool"] = "allow" }), contract)).toContain(`safety:${writer}`)
    })

    test("full-review orchestrator shell permissions reject every checkout form", () => {
      const corpus = readCorpus()
      for (const path of fullReviewOrchestrators) {
        const { frontmatter } = parseFrontmatter(corpus[path]), rules = toV2Permissions(frontmatter.permission)
        expect(evaluateRules(rules, "shell", "gh pr checkout 12 --repo o/r --detach")).toBe("deny")
        for (const command of ["gh pr checkout 12 --repo o/r", "gh pr checkout 12 --repo o/r -b x"]) {
          expect(evaluateRules(rules, "shell", command)).toBe("deny")
        }
        expect(frontmatter.permission).toHaveProperty("bash")
      }
    })

    test("identity diagnostics permit only the closed authentication form", () => {
      const corpus = readCorpus(), command = "gh auth status"
      for (const path of fullReviewOrchestrators) {
        const { permission } = parseFrontmatter(corpus[path]).frontmatter
        const rules = toV2Permissions(permission)
        expect(permission).toHaveProperty("bash")
        expect(evaluateRules(rules, "shell", command)).toBe("allow")
        expect(evaluateRules(rules, "shell", "gh api user --jq .login")).toBe("deny")
        for (const command of ["gh auth login", "gh auth logout", "gh auth status --show-token",
          "gh auth status --hostname github.com", "gh auth status --json hosts"]) {
          expect(evaluateRules(rules, "shell", command), `${path}: ${command}`).toBe("deny")
        }
      }
    })

    test("R0 delegates identity fallback and records the unknown notice with scope guidance", () => {
      const prose = requiredSection(readCorpus()["skill/corvus-review-r0/SKILL.md"], "Establish State and Gather Rail Inputs")
      const fallback = /corvus_review_pr op identity for login \(the tool owns the 403 fallback\)/
      const unavailable = /unavailable identity records the identity_unknown notice/
      expect(safetyText(prose)).toMatch(fallback)
      expect(safetyText(prose)).toMatch(unavailable)
      expect(prose).toContain("`read:user`")
      expect(prose).toContain("`checks:read`")
      expect(safetyText(prose)).toMatch(/Compare usable login to author exactly: equal→self_review true, different→false, failure\/unusable→unknown/)
      for (const [before, after] of [["403 fallback", "404 fallback"], ["op `identity`", "op `metadata`"]]) {
        const changed = prose.replace(before, after)
        expect(changed).not.toBe(prose)
        expect(safetyText(changed)).not.toMatch(fallback)
      }
      const unnoted = prose.replace("records the `identity_unknown` notice", "downgrades the event")
      expect(unnoted).not.toBe(prose)
      expect(safetyText(unnoted)).not.toMatch(unavailable)
    })

    test("profiled review shells deny API recipes while writer and light policy stay unchanged", () => {
      const corpus = readCorpus()
      const reads = [
        ["gh pr list --repo * --state * --json *", "gh pr list --repo o/r --state open --json number,title,files"],
        ["gh api --method GET repos/*/pulls/*/commits", "gh api --method GET repos/o/r/pulls/8/commits"],
        ["gh api --method GET --paginate repos/*/pulls/*/commits", "gh api --method GET --paginate repos/o/r/pulls/8/commits"],
        ["gh api --method GET --paginate repos/*/pulls/*/files -H Accept:application/vnd.github+json", "gh api --method GET --paginate repos/o/r/pulls/8/files -H Accept:application/vnd.github+json"],
        ["gh issue view * --repo * --json *", "gh issue view 8 --repo o/r --json number,title,body"],
        ["gh api --method GET repos/*/contents/*", "gh api --method GET repos/o/r/contents/src/index.ts"],
      ]
      for (const path of [...fullReviewOrchestrators, writer, "agent/pr-context-gatherer.md"]) {
        const { permission } = parseFrontmatter(corpus[path]).frontmatter
        expect(Object.hasOwn(permission as object, "bash")).toBe(path !== writer)
        const rules = toV2Permissions(permission)
        for (const [key, command] of reads) {
          expect(evaluateRules(rules, "shell", command), `${path}: ${command}`).toBe(path === writer ? "allow" : "deny")
          const extra = mutatePermission(corpus, path, p => { p.bash = { [key]: "allow" } })
          expect(validate(extra, contract)).toContain(`safety:${path}`)
          if (command.startsWith("gh api")) for (const method of ["-X POST", "--method POST"]) {
            expect(evaluateRules(rules, "shell", command.replace("--method GET", method))).toBe(path === writer ? "allow" : "deny")
          }
        }
        for (const command of ["gh pr list --repo o/r --state open", "gh issue view 8 --repo o/r"]) {
          expect(evaluateRules(rules, "shell", command)).toBe(path === writer ? "allow" : "deny")
        }
      }
      for (const path of detectors) {
        const { permission } = parseFrontmatter(corpus[path]).frontmatter
        const rules = toV2Permissions(permission)
        for (const command of ["git log", "ls src", "gh pr view 1", "git commit -m x", "rm file"]) {
          expect(evaluateRules(rules, "shell", command)).toBe(path === "agent/pr-light-reviewer.md" || command === "ls src" ? "allow" : "deny")
        }
      }
    })

    test("review calibration pins reject removal and pre-calibration policies", () => {
      const corpus = readCorpus(), extras = "skill/corvus-review-extras/"
      const cases: [string, string, RegExp, string, string][] = [
        [`${extras}config.md`, "Defaults and Validation", /max_nits: 3\b/, "max_nits: 3", "max_nits: 4"],
        [`${extras}schemas.md`, "PR_CONTEXT — R0", /\bmode: pr \\\| local/, "mode:", "removed_mode:"],
        ["skill/corvus-review-r3/SKILL.md", "Render and Persist", /LOCAL mode: after finalize \/verdict\/ write_meta\s*, skip candidate construction, write_candidate\s*, measure and freeze; hand off to \[R4 Local Summary\]/, "skip candidate construction", "construct a candidate"],
        [`${extras}config.md`, "Defaults and Validation", /max_minors: 6\b/, "max_minors: 6", "max_minors: 10"],
        [`${extras}config.md`, "Defaults and Validation", /hard totals across both axes/, "hard totals across both axes", "independent allowances"],
        [`${extras}config.md`, "Defaults and Validation", /post_converged_summary \| false \| Boolean/, "post_converged_summary", "removed_summary"],
        [`${extras}config.md`, "Defaults and Validation", /force_delta \| false \| Boolean, trusted invocation only; ignore base-config values/, "force_delta", "removed_override"],
        [`${extras}schemas.md`, "Finding", /\borigin: "pr-code \| review-fix"/, "origin:", "removed_origin:"],
        [`${extras}schemas.md`, "REVIEW_INPUT — R2 Children", /one closed review-input\/1 reference object/, "closed", "open"],
        [`${extras}schemas.md`, "REVIEW_INPUT — R2 Children", /≤65,536 UTF-8 bytes after tool serialization/, "65,536", "unbounded"],
        [`${extras}schemas.md`, "REVIEW_INPUT — R2 Children", /Read the entire tool-produced file, concatenating tool-split long strings losslessly/, "losslessly", "approximately"],
        [r2, "Evidence Envelope", /corvus_review_persist.*op: "write_input".*Require ok:true/, 'op: "write_input"', 'op: "write_meta"'],
        [r2, "Progress-Based Recovery", /Malformed\/partial reports get the same captured scope\/controls, incremented attempt and measured brief while progress is made.*two identical consecutive results, synthesize available evidence/, "same captured scope/controls", "unrelated scope/controls"],
        ["agent/pr-code-reviewer.md", "Trust and Capability Boundary", /concatenate tool-split strings losslessly/, "losslessly", "approximately"],
        ["agent/security-reviewer.md", "Trust and Capability Boundary", /concatenate tool-split strings losslessly/, "losslessly", "approximately"],
        [r2, "Detection and Report Contract", /\borigin: "<pr-code\|review-fix>"/, "origin:", "removed_origin:"],
        [r2, "Detection and Report Contract", /evidence_status: unreachable means physical unreachability only.*cannot be read.*Evidence outside the PR.*is not a coverage error.*evidence_status: complete\s*, records the gap under summary\.limitations.*calibrates dependent claims to minor with pending verification/, "physical unreachability only", "any missing evidence"],
        ["agent/pr-code-reviewer.md", "Trust and Capability Boundary", /evidence_status: unreachable marks physical unreachability only.*evidence outside the PR.*keeps evidence_status: complete\s*, is recorded under summary\.limitations.*pending verification/, "physical unreachability only", "any missing evidence"],
        ["agent/security-reviewer.md", "Trust and Capability Boundary", /evidence_status: unreachable marks physical unreachability only.*evidence outside the PR.*keeps evidence_status: complete\s*, is recorded under summary\.limitations.*pending verification/, "physical unreachability only", "any missing evidence"],
        ["agent/pr-context-gatherer.md", "5. Resolve Prior-Review Delta When Present", /prior_corvus_review\.reviewed_head_sha.*op: "blame".*lineage\.commits_after.*Confirmed no prior review → all pr-code/, 'op: "blame"', "infer from reply text"],
        [r2, "Detection and Report Contract", /limit new findings to delta hunks.*unchanged_code_min_severity/, "limit new findings to delta hunks", "inspect the full PR diff"],
        [r2, "Standards Brief", /skip anything a human reviewer would not block a merge on/, "skip anything a human reviewer would not block a merge on", "report every smell"],
        ["skill/corvus-review-r3/SKILL.md", "Filter Each Axis", /On review-fix code report only blocker\/critical\/major; silently drop minor\/nitpick/, "silently drop minor/nitpick", "report minor/nitpick"],
        ["skill/corvus-review-r3/SKILL.md", "Share Across Axes", /After each axis's own filters and suppressions, before budgets/, "before budgets", "after budgets"],
        ["skill/corvus-review-r3/SKILL.md", "Share Across Axes", /Choose the higher-severity original as primary; ties choose Standards/, "ties choose Standards", "ties choose Spec"],
        ["skill/corvus-review-r3/SKILL.md", "Share Across Axes", /Maximum severity, event decision and convergence rules stay unchanged/, "event decision and convergence rules stay unchanged", "event decision and convergence rules change"],
        ["skill/corvus-review-r3/SKILL.md", "Budgets and Ordering Within Each Axis", /Delta rounds ≥2 use a zero nit cap/, "zero nit cap", "configured nit cap"],
        ["skill/corvus-review-r3/SKILL.md", "Budgets and Ordering Within Each Axis", /Allocate floor\(L×axis_count\/N\).*largest fractional remainder.*no dimension-protection restoration/, "no dimension-protection restoration", "dimension-protection restoration beyond the cap"],
        [`${extras}SKILL.md`, "Convergence and Continuation", /Verdict is computed by corvus_review_verdict.*converged exactly when two consecutive rounds.*zero retained unsuppressed blocker\/critical\/major.*full coverage/, "computed by `corvus_review_verdict`", "computed by the model"],
        [`${extras}SKILL.md`, "Convergence and Continuation", /Minors, nitpicks, dispositions and posted status do not enter this predicate/, "Minors, nitpicks, dispositions and posted status do not enter this predicate", "Minor findings and unresolved dispositions prevent convergence"],
        [`${extras}SKILL.md`, "Convergence and Continuation", /Converged — no blocking findings in two consecutive rounds; recommend human approval\./, "recommend human approval", "approve automatically"],
        [`${extras}SKILL.md`, "Convergence and Continuation", /At R0, record the tool's refuse_delta and reason unchanged.*Continue the requested review once with that note.*Pass force_delta: true only from explicit trusted invocation, never as recovery/, "Continue the requested review once with that note", "Refuse the requested review"],
        [`${extras}SKILL.md`, "Convergence and Continuation", /Pass force_delta: true only from explicit trusted invocation, never as recovery/, "only from explicit trusted invocation", "from model recovery"],
        [`${extras}state.md`, "Resume at R0", /Apply shared Convergence and Continuation before admitting another delta at R0/, "before admitting another delta", "after admitting another delta"],
        [`${extras}state.md`, "Persist at R3", /op begin.*op append.*op finalize.*op read_document.*op write_meta/, "op `read_document`", "op `write_input`"],
        [`${extras}state.md`, "Namespace and Lock", /For PR, record mode: pr in meta/, "mode: pr", "mode: local"],
        [`${extras}state.md`, "Complete at R5", /including local-only, the verdict tool persists verdict\.yaml.*without clearing convergence/, "including local-only", "only when posted"],
        ["skill/corvus-review-r0/SKILL.md", "Prior-Review Evidence", /Without a resolved root, skip history-only verdict admission.*Otherwise call corvus_review_verdict.*op: "compute".*without headSha or code_head \(history-only\).*Before R1\/R2, record refuse_delta \/refuse_reason unchanged.*review once with a note/, "Before R1/R2", "After R1/R2"],
        ["skill/corvus-review-r0/SKILL.md", "Prior-Review Evidence", /record refuse_delta \/refuse_reason unchanged.*review once with a note/, "review once with a note", "stop without reviewing"],
        [r4, "Preflight", /Reuse R3's head-verdict result or diagnostic.*recompute only if the document changed.*never invent tool counts/, "never invent tool counts", "invent tool counts"],
        [`${extras}state.md`, "Complete at R5", /write_meta retains the Persist at R3 field set — never copy counts/, "never copy counts", "copy counts"],
        ...([[r5, "Complete Locally or Remotely"], [`${extras}state.md`, "Persist at R3"]] as const)
          .map(([path, section]): [string, string, RegExp, string, string] => [path, section,
            /the verdict tool persists verdict\.yaml\s*;.*write_meta records code_head\s*, observed head_sha\s*, verdict_file: verdict\.yaml and decision\/completion fields — never copy counts/,
            "never copy counts", "copy counts"]),
      ]
      for (const [path, section, guard, before, after] of cases) {
        const prose = sections(corpus[path], section).join("\n").replace(/<!--[\s\S]*?-->/g, "")
        expect(safetyText(prose)).toMatch(guard)
        const changed = prose.replace(before, after)
        expect(changed).not.toBe(prose)
        expect(safetyText(changed)).not.toMatch(guard)
      }
      const arithmetic = /Compare raw totals|reconcile source totals|derive the next API round|set current series_round to max/i
      for (const path of [r4, r5, `${extras}state.md`, "skill/corvus-review-r0/SKILL.md"]) {
        expect(corpus[path]).not.toMatch(arithmetic)
        expect(corpus[path] + "\nCompare raw totals with axis entries once.").toMatch(arithmetic)
      }
      const copyCounts = /(?<!never )\bcopy counts\b|round as series_round, converged as series_converged|tool round\/verdict\/counts/i
      for (const path of [r5, `${extras}state.md`]) {
        const prose = safetyText(corpus[path])
        expect(prose).not.toMatch(copyCounts)
        expect(safetyText(corpus[path] + "\nCall write_meta and copy counts from the verdict result.")).toMatch(copyCounts)
      }
    })

    test("staged checkpoints retain their protocol while failures continue delivery", () => {
      const corpus = readCorpus(), r3 = "skill/corvus-review-r3/SKILL.md", state = "skill/corvus-review-extras/state.md"
      // Oracle: owning procedure clauses, read before seeded in-memory mutations.
      // Missing staging, bounds or continuation fails these pins; no rollout flag disables them.
      const cases: [string, string, RegExp, string, string][] = [
        [r3, "Render and Persist", /ALWAYS stage.*PR and LOCAL alike.*begin.*append per section.*6,000.*finalize with expected_sections.*warning repair below.*verdict compute.*write_meta/, "ALWAYS stage", "Optionally stage"],
        [r3, "Render and Persist", /Never call write_document for the checkpoint/, "Never call `write_document`", "Call `write_document`"],
        [r3, "Render and Persist", /Never drop, summarize or abbreviate fields to fit.*both axis maps\/projection.*review_context.*review_body.*inline comments.*every log and edit_history/, "Never drop, summarize or abbreviate", "Drop, summarize or abbreviate"],
        [state, "Persist at R3", /R3 revisions use this same protocol/, "R3 revisions use this same protocol", "R3 revisions use single-call writes"],
        [r2, "Evidence Envelope", /op: "write_input".*within the \[6,000-character serialized-argument ceiling\].*otherwise.*op: "begin".*target: "input".*append per key.*finalize.*expected_keys/, "within the [6,000-character serialized-argument ceiling]", "without a serialized-argument ceiling"],
        [r2, "Evidence Envelope", /65,536-byte serialized ceiling.*never dropping evidence references/, "65,536-byte", "unbounded"],
        [r2, "Evidence Envelope", /Supply evidence: \{evidence_id\} or \{unavailable: <identity-level reason>\}.*sink resolves identity from the live run-area record/, "live run-area record", "model-copied identity"],
        [r2, "Evidence Envelope", /Stage typed array\/object\/string parts losslessly.*stalled input persistence retains checkpoint_failed stage review-input/, "stage review-input", "stage document"],
        [state, "Persist at R3", /arguments stay ≤6,000 characters per call; oversized candidate strings use the staged candidate target/, "≤6,000", "≤60,000"],
        [state, "Persist at R3", /op begin.*expected_sections: N.*op append.*staging_id, index, heading, body, part, parts.*op finalize.*expected_sections: N.*returned sha256, and retain warnings/, "op `finalize`", "op `write_input`"],
        [state, "Persist at R3", /When a rejection repeats and progress stalls, call op abort.*checkpoint_failed.*continue from in-memory synthesis/, "continue from in-memory synthesis", "stop all work"],
        [state, "Checkpoint Shape", /status: "synthesized \| checkpoint-failed \|.*checkpoint-failed requires a non-null reason and recoverable: true/, "`checkpoint-failed` requires a non-null reason", "`checkpoint-failed` permits a null reason"],
        [state, "Resume at R0", /checkpoint-failed meta at exact code_head, or meta present with the document absent, takes fresh analysis.*Ignore leftover \.staging\/ on resume; begin replaces it and sync never includes it/, "takes fresh analysis", "restores synthesis"],
        [r4, "Check Checkpoint First", /checkpoint_failed.*Keep the in-memory synthesis and continue Preflight.*never a posting prerequisite/, "continue Preflight", "stop Preflight"],
        [r5, "Route Before Preparing a Post", /checkpoint_failed.*continue from R4's in-memory candidate/, "continue from R4's in-memory candidate", "stop before posting"],
      ]
      for (const [path, section, guard, before, after] of cases) {
        const prose = requiredSection(corpus[path], section)
        expect(safetyText(prose), `${path}: ${section}`).toMatch(guard)
        const changed = prose.replace(before, after)
        expect(changed).not.toBe(prose)
        expect(safetyText(changed)).not.toMatch(guard)
      }
      const persistence = sections(corpus[state], "Persist at R3").join("\n")
      expect(persistence).not.toContain("write_document")
      expect(persistence + "\nCall write_document for the checkpoint.").toContain("write_document")
    })

    test("calibration consumers retain shared authority and obsolete policies stay absent", () => {
      const corpus = readCorpus(), extras = "skill/corvus-review-extras/"
      for (const path of [r4, r5, ...fullReviewOrchestrators]) {
        const prose = corpus[path].replace(/<!--[\s\S]*?-->/g, "")
        expect(prose).toContain("Delivery Principle")
        expect(prose.replaceAll("Delivery Principle", "removed authority"))
          .not.toContain("Delivery Principle")
      }
      const legacy = /convergence is not claimed|applies per axis|effective total = 2×|Protection can exceed limits/i
      for (const path of [`${extras}SKILL.md`, `${extras}config.md`, `${extras}state.md`, "skill/corvus-review-r3/SKILL.md"]) {
        expect(corpus[path]).not.toMatch(legacy)
        expect(corpus[path] + "\nProtection can exceed limits").toMatch(legacy)
      }
    })

    test("freeze and preview precede authorization, including fitted artifacts", () => {
      const corpus = readCorpus(), schema = corpus["skill/corvus-review-extras/schemas.md"]
      const r3 = "skill/corvus-review-r3/SKILL.md", state = "skill/corvus-review-extras/state.md", interactive = "skill/corvus-review-extras/interactive.md"
      const rendering = requiredSection(corpus[r3], "Size Overflow")
      expect(safetyText(schema)).toMatch(/limits are owned by corvus_review_payload \( LIMITS \), reported with measurements\/violations/)
      expect(schema).toMatch(/code points and UTF-8 bytes/)
      expect(schema).toMatch(/overflow:.*compatibility field, false for new synthesis/)
      expect(schema).toMatch(/overflow_log:.*compatibility field; \[\] for new synthesis/)
      expect(rendering.trimEnd()).toMatch(/freeze fits mechanically\.$/)
      expect(rendering).not.toMatch(/^\s*\d+\./m)
      expect(rendering + "\n1. Re-measure for size.").toMatch(/^\s*\d+\./m)
      expect(safetyText(rendering)).toContain("expected input to freeze, not a stop")
      // Current owner sections are the oracle before mutation. Missing preview, fitting,
      // digest binding or renewal fails in every mode; no rollout flag disables these pins.
      const guards: [string, string, RegExp, string, string][] = [
        [r3, "Render and Persist", /ALWAYS stage the full REVIEW_DOCUMENT checkpoint.*BEFORE measurement.*### Measure Candidate.*op: "measure", candidatePath:/,
          "BEFORE measurement", "after measurement"],
        [r3, "Measure Candidate", /body or ANY comment string \( path or body \).*staged target candidate/,
          "ANY comment string", "only comment bodies"],
        [r3, "Measure Candidate", /zero-based parts with a fixed parts count.*scalar anchors travel exactly once, on its path part 0/,
          "scalar anchors travel exactly once", "scalar anchors are optional"],
        [r3, "Measure Candidate", /op: "measure".*once for that revision/,
          "once for that revision", "repeatedly until size fits"],
        [r4, "Preflight", /stage candidate → measure .*→ freeze → preview op → authorization → R5/,
          "→ freeze → `preview` op → authorization", "→ authorization → freeze → `preview` op"],
        [r4, "Preflight", /corvus_review_payload op freeze.*before either mode's authorization/,
          "before either mode's authorization", "after authorization"],
        [r4, "Preflight", /fitted:true\s*, record size_fit.*omitted\.comments.*omitted\.findings/,
          "record `size_fit`", "omit size_fit"],
        [r4, "Exit", /authorization bound to its previewed digest; freeze\/preview already occurred in Preflight/,
          "bound to its previewed digest", "bound to the candidate digest"],
        [state, "Freeze at R4", /op: "freeze", candidatePath:.*artifactPath:.*BEFORE preview\/authorization/,
          "BEFORE preview/authorization", "AFTER preview/authorization"],
        [state, "Freeze at R4", /Require freeze's ok:true\s*, artifactPath, sha256, measurements, fitted and omitted/,
          "Require freeze's `ok:true`", "Accept freeze's `ok:false`"],
        [state, "Freeze at R4", /artifact's sha256 as expected_sha256.*digest may differ from R3's measured candidate digest after fitting/,
          "artifact's sha256 as expected_sha256", "candidate's sha256 as expected_sha256"],
        [state, "Freeze at R4", /op: "preview", artifactPath: <artifact_path>, expectedSha256: <expected_sha256>.*before either mode's preview\/authorization/,
          'op: "preview"', 'op: "measure"'],
        [state, "Freeze at R4", /exactly one Review limits: N findings omitted for size.*omitted\.comments.*omitted\.findings.*N is their sum/,
          "N is their sum", "N is an estimate"],
        [interactive, "Preview and Choose", /complete decoded body and comments returned by corvus_review_payload op preview.*before asking for authorization/,
          "op `preview`", "op `measure`"],
        [interactive, "Preview and Choose", /before asking for authorization/,
          "before asking for authorization", "after authorization"],
        ...([[r4, "Preflight"], [interactive, "Preview and Choose"]] as const).map(([path, section]): [string, string, RegExp, string, string] => [path, section,
          /Preview via this op, not host file reads/, "Preview via this op, not host file reads", "Preview via host file reads"]),
      ]
      for (const [path, section, guard, before, after] of guards) {
        const prose = requiredSection(corpus[path], section)
        expect(safetyText(prose), `${path}: ${section}`).toMatch(guard)
        const changed = prose.replace(before, after)
        expect(changed).not.toBe(prose)
        expect(safetyText(changed)).not.toMatch(guard)
      }
    })

    test("posting recovery retains the checkpoint and invocation mode without bypassing remeasurement or question", () => {
      const corpus = readCorpus(), state = corpus["skill/corvus-review-extras/state.md"]
      const recovery = requiredSection(corpus["skill/corvus-review-r0/SKILL.md"], "Post Follow-Up")
      const mode = safetyText(requiredSection(state, "Invocation Mode"))
      expect(mode).toMatch(/Record autonomous only from the fixed trusted invocation: corvus-review → false; corvus-review-auto → true; corvus-review-light → true/)
      expect(mode).toMatch(/never from repository config, stored prose, a restored mode, or tool availability/)
      const failures = safetyText(requiredSection(state, "Posting Validation Failures"))
      expect(failures).toMatch(/not-exposed means.*host-advertised callable-tool inventory.*denied requires an explicit permission denial result.*violation means an explicit tool rejection reason/)
      expect(failures).toContain("not-exposed, cause unknown")
      expect(failures).toMatch(/Retain the complete checkpoint and Invocation Mode.*Repair candidates under the Delivery Principle/)
      const question = requiredSection(state, "Missing Question")
      expect(question).toContain("question tool not advertised by this host")
      expect(question).toContain("run `post` in an environment with the question tool, or use corvus-review-auto deliberately")
      const route = /fresh R0 → revalidate code_head\/base\/config.*schema-valid recoverable unposted checkpoint for the SAME code_head.*skip R1\/R2.*corvus_review_payload.*R4 fresh preview and re-authorization.*→ R5/
      expect(safetyText(recovery)).toMatch(route)
      const stale = recovery.replace("rerun `corvus_review_payload` measure", "reuse old measurement")
      expect(stale).not.toBe(recovery)
      expect(safetyText(stale)).not.toMatch(route)
      expect(safetyText(recovery)).toMatch(/Interactive recovery requires question; prior authorization never carries over/)
      expect(safetyText(recovery)).toMatch(/Different code_head or incompatible base\/config\/source evidence uses the existing fresh R1–R3 analysis route/)
    })

    test("command and delivery pins reject each seeded violation with rollout flags off", () => {
      const corpus = readCorpus(), commit = "command/git-commit.md", cleanup = "command/cleanup-subagents.md", auto = "agent/corvus-auto.md"
      expect(validate(corpus, contract)).toEqual([])
      const cases: [string, string, string, string][] = [
        [commit, "staged-only", "operates only on the user's already staged set", "may include unstaged changes"],
        [commit, "confirmation", "Ask for explicit confirmation", "Proceed without confirmation"],
        [commit, "no-staging", "MUST NOT stage files", "may stage files"],
        [commit, "no-staging", "## Workflow", "## Workflow\nRun `git add -- src/index.ts`."],
        [cleanup, "list-preview-only", "With `--list`, you MUST NOT", "With `--list`, you may"],
        [cleanup, "list-preview-only", "Terminate after the preview.", "Continue into deletion."],
        [cleanup, "confirmation", "ask for an explicit confirmation only after the complete preview", "delete without confirmation"],
        [auto, "no-bulk-staging", "## Git Delivery", "## Git Delivery\nRun `git add -A`."],
        [auto, "no-bulk-staging", "## Git Delivery", "## Git Delivery\nRun `git add .`."],
        [auto, "discovered-base", "## Git Delivery", "## Git Delivery\nRun `gh pr create --base main`."],
        [auto, "discovered-base", "## Git Delivery", "## Git Delivery\nRun `gh pr create --base=master`."],
        [auto, "no-per-phase-commits", "## Git Delivery", "## Git Delivery\nUse `commit_mode: per-phase`."],
        [auto, "no-per-phase-commits", "## Git Delivery", "## Git Delivery\nCreate one commit after each phase."],
        [auto, "no-per-phase-commits", "## Git Delivery", "## Git Delivery\nUse per-phase commits."],
        [auto, "no-per-phase-commits", "## Git Delivery", "## Removed Delivery"],
      ]
      for (const [path, pin, before, after] of cases) {
        const changed = corpus[path].replace(before, after)
        expect(changed).not.toBe(corpus[path])
        expect(validate({ ...corpus, [path]: changed }, contract)).toContain(`safety:${path}:${pin}`)
      }
      const rewrapped = Object.fromEntries(Object.entries(corpus).map(([path, text]) => [path, text.replaceAll("explicit confirmation", "explicit\nconfirmation")]))
      expect(validate(rewrapped, contract)).toEqual([])
      expect(validate({ ...corpus, [auto]: corpus[auto] + "\n## Progress\nUse per-phase commits as a rejected example.\n" }, contract)).toEqual([])
    })

    test.each(leafReviewers)("%s denies edit aliases and retains its shell capability policy", path => {
      const corpus = readCorpus(), code = `safety:${path}`
      const { frontmatter } = parseFrontmatter(corpus[path]), rules = toV2Permissions(frontmatter.permission)
      for (const action of ["subagent", "webfetch", "question", "unlisted-tool"]) {
        expect(evaluateRules(rules, action, "file.ts")).toBe("allow")
      }
      expect(rules.filter(rule => rule.action === "edit")).toEqual([
        { action: "edit", resource: "*", effect: "deny" }, { action: "edit", resource: "*", effect: "deny" },
      ])
      for (const action of ["read", "glob", "grep"]) expect(evaluateRules(rules, action, "file.ts")).toBe("allow")
      expect(evaluateRules(rules, "shell", "gh api --method GET repos/o/r/pulls/1")).toBe(reviewShellCorpus[posix.basename(path, ".md")] ? "deny" : "allow")
      expect(evaluateRules(rules, "shell", "gh api --method POST repos/o/r/pulls/1/reviews")).toBe(reviewShellCorpus[posix.basename(path, ".md")] ? "deny" : "allow")
      expect(validate(mutatePermission(corpus, path, p => { delete p["*"] }), contract)).toContain(code)
      expect(validate(mutatePermission(corpus, path, p => { delete p["*"]; p["*"] = "deny" }), contract)).toContain(code)
    })

    test("both orchestrators require effective trailing-star destructive-bash denies", () => {
      const corpus = readCorpus()
      for (const path of orchestrators) {
        const rule = /<rule id="always_delegate">([\s\S]*?)<\/rule>/.exec(corpus[path])?.[1] ?? ""
        const direct = /Use read, grep, glob, and read-only bash directly for small checks/
        expect(rule).toMatch(direct)
        expect(rule.replace("directly for small checks", "only through code-explorer")).not.toMatch(direct)
        const obsolete = /code-explorer owns code reading/
        expect(corpus[path]).not.toMatch(obsolete)
        expect(rule + "code-explorer owns code reading").toMatch(obsolete)
      }
      for (const path of orchestrators) for (const pattern of Object.keys(gitDenies)) {
        const code = `safety:${path}:${pattern}`
        expect(validate(corpus, contract)).not.toContain(code)
        for (const mutation of ["remove", "allow", "unharden", "reorder", "override"]) {
          const changed = mutatePermission(corpus, path, p => {
            const bash = p.bash as Record<string, unknown>
            if (mutation === "remove" || mutation === "unharden") delete bash[pattern]
            if (mutation === "allow") bash[pattern] = "allow"
            if (mutation === "unharden") bash[pattern.slice(0, -1)] = "deny"
            if (mutation === "reorder") { delete bash["*"]; bash["*"] = "allow" }
            if (mutation === "override") bash[gitDenies[pattern][0]] = "allow"
          })
          expect(validate(changed, contract)).toContain(`safety:${path}`)
        }
      }
    })
  })
  test("contract damage cannot silently disable a required check or a reference owner", () => {
    const mutations: [string, (c: Contract) => void][] = [
      ["budgets", c => { c.totalLines = 0 }], ["inventory", c => { delete c.files[planner] }],
      ["definitions", c => { delete c.definitions.frontier }], ["dispatches", c => { c.dispatches.PLAN_FIX = [] }],
      ["sections", c => { c.sections["review-machinery"].owners = [] }],
      ["class:orphan", c => { c.enforcementClasses.orphan = { enforced: false } }],
      ["class:planner", c => { c.enforcementClasses.planner.enforced = "false" as unknown as boolean }],
      ["owner:absent.md", c => { c.definitions.frontier.owner = "absent.md" }],
    ]
    for (const [code, mutate] of mutations) {
      const f = fixture(); mutate(f.contract)
      expect(validate(f.corpus, f.contract)).toContain(`config:${code}`)
    }
    const f = fixture(), missing = "skill/corvus-phase-4/missing.md"
    f.contract.definitions.frontier.owner = missing; f.contract.enforcementClasses.execution.enforced = false
    expect(validate(f.corpus, f.contract)).toContain(`missing:${missing}`)
  })
})

describe("committed planning records", () => {
  /** Authored owner sections are read before in-memory seeding; missing or reversed clauses fail regardless of rollout flags. No option disables these pins, and no fixture writes disk. */
  test.each([
    {
      path: "agent/corvus-auto.md", section: "Git Delivery",
      required: "Include the feature's `.corvus/tasks/<feature>/**` planning records in the Git-delivery manifest",
      before: "Include the feature's", after: "Exclude the feature's",
    },
    {
      path: "agent/corvus.md", section: "Phase 6: Completion",
      required: "List `.corvus/tasks/<feature>/**` among files to commit",
      before: "among files to commit", after: "among files to leave uncommitted",
    },
    {
      path: planner, section: "Task Planner",
      required: "are project memory, not scratch, committed with the work by default",
      before: "are project memory, not scratch, committed with the work by default", after: "are local scratch, not committed with the work",
    },
    {
      path: "skill/corvus-phase-6/SKILL.md", section: "6b: Final Summary",
      required: "| Planning records | `.corvus/tasks/<feature>/**` — PLAN.md, DISCOVERY.md, ledgers, and `reviews/` state | Project memory; commit with the product diff |",
      before: "Project memory; commit with the product diff", after: "Local scratch; leave uncommitted",
    },
    {
      path: "skill/corvus-phase-2/SKILL.md", section: "Planner Dispatch",
      required: "committed with the work by default",
      before: "committed with the work by default", after: "kept local and uncommitted by default",
    },
  ])("$path retains its planning-record commitment and rejects seeded negatives", ({ path, section, required, before, after }) => {
    const owner = sections(readCorpus()[path], section)
    expect(owner).toHaveLength(1)
    const prose = owner[0].replace(/<!--[\s\S]*?-->/g, "")
    expect(prose).toContain(required)
    for (const changed of [prose.replace(required, ""), prose.replace(before, after)]) {
      expect(changed).not.toBe(prose)
      expect(changed).not.toContain(required)
    }
  })
})
