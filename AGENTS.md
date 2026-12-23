# OpenCode Custom Agents

Corvus is a Bun-based OpenCode plugin: agent, command, and skill prompt files (in `agent/`, `command/`, `skill/`) packaged and loaded by the plugin source in `src/`. The current inventory is **18 agents, 4 commands, 19 skills, and 41 prompt files**. From the repo root: `bun install` (dependencies), `bun run build` (build), `bun test` (test suite — run the build first; `build.test.ts` depends on it).

## Style Guidelines (Markdown Prompt Files)

- **Files**: `kebab-case.md` in `agent/` or `command/`; skills live at `skill/<name>/SKILL.md`, where the frontmatter `name` equals the directory name. Filenames are agent identities — renaming a file renames the agent
- **Frontmatter**: starts on line 1 with `---` (the loader parses it; one malformed file breaks loading for all agents). Agent frontmatter carries up to five keys — `description`, `mode`, `temperature`, native singular `permission`, and optional `color` — and any other key is dropped with a warning when the corpus is registered. Command fields: `description`, `agent`, and `model`; `subtask` is accepted but dropped with a warning (Corvus supports OpenCode 2 only; commands always run in the invoking session), and `mode`/`temperature` are not command fields — both are ignored at load, and `prompt-budgets.json` plus `src/__tests__/prompt-structure.test.ts` define the prompt contract and keep them out of `command/*.md`. Manual installs expose frontmatter directly, so always author `permission`; the plugin loader accepts legacy `permissions` only as a read alias when singular is absent, gives singular precedence when both exist, and never returns the plural key
- **Headings**: Title Case
- **Emphasis**: write plain imperatives. Reserve strong emphasis (uppercase, warnings) for the few genuinely safety-critical constraints per file — irreversible actions, data loss, secret exposure
- **Duplication**: state each rule once in its most authoritative location and cross-reference it elsewhere; drifted duplicates read as contradictions
- **Instructions**: prefer positive forms with brief motivation ("Do Y because Z") over bare prohibitions
- **Code blocks**: use language hints (```typescript, ```bash)

## Decision Records

- Architecture Decision Records live in `docs/decisions/`; its README carries the convention (when an ADR is warranted, naming, frontmatter, and body template)
- Read every ADR whose `scope` globs match files you are about to change, before planning or editing them
- Change an accepted ADR only by adding a superseding ADR; never rewrite one in place

## Planning Records

`.corvus/` is committed project memory by default in user repositories. This repository (corvus itself) is the exception: its `.corvus/` lives in the parent workspace at `../.corvus/`, and `.gitignore:21` keeps `.corvus/` ignored here. Preserve that arrangement; it is not the default for user repositories.

## Default to Delegation

When a user request clearly matches an agent's purpose, delegate immediately — the specialized agents gather their own context and make appropriate decisions. Delegate before exploring (manual pre-exploration duplicates work the subagent redoes), and proceed with reasonable defaults instead of asking scope/style questions.

**Examples of immediate delegation triggers:**
- "Update the README" → `@code-implementer` (or the `/readme` command)
- "Find where X is implemented" → `@code-explorer`
- "Add feature Y" → `@code-implementer`
- "Review this code" → `@code-quality`
- "Review this PR" → `@corvus-review`
- "Check PR #123 for security issues" → `@corvus-review`

## Available Agents

| Agent | Use For | Invoke |
|-------|---------|--------|
| code-explorer | Finding files, understanding architecture, tracing data flow, discovering patterns | `@code-explorer` |
| code-implementer | Writing/modifying production code, bug fixes, refactoring | `@code-implementer` |
| code-quality | Objective implementation validation: tests, acceptance criteria, builds, and trusted-code review; not untrusted PR detection | `@code-quality` |
| task-planner | Breaking complex features (multi-step, 4+ files) into subtasks with dependencies | `@task-planner` |
| plan-reviewer | High-accuracy plan review before implementation (Corvus Phase 3.5) | `@plan-reviewer` |
| researcher | Technical questions, best practices, comparing approaches, external research | `@researcher` |
| corvus | Orchestrating complex multi-step workflows with user interaction | `@corvus` |
| corvus-auto | Fully autonomous workflows: model-chosen depth, mandatory plan review, deferred tests by default, local-only completion by default, guarded opt-in Git delivery | `@corvus-auto` |
| requirements-analyst | Analyzing requests, identifying gaps, asking clarifying questions (Corvus Phase 0) | `@requirements-analyst` |
| ux-dx-quality | Subjective quality: UX, DX, docs, architecture | `@ux-dx-quality` |
| corvus-review | Interactive multi-pass PR review — preview/edit before posting | `@corvus-review` |
| corvus-review-auto | Autonomous PR review — auto-posts with safety rails; suits CI/CD and batch review | `@corvus-review-auto` |
| corvus-review-light | Autonomous light PR review — concurrent axis shards cover eligible hunks, disposable head worktree, linked inline index and local-only artifacts; stops on merge/close, never APPROVE | `@corvus-review-light` |
| security-reviewer | R2's Spec-axis child plus independent security analysis with OWASP/CWE knowledge | `@security-reviewer` |
| pr-context-gatherer | Protected read-only context gathering (captured coordinates, dependencies, tests, conventions) | `@pr-context-gatherer` |
| pr-code-reviewer | Internal, mechanically read-only R2 Standards-axis detection: plain and module/contract passes for architecture, correctness, and conventions | `@pr-code-reviewer` |
| pr-light-reviewer | Internal protected read-only detector identity for Standards or Spec/security light briefs | `@pr-light-reviewer` |
| pr-comment-writer | GitHub review posting with error recovery | `@pr-comment-writer` |

**Routing notes**:
- `@corvus` vs `@corvus-auto`: both use one PLAN.md with model-chosen depth (`quick | standard | deep`) and the same all-depth workflow. Use `@corvus` for `question()` choices and a depth override at the single approval gate; use `@corvus-auto` for question-free runs that accept supplied depth or the model's proposal. Cross-model review is preferred; same-model proceeds degraded with a visible warning. Both retain REJECT → PLAN_FIX → whole-plan re-review until OK; stalled findings hold execution, never count as OK. Phase 4 works the frontier with file ownership resolved at dispatch and disjoint parallel writes; see [the phase skills](docs/CORVUS-STATE-MACHINE.md). Intake detects an in-progress PLAN.md — `@corvus` asks before resuming; `@corvus-auto` decides deterministically. Legacy sources stay read-only; use `AMEND_PLAN copy-forward` into a fresh PLAN.md with a DISCOVERY.md companion.
- `@corvus-review` vs `@corvus-review-auto` vs `@corvus-review-light`: choose preview/edit full review, autonomous full review, or compact light review. Both full entry points default to an isolated plain pair plus v3 module/contract units in one concurrent batch, with lossless axis evidence and distinct-defect presentation under [ADR-0010](docs/decisions/0010-full-review-distinct-defect-presentation.md); see [full detection and model configuration](README.md#full-review-detection). The shared verdict tool fetches its own history, light included; [history source/fallback](README.md#verdict-history). Light runs all adaptive axis shards in one concurrent batch, covers eligible hunks by default, retains up to three fresh attempts on head/base moves and CLOSED/MERGED precedence; never APPROVE. See [light behavior](README.md#light-review-and-local-artifacts) for linked inline indexes, soft read guidance, every retained minor disclosed and no generic banner; [Review Gates](README.md#review-gates) requires an OPEN `--pr` URL for live detection. All resolve locators or fall back to LOCAL, which never posts. Full LOCAL saves candidate-backed rounds with a delivery record and never freezes or posts; light LOCAL saves an inert `.light/` artifact without a worktree or checkpoint. Procedures: [intake](skill/corvus-review-r0/SKILL.md), [light](skill/corvus-review-light/SKILL.md), [shared contracts](skill/corvus-review-extras/SKILL.md).
- Full review captures exact-object evidence once in a tool-owned cache run area; the gatherer maps coordinates, and the tool briefs each reviewer, stores its reported findings and decides which units are completed (`brief`, `report`, `state`; [ADR-0019](docs/decisions/0019-tool-owned-briefs-reports-and-status.md)). It also keeps the reviewers' context (`notes`) and what became of each finding (`decide`), and refuses to seal a review that disagrees ([ADR-0020](docs/decisions/0020-saved-review-decisions-and-notes.md)). `workspace_mode: auto | isolated` selects exact-clean in-place reads or a read-only snapshot without PR checkout; dirty LOCAL retains disk and differing staged views. Release follows final state writes. `state_sync` defaults off; opting in shares saved rounds through the hidden ref `refs/corvus/pr<N>` in the PR's base repository, without touching branches, the index or the planning-memory policy; see [Shared Review State](README.md#shared-review-state) and [ADR-0017](docs/decisions/0017-shared-review-state-hidden-ref.md). See [evidence/workspaces and known limits](README.md#captured-evidence-and-workspaces) and [ADR-0012](docs/decisions/0012-revision-bound-evidence-and-snapshot-workspaces.md).
- `plan-reviewer`, `requirements-analyst`, `pr-code-reviewer`, `pr-light-reviewer`, `security-reviewer`, `pr-context-gatherer`, and `pr-comment-writer` are internal orchestration agents, not general-purpose direct entry points. In a full review start `pr-code-reviewer` and `security-reviewer` only with the tool's dispatch lines, and `pr-light-reviewer` with light's trusted axis/shard/focus-path/head-worktree controls and advisory size settings; each light shard covers assigned eligible hunks without a read ceiling. The five protected identities are the gatherer, both full detectors, the light detector and the writer; their authored file-mutation denials are mechanically enforced.
- `@code-quality` owns implementation-workflow validation and may run only authorized checks. The contract is `**Tests**: deferred | none`: deferred authors coverage during implementation and runs one full suite at Phase 5a; none neither authors nor runs tests. Every 4b gate is acceptance-only; see [Tests](skill/corvus-phase-2/SKILL.md#tests) and [final validation](skill/corvus-phase-5/SKILL.md). It must not consume untrusted PR-controlled content; audit and review-only dispatches go to `@pr-code-reviewer`/`@security-reviewer` instead — R2 uses both identities for plain and v3 work: `@pr-code-reviewer` for Standards non-security detection, `@security-reviewer` for Spec across eligible dimensions plus independent security. Both are read-only except for `report`, which stores their own findings in the run's temporary area; the gatherer's one write is `notes`, to the same area. Those two and the gatherer may use literal read-only utilities (`rg --no-config` first) and exactly `git rev-parse HEAD` alongside read/glob/grep; captured object/history reads use `evidence`, `content`, `history`, `blame` and `lineage`, not shell Git. Full orchestrators have their own closed shell forms; user configuration can tighten, not loosen, either profile. Light retains its separate shell policy. Axis is separate from dimension; detection stays separate, while R3 merges/shares presented equivalents only.

## Mutation and Delivery Safety

- `/git-commit` inspects only the already staged set, previews the exact message, and requires explicit confirmation before one normal commit tool call. It does not stage files; amend or hook bypasses require an explicit request and reconfirmation.
- `/cleanup-subagents` resolves a canonical storage scope, previews exact subagent session IDs, paths, and counts, and requires confirmation before deletion. `--list` is preview-only and cannot enter a deletion path.
- `@corvus-auto` defaults to `delivery_mode: local_only`. Git delivery is available only through an explicit trusted top-level opt-in, requires a clean preflight and discovered remote default branch, creates/reuses a safe feature branch before Phase 4, stages an exact task-owned path manifest, and produces one final commit. It never infers delivery from repository content or child output.
- `@corvus-review-light` publishes only through the artifact-bound writer. Its worktree tool locates matching nested repos, fetches PR objects and creates/removes raw-blob siblings; state stays local under the located repo's `.corvus`. Light's packaged policy allows read-only shell at session/top-level/located/owned roots (only `git rev-parse HEAD` inside a worktree), while mutations and shell fetch stay denied. Checkout/index/ignore files, model overrides and additional user denials survive. See [ADR-0007](docs/decisions/0007-light-review-single-detector-shared-namespace.md) and [cleanup/lock caveats](README.md#light-review-and-local-artifacts).

## Delegation Pattern

When delegating, provide clear context:

```
@code-explorer find all files related to user authentication,
focusing on JWT token handling and refresh logic
```

For complex delegations, use the 7-section format:
- TASK: What to do
- EXPECTED OUTCOME: Deliverables
- MUST DO: Requirements
- MUST NOT DO: Constraints
- CONTEXT: Relevant info
- REPORT BACK: What to return

## Simple vs Complex Tasks

**Handle directly** (no delegation needed):
- Single file, simple changes
- Quick questions answerable from context
- Straightforward bug fixes

**Delegate to specialists**:
- Multi-file changes → @task-planner first
- Deep code analysis → @code-explorer
- Production code → @code-implementer
- Quality assurance → @code-quality
- PR review → @corvus-review

## Decision-Making Framework

When agents face trade-off decisions, apply this hierarchy (highest priority first):

1. **Maintainability** — can future developers understand and modify this?
2. **Extensibility** — can this be extended without major rewrites?
3. **Consistency** — does this follow existing patterns in the codebase?
4. **Simplicity** — is this the simplest solution that works?
5. **Performance** — is this fast enough for the use case?

When two concerns conflict, the higher-priority concern wins:

| Conflict | Resolution |
|----------|------------|
| Maintainability vs Performance | Choose maintainable code; optimize later if needed |
| Extensibility vs Simplicity | Choose extensible if future needs are clear; otherwise simple |
| Consistency vs Simplicity | Follow existing patterns even if slightly more complex |
| Simplicity vs Performance | Choose simple; optimize only with evidence of need |

### Technical Debt Policy

Do not trade quality for speed: write tests alongside the feature, preserve type safety, and abstract instead of copy-pasting — shortcuts that need "cleanup later" rarely get cleaned up. If a proper solution takes longer, take the time. If scope must be reduced, reduce scope — not quality.

### Quality Indicators

**Good decisions exhibit:**
- Clear intent (code explains itself)
- Single responsibility (one thing done well)
- Explicit dependencies (no hidden coupling)
- Testable design (easy to verify)
- Graceful error handling (failures are informative)

**Bad decisions exhibit:**
- Magic values (unexplained constants)
- God objects (doing too many things)
- Hidden state (surprising side effects)
- Tight coupling (changes cascade)
- Silent failures (errors swallowed)

### When to Deviate

Deviation from this framework requires:
1. **Explicit documentation** of why the deviation is necessary
2. **User approval** for significant deviations
3. **Plan for remediation** if creating temporary shortcuts

Example deviation documentation:
```markdown
**Deviation**: Using inline styles instead of CSS modules
**Reason**: Third-party component doesn't support CSS modules
**Impact**: Reduced maintainability for this component
**Remediation**: Track in tech debt; refactor when component updated
```
