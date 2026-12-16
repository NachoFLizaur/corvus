---
id: ADR-0009
status: proposed
date: 2026-12-15
scope:
  - src/telemetry.ts
  - src/index.ts
  - src/v2/register-tools.ts
  - agent/corvus.md
  - agent/corvus-auto.md
  - agent/task-planner.md
  - skill/corvus-extras/SKILL.md
  - skill/corvus-phase-5/SKILL.md
  - skill/corvus-phase-6/SKILL.md
  - scripts/probe-tools.ts
---

# ADR-0009: Plan-anchored workflow telemetry via `corvus_telemetry`

## Context and Problem

Corvus records gate summaries in prose inside `.corvus/tasks/<feature>/PLAN.md`, which cannot be queried across features without scraping free text. Decisions about gate value (keeping Phase 3.5 mandatory in autonomous mode, evaluating lightweight Phase 4b triage in `skill/corvus-phase-4/SKILL.md:77-82`, comparing `cross-model` and `same-model` plan review, or tuning Phase 5 checks) therefore rest on anecdote.

Issue #6 proposed writing `.corvus/tasks/<feature>/telemetry.jsonl` through `task-planner` at Phase 4c (`PROGRESS_UPDATE`) and Phase 6a (`SUCCESS_EXTRACTION`), plus appending a one-line roll-up to `.corvus/tasks/learnings.md`. Five changes since that issue was opened constrain the implementation:

- **Planning records are now committed by default.** ADR-0001's 2026-09-13 amendment (`docs/decisions/0001-single-adaptive-plan.md:209-213`) commits `.corvus/tasks/<feature>/**` in user repositories, removing the durability motive for duplicating a numerical roll-up into `.corvus/tasks/learnings.md`. Meanwhile `agent/task-planner.md:193-207` restricts `learnings.md` to genuinely new Corvus-process learnings, and `agent/corvus-auto.md:220-221` excludes `learnings.md` from the feature Git-delivery manifest.
- **Writing only at 4c and 6a drops the highest-signal failures.** Stalled Phase 3.5 reviews (`skill/corvus-phase-2/SKILL.md:74`), 3-iteration 4b cap halts (`skill/corvus-phase-4/SKILL.md:91-93`), and Phase 5 partial exits (`skill/corvus-phase-5/SKILL.md:84`) never reach 4c or 6a.
- **Prompt budgets leave no room for prose JSONL schemas.** `agent/task-planner.md` is at 231 of 250 lines (`prompt-budgets.json:8`) and the combined Phase 3.5 machinery is at 40 of 40 lines (`prompt-budgets.json:100-106`, `src/__tests__/prompt-structure.test.ts:339-343`).
- **Session-bound directories do not cover linked worktrees or self-hosting.** Both plugin adapters capture the session directory (`src/index.ts:105-107`, `src/v2/register-tools.ts:23-25`), while intake can resume plans inside linked worktrees (`agent/corvus.md:79-80`, `agent/corvus-auto.md:76`), and this repository keeps its own `.corvus/` outside the checkout at `../.corvus/` (`AGENTS.md`).
- **Coordinator writes and post-5a edits are currently barred.** `agent/corvus.md:36,189` and `agent/corvus-auto.md:35,54,180` forbid coordinator writes and per-event bookkeeping, and `skill/corvus-phase-5/SKILL.md:24`, `skill/corvus-phase-6/SKILL.md:45-46`, and `agent/corvus-auto.md:219` invalidate Phase 5a evidence on later artifact edits.

## Considered Options

1. **Model-edited JSONL through `task-planner` at 4c and 6a (original issue #6 draft).** Rejected: drops stalled 3.5, escalated 4b, and aborted 5a runs (survivorship bias); adds extra subagent hops if called on FAIL; invites malformed multi-line JSON and invented timestamps; exceeds `task-planner.md`'s 19-line budget.
2. **Automatic dispatch scraping via `tool.execute.before` hooks.** Rejected: requires hidden in-memory session state that breaks across session resumes, cannot distinguish planned feature dispatches from `No Plan` direct delegations, and adds cross-host hook complexity without observing gate verdicts.
3. **One stateless, plan-anchored plugin tool (`corvus_telemetry`) called by `corvus` and `corvus-auto` as best-effort bookkeeping.** Chosen.

## Decision

- **Register one workflow tool, `corvus_telemetry`, on both v1 (`src/index.ts`) and v2 (`src/v2/register-tools.ts`) hosts with `codemode: false` and flat top-level arguments.** Per-op validation lives in the shared module `src/telemetry.ts`, because both hosts enforce object schemas with `additionalProperties: false` and no top-level `oneOf`/`anyOf`/`allOf` (`src/__tests__/server-setup.test.ts:178-186`). Caller gating stays inside `src/telemetry.ts`, reading host `ctx.agent` and admitting only `corvus` and `corvus-auto` while failing closed on missing or unknown callers, because workflow orchestrators do not belong to the PR review caller or protected-agent rosters (`src/review-callers.ts`, `src/fixed-denies.ts`, `src/protected-agents.ts`).
- **Anchor every call to an existing absolute `planPath` (`.corvus/tasks/<feature>/PLAN.md`).** `src/telemetry.ts` verifies that `PLAN.md` already exists as a regular file inside the session repository or one of its git linked worktrees, validates `<feature>` against `[A-Za-z0-9._-]+` (matching `src/review-sync.ts:25`), reads `Depth` and `Tests` directly from the `PLAN.md` header, and writes `<featureDir>/telemetry.jsonl`, because a bare feature slug cannot locate linked worktrees, could create phantom directories, and would trust model-copied plan metadata. Parent-directory write authority (`../.corvus/`) is never inferred, so self-hosted runs without an in-repo plan disclose telemetry as unavailable.
- **Grant a narrow coordinator exception for `corvus_telemetry` and extend ADR-0001's planning-record list.** Telemetry is distinct from `PLAN.md` progress, so Phase 4c's single batched `PROGRESS_UPDATE` remains load-bearing and shell fallbacks stay forbidden, because the tool writes only validated JSONL lines next to an existing plan. `telemetry.jsonl` is included in `.corvus/tasks/<feature>/**` planning records, approved planning outputs, and `corvus-auto`'s exact-path Git-delivery manifest (`agent/corvus-auto.md:211,220`), and is explicitly exempted from post-5a evidence invalidation (`skill/corvus-phase-5/SKILL.md:24`, `skill/corvus-phase-6/SKILL.md:45-46`, `agent/corvus-auto.md:219`). Writes stop once Phase 6a finishes (before Git Delivery), and Phase 0/1 anomalies buffer until `PLAN.md` exists and Clean Preflight passes, because writes before preflight or after commit would dirty the working tree.
- **Make telemetry best-effort and disclose unavailability without hand-writing files.** Following ADR-0006 as precedent, a tool failure or a manual prompt-only install without the plugin never blocks a gate or halts execution; the orchestrator names the gap in its terminal report and never writes `telemetry.jsonl` by hand, because unvalidated hand-written JSONL defeats the schema guarantees.
- **Store raw, secret-free, deduplicated events and derive aggregates on read.** `corvus_telemetry` exposes four operations: `record_gate`, `record_anomaly`, `record_run`, and read-only `summarize`. Every stored line carries tool-stamped `schema_version: 1`, UTC `ts`, `caller`, `feature`, `depth`, and `tests`, plus caller-supplied `run_id` and `event_id`. Writes use `O_NOFOLLOW`, require a regular file with `nlink === 1`, enforce line and file byte caps, prepend `\n` if the existing file lacks a trailing newline, check for short writes, and return `duplicate: true` without writing when `event_id` already exists or the previous record matches on all fields except `ts`.
  - `record_gate` records native per-gate verdicts (plus `UNKNOWN` for lost reports), `stalled` for `plan-review` `REJECT`, `execution: "dispatched" | "lightweight"` (allowing `lightweight` only on 4b round-1 `PASS`), `review_mode` for `plan-review`, `failing_tasks` (attributed task IDs rather than post-`AMEND_PLAN` fix IDs), and structured `findings: [{ key, class, blocking }]` using `plan-reviewer.md`'s six defect classes for 3.5 and closed enums for 4b/5a/5b. The tool stamps `findings_count`, `blocking_count`, and deterministic `new_findings_count` (keys unseen in earlier gate events for the same `run_id`), because "missed by all predecessors" is a subjective model judgment that conflates policy-deferred tests with gate misses.
  - `record_anomaly` uses closed `kind` values (`transport-empty`, `transport-malformed`, `transport-truncated`, `missing-artifact`, `cancelled-dispatch`, `policy-violation`) with `phase`, `agent`, and `recovered`, and carries no free-text `note`, because committed free text risks leaking secrets or injected prompt strings into Git.
  - `record_run` emits one terminal record (`complete | partial | halted`, `terminal_phase`, `tasks`, `phases`) at every terminal exit (3.5 stall, 4b cap halt, Phase 5 partial exit, or 6a completion) and returns a deterministic derived summary scoped to `run_id`, without writing derived counters to disk. Runs lacking a `run` record report `open` in `summarize`. `duration_ms`, model-counted `dispatches`, and `frontier_waves` are omitted from v1 because wall-clock spans include approval waits and overnight pauses and model counters drift across context compaction.
- **Drop issue #6's mandatory `.corvus/tasks/learnings.md` roll-up.** `SUCCESS_EXTRACTION` keeps writing only new, evidenced Corvus-process learnings, because committed per-feature `telemetry.jsonl` files already survive across machines and a routine roll-up on every run would dirty `learnings.md` outside the Git-delivery manifest.
- **Own the prompt procedure once in `skill/corvus-extras/SKILL.md` §Telemetry.** Both orchestrators already load `corvus-extras` and point to §Telemetry once from `## State Checkpoints`, leaving Phase 3.5's 40-line cap untouched and keeping corpus growth minimal.

## Consequences

**Good**: every gate outcome (including stalls, cap escalations, and partial exits) is recorded in machine-valid, deduplicated JSONL without extra subagent dispatches; linked-worktree resumes work cleanly; `Depth` and `Tests` come from `PLAN.md` instead of model memory; Phase 3.5 and `task-planner.md` stay inside their line budgets; `learnings.md` and Git Delivery stay clean.

**Bad**: plugin tool inventory grows from eight to nine (updating inventory tests and `scripts/probe-tools.ts`); manual prompt-only installs without the plugin cannot record telemetry; dispatch counts are deferred until a session-store reader or later schema version covers them.

**Neutral**: `src/review-callers.ts`, `src/fixed-denies.ts`, `src/protected-agents.ts`, `agent/plan-reviewer.md`, `agent/code-quality.md`, `agent/ux-dx-quality.md`, and the 18/4/19 agent/command/skill counts are unchanged.

## Verification

- `bun run build && bun test` passes, including `src/__tests__/telemetry.test.ts`, `src/__tests__/prompt-structure.test.ts`, `src/__tests__/v1-v2-parity.test.ts`, `src/__tests__/server-setup.test.ts`, `src/__tests__/index.test.ts`, and `src/__tests__/build.test.ts`.
- `bun run scripts/probe-tools.ts` passes against the built `dist/` bundles for both v1 and v2 hosts.
- Cross-feature `jq` query answers what each gate caught (and slices 4b `dispatched` vs `lightweight` and `plan-review` `cross-model` vs `same-model`) directly from `.corvus/tasks/*/telemetry.jsonl`:

```bash
jq -s '
  map(select(.type == "gate"))
  | group_by([.gate, .execution, (.review_mode // "n/a")])
  | map({
      gate: .[0].gate,
      execution: .[0].execution,
      review_mode: (.[0].review_mode // "n/a"),
      runs: length,
      blocking_runs: (map(select(.blocking_count > 0)) | length),
      new_findings: (map(.new_findings_count) | add // 0),
      total_findings: (map(.findings_count) | add // 0)
    })
' .corvus/tasks/*/telemetry.jsonl
```
