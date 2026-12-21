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

- **Whole files entered model context.** The check needs to compare two models, but a config file
  can also hold a credential typed into a provider or MCP entry, and in an untrusted repository a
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
- The host substitutes `{env:…}` and `{file:…}` placeholders in the text of each config file
  before it parses the file
  ([config.ts at v2.0.20](https://github.com/anomalyco/opencode/blob/v2.0.20/packages/core/src/config.ts#L136-L143),
  [variable.ts at v2.0.20](https://github.com/anomalyco/opencode/blob/v2.0.20/packages/core/src/config/variable.ts#L26-L34)),
  and the files it loads include project configs found by walking up from the working directory
  ([discovery.ts at v2.0.20](https://github.com/anomalyco/opencode/blob/v2.0.20/packages/core/src/config/discovery.ts#L36-L45)),
  which a repository can supply. The "model" the host resolved for an agent can therefore be the
  content of a local environment variable or file (read from source; observed, see Verification).
- The host's patterns for a configured model require a non-empty provider and a non-empty model
  ID, with an optional variant
  ([model.ts at v2.0.20](https://github.com/anomalyco/opencode/blob/v2.0.20/packages/schema/src/config/model.ts#L8-L18)).
  By that source an entry whose value breaks them is skipped and the agent has no model; for
  empty values this was observed (see Verification).

## Considered Options

Where the two models come from:
- **A file reader in code** that re-implements the host's resolution, with link refusal, a size
  cap and a JSON-with-comments parser — rejected because it keeps the second problem: Corvus would
  still own a copy of the host's layering rules, now with a parser dependency and a link policy to
  maintain, and would still answer `unverified` for every source the copy does not model.
- **The host read with a file-reader fallback** — rejected because the fallback is the first
  option kept for the rare case, and a failed host read is better reported as `unverified` than
  covered by a second source that can disagree.
- **Ask the host in-process** — chosen because the host already resolved its configuration, so
  nothing is re-implemented and the answer cannot diverge from the host's own.

What the tool returns:
- **Return the model names with the mode**, so the user sees what was compared — rejected because
  the host substitutes `{env:…}` and `{file:…}` placeholders in config text before the plugin
  sees the value, including in configuration a repository supplies, so a local credential can
  arrive as a "model" and would enter model context with the result; because no format check can
  tell a credential from a model name; and because nothing in the workflow consumes the names: the
  check takes only the mode and the reason.
- **Return only the mode and, with `unverified`, a reason code** — chosen because a fixed set of
  outputs has no place for host content.

Smaller alternatives decided along the way:
- **Two single-agent reads**, matching host error text to recognise a missing agent — rejected
  because a config change between the reads could yield a false `cross-model`, and message wording
  is not a contract.
- **Reading at registration** — rejected because setup can run before user configuration applies.
- **A name in the review-tool family** — rejected because the tool belongs to planning, and every
  review-tool inventory would have had to change.
- **The shared review-caller roster** — rejected because it admits review agents to review tools.
- **Free-text reasons** — rejected because free text can carry host content out of the tool and
  cannot be enumerated in documents or tests.
- **A character or length rule on the compared parts** — rejected because the parts are compared
  and never output, so a rule would bound nothing and could only refuse model IDs the host accepts.
- **A separate reason code for a model that is present but cannot be compared** — rejected because
  by source the host's patterns admit only non-empty provider and model IDs from configuration,
  whether anything else can produce such a value is not established, and the outcome is
  `unverified` either way.

## Decision

Only the mode and, with `unverified`, a reason code leave the tool, because nothing else is
consumed and any other field is a channel for host content; every failure is `unverified`, never
`cross-model`, because each stage fails closed; `cross-model` needs two comparable, different
models, because no other path yields it.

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
  inventory probe checks this tool's operation enum and malformed-input rejection
  (`scripts/probe-tools.ts`).
- Only `corvus` and `corvus-auto` pass the caller check, made against the identity the host
  supplies, because they are the agents that perform the check; no argument can widen the roster,
  because arguments are model-controlled. No agent frontmatter names the tool, because the
  orchestrators' existing rules already allow it and the light review orchestrator's deny it.
- The result is exactly one of three JSON objects, `{"review_mode":"cross-model"}`,
  `{"review_mode":"same-model"}` or `{"review_mode":"unverified","reason":"<code>"}`, because a
  fixed output cannot carry a model name or any other host or argument value. Failures are
  returned as data, nothing is thrown and the call path writes no log, because exception and log
  text can carry content.
- `unverified` carries one code from a closed set, first match wins: `caller-not-allowed`,
  `invalid-input`, `host-read-failed`, `agent-unavailable`, `one-model-unset`, because a closed,
  ordered set can be documented once and tested exhaustively. With the two verified modes that
  makes seven possible outputs.
- The snapshot contract fails closed, because an unexpected answer must never read as a verified
  comparison: the answer must be an object whose own `data` is an array of objects with an own
  string `id`. A read that throws, any other shape, or a second row for a deciding agent is
  `host-read-failed`; no row is `agent-unavailable`. Only own data properties are read and other
  row keys are ignored, because accessors and inherited values are not data the host reported and
  later hosts may add fields.
- A model that is present but cannot be compared — anything other than a non-array object whose
  own provider ID and model ID are non-empty strings — is `host-read-failed`, because it is an
  unexpected host answer, not a user setting. It is decided with the snapshot contract and so
  before agent presence: such a model for one agent with no row for the other is
  `host-read-failed`, not `agent-unavailable`.
- Two models are the same when their (provider ID, model ID) pairs are exactly equal; no
  character or length rule applies, because the parts are compared and never output. The variant
  is not read, because a variant selects a mode of the same model, not a second reviewer.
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
  statements then stay at eight; `scripts/probe-tools.ts` asserts all nine registered names, the
  eight review tools and this one, and its pass line keeps the label
  `review tools registered on v2 (setup; …)` in front of those nine names, because `README.md`
  quotes that label.
- No dependency added: no parser and no package-manifest change, because nothing is parsed. The
  module opens no file, starts no process, reads no environment variable and receives the host
  reader by injection, because that keeps it testable with plain doubles and keeps the bundle free
  of runtime SDK references (`docs/decisions/0011-opencode-v2-only.md`).

## Consequences

**Good**: the check brings no config file and no model name into model context. The decision
logic is code under test instead of prose, and it compares what the host resolved. Through the
built tool on OpenCode 2.0.20 and 2.0.32 that held for a global config written as JSON with
comments, a project `.opencode` config overriding it and, where the prose check could only say
`unverified`, a legacy `agent.<name>.model` entry and `{env:…}` and `{file:…}` placeholders inside
a model value. On both, a config edit made while the host was running was picked up without a
restart (the delay is listed below). At the host read API during design (2.0.20, 2.0.32 and
2.6.5) the host's answer also covered models set by agent markdown files and by inline config
content passed through the environment; those two were not repeated through the built tool. The
README trigger list shrinks to reason codes.

One risk is closed. A placeholder inside a model value arrives substituted, so the value the host
resolved as a model can be a local credential, placed there by a config the repository supplies.
The tool cannot return it, because the result has no field for a model or for any other host
value.

**Bad**: the residual of that risk, then the known limits.
- Residual: someone who controls a repository's config and can see the reported mode can still
  observe whether a substituted value equals a value they chose, and whether it is absent or
  empty (the host skips an empty or malformed entry and the agent then has no model), and can ask
  repeatedly. The tool has seven fixed responses, so one executed call carries at most log2(7)
  bits; the tool enforces no rate.
- The result does not show which models were compared. That is accepted, and no command for
  listing them is documented, because the only way verified to list the resolved models is a host
  debug command, and a user document should not rest on it.
- When exactly one agent has a model, the session model the other inherits stays unresolved
  (`one-model-unset`).
- An entry the host skips shows as no model: an unset or empty placeholder gives
  `one-model-unset` when the other agent has a model and `same-model` when it affects both
  agents, which reads the same as no models configured. An entry dropped for an unrelated invalid
  field behaved the same way at the host read API during design (not repeated through the built
  tool).
- A config edit is not seen at once: on both versions, a call sent about four tenths of a second
  after the edit returned the new answer without a restart; a call sent in the first tenth of a
  second still returned the old one.
- The workflow runs the check once, at intake or on a resume that carried no value, and carries
  the result to plan review and the approval summary; a model changed after the check is not
  reflected.
- A dispatch-time model (see Context; source-read, not observed) is invisible to the check.
- Provider and model IDs are compared as written; the check does not verify that either exists.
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

- Tests: `src/__tests__/plan-review-models.test.ts` (the decision module: the closed output set,
  modes, reasons and their precedence, each stage, the snapshot and model contracts, the variant
  never read, no secret-shaped value from a model part, another agent field, an argument or a
  thrown value in any result or captured output line, no filesystem, process, environment or
  console access); `src/__tests__/plan-review-models-tool.test.ts` (registration: closed input, no
  host read during setup, one read per admitted call, every other registered agent rejected, the
  same disclosure cases through the registered tool, permission rules), both using the test data
  builders in `src/__tests__/fixtures/plan-review-models.ts`;
  `src/__tests__/plan-review-models-docs.test.ts` (`README.md` and this record name the exported
  tool and reason codes; the changelog entry names the tool); the model-check test in
  `src/__tests__/prompt-structure.test.ts` (one prompt section names the tool and keeps both
  warning lines; no orchestrator or phase skill names a config file or config variable).
  `scripts/probe-tools.ts` checks the inventory, input schema and rejections on the built bundle.
- Host checks, sandboxed and credential-free, on OpenCode 2.0.20 and 2.0.32, with 21
  configuration fixtures per host. A helper plugin called the registered tool's executor directly
  as each orchestrator; results were identical on both hosts and for both orchestrators, and
  every executor result was byte-for-byte one of the seven outputs. The tool gave the expected
  answer for no models, distinct models, a variant-only difference, one-sided models, a disabled
  agent, the configurations listed under Consequences, a Vertex-style `@` ID against a
  leading-`~` ID and an ARN-shaped reference (each `cross-model`), and for rejected callers and
  inputs. The host listed nine Corvus tools; its registered rules, evaluated with
  `src/evaluate-rules.ts`, allow this one for both orchestrators and deny it for the light review
  orchestrator.
- Substituted values, on both hosts. A secret-shaped value substituted from `{env:…}` in a global
  config and in a project config, and from `{file:…}` in a project `.opencode` config, reached the
  host's agent row (shown by hash equality: the row's model ID and the value have the same
  SHA-256) and appeared in no tool result, helper output or host log, nor in any other captured
  host command output; the host's own agent listing, which does carry it, was reduced to hashes
  and deleted. The tool returned `cross-model`. An unset or empty placeholder left the agent
  without a model: `one-model-unset` when the other agent had a model, `same-model` when both
  were affected, which is also the result with no models configured.
- Host dispatch: six session turns. For each orchestrator on each host the tool was advertised to
  the agent, the call was dispatched with the host-supplied caller identity, the result was
  `{"review_mode":"same-model"}` with no agent models configured, and no permission request was
  recorded; a control turn as another agent on each host returned `caller-not-allowed`.
- Gaps. On 2.6.5 only the host read API was observed, during design; the built tool was not run
  there. No host fixture produced `host-read-failed`; the tests above cover it. A scripted local
  model drove the dispatched turns, so they establish advertisement, dispatch, caller identity
  and the exact result, not that a production model chooses to call the tool. "No permission
  request" is negative evidence over the observed channels: the run's error output, the pending
  permission list, the stored tool call and the event stream. A secret in the provider or variant
  position was exercised in the unit and registered-tool tests, not on hosts. Rejected inputs
  were sent to the executor directly, not through host dispatch.
