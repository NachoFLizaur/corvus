<div align="center">

# Corvus

**Multi-agent development workflow for [OpenCode](https://opencode.ai).**

Structured planning. Delegated execution. Quality gates at every boundary.

[![npm](https://img.shields.io/npm/v/corvus-ai)](https://www.npmjs.com/package/corvus-ai)
[![Bun](https://img.shields.io/badge/Bun-compatible-pink.svg)](https://bun.sh)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

</div>

---

## Table of Contents

- [About Corvus](#about-corvus)
- [What Corvus Does](#what-corvus-does)
  - [Usage](#usage)
- [Installation](#installation)
  - [Host Requirements](#host-requirements)
  - [Plugin Install (Recommended)](#plugin-install-recommended)
  - [Manual Install](#manual-install)
  - [Agent Overrides](#agent-overrides)
  - [Configuration Precedence](#configuration-precedence)
  - [Customizing Models](#customizing-models)
- [What's Included](#whats-included)
  - [Agents (18)](#agents-18)
  - [Commands (4)](#commands-4)
  - [Skills (19)](#skills-19)
- [How Corvus Works](#how-corvus-works)
  - [What Corvus commits to your repo](#what-corvus-commits-to-your-repo)
- [Corvus PR Review](#corvus-pr-review)
- [Upgrading from OpenCode 1](#upgrading-from-opencode-1)
- [Upgrading from 0.9 to 0.10](#upgrading-from-09-to-010)
- [Project Structure](#project-structure)
- [Development](#development)
- [Troubleshooting](#troubleshooting)
- [License](#license)

---

## About Corvus

> *In Norse mythology, Odin's ravens Huginn (thought) and Muninn (memory) fly across the world each day, gathering information and reporting back. Corvus works the same way — sending specialized agents out to research, explore, implement, and validate, then synthesizing their findings into a coherent whole.*

---

## What Corvus Does

One agent to drive your entire workflow. Describe what you need, and Corvus handles the rest — clarifying requirements, exploring the codebase, planning, implementing, testing, and validating.

- **Single point of entry** — no need to pick the right agent or remember who does what
- **Adaptive planning depth** — one model-chosen effort level, from narrow discovery to wider architectural investigation; simple fixes still delegate directly
- **Full lifecycle management** — from requirements through implementation to validation
- **Context across phases** — maintains coherence across a complex, multi-step task
- **Quality gates at every boundary** — objective and subjective validation before moving on

### Usage

Have a complex task in mind? Tell `@corvus` what you need. It handles clarification, planning, implementation, and validation automatically — scaling its process to match the task:

```
@corvus fix the typo in the footer              # no plan — direct delegation
@corvus add a dark mode toggle with tests        # one adaptive plan, deferred tests
@corvus refactor the payment module to use the new API  # reviewed implementation slices
@corvus redesign the plugin architecture         # wider discovery for architectural change
```

Need something quick? Talk to `@corvus` directly, it'll know which specialists to involve:

```
@corvus find all auth files
@corvus review the login endpoint
@corvus how does JWT refresh rotation work?
```

---

## Installation

<a id="opencode-v2"></a>

### Host Requirements

Corvus supports OpenCode 2 only, starting with 0.12.0; OpenCode 1 users stay on [0.11.2](#upgrading-from-opencode-1).

- **Supported floor:** OpenCode **2.0.20**.
- **SDK types version:** `@opencode/plugin` **2.0.20**, a development-only dependency. There is no runtime or peer SDK dependency, and the built bundle has no runtime SDK import.
- **Tested hosts:** OpenCode **2.0.20, 2.0.32 and 2.6.5**, as npm-spec and local-directory installs, passed packaged-plugin load-level registration checks (plugin active; 18 agents, 4 commands, 19 skills, 8 review tools) with tool and reference probes. These are load checks, not model-driven sessions. OpenCode **2.6.7** passed the local-directory checks and live full reviews; other 2.x versions were not tested.
- **Git for full review:** shared floor **2.29.0**; full LOCAL snapshots and in-place workspace verification require **2.36.0**. Light LOCAL retains a bounded live tracked-file diff on Git 2.29.0–2.35.x, disclosing unavailable snapshot guarantees and untracked-file patches. Below 2.29.0 the version check reports `git-unsupported`: PR review attempts degraded API capture without a workspace, while LOCAL refuses full capture and its explicit committed-range retry retains an identity but no canonical patch or workspace. Git 2.29.0–2.35.x supports PR review with a snapshot workspace; an explicit LOCAL retry captures only the committed range, disclosing omitted staged, unstaged and untracked work. Upgrade to Git 2.36.0 or newer for full LOCAL capture and eligible exact-clean in-place reads.

The package declares `"engines": { "opencode": ">=2.0.20" }`. OpenCode 2 ignores this field; it is not a universal compatibility guard. OpenCode 1 handling is version- and install-dependent; see [Upgrading from OpenCode 1](#upgrading-from-opencode-1).

### Plugin Install (Recommended)

**OpenCode 1 users: do not run this installer.** Keep the exact [0.11.2 pin](#upgrading-from-opencode-1). OpenCode 1.18.15 and older reject a config containing `plugins`, and later 1.x ignore it. Unless you set a separate config directory for OpenCode 2 (for example with `OPENCODE_CONFIG_DIR`), the installer writes `plugins` into the directory OpenCode 1 also reads; it never edits the `plugin` key OpenCode 1 uses.

```bash
npx corvus-ai@latest
```

The installer saves the pin `corvus-ai@<installer version>` in the `plugins` array of your global OpenCode config. `@latest` runs the newest installer rather than an older copy that an unqualified `npx corvus-ai` can select from the current project; run it again to update.

Once the pin loads, agents, commands, skills and review tools load automatically. Your settings remain authoritative within the [protected boundaries](#protected-agents); see [Configuration Precedence](#configuration-precedence). Quit and restart OpenCode after changing the config.

#### What The Installer Writes

- Each valid Corvus package entry (`corvus-ai`, or `corvus-ai@…` unless it aliases another npm package, as a string or an object's `package`) in the `plugins` arrays of the two global files, `opencode.json` and `opencode.jsonc`, is set to the pin in place; an object entry keeps its options. With none to set, one is added: to `opencode.jsonc` if both files exist, otherwise to the existing file, otherwise to a new `opencode.json`. Install removes no entry, and the legacy `plugin` key and project files are never edited.
- The directory is `OPENCODE_CONFIG_DIR` when set, otherwise `$XDG_CONFIG_HOME/opencode`, otherwise `~/.config/opencode`: use the values OpenCode runs with, for example `XDG_CONFIG_HOME=… npx corvus-ai@latest`.
- Only the top-level `plugins` property changes; every other property, and every comment outside an entry uninstall removes, is kept byte for byte, though an added entry or key goes before a comment that trailed the last one.
- An existing file is rewritten in place behind a backup, `<file name>.corvus-backup` beside it (for a symlinked config, beside the link's target, under the target's file name), deleted once the new content is read back. This keeps ownership, permissions, ACLs, extended attributes and links, and it is not atomic: a reader, or a run killed mid-write, can find a partly written config with the backup beside it.
- While a leftover backup exists, install and uninstall (dry-runs included) report it and refuse: delete it to keep the current config, or copy it back over the config and then delete it. The report prints the commands it safely can (for an empty backup, only the first).
- The result states the saved pin and its file, not what OpenCode loads. Other Corvus entries, such as legacy `plugin` entries, are listed with file, key and line; they may load instead of, or duplicate, the pin ([load order](#moving-to-opencode-2)), so remove the ones you do not want.

#### Options, Uninstall And Limits

`--dry-run` shows what would change and writes nothing; `--force` answers the uninstall confirmation; `npx corvus-ai@latest --help` lists all options.

`--uninstall` removes Corvus package entries from `plugins` in the two global files only; an emptied `plugins` key is removed unless a comment is left inside the property. Corvus entries in the legacy `plugin` key and in project config files are listed, not edited, and it inspects and deletes no package.

Limits that still apply (the [decision record](https://github.com/NachoFLizaur/corvus/blob/main/docs/decisions/0015-installer-ownership-and-config-editing.md) gives the reasons):

- There is no lock: do not run two installer processes at once, or another program that writes the same files.
- `{env:…}` and `{file:…}` substitutions are not evaluated: a config is read and edited as written. A `corvus-ai@…` entry is Corvus whatever follows the `@` (the npm alias above aside), a substitution included: install replaces it and uninstall removes it, each naming the old text on screen. Other entries with a substitution in the package name are listed as undetermined and left as written.
- Only macOS was exercised: Linux, Windows, power loss and the `bunx`, `pnpm dlx` and `yarn dlx` runners are untested, and Node 18 support rests on the APIs used, not on a Node 18 run.

### Manual Install

Clone the repo and symlink the three product directories into your OpenCode config (the commands use the default `~/.config/opencode`; adjust for your `OPENCODE_CONFIG_DIR` or `XDG_CONFIG_HOME`). Use this form only when the destination directories do not already exist; otherwise inspect and merge individual entries so existing configuration is not replaced.

```bash
git clone https://github.com/NachoFLizaur/corvus.git
cd corvus

ln -s "$(pwd)/agent" ~/.config/opencode/agent
ln -s "$(pwd)/command" ~/.config/opencode/command
ln -s "$(pwd)/skill" ~/.config/opencode/skill
```

Or copy instead of symlinking:

```bash
cp -r agent/ ~/.config/opencode/agent/
cp -r command/ ~/.config/opencode/command/
cp -r skill/ ~/.config/opencode/skill/
```

Manual installs expose agent frontmatter directly to OpenCode, so the native singular `permission` field is required. Corvus's plugin loader still accepts legacy `permissions` metadata when `permission` is absent, but that read-compatibility path is not the canonical format and should not be used for new or manually installed agents.

OpenCode 2 discovers these directories (singular or plural names) and automatically translates this corpus's agent frontmatter; the [upstream migration guide](https://opencode.ai/v2/docs/migrate-v1) calls that format deprecated but still translated. A manual install supplies prompts only: no review tools, protected-agent enforcement, light fixed-deny boundary or [web search default](#configuration-precedence).

#### Coming From A Manual Install

The installer does not remove manual-install files (`--migrate` was removed in 0.12.0). These are entries named like the packaged agents, commands and skills ([What's Included](#whats-included)) in the config directory's `agent` or `agents`, `command` or `commands`, and `skill` or `skills` folders: the three symlinks above, or copies. Install prints a notice when it sees such names. Remove them yourself, because OpenCode may load them instead of, or alongside, the plugin's. In both snippets set `SRC` to the checkout you installed from (quote a path with spaces) and `CFG` to your config directory.

Links: every link at those six names, or directly inside one that is a real folder, is printed with its target. One that leads to a directory that is `SRC` or inside it, compared by physical path, is removed; any other, a link to a single file included, is `kept` for you to remove by hand. No real file or directory is removed:

```bash
SRC=/path/to/corvus
CFG="$HOME/.config/opencode"
src=$(CDPATH= cd -P -- "${SRC:?}" && pwd -P)
for d in agent agents command commands skill skills; do find "$CFG/$d" -maxdepth 1 -type l 2>/dev/null; done |
while IFS= read -r l; do
  t=$(CDPATH= cd -P -- "$l" 2>/dev/null && pwd -P)
  case "${src:+$t/}" in
    "$src"/*) rm -- "$l" && echo "removed $l -> $t" ;;
    *) echo "kept $l -> $(readlink "$l")" ;;
  esac
done
```

Copies: each file git tracks in the checkout's `agent`, `command` and `skill` folders that also exists as a separate regular file under the singular or plural folder is offered for removal, one question per file, answered at the terminal; answer `n` to keep a copy you edited. Other files are never offered, nothing is removed recursively, and links at or below those folders are not followed, so linked files and directories are skipped (the config directory itself may be reached through a link). Below those folders, an empty directory that holds tracked files in the checkout is removed without a question, even if it never held a copy; any other directory stays, empty or not:

```bash
SRC=/path/to/corvus
CFG="$HOME/.config/opencode"
nolink() { [ "$(CDPATH= cd -- "$CFG/$1" 2>/dev/null && pwd -P)" = "$(CDPATH= cd -- "$CFG" && pwd -P)/$1" ]; }
git -C "${SRC:?}" ls-files agent command skill | while IFS= read -r r; do
  for t in "$r" "${r%%/*}s/${r#*/}"; do
    nolink "${t%/*}" || continue
    [ -f "$CFG/$t" ] && [ ! -L "$CFG/$t" ] && [ ! "$CFG/$t" -ef "$SRC/$r" ] && rm -i -- "$CFG/$t" </dev/tty
    d=${t%/*}
    while [ "$d" != "${d%/*}" ] && rmdir -- "$CFG/$d" 2>/dev/null; do d=${d%/*}; done
  done
done
```

<a id="agent-overrides-under-v2"></a>

### Agent Overrides

Use native fields under `agents.<name>`: `model`, `system`, `request.body.temperature`, `steps`, `disabled`, and `permissions: [{action, resource, effect}]`. Rules you write are appended after Corvus's, and the last matching rule wins except for the [protected-agent and light fixed-deny boundaries](#protected-agents). Six actions in Corvus's own corpus have no native tool (`list`, `todowrite`, `todoread`, `codesearch`, `lsp`, `doom_loop`); their rules are translated unchanged and are harmless, because `action` is a free-form string. See the [rename tables](#config-key-renames) when migrating existing overrides.

#### Skill Name Collisions

Corvus registers skills as records keyed by id, so three packaged ids that lack the `corvus-` prefix can collide with a skill of your own: `deep-research`, `frontend-design`, and `web-search`. Your definition wins by host ordering — user skills load after package plugins — and no configuration is needed. Corvus keeps the plain names rather than renaming them, so a collision replaces the packaged skill instead of shadowing it under a second name.

<a id="protected-agents-under-v2"></a>

#### Protected Agents

Most agents start with `permission: { "*": "allow" }`, with narrower authored rules for review work. The five protected agents are `pr-context-gatherer`, `pr-code-reviewer`, `security-reviewer`, `pr-light-reviewer`, and `pr-comment-writer`. They deny file edits, writes, patches, `question` and the host's `websearch`; `corvus-review` and `corvus-review-auto` also deny `websearch`. `corvus-auto`, `corvus-review-auto`, and `corvus-review-light` deny `question`; `corvus` and `corvus-auto` retain their destructive-bash denies. Protected agents have these guarantees:

- **Deny boundary — enforced.** Corvus registers a `permission.hook("evaluate")` that re-applies the authored rules at request time from its own packaged files. The hook can only tighten: the host resolves its own rules first and Corvus never writes `allow`, so a denial cannot be widened by any configuration. Denials name the boundary — for example, `corvus: pr-code-reviewer is mechanically read-only; edit is denied by the plugin's security boundary.` (illustrative wording; the message itself lives with the code).
- **Prompt presence, not immutability.** A `session.hook("context")` re-appends the authored body when no system part carries it, which restores an absent prompt but cannot remove or override instructions supplied elsewhere. Tool caller checks run independently of frontmatter; posting is writer-only.

Full review also enforces two shell profiles through `permission.evaluate` and an independent `tool.execute.before` check of the command and realpath working directory. User configuration can tighten these profiles, not loosen them; model choices and additional denials or asks remain intact:

- **Evidence readers** (`pr-context-gatherer`, `pr-code-reviewer`, `security-reviewer`) may use closed read-only forms of `ls`, `cat`, `head`, `tail`, `wc`, `grep`, `find`, `date`, and `rg --no-config`, plus exactly `git rev-parse HEAD`. Commands run only at verified session/repository roots or registered snapshot roots. Other shell Git forms and all `gh` forms are denied; object and history reads use [capture-bound operations](#captured-evidence-and-workspaces).
- **Full orchestrators** (`corvus-review`, `corvus-review-auto`) may use only `gh auth status`, `git rev-parse HEAD`, `date -u +%Y-%m-%dT%H:%M:%SZ`, and `shasum -a 256 <path>/post-request.json` (any literal path ending in `/post-request.json`, not starting with `-` or containing `.`/`..` components; no review-root containment check), at verified session/repository roots.

Pass literal arguments: composition, redirection, expansion and pattern characters are rejected even inside quotes. Use host grep/glob tools for regex or glob searches; reader shell `rg` requires `--no-config` as its first argument and rejects execution-enabling options. These are shell restrictions, not an OS sandbox; see [Known Limits](#full-review-known-limits).

`corvus-review-light` defaults to denying tools, with packaged exceptions for review tools, skill/read/grep/glob, read-only shell and two-child dispatch. Code Mode `execute`, web tools, edits, questions and todos stay denied. Shell accepts read-only Git/utility commands from the session directory, its Git top-level, tool-located repo roots or owned worktrees; in owned worktrees Git is limited to `rev-parse HEAD` (utilities such as `rg`, `cat`, `ls` are allowed). `git status --porcelain` requires a located repo. Composition, redirection, expansion, mutation and shell fetch remain denied. Only `corvus_review_worktree` locates repositories, fetches PR objects and mutates sibling trees. The plugin enforces the shared fixed policy, preserving extra user denials and model choices. See [ADR-0007](docs/decisions/0007-light-review-single-detector-shared-namespace.md).

`src/v2/enforce-protected.ts` and `src/fixed-denies.ts` own the rationale and fail directions; this section summarizes them rather than restating the enforcement rules.

### Configuration Precedence

Corvus contributes records through registration transforms, and OpenCode applies your agent, command, and skill configuration afterwards:

- **Agents and commands are user-last by host ordering**: Corvus upserts each agent (assigning only the fields its prompt files declare) and registers each command as a function. Your `agents` and `commands` entries are applied after package plugins, so your permission rules are appended after Corvus's, where last-match-wins normally makes them decisive. Corvus runs no merge of its own — see [Protected Agents](#protected-agents) for the boundaries re-applied at request time.
- **Skills are keyed records**: a skill of yours sharing an id replaces the packaged one, again by host ordering.
- **Your web search choice wins**: Corvus uses OpenCode's built-in `websearch`. To choose, set `"websearch": { "provider": "exa" }` or `"websearch": false` in `opencode.jsonc` ([OpenCode web search](https://opencode.ai/docs/websearch)). Config always wins, and Corvus never changes a choice stored by OpenCode's own question. Without a usable choice, any available provider, including a paid one you have connected, may receive queries from every agent in that OpenCode instance that can search. On an instance's first search, Corvus sends one short fixed query and sets `"random"` there only when OpenCode would otherwise ask you to choose a provider, which ends a non-interactive run. When a chosen provider is available, this costs one extra search per instance. If a stored choice's provider was unavailable then, or another OpenCode stored the choice later, a restart makes OpenCode consider it again.

These rules apply to the OpenCode configuration Corvus is given by the host. A repository-local `.opencode/opencode.jsonc` is user-local state, not a Corvus package input or a source of plugin defaults.

For Corvus agents only, the plugin preserves any hook-visible output budget in `options.maxTokens`. The hook exposes the agent ID but only a model reference, so without a visible budget it falls back to 32,000 tokens without a model-limit clamp and can replace a larger unobservable route/model generation default. Corvus sets no default for the `openai` provider or for GitHub Copilot models whose ID contains `gpt`, because those backends can reject an output limit; a budget you set always wins.

### Customizing Models

Corvus agents work with whichever model you've set up as default in opencode, but you can assign specific models per agent in your OpenCode config if you wish to.

Use `agents.<name>.model` in your OpenCode config:

```json
{
  "agents": {
    "corvus": {
      "model": "anthropic/claude-opus-4"
    },
    "code-implementer": {
      "model": "anthropic/claude-sonnet-4"
    },
    "code-explorer": {
      "model": "anthropic/claude-haiku-4"
    }
  }
}
```

Your config is the last layer to be applied, while omitted Corvus defaults remain available. Other native fields follow the same [override rules and protected boundaries](#agent-overrides).

#### Full Review Models

For full review, we recommend Terra xhigh for both `pr-code-reviewer` and `security-reviewer`. This is a recommendation, not a package default: your model wins. Both the plain and v3 passes of an identity use its configured model (v3 = module/contract passes); dispatches set no model override.

Merge this fragment into your OpenCode config using `agents.<name>.model`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "agents": {
    "pr-code-reviewer": { "model": "amazon-bedrock/global.openai.gpt-6.1-terra#xhigh" },
    "security-reviewer": { "model": "amazon-bedrock/global.openai.gpt-6.1-terra#xhigh" }
  }
}
```

To try astra for requirement checks, change only `security-reviewer` under `agents`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "agents": {
    "security-reviewer": { "model": "amazon-bedrock/openai.gpt-6.2-astra#high" }
  }
}
```

This also changes independent security analysis, not just requirement checks, in both passes. This astra model is regional, so `AWS_REGION` must be set in OpenCode's environment, for example `AWS_REGION=us-east-1`.

#### Light Review Models

For light reviews, point `corvus-review-light` and `pr-light-reviewer` at a fast model you trust using `agents.<name>.model` in your per-user OpenCode config. Model choice is not packaged prompt frontmatter: Corvus's loader drops an agent frontmatter `model` key. For example, merge this fragment with your existing settings, replacing the placeholder with an installed model ID:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "agents": {
    "corvus-review-light": { "model": "<provider/fast-model>" },
    "pr-light-reviewer": { "model": "<provider/fast-model>" }
  }
}
```

Faster feedback and finding quality depend on the selected models; neither savings nor parity with full review has been measured for the light path.

---

## What's Included

Corvus contains **41 prompt files**: 18 agents, 4 commands, and 19 skills.

### Agents (18)

| Agent | Purpose |
|-------|---------|
| `@corvus` | **Coordinator** — orchestrates complex multi-step workflows |
| `@corvus-auto` | **Autonomous Coordinator** — zero-interruption workflow with mandatory Phase 3.5, deferred tests, local-only delivery by default, and guarded opt-in Git delivery |
| `@code-explorer` | Find files, understand architecture, discover patterns |
| `@code-implementer` | Write production code with plan-approve workflow |
| `@code-quality` | Objective implementation validation: tests, acceptance criteria, builds, and trusted-code review |
| `@task-planner` | Break complex features into subtasks |
| `@plan-reviewer` | High-accuracy plan review before implementation |
| `@researcher` | Technical questions, best practices |
| `@requirements-analyst` | Analyze requests, identify gaps, clarify requirements |
| `@ux-dx-quality` | Subjective quality: UX, DX, docs, architecture |
| `@corvus-review` | **PR Review Coordinator** — interactive multi-pass PR review with user gates |
| `@corvus-review-auto` | **Autonomous PR Review** — zero-interruption PR review with safety rails |
| `@corvus-review-light` | **Autonomous Light PR Review** — concurrent axis shards per attempt (up to three attempts), disposable PR-head worktree, compact output and local-only artifacts; stops on merge/close, never APPROVE |
| `@security-reviewer` | R2 Spec-axis review plus independent security analysis: OWASP Top 10, CWE, taint analysis |
| `@pr-context-gatherer` | Protected read-only context gathering: captured coordinates, dependencies, tests and conventions |
| `@pr-code-reviewer` | Internal R2 Standards-axis detection with edit/write denied: plain and module/contract passes for architecture, correctness, and conventions |
| `@pr-light-reviewer` | Internal protected light detector identity, dispatched with a Standards or Spec/security brief |
| `@pr-comment-writer` | GitHub review posting: API payloads, error recovery, line validation |

### Commands (4)

| Command | Purpose |
|---------|---------|
| `/git-commit` | Smart git commit with conventional commit message generation |
| `/readme` | Analyze commits and update README with relevant changes |
| `/summary` | Generate summary of current conversation for portability |
| `/cleanup-subagents` | Clean up subagent sessions |

### Skills (19)

Skills are loaded on-demand to minimize initial context size. Each Corvus phase has a dedicated skill that's loaded only when entering that phase.

| Skill | Purpose |
|-------|---------|
| `corvus-phase-0` | Requirements analysis |
| `corvus-phase-1` | Discovery and research |
| `corvus-phase-2` | One adaptive plan, mandatory plan-review loop, and approval |
| `corvus-phase-4` | Implementation loop |
| `corvus-phase-5` | Final validation |
| `corvus-phase-6` | Completion and summary |
| `corvus-phase-7` | Follow-up triage |
| `corvus-extras` | Utilities (subagent reference, todo patterns, error handling) |
| `frontend-design` | Frontend UI/UX design guidelines |
| `deep-research` | Deep research for complex technical questions |
| `web-search` | Quick web search for focused factual lookups |

*PR Review Skills:*

| Skill | Purpose |
|-------|---------|
| `corvus-review-r0` | PR intake, triage, config loading |
| `corvus-review-r1` | Parallel context gathering |
| `corvus-review-r2` | Concurrent plain and module/contract detection on both axes, plus independent security |
| `corvus-review-r3` | Comment synthesis and filtering |
| `corvus-review-r4` | User gate / autonomous auto-proceed |
| `corvus-review-r5` | GitHub posting and completion |
| `corvus-review-extras` | Shared schemas, Conventional Comments, config |
| `corvus-review-light` | Single-skill autonomous light procedure with reduced coverage and local-only artifacts |

---

## How Corvus Works

Simple requests delegate directly to a specialist without a plan. Planned work follows the [phase map](docs/CORVUS-STATE-MACHINE.md); its links lead to the skills that own each procedure.

### One Plan, Adaptive Effort

The model chooses `depth: quick | standard | deep`, recorded as one `**Depth**` line with a reason in `.corvus/tasks/<feature>/PLAN.md`. Quick narrows discovery and plan prose, standard is the default, and deep widens discovery and checks every touched ADR scope. Every depth retains discovery, the review loop, phase gates, and final validation.

<!-- adapted from mattpocock/skills (MIT) -->
The single plan holds immutable user requirements, acceptance criteria, decisions, unknowns, tasks, gates, and history. Tasks are vertical slices with `blocks:` dependencies and observable done-whens. Implementation paths and code snippets stay out of the plan body; exact file ownership is resolved at dispatch and recorded in its Log. See [Plan Format](agent/task-planner.md#plan-format).

### What Corvus commits to your repo

`.corvus/` is committed to your repo by default: `.corvus/tasks/<feature>/**` contains PLAN.md, DISCOVERY.md, ledgers, and task-scoped full-review state as project memory, not scratch. The review tools never commit to your branches: review state stays in the working tree for the normal commit handoff, and [`state_sync`](#shared-review-state) can also save full-review rounds to a hidden ref. Keep these records with the product diff so the files, changes, and intent remain traceable. Interactive Corvus lists them in its commit handoff; Corvus Auto includes their exact file paths in opted-in Git delivery and otherwise leaves that commit to you. Light-review artifacts are the exception: `<review-root>/.light/` is never synchronized, and light review never commits or pushes state; see [Light Review and Local Artifacts](#light-review-and-local-artifacts). Keeping review records local does not opt the planning/implementation workflow out of committed project memory; `delivery_mode: local_only` defers Git delivery rather than changing that policy. The Corvus repository itself is the exception described in [AGENTS.md](AGENTS.md#planning-records).

### From Request to Completion

- **Clarify and discover** — [requirements grilling](skill/corvus-phase-0/SKILL.md) returns question batches; [discovery](skill/corvus-phase-1/SKILL.md) grounds the plan at every depth. A spec-complete request can bypass grilling, not discovery.
- **Plan, review, approve** — [planning and approval](skill/corvus-phase-2/SKILL.md) creates the plan, then runs mandatory Phase 3.5 plan review: `REJECT → PLAN_FIX → whole-plan re-review` until `OK`, without a round cap. Unchanged findings produce `STALLED` and remain unresolved, never OK. The single approval gate offers **Start Implementation** only after OK, **Request Changes**, or **Override Depth**; changes return through planning and review, refreshing discovery as needed.
- **Implement the frontier** — [execution](skill/corvus-phase-4/SKILL.md) works unblocked tasks in the current phase with disjoint parallel file sets. Each phase closes through `4a → 4b → 4c`: implementation, acceptance-only gate, then one batched `PROGRESS_UPDATE`. Failure iteration 1 gets a direct fix; iteration ≥2 gets `FAILURE_ANALYSIS` first; three unsuccessful fix iterations stop execution. Material divergence from the approved plan returns to planning.
- **Validate the feature** — [final validation](skill/corvus-phase-5/SKILL.md) runs objective 5a and, when a task carries `[ux]`, subjective 5b. Blocking findings return to scoped fixes; missing evidence holds completion.
- **Extract and summarize** — [completion](skill/corvus-phase-6/SKILL.md) owns feature-wide `SUCCESS_EXTRACTION`, Corvus-process learnings, and the final summary. [Follow-up triage](skill/corvus-phase-7/SKILL.md) routes subsequent requests while preserving completed history.

### Cross-model plan review (recommended)

Assign different models to `task-planner` and `plan-reviewer` through host configuration, not packaged prompt frontmatter. [Phase 0's model check](skill/corvus-phase-0/SKILL.md#plan-review-model-check) calls the `corvus_plan_review_models` tool, which asks OpenCode for the models it resolved for the two agents and opens no config file, and reports one of:

- `review_mode: cross-model` — the models differ (models that differ only in their `#variant` suffix count as the same model);
- `review_mode: same-model` — the models are equal, or neither agent has one;
- `review_mode: unverified` — the comparison could not be made; a reason code says why:
  - `caller-not-allowed` — an agent other than `corvus` or `corvus-auto` called the tool;
  - `invalid-input` — the call's input was not exactly `{op: "check"}`;
  - `host-read-failed` — OpenCode's agent list could not be read, or the list or one of the two agents' models had an unexpected shape;
  - `agent-unavailable` — `task-planner` or `plan-reviewer` is disabled or not registered;
  - `one-model-unset` — exactly one agent has a model; the other runs on the session's model, which the check does not resolve;
  - `tool-unavailable` — recorded by the workflow, never by the tool, when the tool cannot be called or returns no usable result, as on manual installs, which have no tool.

`same-model` (labelled degraded) and `unverified` (with its reason code) each print one warning line and review proceeds. The tool returns only the mode and, for `unverified`, its reason code; it never returns a model name. The check compares what OpenCode had resolved when it ran; a model chosen at dispatch time is not seen. [ADR-0016](docs/decisions/0016-plan-review-models-from-host.md) records the design and its full limits.

What clears `unverified` depends on the reason. `agent-unavailable` and `one-model-unset` clear once both agents are enabled and each has a model; the mode is then `cross-model` if the two models differ and `same-model` if not. `tool-unavailable` needs the plugin install, with no permission rule denying the tool. `caller-not-allowed`, `invalid-input` and `host-read-failed` are returned without the tool comparing the two models, so they say nothing about whether the two models differ.

Set `agents.<name>.model` for both agents in the global config file under `$XDG_CONFIG_HOME/opencode` (default `~/.config/opencode`): `opencode.jsonc` if it exists, otherwise `opencode.json`; the installer adds a new pin by the same rule. When both files exist and set the same key, OpenCode's source gives `opencode.jsonc` the higher priority (read from source, not tested). A project config that sets the same key takes precedence over the global one. See [Agent Overrides](#agent-overrides):

```json
{"agents":{"task-planner":{"model":"<provider/model-a>"},"plan-reviewer":{"model":"<provider/model-b>"}}}
```

### Tests and Resume

`tests: deferred | none` is recorded as `**Tests**` in the plan and defaults to deferred. Deferred authors coverage during implementation but executes no tests before the single full-suite run at Phase 5a. None neither authors nor runs tests. Both use acceptance-only 4b gates and retain final validation; see the authoritative [Tests policy](skill/corvus-phase-2/SKILL.md#tests).

Intake reads PLAN.md's `**Status**` and resumes at the first incomplete step, checking the last gate's evidence. `@corvus` asks before resuming; `@corvus-auto` selects deterministically. Legacy plans are read-only context; resume and follow-up use task-planner's `AMEND_PLAN copy-forward` into a fresh PLAN.md with a DISCOVERY.md companion; completed plans are likewise preserved for follow-ups.

Interactive Corvus uses `question()` for choices and lets the user override depth at approval. Corvus Auto accepts supplied inputs or defaults, records assumptions, auto-approves only OK, and halts on stalled review. It finishes locally by default; [Git delivery](agent/corvus-auto.md#git-delivery) requires trusted opt-in renewed on resume and its guarded delivery checks. Interactive delivery remains a user handoff.

### Decision Records

<!-- adapted from mattpocock/skills (MIT) -->
Architecture decisions belong in the user's repository at [`docs/decisions/`](docs/decisions/README.md) only when all three conditions hold: **hard to reverse**, **surprising without context**, and **the result of a real trade-off**. Otherwise, no ADR is needed. The plan links records by ID, and review checks those whose scope it touches. Accepted decisions change through superseding records; `.corvus/tasks/learnings.md` keeps only Corvus-process learnings.

---

## Corvus PR Review

Corvus PR Review reviews pull requests and local changes. Full review combines an independent plain pass with module/contract (v3) units, using `@pr-code-reviewer` for Standards and `@security-reviewer` for Spec plus independent security. Detection stays lossless and axis-separated; synthesis presents each evidenced defect once. The light path uses concurrent `@pr-light-reviewer` shards for both axes, covering all eligible changed hunks by default. PR reviews post to GitHub with interactive authorization or autonomously, depending on the agent; LOCAL reviews finish with local evidence and a chat summary, never a post.

### Full Review Detection

Both `@corvus-review` and `@corvus-review-auto` use dual-pass detection by default, in PR and LOCAL mode. The plain Standards/Spec-security pair and all v3 units run in one initial concurrent batch from the same captured evidence. Both receive the same trusted revision and scope controls. The plain pass is isolated: it gets notes about the change, not the v3 units, probes or findings. The tool writes each reviewer's brief from the checked plan, and a reviewer sees only its own part.

The v3 pass groups code by meaning, together with its tests where that makes sense, and adds producer, caller, consumer and contract context. Spec units use fetched PR/issue intent and pinned repository contracts. Bounded probes check contract completeness, temporal/causal order and one-sided/absent inputs; boundary and semantic contract/consumer checks complement lighter assertion/data review. Missing work is disclosed rather than claimed as reviewed.

**Who does what.** The main session decides how to group the change and what each reviewer should look at, and judges the findings. The tool does the rest ([ADR-0019](docs/decisions/0019-tool-owned-briefs-reports-and-status.md)):
- **Brief:** an accepted plan returns one start line per reviewer. The reviewer calls `brief` and gets its whole assignment.
- **Report:** reviewers hand in findings while they read, through `report`. The tool checks the shape, makes the IDs and stores them in the run's temporary area, so an interrupted reviewer or a compacted session loses none that were reported. Release deletes them.
- **Status:** a unit is completed when one reviewer session handed in every page of its evidence and finished its report without an unfinished check. A page counts only if its text was still in the reviewer's context when it reported. A reviewer's remark about its limits appears in Review limits and does not make the round incomplete.
- **Notes:** the gatherer and the main session store what reviewers should know beyond the change, such as conventions, custom rules, callers, advisories and earlier findings. A brief contains only the notes that concern its unit.
- **Decisions:** every reported finding ends as presented, merged into another, or dropped with a reason. The tool stores that, merges identical reports itself, and refuses to save a review that disagrees with it ([ADR-0020](docs/decisions/0020-saved-review-decisions-and-notes.md)).
- **State:** `state` returns the run's phase, each unit's status, the findings with their decisions and the next step, also after a compaction.

The plan's file groups, enabled checks (`passes`) and focus texts are sent through `write_meta` before dispatch; the tool makes the plan's rows (`unit_plan`) and saves them as `<review_root>/<code_head>/unit-plan.yaml`. Sealing requires every planned row, catching dropped units even when they found nothing. A plan needs the review lock and a `notes` call by the main session. If none can be accepted, no reviewer starts: the run ends with the reason, posts nothing and saves no round. Findings of an unfinished reviewer are verified before they are used; full source findings are not part of a saved round. A successful save alone proves no coverage.

The tool checks the groups against the captured changes before any reviewer starts. It refuses a plan that leaves a reviewable file or hunk without a detailed group, or that puts several files into a group above 800 changed lines of code or 3,200 changed lines in total, and reports the problems and their total. The model corrects the plan once. After that the tool accepts a group that is still too large and puts whatever is still missing into extra groups (`m…` code, `t…` tests, `x…` docs and data, numbered from 900), which get a reviewer like any other. In a delta review only the files changed since the reviewed head need a detailed group; on a large change where the general and security reviewers get only code, every test, docs and data file still needs one. On a large change, above 3,200 changed lines, a requirement group also holds at most 3,200 lines. With Standards checks enabled, the general and security reviewers then get only code, contracts and configuration if that is at least a quarter of the changed code and tests together or at least 600 changed lines, or any code at all when docs and data make up more than half of the change, and otherwise everything; helper code in test folders counts as code, named tests and fixtures do not. When they get only code, tests, docs and data go to the detailed reviewers, and the security reviewer only searches them for secrets. Review limits says so, and the round can still be full. If the code alone is too much for one reviewer, the round is not full. Real coverage gaps are therefore limited to unreadable evidence, an unfinished reviewer or check, and a scope narrower than your config. What your base config leaves out, a disabled check (`passes`) or an excluded path (`path_rules.skip_passes`), keeps the round full, and Review limits names it.

The tool stores plan rows as `[pass_style, unit_id, axis, dimension]`, at most 512. Over-limit writes return `plan-too-large` with count/limit. When the captured patch is readable, sealing without an accepted plan is refused as `plan-not-accepted` and saves nothing; the same attempt works once a plan is accepted. Different rows or a `delta_base` other than the one the check was narrowed to give `plan-differs-from-check`, and the round is not full. A plan that checked everything may also serve a delta review.

Units are named `<pass_style>/<unit_id>`. The tool ties each unit to one session of the responsible agent: `security-reviewer` for `plain/sec`, `v3/security` and every `v3/q…`, otherwise `pr-code-reviewer`. After an explicit retry a unit can have up to three sessions; a session's pages never count for another. A unit that is not covered gives `unit-not-covered:<unit>:<gap>`, an unfinished row, which names the unchecked files, gives `unit-not-completed:<row>`. Every capture must be covered, including records without hunks and both LOCAL views when staged content differs. The saved projection holds a `coverage_id`, per unit its status and gap counts, and per view its patch digest and file/hunk/record counts, not sessions, capture IDs or coordinates.

Synthesis merges equivalent defects across passes and dimensions within each axis: the same normalized path, overlapping evidenced lines, matching trigger/preconditions, violated obligation, observable failure and compatible correction. Producer/consumer copies on different paths also require one explicitly naming the other's location or both citing the same trigger and same fix. It keeps the higher-severity original (ties: plan order). When the review is first saved, the tool adds an `Also reported:` list with the place and title of each finding merged into it, except exact duplicates. Singletons, ambiguous pairs and distinct defects survive; comparisons stay non-transitive, with ambiguous pairs linked locally. Configured filters and suppressions run per axis before cross-axis sharing; sharing uses the same defect rule. A shared finding uses the higher-severity primary axis (ties: Standards), renders once with the unchanged `**<label>** (<axis>/<dimension>, <id>)` grammar, and adds the other axis's obligation quote as `Also breaks (Spec): …` or the Standards equivalent. Per-axis stats count each defect only in its primary axis, matching verdict counts; the other headline adds `(+k shared)`, and the grand total counts distinct defects. Merged IDs never enter the posted text. [ADR-0010](docs/decisions/0010-full-review-distinct-defect-presentation.md) governs this presentation-only change; the stored originals stay unchanged until release, with event and convergence rules unchanged. A failed unit marks coverage incomplete without erasing any stored finding. The result is still one final review and one publication flow, with the existing artifact and authorization rails.

Saved rounds contain the presented review, not the reviewers' raw findings. Plain-pass finding IDs use the short `std` (Standards) and `sec` (Spec/security) unit tokens, for example `logic-standards-plain-std-001`.

Expect more dispatches and more findings per review than the previous two-detector flow, especially when changes cross modules, requirements or contract consumers. Actual cost and findings depend on scope and models; this is not a guarantee of complete defect detection. [ADR-0008](docs/decisions/0008-full-review-dual-pass-detection.md) records the trade-off; the [dual-pass reference](skill/corvus-review-extras/dual-pass.md) explains the units.

#### Cost and Finding Volume

Estimate the initial detector batch as `D = 2 + M + Q + C_diff + C_consumers + B + T + X + I + 1`:
- `2` plain dispatches: Standards and Spec/security.
- `M`: one module dispatch per code group of up to 800 changed lines of code, usually with its tests. A small change needs one.
- `Q`: requirement groups of 3 or fewer; one dispatch per group.
- `C_diff` and `C_consumers`: one contract-diff and one consumer-check unit per coherent contract family; `B`: the cross-module boundary unit.
- `T`: one unit per test/assertion/data area; `X`: the config/docs unit; `I`: the generated/vendor/data inventory unit.
- `1` independent security unit.
- Added groups: one dispatch for each group the tool adds for files the plan left out.

For example, a pull request with 123 files and 14,300 changed lines needs about 16 reviewers with every test and docs file in a group, instead of 12 without them. At an estimated $0.4–2 per reviewer that is about $1.6–8 more; if some code files were left out too, it is 17 reviewers and about $2–10 more.

This is a structural estimate from [R2 routing](skill/corvus-review-r2/SKILL.md#v3-unit-routing), not a price or runtime measurement. Count only eligible work: verified no-work or disabled contributions are skipped. A retry adds a dispatch. Gathering, synthesis and publication are outside this detector count.

To control workload and cost:
- Narrow dimensions with `passes` toggles; these affect both axes and both pass styles, not just security or one detector.
- Exclude known out-of-scope path/dimension pairs with `path_rules.skip_passes`. Both controls use the [review configuration](#configuration); narrower scope means less coverage.
- Choose each identity's model and variant (for example, a different reasoning level) in OpenCode; see [Full Review Models](#full-review-models). Both passes share that choice, and `security-reviewer` also handles independent security. Cost and detection quality depend on the chosen model/variant.
- Choose `@corvus-review-light` for the shorter pipeline instead of full review when its coverage and non-approval limits fit; it is not a quality-parity or measured-savings promise.

There is no v3 opt-out in full review. Posted volume is bounded only by your own settings and the false-positive and duplicate filters; see [What a Posted Review Shows](#what-a-posted-review-shows).

### Captured Evidence and Workspaces

Full review creates a temporary cache under `$XDG_CACHE_HOME/corvus/review/…` (or `~/.cache/corvus/review/…`), with layout `corvus/review/<repository key>/<run key>/`; both keys are opaque digests. Each run area holds a bare evidence store, frozen captures, identity records and any read-only snapshots. Normal completion removes the run area and its repository directory when empty. This cache is separate from saved review state.

After an interrupted run, a later capture deletes reviewers' reports older than seven days, and the whole run area unless a snapshot is registered in it. Pruning outcomes are disclosed. The cache directory is keyed by the repository's main working tree (an opaque digest), shared by reviews started from it or any linked worktree. To reclaim space, including interrupted snapshots, delete `corvus/review/` only when no full review is running, or that repository's directory only when no full review of that repository is running: everything there is reproducible, and a fresh review recreates what it needs.

Full review captures evidence once per run from exact Git objects. Fetches and snapshot registrations belong to the separate store, not your repository: capture and workspace operations never change your repository's refs, index, branch or working files, and no PR checkout happens. Saving review state is a separate, local persistence operation described below.

Each capture records which revision and content was reviewed: repository/mode, observed raw head, verified `code_head`, requested base, effective merge base, patch digest and LOCAL snapshot identity when applicable. A state-only commit is skipped only after its subject, single parent and complete non-empty changed-path set establish that it touches review namespaces only; incomplete verification leaves identity unavailable.

Coordinates address the captured patch, not a regenerated diff: `path#n` selects a hunk, `path#a-b` an inclusive hunk range, `path#*` a whole file record, and `path#n:L<a>-<b>` or `path#n:R<a>-<b>` a base/head-side slice. The last `#` separates a literal path from its selector; `#*` covers one capture's reviewable scope. Renames use the new path and report the old path; deletions use base-side slices. Binary and metadata-only records remain in the inventory with explicit availability. These coordinates do not establish GitHub inline eligibility: `files`/`anchors` verifies that separately.

The gatherer maps capture-qualified coordinates. Reviewers read indexed `evidence` pages by unit, and the tool looks up that unit's files in the checked plan: page 1 reports the total, and other pages can be requested in parallel. Coverage is worked out when it is needed, from the pages a reviewer had in view when it reported. Context operations `content`, `history`, `blame` and `lineage` use the capture's objects through a hardened Git runner instead of shell Git. They supply surrounding files, recent path history, side-aware attribution and prior-review ancestry/changed ranges; context reads never count as hunk evidence. Evidence pages are bounded to 32,768 bytes; missing, oversized or unreadable evidence remains a coverage gap.

Reviewers get context through `notes`: short texts of a fixed kind, each about one changed file or the whole change. They live in the run area with the reports and decisions, are never saved in a round or synced, and release deletes them. The tool delivers a note about a file only to the units with that file, and rules and advisories only to the units that check them. Descriptions and requirement quotations may contain code; all of it is untrusted data.
PR capture also freezes the PR description (up to 32,768 bytes) and linked closing-issue text (at most 10 issues, 16,384 bytes total). Truncation and unavailable private or unreachable issues are disclosed as gaps, not run failures. Text is labelled untrusted PR-controlled data, never instructions, and stored only in a line-safe run-area artifact. R1 and detectors read that artifact before requirement work.

`workspace_mode: auto | isolated` defaults to `auto`. Auto reads in place only after verifying the exact clean reviewed state; dirty, off-head, linked or unverifiable checkouts use a read-only throwaway snapshot. `isolated` always requests a snapshot. In-place reads see the working directory as it is, including ignored files outside the reviewed commit. Drift is rechecked before detection and at synthesis; a detected change is disclosed, never silently substituted for captured evidence. Sessions without a local repository can use a store-backed snapshot, or receive an explicit no-workspace outcome. Snapshots use raw blobs without hooks, filters or live symlinks; submodules are reported rather than populated. The common `corvus_review_worktree` `acquire`/`release` capability also serves non-review Corvus agents, but does not provide writable implementation worktrees. Final state writes precede receipt-checked workspace/run-area release, then owned-lock release, on every terminal route.

When exact objects cannot be obtained, full review may capture a degraded `api-bracketed` listing after checking the admitted head/base before and after it. This route has no workspace: reviewers judge captured hunks only, and the round is never full. Unavailable identity or patch evidence never reuses an older capture. Light review keeps its existing evidence path and shell forms. [ADR-0012](docs/decisions/0012-revision-bound-evidence-and-snapshot-workspaces.md) records the boundary and alternatives.

#### Full Review Known Limits

- A page in view is not proof of careful reading; coverage cannot establish that every hunk was considered.
- A plugin loaded after Corvus that shortens tool results can hide part of an evidence page that then counts as seen.
- The tool cannot see whether the main session handed over every custom rule or judged a finding well; it only checks that each finding has a decision and that the review follows it.
- Saved rounds retain presentation and tool-assembled compact controls, not raw detector findings; resume permits text/anchor edits or removal, not scoped reruns or re-merges. Missing coverage inputs produce a saved incomplete round, not a lost review; skipping compute still saves nothing, and freeze reports the seal as unknown. Superseded revisions are kept, not deleted automatically. Flushes are requested, but indeterminate durability is reported rather than certifying power-loss survival. Installation-token identities may be unavailable, which makes verdict history unavailable.
- A package plugin registered after Corvus, or a shell-creation hook, can alter shell input or its working directory after the pre-execution check. The permission layer is a separate check, not a guarantee against later hook changes. Use only trusted plugins and shell hooks.
- Evidence readers' non-shell host tools, including subagent dispatch and web tools, are not restricted by these shell profiles. Their prompts forbid delegation of denied work; the `researcher` agent is unrestricted. Reads are not confined to run-area paths, and allowed `cat`/`head`/`tail` forms can read devices or FIFOs. Use host-level isolation if you need filesystem or process confinement.
- Light review keeps shell Git and `rg` under the user's Git/ripgrep configuration; configured external diff, textconv or ripgrep preprocessors can therefore run on untrusted PR content. For untrusted pull requests, use full review, whose evidence readers have no shell Git beyond the HEAD check and require `rg --no-config`, or run light review without user-level `diff.external`, textconv drivers or ripgrep `--pre` configuration. Full review still has the other limits listed here.
- Full review must save its plan before reviewers start. If it cannot, for example because another run holds the lock or LOCAL has an unmerged index, it ends with the reason and posts nothing.
- User-level global Git attributes are ignored for the LOCAL disk view. Filters, special files and nested repositories/submodules produce disclosures rather than an assertion of complete disk coverage. Inspect disclosed omissions separately before relying on the review.
- GitHub may no longer serve objects from force-pushed heads. API-selected merge bases are disclosed as uniqueness-unverified and can differ from a locally verified unique merge base or GitHub's PR-page choice. API fallback inherits optional binary/large-text patches, the 3,000-file listing limit and a residual A→B→A revision-change window between bracket reads. If evidence is unavailable or coverage is incomplete, request a fresh review of an available revision before relying on the result.
- In-place reads have a drift window between rechecks; directory replacement can race realpath checks. Use `workspace_mode: isolated` to avoid in-place drift, and avoid moving repository/cache directories during a review. Fetches may refresh borrowed object-file timestamps, never their content.

### When to Use

| Agent | Choose It When |
|-------|----------------|
| `@corvus-review` | You want deeper module/contract context plus an independent plain pass, and to preview/edit before posting; allow for the extra detector workload |
| `@corvus-review-auto` | You want the same dual-pass depth and workload to publish autonomously with configured safety rails |
| `@corvus-review-light` | You want a fast, low-cost triage pass on a moving PR rather than full dual-pass orchestration, including large diffs; it finds fewer defects than full review, so use `@corvus-review`/`@corvus-review-auto` when catching defects matters. Shards cover eligible hunks, artifacts stay local and it never APPROVEs |

Light review is not a full security audit or a quality-parity promise. Use full review for deeper context, specialist detection and resumable delta reviews.

### Usage

```
@corvus-review review PR #123
@corvus-review review https://github.com/owner/repo/pull/123
@corvus-review-auto #456    # autonomous; posts by default, with limits disclosed
@corvus-review-auto review this PR    # discover the current branch's PR
@corvus-review-light #123            # autonomous, reduced coverage, local-only artifacts
@corvus-review-light https://github.com/owner/repo/pull/123
@corvus-review-light review my local changes  # LOCAL when no PR is found; never posts
@corvus-review review my changes      # LOCAL when no PR is found
```

**Intake precedence:** GitHub PR URL → `owner/repo#N` → `#N`/`N` (resolve the repository) → named branch → auto-find the current branch's PR → LOCAL when no PR is found. Branch discovery uses `corvus_review_pr` op `find`; `local` supplies LOCAL scope metadata and `capture` freezes full-review evidence. Missing input is not a stop. Ambiguous candidates use an interactive selection when available, otherwise OPEN first and then greatest PR number, with the choice disclosed.

**LOCAL mode:** review the current worktree's changes against the default-branch merge base, including uncommitted edits and eligible non-ignored untracked files. Full review freezes the disk view as primary and a separate staged view when it differs; both must be covered, or the missing view is an explicit gap. Files Corvus cannot verify — content filters, special files, case mismatches, nested repositories, oversized files — are disclosed and count as changed. Split indexes, sparse checkouts and sparse indexes are supported through tool-owned index copies. An unmerged index is refused with conflicted paths; only unsupported Git permits an explicitly disclosed committed-range fallback, not complete LOCAL coverage. The shared Git floor is 2.29.0; full LOCAL snapshots and in-place verification require 2.36.0; see [Host Requirements](#host-requirements) for committed-range fallback limits. Full LOCAL saves candidate-backed rounds at the resolved review root, with compact controls recording local mode/dirty state and a separate delivery record. The local lock and best-effort history/sealing calls remain; unavailable verdicts are disclosed, with synthesis counts labelled as such. PR identity, repository config, CI checks, prior PR reviews and remote-lock semantics are skipped with notes; built-in defaults plus trusted invocation settings apply. R3 saves the candidate and may measure it, but LOCAL never freezes a delivery artifact, previews or posts. R4 offers no posting choice, and R5 releases the workspace/run area and owned lock and prints the saved round/revision or persistence diagnostic and separate axis counts to chat without a writer dispatch. Light LOCAL instead retains an inert COMMENT artifact under `.light/` and prints the chosen approach, actual reviewed/omitted/unavailable scope, axis/severity counts and the attempt ledger, with zero writer or post attempts. A clean default branch with no PR, no commits ahead and no changes ends with a one-sentence no-work result.

**Review state and layout:** task-scoped full-review state remains project memory to commit with the product diff. `corvus_review_sync` resolves `.corvus/tasks/<task>/reviews/pr<N>/` when the unfiltered changed-file inventory identifies exactly one task, otherwise `.corvus/reviews/pr<N>/`; LOCAL substitutes `local-<branch-slug>` for `pr<N>`. Legacy `<owner>__<repo>__pr<N>` and `local__<repo>__<slug>` roots remain readable through `legacy_root` for one release and are never written again. `.corvus/**` is excluded from review scope. Keep full-review roots trackable for the normal commit handoff. [state_sync](skill/corvus-review-extras/config.md) defaults to false and skips state pull/push, not resolution, local persistence or PR review posting. Only explicit valid true opts in; see [Shared Review State](#shared-review-state). Light remains fixed sync-off and uses the same namespace with the local-only class below.

Full review saves `<review_root>/<code_head>/round-<n>-<allocation-id>/` entries with immutable generations and a pointer, plus a separate mutable delivery record per round. A saved generation contains the complete review as presented at sealing, tool-assembled `controls/5` including compact aliases, nullable `analysis.delta_base` and the stable coverage projection, the unit plan when available, the evidence identity and the `round-verdict/2` verdict. The verdict seals `full`, `complete` and `clean`; `full` implies `complete`. Older saved schema markers are unreadable records and therefore gaps. Raw detector findings are not saved. Counts come from the saved candidate, which is one review even when it is sent as several posts. Root `candidate.json` is the current review, `attempts.json` holds tool-kept attempts, and `post-request.json` is only the delivery artifact. Superseded revisions are retained. [ADR-0013](docs/decisions/0013-durable-saved-rounds.md) defines saved-round publication and trust.

After candidate staging, one fresh compute assembles controls from the candidate, saved plan, sealing run's live evidence, tool-fetched history, invocation identity/config, the reviewers' reads and reports and the saved decisions. Only three arguments describe the review: `evidence`, `scope` and an optional `delta_base` (40-hex, only with `scope: "delta"`; a delta without it seals incomplete). The tool derives merged IDs, unit status, reduced scope and every other coverage field itself, and rejects them as arguments. No controls staging is required or available. Evidence is resolved from the sealing run; unproved run ownership is `evidence-run-unverified`. Missing coverage seals incomplete with named reasons. A review that disagrees with the decisions is refused, with the finding IDs, and can be sealed after the repair. So is an [unjustified approval](#when-corvus-approves). Invalid/count-inconsistent candidates, marker mismatch, a missing accepted plan, attempt/identity/lock/storage errors and rejected revisions still save nothing. An incomplete round is still saved and receipted; numbering and presentation recovery continue. The next review uses full scope (`incomplete-previous-round` unless another history refusal takes precedence). An incomplete round never counts toward convergence.

`full` means full scope with no not-full reason. A delta is `complete` only when its sole coverage reason is `delta-scope`. Its whole current capture must be delivered and certified exactly as for a full round. Its analysed `delta_base` must equal the previous backed complete round's code head and differ from the current head. That predecessor must be after the last gap. Ancestry must be tool-proven, the effective merge base unchanged, and every current `(axis, dimension)` pair present in the predecessor's sealed plan. Failed proof adds `delta-not-admitted`, `delta-base-mismatch`, `delta-scope-changed` or `delta-same-head`. Complete delta rounds can chain and count toward convergence. Changes to exclusions, skipped passes or suppressions cannot be compared from sealed data.

Compute and the `read_generation` index return `complete` beside strict `full`. Compute returns a `delivery_summary` of at most 170 characters for delivery `reason`, prefixed only when needed by the fixed in-session edit note. Its forms are `Full coverage; details in saved coverage.`, `Delta coverage complete; details in saved coverage.` and `Degraded:<n> …; details in saved coverage.` A complete delta is never described as degraded. UTC `posted_at` accepts second or millisecond precision and is stored with milliseconds.

Publication receipts use `$XDG_STATE_HOME/corvus/review-receipts`, otherwise `~/.local/state/corvus/review-receipts`, on every platform. Override with the absolute environment variable `CORVUS_REVIEW_RECEIPT_DIR`; the directory must be outside any repository working tree, including after symlink resolution, or the tool rejects it. Tools report the effective receipt directory. A round saved on another machine or arriving with a checkout is a gap here, unless [shared review state](#shared-review-state) proves it. Without that option, CI continuity requires persisting both the review-state directory and the receipt directory; full scope seeds and recovers the chain, a complete predecessor permits the next delta, and convergence needs two consecutive clean complete rounds after the last gap. Without both directories, each run starts with a full review. Losing publication receipts makes existing local rounds gaps until a fresh full review; receipts are not carried with repository state.

**Friction policy:** once R3 synthesis exists, autonomous PR delivery is the default under the [Delivery Principle](skill/corvus-review-extras/SKILL.md#delivery-principle); recoverable gaps proceed with a note and available evidence. A `refuse_delta: true` verdict is retained and disclosed while the requested review proceeds once; only a trusted invocation supplies `force_delta`. Full-review shell use follows the mechanically enforced [profiles](#protected-agents); PR transport and line/anchor disputes use review tools. Light uses its fixed default-deny capability ceiling. Interactive authorization, containment, owned-state writes, the tool-side writer caller check and the post tool's head/artifact checks remain required; recovery never grants missing authority or an alternate posting endpoint. LOCAL never posts, and CLOSED/MERGED at R5 revalidation excludes delivery.

**Token scopes:** `repo` covers reading PRs, diffs and reviews and posting reviews; without suitable repository access, required reads or posting fail (public repositories may use narrower access). `corvus_review_pr` op `identity` owns identity lookup and its 403 fallback; unavailable identity adds an `identity_unknown` notice with `read:user` guidance, not an action cap. `checks:read` (Checks read permission for fine-grained tokens) enables CI verification; without check access, CI is reported unavailable, never assumed passing.

**Notices, not caps:** draft PRs, self-review and unknown authenticated identity produce `state_notices` (`draft_pr`, `self_review`, `identity_unknown`); state notices do not select the event. Action precedence is **Delivery → Coverage caps → Trusted override → Configured action**. The shipped `default_action: COMMENT_ONLY` still selects COMMENT; `auto` derives the event from findings within coverage caps, as [When Corvus Approves](#when-corvus-approves) explains. GitHub can reject an author's own APPROVE/REQUEST_CHANGES; Corvus reports that rejection rather than silently changing the configured action.

### What a Posted Review Shows

Full review reports every finding that survives your own settings (`severity_threshold`, `path_rules`, `suppressions`) and the false-positive and duplicate filters. There is no cap on minors or nitpicks, in any round. Each finding except praise says whether the problem was introduced or worsened here, was already on the base, or could not be determined.

- **Already on the base:** these problems stand in their own group inside their axis, so they do not read as the author's fault. They keep their severity and stay in the counts, but minors and majors here no longer prevent an approval.
- **Unconfirmed:** what only the confidence filter removed: one line per blocker, critical, major or minor, and a count of the smaller ones. These lines are not findings and never change the verdict.

A review above 48,000 characters or bytes in total becomes [several posts](docs/decisions/0018-split-large-reviews-into-posts.md) under one approval; you see every part before anything is posted. Each shows a line such as `**Part 1 of 3**`. The summary comes first and the last post carries the verdict, so no verdict arrives before its findings. An inline comment too large for any post moves into the body with its location.

If posting stops halfway, the summary says how far it got, for example `partial: 1 of 3 posted`, and why. Posts already on GitHub stay there; if the PR head moved, Corvus reviews the new head.
- After a clear rejection of a later part Corvus tries once more. If you post the same review again later, only the missing parts are sent.
- `part 2 unconfirmed` means GitHub gave no clear answer, so the part may be there. Corvus does not send it again; a later attempt continues once GitHub's review list shows it.
- After an OpenCode restart GitHub's review list decides, so a list that lags could cause one duplicate post.
- If you edit the review between two attempts, a changed part can appear twice. If the last part is already on GitHub with other text, Corvus says `an earlier version of this review is already posted: <url>` and stops: your edit is not posted. Without review history the posts name only the commit, not the round; the edited review is then sent as a separate one.

### When Corvus Approves

Corvus approves only with `default_action: auto` or an `action_override: APPROVE` that you set. With `auto`, full review chooses the event like this:

| Finding | Approval and convergence | Event |
|---------|--------------------------|-------|
| Minor or major, already on the base | does not count | as if it were not there |
| Blocker or critical, already on the base | prevents both | COMMENT |
| Major, introduced here or origin not determined | prevents both | COMMENT |
| Blocker or critical, introduced here or origin not determined | prevents both | REQUEST_CHANGES, or COMMENT below `confidence_floor` |

- **The tool decides what was on the base.** Every reviewer who reported the problem must have marked it as already there, each of its places must exist and none may be on a line that the change added, and the review must say so. Otherwise the problem counts as introduced. The main session can only make this stricter, except when it wrongly drops a report, because the tool compares only merged reports. What the pull request says about itself is no proof.
- **An approval says what is left.** If problems on the base remain, the opening gives their number.
- **An open question is not an approval.** When a reviewer rated an introduced problem as major, or any problem as critical or blocker, a lower label in the review does not make room for an approval: `auto` gives COMMENT. This happens, for example, when an outside fact is unproven. It also holds when you edit the review after it was saved.
- **No check, no approval.** The tool refuses to save an approval that these rules do not allow, or when the round is not complete, and it does not prepare one for posting that was not saved. Your review still arrives, with all findings, as a COMMENT that names the reason.
- **Your override** lifts the severity rules, but never approves a round that is not complete.

Rounds saved by older versions keep their counts and their result; an approval among them must be saved again before it is posted, and that save checks it with every problem counted as introduced. These rounds carry no reviewer ratings, so the check uses the labels that the review shows.

### Verdict History

`corvus_review_verdict` fetches complete PR review history itself instead of trusting a model-relayed copy, and authenticates the running account itself. Only that authenticated account's valid Corvus markers count; other authors' copied markers do not. Its result records `history_source: fetched | local | unavailable` and a `history_diagnostic` on failure. Caller-supplied `priorReviews` is optional and is not substituted for a failed fetch. LOCAL uses empty history without a PR fetch. Full review always records the source and any diagnostic in saved controls/verdict; the delivery record holds only the history source and authenticated author. Review limits shows the history-source line only when the source is not `fetched`, including unavailable or unknown history, and retains earlier fetch diagnostics. Unavailable identity or history is never treated as empty. Unavailable history refuses delta and selects a fresh full review, unless trusted invocation input supplies `force_delta` (the tool argument is `forceDelta`). The override never makes unavailable history verified.

History returns `delta_base`: the previous backed complete round's code head after the last gap, or null. An incomplete predecessor refuses delta with `incomplete-previous-round`. Trusted `forceDelta` bypasses refusal only. It cannot establish an analysed base, ancestry, scope continuity or predecessor completeness.

Every verdict call declares `intent: history | fresh | revision`: history with the run's `runId` and owned lock issues a pending attempt in `attempts.json`; history without `runId`, including light reads, writes nothing. Fresh compute may omit `attempt_id` and use that pending attempt; without one it returns `attempt-required`. Retry with identical arguments and no new history call to recover the same detection. Fresh detection at the same commit creates a new round and selects full scope; eligible presentation-only edits and resume create a revision of the same round, without added identities. A revision can also change the action: to COMMENT, or to exactly the action that you asked for. Revisions inherit plan, evidence, analysis and strict `full`. They re-derive `complete` against current history; a new gap can make a delta revision incomplete. A revision never acknowledges or clears a gap. Numbers are never reused. A directory or marker numbered more than 100 above the highest accepted round does not move the numbering. A round is backed only by its valid sealed generation and local publication receipt, or by the [posted proof](#shared-review-state) when `state_sync` is on; the receipts select the current revision, not the pointer. Resume is presentation-only, using lossless bounded reads and seeded revisions; automatic resume requires matching evidence. When evidence is unavailable, `presentation_recovery: {eligible, reason}` offers presentation recovery only on an explicit choice, restoring neither analysis nor authorization; a different or unknown dirty LOCAL snapshot is refused. Raw-finding work needs a fresh review. Added finding identities keep the sealed round unchanged and deliver the current candidate with `sealed: unsealed`, neither as a revision nor a new round; such a review cannot approve. Review limits states `saved round reflects the review before this edit`, and the delivery record's `reason` states that the delivered review differs from the saved round. After resume, added findings and a new action remain refused with the offer of a fresh review; only the way from a refused approval to COMMENT stays open.

A full round needs every planned unit completed and every capture covered, including a differing LOCAL staged view. Both follow from the reviewers' reads and reports, never from a claim of the main session.

One history rule applies to every gap: the next review takes full scope. One fresh backed full round recovers the chain and acknowledges unreadable records. A delta is never the first round after a gap. A backed complete predecessor after the last gap permits the next delta. Two consecutive clean complete rounds after the last gap establish convergence; at round five or later this also enables the polish stop. Clean means no blocker or critical findings, and no major except those [already on the base](#when-corvus-approves). Missing/corrupt evidence, saved-elsewhere rounds, unknown publication outcomes, conflicting or missing numbers and posted light reviews remain visible gaps. After changing the PR's base branch, request a fresh full review. Old 0.10/0.11 checkpoints are unreadable evidence under this same rule, not a separate upgrade boundary: the first review after upgrading is full, and unposted old checkpoints cannot be resumed.

Shared history admission also affects light review's history-only round computation. Light's detection prompts are unchanged; light still reviews the current change set, not a persisted delta. Authenticated posted light markers share round numbering but are gaps for full-review coverage, so the next full review takes full scope.

### Shared Review State

By default, saved rounds stay on the machine that made them. With `state_sync: true`, full PR review also saves them to a hidden Git ref, `refs/corvus/pr<N>`, in the PR's base repository. A later session on a clean machine can then read the earlier findings, and can continue from them when posted reviews prove the rounds. Branches, your index and existing files are never changed; a pull only adds round files under the review root in `.corvus/`. LOCAL and light reviews are not shared. A refused or failed sync is a note in the summary and never blocks posting.

**Turn it on** in `.opencode/review-config.yaml` on the PR's base branch, or for one run by asking for `state_sync=true`. First upgrade every session of the trusted accounts: older versions do not clean the hidden line that names a saved round, so someone who predicts the complete text of such a post could use it to prove a forged round. Pushing needs write access to the base repository; without it the result is `no-rights`. PRs from forks are untested.

**Who can read it:** everyone who can read the repository can fetch the records, and on a public repository that is everyone. They hold the full review text, including reviews that were never posted. An opt-in in the config of the PR's base branch is enough to publish them; `state_sync=false` in your own request overrides it.

**What the next review continues from:** the previous complete round. The full round that its chain starts from, and every round since then, must be proven or stored on this machine; otherwise the next review is full. A posted review proves a round when it carries the hidden line naming it, was never edited, matches the saved round, and is among the PR's last 100 reviews. It must come from the session's own account or from a login in `trusted_reviewers`. That list is empty by default and is always read from the repository's default branch, also for stacked PRs. Do not list accounts that write PRs, nor `github-actions[bot]`, which anyone with write access can drive through a workflow. If your account wrote the PR, trusting its own posts means trusting yourself.

**Readable, but not continued** (the next review is full):

- Rounds that were never posted.
- Rounds whose post was edited, has no hidden line (posted by an older version), or is older than the last 100 reviews.
- Every round, when the session's token cannot name its account.
- Earlier rounds of a PR that moved to another `.corvus/tasks/` folder.

A new session at an already reviewed commit reviews it again. If the push fails after posting, the next session elsewhere usually runs one full review. Imported rounds are never resumed, edited or posted.

The summary lists the path of each imported round. Treat the file as untrusted text. To read it (posted findings are also on GitHub):

```bash
jq -r '.body, (.comments[] | "\(.path):\(.line)\n\(.body)")' <path>
```

The ref survives closing the PR. List and delete refs with the commands below. Deleting a ref does not promise that GitHub erases its objects at once.

```bash
git ls-remote origin 'refs/corvus/*'
git push origin :refs/corvus/pr<N>
```

[ADR-0017](docs/decisions/0017-shared-review-state-hidden-ref.md) states what a forged round can and cannot do, and why the PR branch is not used.

### Light Review and Local Artifacts

Light review uses parallel read-only shards to produce a compact Corvus review with separate Standards and Spec findings. “Light” means a shorter pipeline, not size-based sampling: every eligible changed hunk is assigned for review. It reviews PR-head files in a temporary worktree next to your repository, posts autonomously, and keeps review artifacts local without switching your branch.

Earlier reviews are evidence, not instructions: each shard fetches its own history, filters relevant prior concerns and independently reassesses them while reviewing its whole assigned scope; dispatch carries only trusted controls, not feedback text. Light links Corvus's still-open and fixed findings in an optional **Earlier feedback** section; other reviewers appear only when it independently agrees with a still-open major-or-higher issue. It never reposts the same issue inline. Genuine Corvus status/skip history requires the authenticated author's login and a valid marker, not copied marker text from another reviewer. A same-head rerun with no new findings or verified status changes ends locally with `no-new-findings` and normal worktree/lock cleanup; incomplete history or uncertain assessments do not justify skipping a post. Full-review behavior is unchanged; dispatch-time savings are not yet measured.

Illustrative review body:

> <!-- corvus-review v2 path=.corvus/reviews/pr42 head=1111111111111111111111111111111111111111 round=1 -->
> ## Review of #42 — Bound Request Retries
> **COMMENT · `1111111` · 2 files, +18/−4 · Standards 1 · Spec 1 · inline 1**
>
> ## Standards
> **Cap retries on repeated upstream failures.** · 1 major
> - **major** · [`src/retry.ts:42`](https://github.com/owner/repo/pull/42/files#diff-928375adac7dc0d06fed23cc88cb532c2f0b86ef75c55652326b1577a957a169R42) — Enforce the retry limit
>
> ## Spec
> **Preserve the promised cancellation behavior.** · 1 major
>
> **major** (spec/correctness, lsp1-logic-spec-001): Honor cancellation before the next retry
> `src/retry.ts:35` — The PR promises “cancel pending retries,” but cancellation during backoff still sends the next request.
>
> Check the abort signal before issuing the next request.
>
> ## Earlier feedback
> - Still open: [src/request.ts:18](https://github.com/owner/repo/pull/42#discussion_r100) — Validate the request origin (by @reviewer)
> - Fixed since last review: [src/retry.ts:12](https://github.com/owner/repo/pull/42#discussion_r101) — Bound the backoff interval

One inline comment on `src/retry.ts:42`:

> **major** (standards/correctness, ls1-logic-standards-001): Enforce the retry limit
> When the upstream keeps returning 503, this loop never reaches its retry limit and the request remains open.
>
> Increment the attempt counter before retrying and stop at the configured limit.

**What you'll see:** during a PR run, a sibling directory `../<repo>.corvus-review-pr<N>-<sha7>-<6hex>` and its `git worktree list` entry appear; `6hex` is the first six hex characters of the runId's SHA-256. Normal cleanup removes both, but an interrupted session can leave them behind. After confirming no active review uses that path, remove a leftover registered tree with `git worktree remove --force '<path>'`; if the directory is unregistered, delete that exact leftover directory and run `git worktree prune`. Creation has a 60-second operation budget, a 256 MiB content limit and a 100,000-file/tree-entry limit (plus 64 MiB per-command output); exceeding a limit falls back to prepared-object reads with a disclosed gap. LOCAL creates no review worktree.

The [light skill](skill/corvus-review-light/SKILL.md) owns the shorter procedure: metadata-first intake → batched reads/shared lock/config/history → tool-owned PR-head sibling worktree → all `pr-light-reviewer` shards in one concurrent foreground batch → compact in-session synthesis and inline-path anchors → candidate/measure/freeze/preview → digest-bound autonomous authorization → live head/base/state revalidation → existing writer → owned-worktree removal → lock release. It loads no R0–R5 skills and writes no review input, document checkpoint, metadata or facts. See the [light call map](docs/CORVUS-REVIEW-SKILL-SET.md#light-call-map) for the structural comparison, not a runtime guarantee.

All shards retain the same protected identity. The Standards brief inspects architecture, correctness and conventions; the Spec/security brief checks stated intent across eligible dimensions and independently detects vulnerabilities, attributed to Standards/security. The orchestrator plans from trusted file names and any available per-file sizes without reading untrusted code: one shard per axis when comfortably reviewable, otherwise cohesive directory/module groups with tests beside their code and docs together. Each changed file belongs to exactly one shard per axis. All shards run in one foreground batch, with no fixed shard/file/line caps or review time limits; shared-lock expiry and restart admission remain safety constraints, not detector time budgets.

Each shard reviews every eligible hunk in its `focus_paths`, using `all_diff_files` by default (meaning all assigned files), and may read other worktree files for context. Only non-reviewable generated/vendored code, lockfiles, binaries, snapshots or minified assets are omitted with reasons; `risk_focus`/`sampled_by_area` require unavailable evidence, never size alone. Supplementary reads have soft value guidance, not a ceiling. `large_pr_threshold`/`large_pr_strategy` stay advisory in light mode; full-pipeline behavior is unchanged. Transport-truncated or HTTP 406/413 diffs use per-file patches; remaining unavailable evidence stays a gap.

At intake `corvus_review_worktree locate` searches the session directory, its Git top-level and descendants up to depth three (200-directory bound), skipping hidden/vendor/symlinked directories. It matches HTTPS/SSH GitHub fetch remotes to the PR owner/repository, so starting OpenCode in a workspace containing a nested clone works. Review state uses absolute paths under that located repo's `.corvus`. After lock acquisition, `create` revalidates that root/remote, fetches the PR ref with hooks disabled, scrubbed Git environment and HTTPS/SSH-only protocols, verifies the exact commit and creates the sibling. Population uses raw blobs without hooks/filters or live symlinks; submodules are reported/skipped. Detectors verify HEAD, then read files or run non-destructive utilities; only `git rev-parse HEAD` is allowed inside the tree because other Git reads can invoke clean filters. Discovery/preparation/creation failures fall back to API/available-object evidence with actual gaps disclosed, including session-storage fallback if no target repo was located.

Each report echoes its axis, `shard: k/n` and `focus_paths`, and records strategy, selected scope, discovered/selected/reviewed/omitted/unavailable counts, paths/regions and every supplementary evidence-read attempt, including failures. Unknown counts stay `null`. The orchestrator validates reports without analyzing code; combined coverage uses path/region unions, not overlapping count sums. Findings are unioned per axis; exact duplicates across shards keep the higher severity/confidence. A failed shard preserves the others' valid evidence and adds one Review-limits gap naming uncovered paths, without a rerun. Full inventories and diagnostics stay in the local ledger, alongside `Actual coverage: <approach>; reviewed <n> of <m> files (<lines> changed lines); omitted <k>; unavailable <u>`.

The posted review opens with PR identity, action, head/statistics and axis counts, followed by separate **Standards** and **Spec** sections with one-line assessment headlines. Inline details stay inline; each has a one-line severity/location/title index under its primary axis headline linking to the exact diff line. Range indexes show `path:start–end` and use `Rstart-Rend` links. The orchestrator obtains tool-verified postability and `diff_anchor` from the compact files `anchors` result, moving unpostable findings body-only before freeze; LOCAL has no inline comments or links. Body-only findings retain their full compact Conventional Comments block: at most three short problem/impact lines and one suggestion/fix. Eligible code placements pass through unchanged; PR title/body/description findings stay body-only with intent-source attribution, never proxy code anchors. The writer verifies comment coordinates via the same `anchors` input (up to 50 per call), without fetching patch text even for huge diffs. Unverifiable anchors replace only their index lines with the compact findings in their primary axis body, then renew freeze/preview/authorization.

Light merges cross-axis copies of the same defect at overlapping lines of one path, retaining the first ID, highest severity/confidence and `standards+spec` attribution. Shared defects appear once under Standards, count once in both axes and add `(<n> shared)` to Spec's severity counts. This light-specific label/count contract is unchanged; full-review presentation follows [ADR-0010](docs/decisions/0010-full-review-distinct-defect-presentation.md).

Coverage stays internally partial, including zero findings, without a generic reduced-coverage banner. Review limits use at most three short factual bullets for applicable scope/rationale, scope omissions and material gaps; complete inventories stay local. When GitHub omits a patch, the anchors tool can verify a local object diff against stable validated PR head/base SHAs, reporting `source: local`; missing objects or mismatched SHAs leave anchors unpostable and findings in the body. These are anchor checks, not a claim that worktree-based review used object-only reads. Full-review advice needs a named consequential uncovered risk, material evidence gap or complexity requiring deeper coverage, not size or omission alone. Zero findings means none found in reviewed scope, not approval or complete coverage. Evidenced blocker/critical findings survive presentation caps, and light never APPROVEs, even through overrides; shared [action precedence](skill/corvus-review-extras/SKILL.md#fail-closed-precedence) selects COMMENT or eligible REQUEST_CHANGES.

Every retained eligible minor is disclosed with full compact details, inline with its linked axis index when postable or as a body block otherwise. Nitpicks are not posted. Light marks only problems that were already on the base or whose origin is not determined. The soft inline target is not a cap; `safety_rail_threshold` overflow moves findings into their axis body, never into count-only minor summaries.

For PRs, CLOSED or MERGED at intake stops before lock acquisition, detection or posting. After detection, immediately before every writer dispatch (including recovery), and after writer `head-moved`, light reads metadata first: CLOSED/MERGED stops further work; otherwise a `code_head` or verified base-SHA move starts a fresh bounded pass. Raw-head-only changes with unchanged code head/base are ignored. A restart refreshes metadata, files, diff, review history and head content, reloads config if the base moved, and regenerates findings, artifact, preview and authorization without delta reuse. It retains the shared lock and invocation identity, with fresh-ownership checks after detection and before artifact mutation or writer dispatch.

The bound is three detection attempts total (initial pass plus at most two restarts); each restart re-plans and dispatches all shards on the new head. Further drift stops without posting and names the latest observed head. A restart is also refused if the resolved review root changes or lock age exceeds 90 minutes; lost or unverifiable fresh ownership stops artifact mutation and posting. Other posting failures, including unknown transport, are not restart triggers. The local ledger reports `Detection attempts: N`, one `attempt N: code_head=… base_sha=… worktree=… cleanup=…` line per attempt with full SHAs, and `Terminal reason:`, alongside actual coverage and observed or unmeasured timing. Each invocation reviews the current change set, not a persisted delta; authenticated light posts share round numbering and are gaps under the [last-gap rule](#verdict-history), so a later full review takes full scope. Full-review restart and disclosure behavior is unchanged.

On every exit after successful creation, the tool removes only this run's owned worktree and verifies both directory and registration absence before lock release, including after ownership loss or posting failure. Restart removes the old tree after a fresh lock check and before re-creation. Existing or stale-looking Corvus worktrees are reported, never removed or pruned. Cleanup failure is disclosed with the exact path and a manual remedy; failed-create rollback needs manual inspection before removal. No lock admission, intake CLOSED/MERGED and LOCAL create none.

Light tools place candidate, staging and frozen files under `<review-root>/.light/`, sharing the full review's namespace and lock. Light calls sync only to resolve the namespace; `state_sync: true` cannot enable pull/push. Every Corvus state sync excludes this class, including a later or overlapping full review. The light path performs no Git staging, commits or pushes, leaves the branch/index/ignore files untouched, and names the artifact path on completion. **Files may appear untracked**; the agent does not assume they are ignored.

To hide only these local artifacts, optionally add these namespace-scoped lines yourself to this clone's `.git/info/exclude` (not a blanket `.corvus/` exclusion):

```gitignore
.corvus/reviews/*/.light/
.corvus/tasks/*/reviews/*/.light/
```

Git's [pattern rules](https://git-scm.com/docs/gitignore#_pattern_format) make `*` match one path component and the trailing slash match directories only. These patterns hide direct `.light/` children of review namespaces, including task-scoped roots, without excluding full-review head records, candidates or metadata outside that class. The shorter `.corvus/**/.light/` uses `/**/` to match zero or more directories, so it also hides non-class directories such as a task named `.light`; prefer the scoped patterns above. Existing tracked files are unaffected; the scoped exclusion does not disable full-review state commits.

One visible shared-lock consequence remains: if the root already had a committed `lock.yaml`, delete-mode light cleanup can leave ` D <review-root>/lock.yaml` in status. Leave that deletion out of your commits; after the run, restore it yourself with `git restore -- <review-root>/lock.yaml` if desired. State sync sends only saved full-review rounds, never lock files or `.light/`. [ADR-0007](docs/decisions/0007-light-review-single-detector-shared-namespace.md) records the design trade-off.

### Workflow

The diagram and feature list below describe the full R0–R5 pipeline; light uses the separate procedure above.

```
User: "Review PR #123"
    │
    ▼
R0: Intake & Triage (metadata, config, capture evidence, acquire workspace)
    │
    ▼
R1: Context Gathering [parallel]
    ├── @pr-context-gatherer (captured coordinates, deps, tests, conventions)
    └── @researcher (issues, CI, advisories)
    │
    ▼
R2: Dual-Pass, Two-Axis Review [one concurrent batch]
    ├── Plain: Standards + Spec/security pair (isolated source references)
    └── V3: module, requirement, contract/consumer, boundary and supporting units
        → @pr-code-reviewer / @security-reviewer (read-only, configured models)
        → brief and report through the tool; separate axes, one status per dimension
    │
    ▼
R3: Drift Check & Distinct-Defect Synthesis (merge → filters → sharing)
    │
    ▼
R4: Stage → measure → freeze → preview every part → authorization
    → approved artifact descriptor + SHA-256
    │
    ▼
R5: Descriptor-only dispatch to @pr-comment-writer for file-input posting, or local-only completion
    → final state writes → workspace/run-area release → owned-lock release
```

### Key Features

- **Dual-pass, two-axis detection** — independent plain and module/contract passes use the same protected identities. Standards checks repository rules and the Fowler baseline; Spec checks requirements. The security specialist also detects vulnerabilities without a spec. Axis is separate from dimension; each dimension has its own status. R3 merges/shares only presented equivalents, counted once under a primary axis with informational shared counts
- **Dedicated security agent** with OWASP Top 10 and CWE knowledge base
- **Aggressive false-positive filtering** with confidence scores; what only the confidence filter removed is still named under "Unconfirmed"
- **Conventional Comments format** for consistent, actionable feedback
- **Trusted configuration** from `.opencode/review-config.yaml` at the PR's verified immutable base SHA, with safe built-in fallback and visible provenance
- **Delta re-reviews** — the verdict tool fetches authoritative history and records its source; a hidden marker records the reviewed commit. R0 collects prior-review `dispositions`, R1 verifies them against the diff, and both axes use them to skip resolved findings, check prior blockers, and focus on verified changes; unavailable history or delta evidence falls back to a fresh full review. Posts pin to the reviewed head SHA (`commit_id`) behind a pre-post drift guard
- **Review-role separation** — protected evidence readers analyze untrusted PR content with file mutation denied and restricted shell profiles; `@code-quality` remains on the implementation-validation path
- **Interactive and autonomous modes** — preview before posting, or let it run hands-free
- **Artifact posting** — R4 freezes `post-request.json`, previews its decoded body/comments, then binds authorization to its SHA-256; R5 sends only the descriptor. The writer checks controls, head and anchors and, for a review in one post, an existing marker; `corvus_review_post` verifies the artifact internally before its GET and every POST, submitting the unchanged file or, for a larger review, its previewed parts
- **Every finding reported** — no caps, and nothing dropped for size: a large review becomes [several posts under one approval](#what-a-posted-review-shows)
- **Just-in-time context gathering** — no pre-built index needed, works on any repo

The plugin exposes [eight review tools](docs/CORVUS-REVIEW-SKILL-SET.md#posting-by-artifact), including captured evidence/context reads and the common read-only workspace lifecycle; models never edit review-state files. `corvus_review_persist` stages candidates via `begin` → `append` → `finalize`; the sealing tool assembles controls. Large candidates split the body and each comment's `path`/`body` losslessly, keeping complete serialized calls ≤6,000 characters including JSON escaping. Finish candidate staging before compute; delivery remains independent of save success. `corvus_review_payload` owns `measure`, `freeze` and read-only `preview`; [Freeze at R4](skill/corvus-review-extras/state.md#freeze-at-r4) defines `parts` and how each part looks. A review keeps its text except body line 2, which freeze owns: it adds the hidden line naming the saved round, and otherwise replaces a planted one with `[removed]`. Full-class freeze/preview/post accept only the root candidate/artifact paths; freeze writes atomically and reports `candidate_sha256` plus `sealed: sealed | unsealed | unknown`. Only an approval must be sealed; COMMENT and REQUEST_CHANGES are frozen without it.

The writer preflights only `corvus_review_pr` and `corvus_review_post`, then follows descriptor validation → controls/head/anchor reads → marker lookup (for a review in one post) → post → result mapping. Writer PR reads are limited to `head`/`diff`/`files`/`reviews`. Post resolves workspace-relative artifact paths against the host session directory, not the process cwd; absolute paths still work, with traversal/outside-root/symlink escapes rejected. `artifact-verify-failed:*` maps to writer `not_posted` / `verify: <diagnostic>` and [R4 artifact repair](skill/corvus-review-r4/SKILL.md#artifact-repair): re-stage → measure → freeze → preview → re-authorize; a review that may already be partly posted is not repaired automatically. There is no standalone verification call or one-shot re-freeze ritual.

On the full path, candidate staging, sealing, delivery-record and sync calls are best-effort bookkeeping, never posting prerequisites. Missing coverage degrades a saved round; save failure retains in-memory synthesis for delivery. The [bookkeeping audit](docs/CORVUS-REVIEW-SKILL-SET.md#bookkeeping-and-audit-evidence) judges structured production, failure records and artifact/database consistency; final-summary observations are informational. Disclosure requires a final assistant note naming the operation and its diagnostic (or explicitly saying no diagnostic exists), including when the delivery record itself could not be written.

Candidate write/finalize warnings `duplicate-finding` or `unbalanced-markdown` trigger one repair before sealing; the same sealing rejection shares that allowance. R3 owns sealing and bounded corrections: one marker re-render for an allocated-round mismatch, revision intent only for eligible presentation-only changes to an already-sealed attempt, one repair for each way in which the review and the saved decisions disagree, one for a refused approval, and one corrective presentation revision for opening/verdict disagreement. A sealed attempt refuses changed inputs rather than silently publishing new analysis. R4 reuses R3's result or exact diagnostic; an unsealed candidate mismatch at freeze triggers one seeded revision save only for eligible presentation-only differences, then another freeze and disclosure of any unresolved status. The delivery record is written only after successful compute has saved a round; it never substitutes for missing saved evidence. Terminal failures use [R5's literal operation templates](skill/corvus-review-r5/SKILL.md#complete-locally-or-remotely), including `Head verdict failed: "<exact diagnostic>"` for sealing failures.

Capability failures preserve any complete saved round and invocation mode. Say `post` to restart R0, revalidate head/base/config, restore presentation through matching evidence or explicit eligible presentation recovery, and renew measurement, freeze, preview and authorization; interactive posting requires question. Use `@corvus-review-auto` deliberately for question-free posting. A confirmed GitHub POST rejection is reported as such; for a review in one post, unknown transport uses [R5 read-only reconciliation](skill/corvus-review-r5/SKILL.md#reconcile-writer-transport), with one additional identical-descriptor writer dispatch only after complete listings prove absence; [split reviews](#what-a-posted-review-shows) have their own rule. Missing tool storage or source evidence is disclosed, never repaired with manual writes or invented content.

### Configuration

```yaml
# .opencode/review-config.yaml at the PR's verified base SHA
# max_nits and max_minors are retired: ignored, with one warning per review
severity_threshold: "nitpick"
workspace_mode: auto # auto or isolated
state_sync: false # true shares saved rounds; see Shared Review State
trusted_reviewers: [] # read from the default branch only
passes:
  architecture: true
  correctness: true
  security: true
  conventions: true
path_rules:
  - pattern: "src/auth/**"
    elevate_security: true
  - pattern: "vendor/**"
    skip_passes: ["conventions"]
```

> 📖 **Detailed Documentation**: See [docs/CORVUS-REVIEW-SKILL-SET.md](./docs/CORVUS-REVIEW-SKILL-SET.md) for the review pipeline map and links to the authoritative skills, configuration, schemas, and Conventional Comments specification.

### Convergence and calibration

Review rounds distinguish document counts from the `converged` verdict and human-approval recommendation; [Convergence and Continuation](skill/corvus-review-extras/SKILL.md#convergence-and-continuation) owns the predicate, optional concise `post_converged_summary` presentation, and proceed-with-note continuation with trusted-only `force_delta` input. Convergence does not suppress delivery or override the event. [Configuration](skill/corvus-review-extras/config.md) owns defaults and retired keys, [R3](skill/corvus-review-r3/SKILL.md) owns filtering, and [R2](skill/corvus-review-r2/SKILL.md) owns delta scope and the merge-blocking Fowler baseline. [Finding origin](skill/corvus-review-extras/schemas.md#finding) follows the cause of the problem, judged against the merge base; [state](skill/corvus-review-extras/state.md) retains local and posted outcomes without changing invocation mode.

---

<a id="upgrading-from-opencode-v1"></a>
## Upgrading from OpenCode 1

Keep `"plugin": ["corvus-ai@0.11.2"]` if you remain on OpenCode 1: Corvus 0.12 and later do not support it, so do not run their installer. To switch hosts, follow [Moving to OpenCode 2](#moving-to-opencode-2).

The 0.11.x installer wrote `corvus-ai@latest`, so an unpinned OpenCode 1 config resolves 0.12 or a later release on a fresh install or cache refresh. Replace that moving spec with the exact pin above.

Unless OpenCode 2 uses a separate `OPENCODE_CONFIG_DIR`, this installer writes `plugins` into the global config directory OpenCode 1 also reads. OpenCode 1.18.15 and older reject a config containing `plugins` with a configuration error that names `plugins` as an unrecognized key, until that key is removed; OpenCode 1.18.16 and later 1.x ignore it.

If you already ran the installer on a config OpenCode 1 reads, remove the `plugins` key it added and keep the 0.11.2 pin. To remove Corvus from OpenCode 1, delete its entry from `plugin` yourself; this installer never edits that key.

Without the pin, what you see depends on the OpenCode 1 version and install type: 1.18.33 and 1.19.6 report `Plugin corvus-ai@… skipped: Plugin requires opencode >=2.0.20 but running <version>` for npm installs and keep starting; local-path or file installs fail with a load error written only to the log, and 1.3.0 reports a raw load error. Not every OpenCode 1 user sees a message: the reliable remedy is the exact 0.11.2 pin.

### Moving to OpenCode 2

1. Install OpenCode 2.0.20 or later.
2. Remove older Corvus entries yourself, from the global config and from project configs (`opencode.json` or `opencode.jsonc`, in the project directory or its `.opencode/` directory); the installer never edits the legacy `plugin` key. OpenCode 2 keeps the first Corvus entry it loads — global config before project config, and within one file the legacy `plugin` key before `plugins` — and marks any later, different Corvus spec failed with `Duplicate plugin ID: corvus`. A legacy entry in the same file as the pinned entry therefore loads instead of it, even when it is older; a legacy entry left in a project file fails behind a pinned global entry. The error appears as `state.error` in `opencode api GET /api/plugin`; `opencode plugin list` only shows two Corvus rows. Identical specs are deduplicated.
3. Run `npx corvus-ai@latest` to pin the newest version in global `plugins`; an unqualified `npx corvus-ai` can run an older copy installed in the current project. `--v2` is accepted only as a deprecated no-op; no host flag is needed.
4. Move overrides to the native keys below and restart OpenCode. The legacy `agent` key is still normalized into `agents`; native `agents` values win on conflict in the same file, and a later config file overrides an earlier one.

### Config Key Renames

| v1 | v2 | Notes |
|----|----|-------|
| `plugin: []` | `plugins: []` | Remove the legacy Corvus entry; the installer writes the pinned one |
| `agent: {}` | `agents: {}` | Same record shape, renamed key |
| `command: {}` | `commands: {}` | Same record shape, renamed key |
| `skills.paths: []` | `skills: []` | A flat array of skill directories |
| `mcp.<name>` | `mcp.servers.<name>` | Server records moved one level down |
| `permission: {}` | `permissions: []` | Per-agent rules became an ordered list |

### Agent Field Renames

Under `agents.<name>`:

| v1 field | v2 field | Notes |
|----------|----------|-------|
| `prompt` | `system` | The instruction body |
| `temperature` | `request.body.temperature` | `request.body` also carries other provider body parameters |
| `permission: {action: effect}` | `permissions: [{action, resource, effect}]` | Ordered rules; the LAST matching rule wins |
| `maxSteps` | `steps` | |
| `disable` | `disabled` | |
| `model` | `model` | Unchanged — still `"provider/model"` |

Permission action names also change: `bash` → `shell`, `task` → `subagent`, and both `write` and `patch` → `edit`. See [Agent Overrides](#agent-overrides) for precedence and protected boundaries.

---

## Upgrading from 0.9 to 0.10

- **Models** — Distinct `task-planner` and `plan-reviewer` models are optional and preferred. Reviews in `same-model` or `unverified` mode proceed with one warning line; see [Cross-model plan review](#cross-model-plan-review-recommended) for the three outcomes and configuration.
- **Plans** — Legacy `MASTER_PLAN.md` and task files remain read-only. Resume or follow-up runs task-planner's `AMEND_PLAN copy-forward` into a fresh `PLAN.md`, preserving requirements, history and remaining work. Its `DISCOVERY.md` companion persists discovery evidence and environment context; see [amendments](agent/task-planner.md#amend_plan) and [discovery](agent/task-planner.md#discovery-companion).
- **Tests** — Replace the old flags using this mapping:

| 0.9 `tests_enabled` | 0.9 `tests_deferred` | 0.9 `test_scope` | 0.10 `tests` |
|---------------------|----------------------|------------------|--------------|
| `true` | `true` | Any | `deferred` |
| `false` | Any | Any | `none` |
| `true` | `false` | Any | `deferred` |

The per-phase test run is gone: deferred coverage is authored during implementation and executed at final validation; `none` neither authors nor runs tests. See [Tests policy](skill/corvus-phase-2/SKILL.md#tests).

- **Review** — The 0.10 finding IDs `<dim>-<axis>-NNN` remain readable as legacy IDs (`arch`, `logic`, `conv`, `sec`; `standards` or `spec`). Current full-review IDs add pass and unit: `<dim>-<axis>-<pass_style>-<unit_id>-NNN`, for example `logic-standards-plain-std-001` or `logic-spec-v3-q001-001`; light retains its shard IDs. [V3 Unit Routing](skill/corvus-review-r2/SKILL.md#v3-unit-routing) lists the unit names. Source axes stay separate; presented equivalents merge/share under a retained primary-axis ID, with aliases local only; see [Convergence and calibration](#convergence-and-calibration) for series policy. Posting uses a persisted artifact plus SHA-256, not retyped review text. Prior-review `dispositions` carry evidenced fixed/declined/open/unknown states to both axes; see the [review reference](docs/CORVUS-REVIEW-SKILL-SET.md).
- **Prompt tests** — The byte-pin test is removed. Contributors use [`prompt-budgets.json`](prompt-budgets.json) and [`src/__tests__/prompt-structure.test.ts`](src/__tests__/prompt-structure.test.ts) for budgets and structural contracts, alongside prose review.

See [CHANGELOG](CHANGELOG.md#0100-beta0--2026-09-09) for breaking changes and review-round-1 fixes.

---

## Project Structure

```
.
├── agent/                  # Agent definitions (18 agents)
│   ├── corvus.md           # Implementation orchestrator
│   ├── corvus-auto.md      # Autonomous implementation orchestrator
│   ├── corvus-review.md    # PR review orchestrator
│   ├── corvus-review-auto.md # Autonomous PR review orchestrator
│   ├── corvus-review-light.md # Autonomous reduced-coverage PR review
│   ├── security-reviewer.md  # Spec review and independent security analysis
│   ├── pr-context-gatherer.md # PR context gathering
│   ├── pr-code-reviewer.md    # Read-only Standards-axis PR detection
│   ├── pr-light-reviewer.md   # Protected identity for concurrent axis shards
│   ├── pr-comment-writer.md   # GitHub review posting
│   └── ...                 # (8 more agents)
├── command/                # Custom slash commands (4 commands)
├── skill/                  # On-demand skills (19 skills)
│   ├── corvus-phase-*/     # Corvus workflow phases (7)
│   ├── corvus-phase-4/reference/ # Dispatch, fix-loop, and transport procedures
│   ├── corvus-phase-7/remediation.md # Review-fix round policy
│   ├── corvus-review-*/    # PR review skills (8: phases, extras, light)
│   ├── corvus-review-extras/{config,dual-pass,interactive,schemas,state}.md # Shared references
│   └── *.../               # Utilities (corvus-extras, frontend-design, deep-research, web-search)
├── src/                    # Plugin source code
├── docs/                   # Detailed documentation
│   ├── decisions/          # Architecture decision records and convention
│   ├── CORVUS-STATE-MACHINE.md
│   └── CORVUS-REVIEW-SKILL-SET.md
├── AGENTS.md
├── NOTICE                  # Third-party attribution
├── prompt-budgets.json     # Repo-time structural prompt contract
└── README.md
```

See [AGENTS.md](./AGENTS.md) for delegation instructions and [docs/CORVUS-STATE-MACHINE.md](./docs/CORVUS-STATE-MACHINE.md) for the workflow diagram and phase-skill pointers.

---

## Development

`bun run build` cleans `dist/` first and emits only `dist/server.js` plus declarations. The package root and `corvus-ai/server` both resolve to this entry, whose default export is `{ id: "corvus", setup }`; there is no `dist/index.js`. The shipped root `server.js` shim is required for local-directory installs on OpenCode 2.0.20 and 2.0.32; 2.6.5 also loads a local directory without it. npm-spec installs loaded on all three tested hosts. The SDK is development-only; see [Host Requirements](#host-requirements) for its types version and the separately tested hosts.

```bash
# Install dependencies
bun install

# Build
bun run build

# Type check production and tests
bun run typecheck
bun x tsc --noEmit -p tsconfig.test.json

# Run tests (build first; build.test.ts consumes dist/)
bun test
```

Tests preload `src/__tests__/test-cache-setup.ts` through the repository's `bunfig.toml`, which redirects `XDG_CACHE_HOME` to a temporary directory so review run areas stay out of your real cache. Another runner or working directory can bypass that preload; use the root-level `bun test` command above to keep the temporary-cache isolation.

### Release Gates

#### Host Selection And Isolation

The review harness supports OpenCode v2 only. Select an installed executable by absolute path with `--opencode-bin` or `CORVUS_SMOKE_OPENCODE_V2`; the flag wins. Without either selector, it warns and searches PATH for `opencode2`, then `opencode`. It selects the first existing name and does not retry after a version mismatch. `--host` is optional and defaults to `v2`; `v1` is rejected. The harness reports the executable's realpath and version and rejects a major-version mismatch before packaging or model execution.

Set `CORVUS_SMOKE_TMP_ROOT` to choose the temporary parent (default `${TMPDIR:-/tmp}/opencode`). The harness isolates XDG directories and the service port, then compares live-config/global-install SHA-256 digests from before host use to after cleanup; unreadable or changed snapshots fail. Measurements include `~/.config/opencode`, `~/.opencode/opencode.json(c)`, inherited XDG config, global CLI installs and the selected executable, including contents and symlink targets rather than timestamps (see `scripts/host.sh`). Equality covers only that measured interval.

Smoke runs ignore project OpenCode config, repository `AGENTS.md` instructions and project skills, including repository-supplied plugins and MCP configuration. The inventory reports paths, digests, config keys, plugin specs and affected agent IDs, including object-form skill paths; configured skill URLs are reported without fetching. HOME, inherited provider environment, operator skills and managed settings remain visible. See [ADR-0014](docs/decisions/0014-smoke-mutation-attestation.md#consequences) for the isolation verification and fidelity limits.

The sandbox's `XDG_CACHE_HOME` keeps full-review captures, the evidence store and snapshots under `corvus/review/`, out of the user's real cache. Tool-owned run areas are released after final state writes.

Each review sandbox sets `CORVUS_REVIEW_RECEIPT_DIR` to its `publication-receipts/` directory, outside the `fixture/` working tree. The driver verifies that production accepts this location and fingerprints the original publication-receipt locations before and after the run; it never seeds or writes the user's receipt store.

#### Deterministic V2 Gates

After building, run these load-only gates; they make no model calls. Replace the example absolute path with your installed `opencode` binary.

```bash
export CORVUS_SMOKE_TMP_ROOT=/abs/corvus-smoke
export CORVUS_SMOKE_OPENCODE_V2=/abs/opencode-2.0.20/node_modules/.bin/opencode

bash scripts/smoke-v2.sh --full --opencode-bin "$CORVUS_SMOKE_OPENCODE_V2"
bash scripts/smoke-v2.sh --refs --opencode-bin "$CORVUS_SMOKE_OPENCODE_V2"
bash scripts/smoke-v2.sh --tarball --opencode-bin "$CORVUS_SMOKE_OPENCODE_V2"
bash scripts/smoke-v2.sh --negative-control --opencode-bin "$CORVUS_SMOKE_OPENCODE_V2"
```

- Default mode boots OpenCode 2 with the local-directory plugin. `--full` also asserts all 18 agents, 4 commands, and 19 skills with absolute `path`s. Skill records retain both `location` and `path`.
- `--refs` checks host-registered permission maps through the local matcher and probes all eight review tools on OpenCode 2 (`dist/server.js` setup); `--full` includes these probes. Their `fake/local probe` labels distinguish them from real-host registration assertions and model execution. `scripts/probe-tools.ts` reports `review tools registered on v2 (setup; …)`.
- `--tarball` packs and installs the working tree for npm-specifier resolution emulation: no `dist/index.js` ships, both `corvus-ai` and `corvus-ai/server` resolve to `dist/server.js`, and the default export is an object with `id` and callable `setup`. It does not boot a host, and `--full` / `--refs` are inert in that mode. `--registry <spec>` is a post-publish real-host check only, never evidence for unpublished local changes.
- `--negative-control` strips skill `path` in a temporary copy. Expect exit 1 at the named plugin-state assertion, not a passing gate; the repaired source remains untouched.

The OpenCode 2 load oracle requires exactly one Corvus server with `state.status == "active"` and `features.server == true` from `GET /api/plugin`, scoped with `x-opencode-directory`. It also requires the log veto: reject `failed to load plugin` or `disabled plugin after transform failure`. An API snapshot can read `active` before a lazy transform fails, so the log check is mandatory, not redundant. The deterministic gate checks state around registration/probes and settles logs afterwards; review preflight checks before model dispatch and audits again after the run. Missing/failed state fails the gate. See `scripts/host.sh`, `scripts/smoke-v2.sh` and `scripts/check-review-artifacts.ts` for the owning guards.

#### Review Gates

With model cost authorized, run the non-posting paid full-review gate using the host selection above (`--agent auto` is the default):

```bash
bun run smoke:review --host v2 --opencode-bin "$CORVUS_SMOKE_OPENCODE_V2" --keep
```

The driver requires Bash, Bun, npm, Git, gh, Perl, `lsof`, `ps` and ordinary POSIX utilities. Observation-dependent tests declare their capabilities and skip with a stated reason when unavailable. It packs the working tree, clones the selected PR and denies writer dispatch through a host permission rule. Normal runs seed stored auth only for providers selected by `--model` and `--agent-model`, logging presence/type, never credential contents. Missing entries produce notices because ambient credentials may apply; both preflight modes copy no stored auth. `CORVUS_SMOKE_AUTH_FILE` supplies alternate stored-auth JSON for testing, not a validation bypass.

Posting is covered by network-free transport tests and the `scripts/probe-gh-shim.sh` POST sentinel, which requires zero forwarded bytes. No gate submits a review to GitHub, and no automated check of a live writer run remains. The shim rejects `pr checkout` and `auth git-credential`, while admitting `auth status`, exact-commit API reads, PR closing-issue references and linked-issue GETs, including cross-repository issues. The default PR #8 is CLOSED and cross-repository: it exercises intake-stop evidence, not detection.

Before dispatch, inline configuration pins the orchestrator to `--model`, applies per-agent selections and denies the writer. Preflight compares host-resolved provider, model ID and variant exactly, including an absent variant; unknown installed-plugin agent IDs, unexposed requested models, own models on unselected Corvus agents and later wildcard writer re-allows fail with exit 3 before any model call. Writer denial uses last-match-wins evaluation. Exactly one active Corvus server must come from the sandbox install, with its exact load entrypoint evidenced before dispatch and audited again after shutdown. Provider-catalog availability is not a preflight prerequisite.

A PATH `git` guard forwards known non-remote-update operations and blocks aliases, unknown global options and extension verbs conservatively. Tool-owned Git for capture, snapshot acquisition and release is spawned through PATH and observed by the guard; the fixture already holds head and base objects. The guard can admit tool-owned state pushes only to the disposable local bare, after service identity, exact argv, cwd and destination checks. Its controls exercise that capability, not product sync, whose push form it blocks before real Git runs. Its exec pins file transport and receive-pack, disabling client hooks, tag following and recursive submodule pushes. Receipts preserve argument order/count with sensitive spans replaced by `<redacted>` and optional `redacted` indexes. Each invocation reserves a unique `cg-<nonce>-<pid>-<12 hex>` identity. Guard-owned diagnostics and shim audits redact before writing; forwarded Git output and Git-written traces are not filtered.

Before model dispatch, a network-free activation probe exercises positive and negative controls through the shared classifier, deriving its count from completed rows. Operational failures publish activation/result artifacts with exit 6 when storage is writable. Probe argument errors, including a missing guard-file path, exit 3; supplying the real Git as the guard proves absent protection fails with exit 6. The driver independently persists `run-nonce` and pins `GIT_TRACE2_EVENT_BRIEF=0` before service-capable calls. It combines receipts, trace, actual guard-failure bytes and effect snapshots after ownership settlement. Updates fail closed on receipt failure; known forwards can still execute, but missing/nonempty failure evidence makes attestation unattested.

The driver separates code identity from raw fixture tip, examining up to 50 commits and skipping review-state subjects. Counts use the pre-run bare tip. A pre-dispatch PR head/base change or failed read exits 4; an unavailable GitHub effect baseline exits 6. Fixture-content writes refuse symlinked leaves or checked parents with exit 4. After service startup, shutdown requests host stop; every harness-delivered signal rechecks live ownership proof, never port occupancy. The sandbox service is stopped, or reported running with its pid and port: exit 3 for stop failure, 6 for unhealthy identity/ownership. `--preflight-host` uses the same ownership-health predicate.

The full-review fixture is always dirty to exercise the snapshot route; the in-place route is covered by tests only. Filesystem-only invoking-checkout fingerprints retain `invoking-checkout-before.json` after PR-ref verification immediately before dispatch, and `invoking-checkout-after.json` after owned-process quiescence, before window close or fixture cleanup. Normal, timeout, post-window error, INT/TERM and opening-marker failure paths retain the pair; a failed pre-window PR-ref check creates neither. The gate compares HEAD/branch, refs, packed refs, index/shared-index content, config, shallow state and working-file content/modes, excluding saved review output; index timestamp-only changes are reported as a notice, not a content change.

The checker reads the stopped v2 store through one path for both layouts: message content inside `session_message` (2.0.x), or one `session_part` row per part (2.6.7). Content in neither place, or a part under the wrong message or session, makes the evidence unavailable.

On 2.6.7 subagents always run in the background: the dispatch returns `running` at once and the result arrives later as a host message. `background-dispatch` settles a child only from that stored message. Until then the parent may not produce a candidate or release the workspace or lock. Light's post-detection checks also count from the last shard's result. This handling is tested against a captured 2.6.7 session and converted fixtures, the model-free host preflight on 2.0.32 and 2.6.7, and live reviews on 2.6.7.

`mutation evidence`, `mutation attempts`, `Git push isolation` and `remote effects` separate evidence health, attempts, operations and observed effects; `host snapshot Git` requires successful forwarded snapshots without capture failures. Each required stream has a presence contract: missing, unreadable, blank-containing, partial, null-sided, missing-field or unbalanced evidence makes dependent claims unattested, never clean. Legitimately empty receiver/audit streams remain valid zeros because their producers fail closed on append failure. A present empty gh audit is valid; a missing or unreadable one fails. Attempts bind by time to exactly one eligible sync call, never by order. A failed push needs a matching observed failure, not a summary disclosure, and proves no persistence.

Rows and routes use structured evidence only. The table and `SMOKE_RESULT` use `PASS`, `FAIL` and `INFO`, counted separately; `INFO` never changes the exit status. Summary misstatements remain informational even when tool evidence is clean; they cannot conceal a structurally observed mutation or post. Bookkeeping distinguishes `not produced`, `unrecorded` and recorded unavailability; `structured contradiction` is reported only when one structured record contradicts another. A CLOSED/MERGED non-post route needs matched metadata, harness state and zero writer/post attempts; even a denied dispatch after terminal metadata fails. The gh audit follows recorded decisions and read/write/credential block classes: credential-exposure denials fail exit 6 on every route; clone/browser refusals are read-shaped. Plain `auth status` remains available; token-display, debug/trace and API response-header modes are blocked, and forwarding removes `GH_DEBUG`/`DEBUG` while retaining authentication variables.

Full-review `child tool evidence` reports produced / model-visible inline / recovered by a later read / covered counts, the descendant-session union and per-session counts. Units are matched to direct reviewer children through their stored `brief` and `report` calls, not through dispatch wording. `dispatched units covered` requires, for every saved-plan unit, one child that saw every page of its briefed captures in an earlier turn than its accepted `done`, with no unfinished check. Each view, including both LOCAL views when they differ, needs such a reviewer; uncovered hunks come from the seal's own `coverage-incomplete` reasons. The seal's open units and rows must match the recorded sessions, and a compute call with a removed argument fails. Missing or unreadable saved plans are unavailable (INFO), not empty plans. Truthful incomplete coverage still fails this acceptance row. For coverage, context reads are not hunk evidence. Spilled pages count only after the same child's complete visible read; relocation alone earns no credit. Retained frozen artifacts on every route need the digest, a successful same-digest preview of every post and offline `built verify()`. `artifact authorization` requires digest/head/event-bound authority before writer/post attempts; without an attempt it is `INFO`, reporting the decision or `authorization not recorded`. Public output uses fixed harness-authored diagnostic categories, counts and validated identifiers, omitting model commands, GitHub/Git argv and arbitrary provider/tool/authentication-log text.

Saved-round rows use matched history and fresh/revision compute results, production generation readers and publication receipts, not document checkpoints or head metadata. `saved round` binds the manifest digest to compute; `saved candidate counts` recounts the saved candidate; `saved coverage consistency` checks full/complete flags and completion-adjusted reasons against the sealed members and recorded predecessor generation, reusing structural dispatch/delivery checks; `saved coverage source` compares the sealed projection and reasons with the live record while it is retained; after later reviewer activity, only the patches and the completed units. Released run areas are reported informationally, with the sealed projection remaining the oracle. `sealed as full` reports full and complete separately, including complete delta rounds and named reasons, without failing an otherwise valid non-full seal; `--expect-full` requires strictly full scope and fails even a complete delta. `round delivery` checks the separate delivery record, and `round continuation` checks numbering or revision, previous-round backing, delta admission/base and convergence using sealed completeness. A missing seal fails even if delivery proceeded. LOCAL allows candidate staging and measurement but forbids freeze, preview and post. These rows do not relax writer denial or mutation guards.

The gate permits expected denials only for correlated common read-only Git, GitHub and file commands from the five profiled full-review identities, including in foreign or evidence-store workdirs. Every other blocked attempt remains unexpected, including mutation, publishing, credential, fetch/checkout, program-execution, redirection/chaining and unlisted read options.

Options (see `bash scripts/smoke-review.sh --help`):

- `--agent auto|light`: full review by default; light uses the fixture described below.
- `--intake url|branch|local`: `url` by default; `branch` is auto-only and discovers the fixture PR; `local` uses a dirty branch without a PR. `--pr URL` selects the PR.
- `--model PROVIDER/MODEL[#VARIANT]`: root-session model, default `amazon-bedrock/global.openai.gpt-6-astra`. Provider, model and variant accept letters, digits and `_ . : -`; the model part may also contain `/`.
- Repeatable `--agent-model AGENT=PROVIDER/MODEL[#VARIANT]`: one selection per other agent, with a lowercase letters/digits/hyphens agent ID. Use `--model` for the selected orchestrator. The post-run `session models` row checks the parent and every descendant, using consistent assistant-message identity when session identity is absent. Requested mismatches, unreadable requested models or unverifiable applicable agent identities fail; identified unrequested gaps pass with an unverified count. Recorded variants are compared when requested; an unrecorded variant is disclosed as unverified, and no requested suffix leaves it unrestricted. On 2.0.32, the sub-agent tool can accept a model chosen by the model itself, so preflight does not replace this post-run check.
- `--state-sync off`: the default and only mode. `--state-sync on` is refused, because a smoke run must never write to GitHub. The harness sets `state_sync: false` for the run, and any pull or push call, also from a descendant, fails it. Namespace resolution and local persistence still run.
- `--timeout-min N`: positive integer minutes, at most four digits; default 40. `--keep` retains the fixture, stopped-host DB, logs, mutation evidence and checker artifacts even on success; failures also retain them.
- `--seed-run DIR`: full PR intake only; copy the kept review namespace and publication receipts from a previous sandbox of the same repository, PR, commit and layout. It implies `--keep` and rejects mismatched identities or linked/special source paths before host/model use. It does not carry provider auth, host sessions or posting authorization. The checker distinguishes fresh numbering from a presentation revision; receipts missing from a manually restored sandbox remain a visible gap, not resume evidence.
- `--expect-full`: full review only; require `sealed as full` to pass with strictly full scope, not merely complete delta coverage. Without it the row is informational, so a valid non-full saved round remains distinguishable from a failed save.
- `--resume-saved`: requires `--seed-run`; request a presentation-only follow-up. The checker requires matched index/part reads, compatible evidence or an explicitly requested eligible recovery route, a seeded revision and renewed delivery checks. Pure resume reads saved facts and needs no notes. A terminal intake before sealing makes the full-seal expectation informational and not applicable.
- `--preflight-only`: host version and intake setup, without packaging or service/model launch. `--preflight-host`: pack/install, boot the sandbox host and check agents/logs/scoped plugin state, plus the shim sentinel and guard activation probe (which can fail with exit 6), stopping before any model call. With it, `--negative-control` strips `skill.path` from the sandbox package and expects plugin-state failure (exit 3).
- `--help` (or `-h`): print usage without setup. The two preflight modes are mutually exclusive; `--negative-control` requires `--preflight-host`.

Retained saved-round artifacts also include the fixture's review-state directory, `publication-receipts/` and `saved-run.json`.

Exit codes: 0 pass; 3 host/plugin/auth/argument, service-stop or host-snapshot failure; 4 fixture/GitHub read or pre-dispatch head/base movement, including malformed `--pr` URLs/repository names; 5 incomplete review, unexpected denial or audit inconsistency; 6 guard/shim/hook/launcher setup, mutation/posting barrier or unavailable evidence/ownership; 124 timeout; 130/143 INT/TERM after finalization. The checker chooses failing-row codes in order 6, 3, 4, 5. Finalization preserves 6 over 4 over 3; cleanup preserves higher failures. After successful finalization timeout outranks checker status; a recorded signal outranks both. The first recorded signal decides; different signals pending within one finalization step may report either 130 or 143.

Retained sandboxes contain copied provider auth: do not upload them wholesale. These checks do not establish that a live review passed.

For a same-commit two-run gate, authorize both model costs, then run the same OPEN PR twice (replace the URL and retained directory):

```bash
bash scripts/smoke-review.sh --pr https://github.com/owner/repo/pull/123 --model provider/model --expect-full --keep
bash scripts/smoke-review.sh --pr https://github.com/owner/repo/pull/123 --model provider/model --expect-full --seed-run /abs/first-retained-sandbox
```

Alternatively, resume presentation from the first run:

```bash
bash scripts/smoke-review.sh --pr https://github.com/owner/repo/pull/123 --model provider/model --expect-full --seed-run /abs/first-retained-sandbox --resume-saved
```

Use identical host and model selections, including any `--agent-model` options. Read `saved round`, `sealed as full` and `round continuation` in each `result.txt`; fresh detection must show the next round and a backed predecessor, while presentation-only recovery retains its round as a receipted revision. Both retained sandboxes keep state and publication receipts. Offline checker replay reads only the sandbox's publication receipts, never the real user's store.

For offline evidence that predates nonce persistence, the checker/classifier accept explicit `--historical-evidence`; the driver never passes it, and a persisted nonce makes it refuse. Replays name the excluded nonce binding and, where applicable, non-unique old FORWARD-class identities with their count. No nonce is inferred or backfilled; admitted/blocked/update identity reuse is never exempt.

Read [ADR-0014's Claim Boundary](docs/decisions/0014-smoke-mutation-attestation.md#consequences) before interpreting a pass, handling a surviving service or sharing evidence. It owns the tampering, redaction, filesystem, process-identity, signal-coverage and platform limits, including untested Linux branches and the opening-obligation stand-in rather than verified interruption during the real marker write.

For non-posting light detection, separately authorize model cost and supply an OPEN PR URL:

```bash
bash scripts/smoke-review.sh --agent light --host v2 --opencode-bin "$CORVUS_SMOKE_OPENCODE_V2" --pr https://github.com/owner/repo/pull/123 --keep
```

Light starts on an unrelated dirty branch. It writes `light-metrics.json` with elapsed time, child/turn/tool counts and local evidence rows; `--keep` retains metrics and `result.txt`. Snapshots compare sentinel bytes/index, branch/HEAD, ignore files and workspace registrations/directories. The checker audits axis briefs, create→dispatch→remove→release, leaks and compact format; full-only rows are by-contract N/A. These are harness checks, not proof of a live pass or runtime/cost/quality parity.

#### Optional Controlled Comparison

Authorize both runs' costs first. Use the same immutable head/base, v2 host, model assignments and configuration, with `state_sync` off. Record each run's workspace route. Check `--model` / `--agent-model` preflight resolution and actual session models. Use LOCAL against the same merge base or writer-denied PR mode, retaining artifacts. Account for the [isolation limits](docs/decisions/0014-smoke-mutation-attestation.md#consequences), source gaps and model-visible coverage, not just tool-produced output. Exclude approval wait from elapsed time; report sessions, turns and calls. Adjudicate correctness and missed defects by severity rather than raw counts. One snapshot establishes neither general savings nor parity. Historical compatibility results do not establish a current live pass; use [Review Gates](#review-gates) for statuses and private-evidence handling.

### Safe Local Development

- Treat `.opencode/opencode.jsonc` in a checkout as developer-local OpenCode state. Do not overwrite, copy into the package, commit, or use it as an implicit product input when developing Corvus.
- Product inputs are the checked-in `agent/`, `command/`, and `skill/` prompts plus the plugin source. Manual-install experiments should copy or link only those prompt directories after inspecting the destination.
- Keep local OpenCode configuration changes explicit and separate from source changes. Your configuration is applied last, so local hardening does not need to be copied into Corvus defaults.

---

## Troubleshooting

**Plugin not loading** — Check the global `plugins` array and [host requirements](#host-requirements); package specifiers belong in an array, not a boolean map. `Plugin entrypoint not found` means an unresolved entrypoint; use the [load oracle](#deterministic-v2-gates) to distinguish resolution from a later transform failure.

**Older Corvus active, or two Corvus rows in `opencode plugin list`** — A legacy entry in the same file as the pinned entry can keep an older version active; a legacy entry in a project file fails behind a pinned global entry. `opencode api GET /api/plugin` reports `Duplicate plugin ID: corvus` as the losing entry's `state.error`. Remove older Corvus entries from global and project configs per [Moving to OpenCode 2](#moving-to-opencode-2).

**OpenCode 1 reports an unrecognized `plugins` key or does not start** — A 0.12-or-later installer wrote the OpenCode 2 `plugins` key into a config that OpenCode 1.18.15 or older also reads. Remove the `plugins` key and keep `"plugin": ["corvus-ai@0.11.2"]`; see [Upgrading from OpenCode 1](#upgrading-from-opencode-1).

**Agents not appearing** — Make sure `bun install` or `npm install` completed successfully. The package must be present in `node_modules` with its `agent/`, `command/`, and `skill/` directories.

**Skills not found** — Skills are loaded from the package's `skill/` directory at runtime. If you used the manual install method, verify your symlinks point to the correct location (`ls -la ~/.config/opencode/skill/`).

**Duplicate agents** — If you have both the plugin install and manual symlinks active, agents may appear twice. Pick one installation method and remove the other.

---

## License

[MIT](LICENSE) © Nacho F. Lizaur
