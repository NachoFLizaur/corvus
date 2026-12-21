---
id: ADR-0016
status: proposed
date: 2026-12-21
scope:
  - src/plan-review-models.ts
  - src/v2/register-tools.ts
  - src/__tests__/plan-review-models*.test.ts
  - src/__tests__/fixtures/plan-review-models.ts
  - src/__tests__/prompt-structure.test.ts
  - skill/corvus-phase-0/SKILL.md
  - skill/corvus-phase-2/SKILL.md
  - agent/corvus.md
  - agent/corvus-auto.md
  - scripts/probe-tools.ts
  - README.md
  - CHANGELOG.md
---

# ADR-0016: The Plan-Review Model Check Asks the Host for Resolved Models

## Context and Problem

Plan review is stronger when `plan-reviewer` runs on a different model than `task-planner`, so the
planning workflow reports one line, `review_mode: cross-model | same-model | unverified`, and
carries it to the reviewer and the approval summary (`skill/corvus-phase-0/SKILL.md`, Plan-Review
Model Check; `skill/corvus-phase-2/SKILL.md`, Phase 3.5). The check only reports. It never changes
which models run, and per-repository model settings stay fully respected by the host.

Until now the check was prose: the orchestrator opened OpenCode's config files itself, walked them
in precedence order and applied eight conditions for `unverified`. That had two problems:

- **Whole files entered model context.** The check needs two model strings, but a config file can
  also hold a credential typed into a provider or MCP entry, and in an untrusted repository a
  project config can be a symlink to some other file.
- **Host config resolution was re-implemented as prose that cannot be tested.** Each closer look
  found another divergence from the host (legacy keys, placeholders, environment overrides, agent
  files, disabled entries), and each became another `unverified` condition.

Host facts that bound the options:

- A plugin runs in the host process; `agent.list()` on its context returns the resolved agents
  ([host.ts at v2.0.20](https://github.com/anomalyco/opencode/blob/v2.0.20/packages/core/src/plugin/host.ts#L120-L144),
  [adapter.ts at v2.0.20](https://github.com/anomalyco/opencode/blob/v2.0.20/packages/plugin/src/promise/adapter.ts#L296-L297)).
  The call is typed in the plugin SDK pinned in `package.json` (`@opencode/plugin` 2.0.20); the
  SDK's [plugin README at v2.0.20](https://github.com/anomalyco/opencode/blob/v2.0.20/packages/plugin/src/README.md)
  describes only the agent `transform` and `reload` calls.
- On OpenCode 2.0.20, 2.0.32 and 2.6.5 that call answered with the same shape during design: a
  plain object whose `data` array held one row each for `task-planner` and `plan-reviewer` and
  none for a disabled agent; a row's `model` held a provider ID, a model ID and an optional
  variant, and the key was missing for an agent without a model.
- A subagent runs on a model given at dispatch, else its own, else the calling session's model
  ([subagent.ts at v2.0.20](https://github.com/anomalyco/opencode/blob/v2.0.20/packages/core/src/tool/plugin/subagent.ts#L184)).
- The host's own pattern for a model reference gives meaning only to the first `/` and to `#`
  ([model.ts at v2.0.20](https://github.com/anomalyco/opencode/blob/v2.0.20/packages/schema/src/config/model.ts#L18)).

## Considered Options

- **A file reader in code** that re-implements the host's resolution, with link refusal, a size
  cap and a JSON-with-comments parser — rejected because it keeps the second problem: Corvus would
  still own a copy of the host's layering rules, now with a parser dependency and a link policy to
  maintain, and would still answer `unverified` for every source the copy does not model.
- **The host read with a file-reader fallback** — rejected because the fallback is the first
  option kept for the rare case, and a failed host read is better reported as `unverified` than
  covered by a second source that can disagree.
- **Ask the host in-process** — chosen because the host already resolved its configuration, so
  nothing is re-implemented and the answer cannot diverge from the host's own.

Smaller alternatives decided along the way:
- **Two single-agent reads**, matching host error text to recognise a missing agent — rejected
  because a config change between the reads could yield a false `cross-model`, and message wording
  is not a contract.
- **Reading at registration** — rejected because setup can run before user configuration applies.
- **A name in the review-tool family** — rejected because the tool belongs to planning, and every
  review-tool inventory would have had to change.
- **The shared review-caller roster** — rejected because it admits review agents to review tools.
- **Free-text reasons, or echoing a model that fails validation** — rejected because either can
  carry host content out of the tool, and free text cannot be enumerated in documents or tests.
- **A narrower reference form, or no form and no cap** — rejected because a narrower form rejects
  model IDs the host's catalogue lists, and an unbounded string defeats the disclosure bound.

## Decision

Besides mode and reason, at most two bounded model strings leave the tool, because only validated
references are returned; every failure is `unverified`, never `cross-model`, because each stage
fails closed; `cross-model` needs two valid, different models, because no other path yields it.

- The host is the single source of truth: `corvus_plan_review_models` reads the host's resolved
  agent list in-process, because that is the answer the host acts on. Corvus opens no config file
  for this check and the host reads its own configuration under its own link policy, because a
  link, size or file-type rule then exists once, in the program that already applied it.
- Each call reads the list once, inside the call and never at registration, and looks up
  `task-planner` and `plan-reviewer` in that one answer, because two reads could be separated by a
  config change, a missing agent is classified by absence, and only a call-time read sees what the
  host has resolved by then (`src/v2/register-tools.ts`).
- The input is closed to `{op: "check"}` and stages run in the order caller, input, host read,
  because a caller outside the roster or a malformed call should trigger no host read, and the
  inventory probe checks each tool's operation enum and malformed-input rejection
  (`scripts/probe-tools.ts`).
- Only `corvus` and `corvus-auto` pass the caller check, made against the identity the host
  supplies, because they are the agents that perform the check; no argument can widen the roster,
  because arguments are model-controlled. No agent frontmatter names the tool, because the
  orchestrators' existing rules already allow it and the light review orchestrator's deny it.
- The result is one JSON object: `review_mode` always; `reason` only with `unverified`;
  `planner_model` / `reviewer_model` only for a model that is set and valid, and never after a
  caller, input or host-read failure, because nothing else from host state may leave the tool.
  Failures are returned as data and nothing is thrown, because exception text can carry content.
- `unverified` carries one code from a closed set, first match wins: `caller-not-allowed`,
  `invalid-input`, `host-read-failed`, `agent-unavailable`, `model-malformed`, `one-model-unset`,
  because a closed, ordered set can be documented once and tested exhaustively.
- The snapshot contract fails closed, because an unexpected answer must never read as a verified
  comparison: the answer must be an object whose own `data` is an array of objects with an own
  string `id`. A read that throws, any other shape, or a second row for a deciding agent is
  `host-read-failed`; no row is `agent-unavailable`. Only own data properties are read and other
  row keys are ignored, because accessors and inherited values are not data the host reported and
  later hosts may add fields.
- A model reference is validated part by part before it is composed: provider — ASCII letters,
  digits and `_ . : -`; model ID — an optional single leading `~`, then ASCII letters, digits and
  `_ . : / @ -`; variant — as the provider; composed `provider/model[#variant]` at most 192
  characters. Anything else is `model-malformed` and the string is withheld, because the form is
  what bounds the content of a returned model string. The form follows a census of the model
  catalogue the host fetches, taken on 2026-12-21 over the live catalogue in both API versions
  and the snapshots bundled with OpenCode 2.0.20, 2.0.32 and 2.6.5: provider IDs use only
  lowercase letters, digits, `.` and `-`; model IDs go beyond ASCII letters, digits and
  `_ . : / -` only with `@` and one leading `~`; none uses `+`; the form rejects none of the
  listed references.
- The cap is 192 characters, a chosen bound, because that leaves room over the longest listed
  catalogue reference and over Bedrock inference-profile ARNs used as model IDs. The longest
  listed `provider/model` is 79 characters. Such ARNs fit the character set, and the examples
  worked for sizing compose to 101–140 characters. A further example, built only to stress the
  cap under an assumed partition, region length, profile-ID length and variant, composes to 163
  characters. Neither 192 nor 163 is a vendor maximum: the
  [vendor's API reference](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_Converse.html)
  bounds the identifier at 2,048 characters.
- Comparison ignores the variant, because a variant selects a mode of the same model, not a
  second reviewer.
- A `model` that is missing, `undefined` or `null` is no model, because the host source cited
  under Context falls through a missing agent model to the session's model. Neither agent having
  one is `same-model`, because by that source both run on the calling session's model; exactly
  one is `unverified` (`one-model-unset`), because the other inherits that session's model,
  which the check does not resolve.
- When the call is unavailable or denied, or returns no usable result, the workflow records
  `unverified` with reason `tool-unavailable`, because a failed check must never read as
  `cross-model` and the tool cannot report its own absence; the tool never emits that code, so the
  two failure sides stay distinguishable. The warning line shows the reason code verbatim and the
  meanings live once, in `README.md`, because prompts and documents then cannot drift apart.
- The Phase 0 check section is the only prompt text that names the tool, and the Phase 2 resume
  path and both orchestrators point to it, because a rule stated once cannot contradict itself.
  The name sits outside the `corvus_review_*` family, because review-tool inventories and
  statements then stay at eight while registered tools total nine.
- No dependency added: no parser and no package-manifest change, because nothing is parsed. The
  module opens no file, starts no process, reads no environment variable and receives the host
  reader by injection, because that keeps it testable with plain doubles and keeps the bundle free
  of runtime SDK references (`docs/decisions/0011-opencode-v2-only.md`).

## Consequences

**Good**: the check brings no config file into model context. The decision logic is code under
test instead of prose, and it compares what the host resolved. Through the built tool on OpenCode
2.0.20 and 2.0.32 that held for a global config written as JSON with comments, a project
`.opencode` config overriding it and, where the prose check could only say `unverified`, a legacy
`agent.<name>.model` entry and `{env:…}` and `{file:…}` placeholders inside a model value. On
both, a config edit made while the host was running was picked up without a restart (the delay
is listed below). At the host read API during design (2.0.20, 2.0.32 and 2.6.5) the host's answer
also covered models set by agent markdown files and by inline config content passed through the
environment; those two were not repeated through the built tool. The README trigger list shrinks
to reason codes.

**Bad**: known limits.
- When exactly one agent has a model, the session model the other inherits stays unresolved
  (`one-model-unset`).
- A config edit is not seen at once: on both versions, a call sent about a third of a second
  after the edit returned the new answer without a restart; a call sent in the first tenth of a
  second still returned the old one.
- A dispatch-time model (see Context; source-read, not observed) is invisible to the check.
- A placeholder inside a model value arrives substituted (a file's trailing newline is dropped),
  so its content can appear in the returned string, bounded by the reference form and cap; a
  config that can set agent models already controls the host.
- An entry the host drops for an unrelated invalid field shows as no model (seen at the host read
  API during design, not repeated through the built tool).
- Provider IDs are compared as written; the check does not verify that a provider exists.
- Model IDs are user-definable, so one outside the form or over the cap reports `model-malformed`
  even when the host accepts it — the safe direction.
- A model ID beginning with `@` has the shape of a Markdown mention; the strings appear in the
  tool result, no prompt instructs printing them, and no rendering of them was tested.
- The host read API rests on SDK types alone (see Context): the typecheck and the host checks
  below guard it, any failure degrades to `host-read-failed`, and no timer bounds the read.
- While a plugin is re-activated the host can briefly list agents without user-configured models
  (seen during design for reads made during setup); packaged agents set none, so this yields
  `same-model` or `unverified`, never a false `cross-model`.
- Manual installs ship prompt files without the plugin, so there is no tool and the prompt rule
  records `unverified` with `tool-unavailable` (not run on a host).
- Behaviour on OpenCode versions other than those named here is not established.

**Neutral**: the tool is listed to other agents whose rules allow tools by default; it rejects
them with `caller-not-allowed`.

## Verification

- Tests: `src/__tests__/plan-review-models.test.ts` (the decision module: modes, reasons and their
  precedence, each stage, the snapshot and model contracts, both sides of the cap, no secret from
  other agent fields, thrown values or rejected models in any result, no filesystem, process or
  environment access); `src/__tests__/plan-review-models-tool.test.ts` (registration: closed
  input, no host read during setup, one read per admitted call, every other registered agent
  rejected, permission rules), both using the test data builders in
  `src/__tests__/fixtures/plan-review-models.ts`; `src/__tests__/plan-review-models-docs.test.ts`
  (`README.md` and this record name the exported tool, reason codes and cap; the changelog entry
  names the tool); the model-check test in `src/__tests__/prompt-structure.test.ts` (one prompt
  section names the tool and keeps both warning lines; no orchestrator or phase skill names a
  config file or config variable).
  `scripts/probe-tools.ts` checks the inventory, input schema and rejections on the built bundle.
- Host checks, sandboxed and credential-free, on OpenCode 2.0.20 and 2.0.32. The built tool gave
  the expected answer for no models, distinct models, a variant-only difference, one-sided models,
  a disabled agent, the configurations listed under Consequences, a Vertex-style `@` ID, a
  leading-`~` ID and an ARN-shaped reference (each returned verbatim), and rejected callers and
  inputs. The host listed nine Corvus tools; its registered rules, evaluated with
  `src/evaluate-rules.ts`, allow this one for both orchestrators and deny it for the light review
  orchestrator. A host-dispatched session turn for each orchestrator showed the tool advertised to
  the agent, the call dispatched with the host-supplied caller identity, a result of
  `review_mode: same-model` alone with no agent models configured, and no recorded permission
  request; a control turn as another agent returned `caller-not-allowed`.
- Boundary of those checks: a scripted local model drove the turns, so they establish
  advertisement, dispatch, caller identity and the exact result, not that a production model
  chooses to call the tool. On 2.6.5 only the host read API was observed, during design; the built
  tool was not run there.
